use super::{fragment, quoted_for, Table};
use crate::{
    schema_model::{ModelEntity, ModelIdentity, ModelTableConstraint},
    ModelEngine, Result,
};
use sqlparser::{ast::{DataType, ExactNumberInfo}, dialect::Dialect, parser::Parser};

pub(super) fn validate(
    entity: &ModelEntity,
    table: &Table<'_>,
    engine: ModelEngine,
    dialect: &dyn Dialect,
) -> Result<()> {
    let identities = entity
        .columns
        .iter()
        .filter(|column| column.identity.is_some());
    if !matches!(engine, ModelEngine::Postgres | ModelEngine::Snowflake) && identities.clone().nth(1).is_some() {
        return Err(format!(
            "{}의 자동 증가 열을 하나만 지정하세요.",
            table.name
        ));
    }
    for column in identities {
        let label = format!("{}.{}", table.name, quoted_for(&column.name, engine));
        if column.identity == Some(ModelIdentity::Always) && !matches!(engine, ModelEngine::Postgres | ModelEngine::Oracle) {
            return Err(format!(
                "{label}의 항상 생성 방식은 PostgreSQL·Oracle에서 사용할 수 있습니다."
            ));
        }
        let declared = column.data_type.trim();
        match engine {
            ModelEngine::Snowflake => {
                if !super::snowflake_generation::identity_type(declared) {
                    return Err(format!("{label}의 Snowflake 자동 증가 열에 숫자 자료형을 사용하세요."));
                }
            }
            ModelEngine::Oracle => {
                if !super::oracle_generation::identity_type(declared, dialect) {
                    return Err(format!("{label}의 Oracle IDENTITY에 숫자 자료형을 사용하세요."));
                }
            }
            ModelEngine::SqlServer => {
                if !matches!(fragment(dialect, declared, Parser::parse_data_type),
                    Some(DataType::TinyInt(None) | DataType::SmallInt(None) | DataType::Int(None) | DataType::Integer(None) | DataType::BigInt(None)
                        | DataType::Decimal(ExactNumberInfo::None | ExactNumberInfo::Precision(1..=38) | ExactNumberInfo::PrecisionAndScale(1..=38, 0))
                        | DataType::Numeric(ExactNumberInfo::None | ExactNumberInfo::Precision(1..=38) | ExactNumberInfo::PrecisionAndScale(1..=38, 0)))) {
                    return Err(format!("{label}의 SQL Server IDENTITY에 정수 또는 소수 자릿수가 0인 DECIMAL·NUMERIC 자료형을 사용하세요."));
                }
            }
            ModelEngine::Sqlite => {
                if !declared.eq_ignore_ascii_case("INTEGER")
                    || table.primary.len() != 1
                    || !column.primary_key
                {
                    return Err(format!(
                        "{label}을 SQLite의 단일 INTEGER 기본 키로 지정하세요."
                    ));
                }
            }
            ModelEngine::Postgres => {
                if !matches!(
                    fragment(dialect, declared, Parser::parse_data_type),
                    Some(
                        DataType::SmallInt(None)
                            | DataType::Int2(None)
                            | DataType::Int(None)
                            | DataType::Integer(None)
                            | DataType::Int4(None)
                            | DataType::BigInt(None)
                            | DataType::Int8(None)
                    )
                ) {
                    return Err(format!(
                        "{label}에 PostgreSQL SMALLINT, INTEGER 또는 BIGINT 자료형을 사용하세요."
                    ));
                }
            }
            ModelEngine::Mysql | ModelEngine::MariaDb => {
                if !matches!(
                    fragment(dialect, declared, Parser::parse_data_type),
                    Some(
                        DataType::TinyInt(_)
                            | DataType::SmallInt(_)
                            | DataType::MediumInt(_)
                            | DataType::Int(_)
                            | DataType::Integer(_)
                            | DataType::BigInt(_)
                            | DataType::TinyIntUnsigned(_)
                            | DataType::SmallIntUnsigned(_)
                            | DataType::MediumIntUnsigned(_)
                            | DataType::IntUnsigned(_)
                            | DataType::IntegerUnsigned(_)
                            | DataType::BigIntUnsigned(_)
                            | DataType::Int2(_)
                            | DataType::Int4(_)
                            | DataType::Int8(_)
                            | DataType::Int2Unsigned(_)
                            | DataType::Int4Unsigned(_)
                            | DataType::Int8Unsigned(_)
                    )
                ) {
                    return Err(format!("{label}에 MySQL 계열 정수 자료형을 사용하세요."));
                }
                let first_key = table.primary.first().is_some_and(|key| key.id == column.id)
                    || entity
                        .constraints
                        .iter()
                        .any(|constraint| match constraint {
                            ModelTableConstraint::Unique { columns, .. } => {
                                columns.first() == Some(&column.id)
                            }
                            ModelTableConstraint::Check { .. } => false,
                        })
                    || entity.indexes.iter().any(|index| {
                        index
                            .columns
                            .first()
                            .is_some_and(|part| part.column == column.id && !part.descending)
                    });
                if !first_key {
                    return Err(format!(
                        "{label}을 기본 키, UNIQUE 또는 인덱스의 첫 번째 오름차순 열로 지정하세요."
                    ));
                }
            }
        }
    }
    Ok(())
}

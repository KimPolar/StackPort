use super::{check_expression, quoted_for, Table};
use crate::{
    schema_model::{ModelEntity, ModelIndex, ModelTableConstraint},
    ModelEngine, Result,
};
use sqlparser::dialect::Dialect;
use std::collections::HashSet;

pub(crate) struct CreatedIndex {
    pub(crate) name: String,
    pub(crate) unique: bool,
    pub(crate) columns: Vec<(String, bool)>,
    pub(crate) partial: bool,
    pub(crate) sql: String,
}

pub(super) fn build<'a>(
    entity: &ModelEntity,
    table: &Table<'_>,
    engine: ModelEngine,
    dialect: &dyn Dialect,
    selected: impl Iterator<Item = &'a ModelIndex>,
) -> Result<Vec<CreatedIndex>> {
    let mut mysql_names: HashSet<_> = entity
        .constraints
        .iter()
        .filter_map(|constraint| match constraint {
            ModelTableConstraint::Unique {
                name: Some(name), ..
            } => Some(name.to_lowercase()),
            _ => None,
        })
        .collect();
    let mut snowflake_columns = HashSet::new();
    selected.map(|index| {
        let name = quoted_for(&index.name, engine);
        let label = format!("{}의 {name} 인덱스", table.name);
        if engine == ModelEngine::Snowflake && !snowflake_columns.insert(index.columns.iter().map(|part| part.column).collect::<Vec<_>>()) {
            return Err(format!("{label}의 키 열과 순서가 다른 인덱스와 같습니다."));
        }
        if engine == ModelEngine::Postgres && index.name.len() > super::POSTGRES_IDENTIFIER_BYTES {
            return Err(format!("{label} 이름을 PostgreSQL의 63바이트 제한에 맞추세요."));
        }
        if engine == ModelEngine::Sqlite && index.name.to_ascii_lowercase().starts_with("sqlite_") {
            return Err(format!("{label}에 예약 접두어 sqlite_를 사용할 수 없습니다."));
        }
        if engine == ModelEngine::SqlServer {
            if !crate::sql_server::valid_identifier(&index.name) {
                return Err(format!("{label} 이름을 SQL Server의 128자 제한에 맞추세요."));
            }
            if entity.primary_key_name.as_ref() == Some(&index.name)
                || entity.constraints.iter().any(|rule| matches!(rule, ModelTableConstraint::Unique { name: Some(name), .. } if name == &index.name)) {
                return Err(format!("{label} 이름이 테이블의 기본 키 또는 UNIQUE 인덱스와 중복됩니다."));
            }
        }
        if engine.mysql_family() {
            if index.name.chars().count() > 64 || index.name.ends_with(' ') || index.name.eq_ignore_ascii_case("PRIMARY") {
                return Err(format!("{label} 이름은 끝 공백 없는 64자 이하로 입력하고 PRIMARY는 다른 이름으로 바꾸세요."));
            }
            if !mysql_names.insert(index.name.to_lowercase()) {
                return Err(format!("{label} 이름이 테이블의 다른 인덱스와 중복됩니다."));
            }
            if index.where_sql.is_some() {
                return Err(format!("{label}의 WHERE 조건은 SQLite와 PostgreSQL에서 사용할 수 있습니다."));
            }
        }
        if engine == ModelEngine::Oracle {
            super::oracle_generation::validate_identifier(&index.name, &table.name)?;
            if index.where_sql.is_some() {
                return Err(format!("{label}의 부분 인덱스 WHERE 조건은 Oracle에서 사용할 수 없습니다."));
            }
        }
        let columns: Vec<_> = index.columns.iter().map(|part| (table.columns[&part.column].name.clone(), part.descending)).collect();
        let keys = columns.iter().map(|(name, descending)| {
            let direction = if *descending { " DESC" } else { " ASC" };
            format!("{}{direction}", quoted_for(name, engine))
        }).collect::<Vec<_>>().join(", ");
        let unique = if index.unique { "UNIQUE " } else { "" };
        let mut sql = match engine {
            ModelEngine::SqlServer => format!("CREATE {unique}NONCLUSTERED INDEX {name} ON {} ({keys})", table.name),
            ModelEngine::Sqlite => format!("CREATE {unique}INDEX {}.{name} ON {} ({keys})", quoted_for(table.schema, engine), quoted_for(&entity.name, engine)),
            ModelEngine::Postgres => format!("CREATE {unique}INDEX {name} ON {} USING btree ({keys})", table.name),
            ModelEngine::Oracle => format!("CREATE {unique}INDEX {} ON {} ({keys})",
                super::oracle_generation::qualified_name(table.schema, &index.name), table.name),
            ModelEngine::Mysql | ModelEngine::MariaDb => format!("{unique}KEY {name} ({keys})"),
            ModelEngine::Snowflake => super::snowflake_generation::index(entity, table, index, &label)?,
        };
        if let Some(predicate) = &index.where_sql {
            let expression = check_expression(predicate, engine, dialect).ok_or_else(|| format!("{label}에 대상 엔진의 WHERE 표현식 하나를 입력하세요."))?;
            sql.push_str(&format!(" WHERE {expression}"));
        }
        if !engine.mysql_family() && engine != ModelEngine::Snowflake {
            sql.push(';');
        }
        if engine == ModelEngine::SqlServer {
            sql = if index.where_sql.is_some() { super::sql_server_generation::filtered_index(&sql) }
                else { super::sql_server_generation::execute(&sql) };
        }
        Ok(CreatedIndex { name: index.name.clone(), unique: index.unique, columns, partial: index.where_sql.is_some(), sql })
    }).collect()
}

pub(super) fn namespace_names(
    entity: &ModelEntity,
    engine: ModelEngine,
) -> impl Iterator<Item = &str> {
    let postgres = engine == ModelEngine::Postgres;
    std::iter::once(entity.name.as_str())
        .chain(entity.indexes.iter().map(|index| index.name.as_str()))
        .chain(entity.primary_key_name.as_deref().filter(move |_| postgres))
        .chain(
            entity
                .constraints
                .iter()
                .filter_map(move |rule| match rule {
                    ModelTableConstraint::Unique {
                        name: Some(name), ..
                    } if postgres => Some(name.as_str()),
                    _ => None,
                }),
        )
}

pub(super) fn claim_namespace<'a>(
    seen: &mut HashSet<(&'a str, String)>,
    schema: &'a str,
    entity: &ModelEntity,
    engine: ModelEngine,
) -> Result<()> {
    for name in namespace_names(entity, engine) {
        let key = if engine == ModelEngine::Sqlite {
            name.to_ascii_lowercase()
        } else {
            name.to_owned()
        };
        if !seen.insert((schema, key)) {
            return Err(format!(
                "출력 스키마에서 {}.{} 이름이 중복됩니다.",
                quoted_for(schema, engine),
                quoted_for(name, engine)
            ));
        }
    }
    Ok(())
}

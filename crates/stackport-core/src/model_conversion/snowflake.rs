use super::{
    family, issue, mapped_type, mysql, oracle, sql_server, ConversionIssue, Family, Mapping,
    ModelEntity, ModelTableConstraint,
};
use crate::ModelEngine;

pub(super) const TYPES: &[&str] = &[
    "NUMBER(10,0)",
    "NUMBER(19,0)",
    "NUMBER(38,0)",
    "NUMBER(38,10)",
    "FLOAT",
    "BOOLEAN",
    "VARCHAR(255)",
    "VARCHAR",
    "BINARY",
    "DATE",
    "TIME(9)",
    "TIMESTAMP_NTZ(9)",
    "TIMESTAMP_TZ(9)",
    "TIMESTAMP_LTZ(9)",
    "VARIANT",
    "ARRAY",
    "OBJECT",
];

const TEMPORAL: &str = "시간대 처리, 날짜 범위와 소수 초 정밀도가 달라질 수 있습니다.";
const TEXT: &str = "문자열 길이 단위와 정렬 규칙을 확인하세요.";
const NUMERIC: &str = "대상의 숫자 범위와 반올림 동작을 확인하세요.";
const SEMISTRUCTURED: &str = "반정형 데이터의 값 표현, NULL 처리와 전용 연산을 검토하세요.";

pub(super) fn prepare_table(
    entity: &mut ModelEntity,
    table: &str,
    target: ModelEngine,
    issues: &mut Vec<ConversionIssue>,
) {
    if target == ModelEngine::Snowflake {
        // A standard table can preserve a unique key declaration, including incoming FK targets.
        for index in entity.indexes.drain(..) {
            let object = format!("{table}.{}", index.name);
            if index.unique && index.where_sql.is_none() {
                issues.push(issue(&object, "고유 인덱스를 Snowflake 표준 테이블의 선언 전용 UNIQUE 제약으로 바꿉니다. 정렬 순서는 제외합니다.", false));
                entity.constraints.push(ModelTableConstraint::Unique {
                    id: index.id,
                    name: Some(index.name),
                    columns: index.columns.into_iter().map(|part| part.column).collect(),
                });
            } else {
                let message = if index.where_sql.is_some() {
                    "Snowflake 표준 테이블에서 필터 인덱스를 제외합니다."
                } else {
                    "Snowflake 표준 테이블에서 보조 인덱스를 제외합니다."
                };
                issues.push(issue(&object, message, false));
            }
        }
        return;
    }
    if entity.snowflake_hybrid {
        entity.snowflake_hybrid = false;
        issues.push(issue(
            table,
            "하이브리드 테이블을 대상 엔진의 일반 테이블로 바꿉니다.",
            false,
        ));
    } else if entity.columns.iter().any(|column| column.primary_key)
        || entity
            .constraints
            .iter()
            .any(|constraint| matches!(constraint, ModelTableConstraint::Unique { .. }))
    {
        issues.push(issue(table, "원본 표준 테이블의 선언 전용 키가 대상에서 적용됩니다. 기존 데이터의 중복과 참조 무결성을 확인하세요.", false));
    }
    for index in &mut entity.indexes {
        if !index.include.is_empty() {
            index.include.clear();
            issues.push(issue(
                &format!("{table}.{}", index.name),
                "보조 인덱스에서 INCLUDE 열을 제외합니다.",
                false,
            ));
        }
    }
}

pub(super) fn convert(
    value: &str,
    source: Option<ModelEngine>,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    if target == ModelEngine::Snowflake {
        return to_snowflake(value, source);
    }
    from_snowflake(value, target, key, single_primary, identity)
}

fn to_snowflake(value: &str, source: Option<ModelEngine>) -> Option<Mapping> {
    use Family::*;
    // Parsing the scalar arguments alone would discard a trailing array dimension.
    let declaration = value.trim_end();
    if declaration.ends_with(']')
        || declaration
            .split_whitespace()
            .last()
            .is_some_and(|word| word.eq_ignore_ascii_case("ARRAY"))
    {
        return None;
    }
    let mysql = source.is_some_and(ModelEngine::mysql_family);
    let oracle = source == Some(ModelEngine::Oracle);
    let sql_server = source == Some(ModelEngine::SqlServer);
    let input = mysql::Declaration::parse(value);
    let base = input.base.as_str();
    let scalar = match base {
        "NUMBER" | "NUMERIC" | "DECIMAL" | "DEC" => {
            let (precision, scale) = match input.arguments {
                Some(_) => input.decimal()?,
                None if mysql => (10, 0),
                None if sql_server => (18, 0),
                None => {
                    return Some(
                        Mapping::new("NUMBER(38,10)")
                            .warn("원본 수치를 정수부 28자리와 소수부 10자리로 제한합니다."),
                    )
                }
            };
            if !(1..=38).contains(&precision) || scale > precision || scale > 37 {
                return None;
            }
            let mapping = Mapping::new(format!("NUMBER({precision},{scale})"));
            return Some(if input.unsigned() {
                mapping.warn("원본의 음수 제한을 제외합니다.")
            } else {
                mapping
            });
        }
        "MONEY" if sql_server => return Some(Mapping::new("NUMBER(19,4)").warn(NUMERIC)),
        "SMALLMONEY" if sql_server => return Some(Mapping::new("NUMBER(10,4)").warn(NUMERIC)),
        "BIT" if sql_server => Boolean,
        "BIT" if mysql => {
            let width = input.length().unwrap_or(1);
            if !(1..=64).contains(&width) {
                return None;
            }
            return Some(
                Mapping::new(format!("BINARY({})", width.div_ceil(8)))
                    .warn("비트열을 바이너리로 바꿉니다. 원본 비트 길이와 연산을 확인하세요."),
            );
        }
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" => Integer,
        "BINARY_DOUBLE" | "BINARY_FLOAT" => Real,
        "ENUM" | "SET" if mysql => TextRepresentation,
        "VARCHAR" | "NVARCHAR" | "VARCHAR2" | "NVARCHAR2" | "NCLOB" | "NTEXT" | "TINYTEXT"
        | "MEDIUMTEXT" | "LONGTEXT" => Text,
        "RAW" | "LONG RAW" | "IMAGE" | "VARBINARY" | "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" => {
            Binary
        }
        "ROWVERSION" | "TIMESTAMP" if sql_server => {
            return Some(
                Mapping::new("BINARY(8)")
                    .warn("행 버전이 갱신될 때 값이 자동으로 바뀌는 동작을 제외합니다."),
            );
        }
        "UNIQUEIDENTIFIER" => Uuid,
        "DATE" if oracle => {
            return Some(
                Mapping::new("TIMESTAMP_NTZ(0)").warn("Oracle DATE의 시각을 함께 보존합니다."),
            )
        }
        "TIMESTAMP" if mysql => TimestampZone,
        "DATETIME" | "DATETIME2" | "SMALLDATETIME" => Timestamp,
        "DATETIMEOFFSET" | "TIMESTAMP WITH LOCAL TIME ZONE" => TimestampZone,
        "TIMESTAMP" if value.to_ascii_uppercase().ends_with("WITH LOCAL TIME ZONE") => {
            TimestampZone
        }
        "TIME" if mysql => {
            return Some(
                Mapping::new("VARCHAR(32)").warn("경과 시간을 표현하는 TIME을 텍스트로 바꿉니다."),
            )
        }
        _ => family(value, source)?,
    };
    Some(match scalar {
        Integer | Serial => {
            let precision = match base {
                _ if oracle => 38,
                _ if source == Some(ModelEngine::Sqlite) => 19,
                "TINYINT" => 3,
                "SMALLINT" | "INT2" | "SMALLSERIAL" | "SERIAL2" => 5,
                "MEDIUMINT" => 8,
                "SERIAL" if mysql => 20,
                "INT" | "INT4" | "SERIAL" | "SERIAL4" => 10,
                "INTEGER" if source.is_some() => 10,
                _ if input.unsigned() => 20,
                _ => 19,
            };
            let mapping = Mapping::new(format!("NUMBER({precision},0)")).warn(NUMERIC);
            if input.unsigned() || mysql && base == "SERIAL" {
                mapping.warn("원본의 음수 제한을 제외합니다.")
            } else {
                mapping
            }
        }
        Numeric => Mapping::new("NUMBER(38,10)").warn(NUMERIC),
        Real => Mapping::new("FLOAT").warn(NUMERIC),
        Text => {
            let length = input
                .arguments
                .and_then(|args| args.split_whitespace().next()?.parse::<u32>().ok());
            match length {
                Some(length @ 1..=134_217_728) => {
                    Mapping::new(format!("VARCHAR({length})")).warn(TEXT)
                }
                Some(_) => return None,
                None => Mapping::new("VARCHAR").warn(TEXT),
            }
        }
        Binary => match input.length() {
            Some(length @ 1..=67_108_864) => Mapping::new(format!("BINARY({length})")),
            Some(_) => return None,
            None => {
                Mapping::new("BINARY").warn("대상 바이너리 열의 최대 바이트 길이를 확인하세요.")
            }
        },
        Boolean => Mapping::new("BOOLEAN"),
        Date => Mapping::new("DATE"),
        Time | Timestamp | TimestampZone => {
            let kind = match scalar {
                Time => "TIME",
                Timestamp => "TIMESTAMP_NTZ",
                _ if mysql || value.to_ascii_uppercase().ends_with("WITH LOCAL TIME ZONE") => {
                    "TIMESTAMP_LTZ"
                }
                _ => "TIMESTAMP_TZ",
            };
            let precision = match input.arguments {
                Some(_) => input.length()?,
                None if mysql || base == "SMALLDATETIME" => 0,
                None if sql_server && base == "DATETIME" => 3,
                None if sql_server => 7,
                None => 6,
            };
            if precision > 9 {
                return None;
            }
            Mapping::new(format!("{kind}({precision})")).warn(TEMPORAL)
        }
        TimeZone => Mapping::new("VARCHAR(32)").warn("시간대가 있는 시각을 텍스트로 바꿉니다."),
        Uuid => {
            Mapping::new("VARCHAR(36)").warn("UUID를 텍스트로 저장하며 형식 검증을 제외합니다.")
        }
        Json => Mapping::new("VARIANT").warn(SEMISTRUCTURED),
        TextRepresentation => {
            Mapping::new("VARCHAR").warn("텍스트로 바꾸며 원본의 값 검증과 전용 연산을 제외합니다.")
        }
    })
}

fn from_snowflake(
    value: &str,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    let input = mysql::Declaration::parse(value);
    let base = input.base.as_str();
    let sqlite = target == ModelEngine::Sqlite;
    let mut warning = None;
    // Use the existing target mappings for the equivalent PostgreSQL scalar declarations.
    let scalar = match base {
        "NUMBER" | "NUMERIC" | "DECIMAL" | "DEC" | "FIXED" | "INT" | "INTEGER" | "BIGINT"
        | "SMALLINT" | "TINYINT" | "BYTEINT" => {
            let (precision, scale) = match input.arguments {
                Some(_) => input.decimal()?,
                None => (38, 0),
            };
            if !(1..=38).contains(&precision) || scale > precision || scale > 37 {
                return None;
            }
            if scale == 0 && precision <= 18 && target != ModelEngine::Oracle {
                if sqlite {
                    return Some(
                        Mapping::new(if single_primary && !identity {
                            "BIGINT"
                        } else {
                            "INTEGER"
                        })
                        .warn(NUMERIC),
                    );
                }
                warning = Some(NUMERIC);
                "BIGINT".into()
            } else if sqlite {
                return Some(
                    Mapping::new("TEXT")
                        .warn("정밀도 손실을 피하기 위해 수치를 SQLite 텍스트로 저장합니다."),
                );
            } else {
                format!("NUMERIC({precision},{scale})")
            }
        }
        "VARCHAR" | "STRING" | "TEXT" | "CHAR" | "CHARACTER" | "CHARACTER VARYING"
        | "CHAR VARYING" | "NCHAR" | "NVARCHAR" | "NVARCHAR2" => {
            warning = Some(TEXT);
            match input.length() {
                Some(length @ 1..=10_485_760) => format!("VARCHAR({length})"),
                None if matches!(base, "CHAR" | "CHARACTER" | "NCHAR") => "VARCHAR(1)".into(),
                _ => "TEXT".into(),
            }
        }
        "FLOAT" | "FLOAT4" | "FLOAT8" | "REAL" | "DOUBLE" | "DOUBLE PRECISION" => {
            warning = Some(NUMERIC);
            "DOUBLE PRECISION".into()
        }
        "BINARY" | "VARBINARY" => "BYTEA".into(),
        "BOOLEAN" | "BOOL" => "BOOLEAN".into(),
        "DATE" => "DATE".into(),
        "TIME" | "TIMESTAMP" | "DATETIME" | "TIMESTAMP_NTZ" | "TIMESTAMP_TZ" | "TIMESTAMP_LTZ" => {
            let precision = input.length().unwrap_or(9);
            if precision > 9 {
                return None;
            }
            let zone = matches!(base, "TIMESTAMP_TZ" | "TIMESTAMP_LTZ");
            if target == ModelEngine::Oracle && base != "TIME" {
                let suffix = if zone { " WITH TIME ZONE" } else { "" };
                return Some(
                    Mapping::new(format!("TIMESTAMP({precision}){suffix}")).warn(TEMPORAL),
                );
            }
            let kind = if base == "TIME" {
                "TIME"
            } else if zone {
                "TIMESTAMPTZ"
            } else {
                "TIMESTAMP"
            };
            let limit = if target == ModelEngine::SqlServer {
                7
            } else {
                6
            };
            warning = Some(TEMPORAL);
            format!("{kind}({})", precision.min(limit))
        }
        "VARIANT" | "ARRAY" | "OBJECT" | "MAP" => {
            warning = Some(SEMISTRUCTURED);
            "JSONB".into()
        }
        _ => return None,
    };
    let pg = Some(ModelEngine::Postgres);
    let mapping = match target {
        ModelEngine::Postgres => Mapping::new(scalar),
        ModelEngine::Sqlite => {
            Mapping::new(mapped_type(family(&scalar, pg)?, target, single_primary)?)
        }
        ModelEngine::Mysql | ModelEngine::MariaDb => {
            mysql::convert(&scalar, pg, target, key, single_primary)?
        }
        ModelEngine::SqlServer => {
            sql_server::convert(&scalar, pg, target, key, single_primary, identity)?
        }
        ModelEngine::Oracle => oracle::convert(&scalar, pg, target, key, single_primary, identity)?,
        ModelEngine::Snowflake => return None,
    };
    Some(match warning {
        Some(warning) => mapping.warn(warning),
        None => mapping,
    })
}

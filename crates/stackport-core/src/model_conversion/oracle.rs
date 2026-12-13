use super::{family, mapped_type, mysql, sql_server, Family, Mapping};
use crate::ModelEngine;

pub(super) const TYPES: &[&str] = &[
    "NUMBER",
    "NUMBER(5,0)",
    "NUMBER(10,0)",
    "NUMBER(19,0)",
    "NUMBER(38,0)",
    "NUMBER(38,10)",
    "NUMBER(1,0)",
    "BINARY_DOUBLE",
    "VARCHAR2(255 CHAR)",
    "VARCHAR2(1000 CHAR)",
    "NVARCHAR2(255)",
    "CLOB",
    "NCLOB",
    "RAW(16)",
    "RAW(2000)",
    "BLOB",
    "DATE",
    "TIMESTAMP(6)",
    "TIMESTAMP(6) WITH TIME ZONE",
];

const NUMERIC: &str = "대상의 수치 범위와 정밀도에 맞는 값을 사용해야 합니다.";
const CHAR_LENGTH: &str = "대상의 텍스트 길이 단위와 인코딩에 맞는 값을 사용해야 합니다.";
const TEMPORAL: &str = "시간 범위, 소수 초 정밀도와 시간대의 동작이 대상에서 달라질 수 있습니다.";
const TEXT: &str = "텍스트 저장으로 바뀌며 원본 자료형의 값 검증과 전용 연산이 사라집니다.";

pub(super) fn convert(
    value: &str,
    source: Option<ModelEngine>,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    if target == ModelEngine::Oracle {
        return to_oracle(value, source, key);
    }
    from_oracle(value, target, key, single_primary, identity)
}

fn to_oracle(value: &str, source: Option<ModelEngine>, key: bool) -> Option<Mapping> {
    use Family::*;
    let declared = mysql::Declaration::parse(value);
    let base = declared.base.as_str();
    let target = match base {
        "BIT" if source == Some(ModelEngine::SqlServer) => Boolean,
        "TINYINT" | "SMALLINT" | "MEDIUMINT" | "INT" | "INTEGER" | "BIGINT" | "SMALLMONEY"
        | "MONEY" => Integer,
        "DECIMAL" | "NUMERIC" | "DEC" if declared.arguments.is_some() => {
            let (precision, scale) = declared.decimal()?;
            if !(1..=38).contains(&precision) || scale > precision {
                return None;
            }
            let mut mapping = Mapping::new(format!("NUMBER({precision},{scale})"));
            if declared.unsigned() {
                mapping = mapping.warn("부호 없는 수치의 음수 제한을 대상에서 검토하세요.");
            }
            return Some(mapping);
        }
        "DECIMAL" | "NUMERIC" | "DEC" if source.is_some_and(ModelEngine::mysql_family) => {
            return Some(Mapping::new("NUMBER(10,0)").warn(NUMERIC));
        }
        "DOUBLE" | "DOUBLE PRECISION" | "REAL" | "FLOAT" => Real,
        "ENUM" | "SET" => {
            return Some(Mapping::new(if key { "VARCHAR2(255 CHAR)" } else { "CLOB" }).warn(TEXT))
        }
        "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" | "NTEXT" => Text,
        "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" | "IMAGE" => Binary,
        "UNIQUEIDENTIFIER" => Uuid,
        "DATETIME2" | "SMALLDATETIME" => Timestamp,
        "DATETIMEOFFSET" => TimestampZone,
        "ROWVERSION" | "TIMESTAMP" if source == Some(ModelEngine::SqlServer) => return None,
        _ => family(value, source)?,
    };
    Some(match target {
        Integer | Serial if base == "SMALLMONEY" => Mapping::new("NUMBER(10,4)"),
        Integer | Serial if base == "MONEY" => Mapping::new("NUMBER(19,4)"),
        Integer | Serial => {
            let precision = match base {
                "TINYINT" => 3,
                "SMALLINT" | "SMALLSERIAL" | "SERIAL2" | "INT2" => 5,
                "MEDIUMINT" => 8,
                "INT" | "INT4" | "SERIAL4" => 10,
                "INTEGER" | "SERIAL" if source == Some(ModelEngine::Postgres) => 10,
                "INTEGER"
                    if source.is_some_and(|engine| {
                        engine.mysql_family() || engine == ModelEngine::SqlServer
                    }) =>
                {
                    10
                }
                "SERIAL" if source.is_some_and(ModelEngine::mysql_family) => 20,
                _ if declared.unsigned() => 20,
                _ => 19,
            };
            Mapping::new(format!("NUMBER({precision},0)")).warn(NUMERIC)
        }
        Numeric => Mapping::new("NUMBER").warn(NUMERIC),
        Real => Mapping::new("BINARY_DOUBLE").warn(NUMERIC),
        Text if matches!(base, "NCHAR" | "NVARCHAR" | "NTEXT") => match declared.length() {
            Some(length) if (1..=1000).contains(&length) => {
                let kind = if base == "NCHAR" {
                    "NCHAR"
                } else {
                    "NVARCHAR2"
                };
                Mapping::new(format!("{kind}({length})")).warn(CHAR_LENGTH)
            }
            _ if key => Mapping::new("NVARCHAR2(255)").warn(CHAR_LENGTH),
            _ => Mapping::new("NCLOB").warn(CHAR_LENGTH),
        },
        Text => match declared.length() {
            Some(length) if (1..=1000).contains(&length) => {
                let kind = if matches!(base, "CHAR" | "CHARACTER" | "NCHAR") {
                    "CHAR"
                } else {
                    "VARCHAR2"
                };
                Mapping::new(format!("{kind}({length} CHAR)")).warn(CHAR_LENGTH)
            }
            _ if key => Mapping::new("VARCHAR2(255 CHAR)").warn(CHAR_LENGTH),
            _ => Mapping::new("CLOB").warn(CHAR_LENGTH),
        },
        Binary => match declared.length() {
            Some(length) if (1..=2000).contains(&length) => Mapping::new(format!("RAW({length})")),
            _ if key => Mapping::new("RAW(2000)").warn("대상 RAW의 바이트 길이를 확인하세요."),
            _ => Mapping::new("BLOB"),
        },
        Boolean => Mapping::new("NUMBER(1,0)")
            .warn("불리언을 정수로 바꿉니다. 0과 1의 값 제약을 확인하세요."),
        Date => Mapping::new("DATE").warn("Oracle DATE는 날짜와 시각을 함께 저장합니다."),
        Timestamp => Mapping::new("TIMESTAMP(6)").warn(TEMPORAL),
        TimestampZone => Mapping::new("TIMESTAMP(6) WITH TIME ZONE").warn(TEMPORAL),
        Uuid => Mapping::new("VARCHAR2(36 CHAR)").warn(TEXT),
        Time | TimeZone => Mapping::new("VARCHAR2(32 CHAR)").warn(TEXT),
        Json | TextRepresentation if !key => Mapping::new("CLOB").warn(TEXT),
        _ => return None,
    })
}

fn from_oracle(
    value: &str,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    let declared = mysql::Declaration::parse(value);
    let base = declared.base.as_str();
    let upper = value.trim().to_ascii_uppercase();
    let mut warning = None;
    let generic = match base {
        "NUMBER" | "DECIMAL" | "DEC" | "NUMERIC" | "INTEGER" | "INT" | "SMALLINT" => {
            let numeric = declared.decimal();
            match numeric {
                Some((precision, 0)) if precision <= 18 => {
                    if target == ModelEngine::Sqlite {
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
                }
                Some((precision, scale)) if scale <= precision && target != ModelEngine::Sqlite => {
                    format!("NUMERIC({precision},{scale})")
                }
                _ if target == ModelEngine::Postgres => {
                    warning = Some(NUMERIC);
                    "NUMERIC".into()
                }
                _ if target == ModelEngine::Sqlite => {
                    return Some(Mapping::new("TEXT").warn(
                        "Oracle 수치를 정밀도 손실 없이 보존하려면 SQLite에 텍스트로 저장하세요.",
                    ));
                }
                _ => return None,
            }
        }
        "BINARY_DOUBLE" | "BINARY_FLOAT" | "FLOAT" | "REAL" | "DOUBLE PRECISION" => {
            warning = Some(NUMERIC);
            "DOUBLE PRECISION".into()
        }
        "VARCHAR2" | "VARCHAR" | "NVARCHAR2" | "CHAR" | "NCHAR" => {
            let args = declared.arguments.unwrap_or("1");
            let mut pieces = args.split_whitespace();
            let length = pieces.next()?.parse::<u32>().ok()?;
            if length == 0 {
                return None;
            }
            warning = Some(CHAR_LENGTH);
            format!("VARCHAR({length})")
        }
        "CLOB" | "NCLOB" | "LONG" => "TEXT".into(),
        "RAW" | "BLOB" | "LONG RAW" => {
            if let Some(length) = declared
                .length()
                .filter(|length| (1..=2000).contains(length))
            {
                if target == ModelEngine::SqlServer || target.mysql_family() {
                    return Some(Mapping::new(format!("VARBINARY({length})")));
                }
            }
            "BYTEA".into()
        }
        "DATE" => {
            warning = Some("Oracle DATE의 시각을 보존하기 위해 타임스탬프로 변환합니다.");
            "TIMESTAMP".into()
        }
        "TIMESTAMP" | "TIMESTAMP WITH TIME ZONE" | "TIMESTAMP WITH LOCAL TIME ZONE" => {
            warning = Some(TEMPORAL);
            if upper.ends_with("WITH TIME ZONE") || upper.ends_with("WITH LOCAL TIME ZONE") {
                "TIMESTAMPTZ".into()
            } else {
                "TIMESTAMP".into()
            }
        }
        "JSON" => "JSONB".into(),
        "XMLTYPE"
        | "INTERVAL"
        | "INTERVAL DAY"
        | "INTERVAL YEAR"
        | "INTERVAL DAY TO SECOND"
        | "INTERVAL YEAR TO MONTH" => {
            warning = Some(TEXT);
            "TEXT".into()
        }
        _ => return None,
    };
    let mapping = match target {
        ModelEngine::Postgres => Mapping::new(generic),
        ModelEngine::SqlServer => sql_server::convert(
            &generic,
            Some(ModelEngine::Postgres),
            target,
            key,
            single_primary,
            identity,
        )?,
        ModelEngine::Mysql | ModelEngine::MariaDb => mysql::convert(
            &generic,
            Some(ModelEngine::Postgres),
            target,
            key,
            single_primary,
        )?,
        ModelEngine::Sqlite => Mapping::new(mapped_type(
            family(&generic, Some(ModelEngine::Postgres))?,
            target,
            single_primary,
        )?),
        ModelEngine::Oracle | ModelEngine::Snowflake => return None,
    };
    Some(match warning {
        Some(warning) => mapping.warn(warning),
        None => mapping,
    })
}

pub(super) fn indexable(value: &str) -> bool {
    !matches!(
        mysql::Declaration::parse(value).base.as_str(),
        "BLOB" | "CLOB" | "NCLOB" | "LONG" | "LONG RAW" | "JSON" | "XMLTYPE"
    )
}

pub(super) fn fits_text(value: &str, target: &mysql::Declaration<'_>) -> bool {
    // Oracle treats empty character strings as NULL, and an ordinary DEFAULT cannot create a LOB value.
    if value.is_empty() {
        return false;
    }
    let Some(args) = target.arguments else {
        return false;
    };
    let mut parts = args.split_whitespace();
    let Some(length) = parts.next().and_then(|length| length.parse::<usize>().ok()) else {
        return false;
    };
    match target.base.as_str() {
        "CHAR" | "VARCHAR2" => match parts.next() {
            Some(unit) if unit.eq_ignore_ascii_case("CHAR") => value.chars().count() <= length,
            _ => value.len() <= length,
        },
        "NCHAR" | "NVARCHAR2" => value.encode_utf16().count() <= length,
        _ => false,
    }
}

use super::{family, mysql::Declaration, Family, Mapping};
use crate::ModelEngine;

pub(super) const TYPES: &[&str] = &[
    "BIT",
    "TINYINT",
    "SMALLINT",
    "INT",
    "BIGINT",
    "DECIMAL(20,0)",
    "DECIMAL(38,0)",
    "DECIMAL(38,10)",
    "REAL",
    "FLOAT(53)",
    "NCHAR(36)",
    "NVARCHAR(100)",
    "NVARCHAR(191)",
    "NVARCHAR(450)",
    "NVARCHAR(MAX)",
    "BINARY(8)",
    "VARBINARY(450)",
    "VARBINARY(MAX)",
    "DATE",
    "TIME(7)",
    "DATETIME2(7)",
    "DATETIMEOFFSET(7)",
    "UNIQUEIDENTIFIER",
];

const TEXT_LENGTH: &str = "문자열을 UTF-16으로 저장합니다. 길이 제한과 정렬 규칙을 확인하세요.";
const TEMPORAL_RANGE: &str = "대상 날짜·시간의 값 범위와 소수 초 정밀도를 확인하세요.";
const BINARY_LENGTH: &str = "대상에서 원본 바이너리의 고정 길이와 최대 크기 제한이 달라집니다.";

pub(super) fn convert(
    declared: &str,
    source: Option<ModelEngine>,
    engine: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    let mut input = Declaration::parse(declared);
    if source == Some(ModelEngine::SqlServer) {
        if let Some(base) = input
            .base
            .strip_prefix('[')
            .and_then(|name| name.strip_suffix(']'))
        {
            input.base = base.to_owned();
        }
        from_sql_server(&input, engine, key, single_primary, identity)
    } else {
        to_sql_server(declared, &input, source, key)
    }
}

fn to_sql_server(
    declared: &str,
    input: &Declaration<'_>,
    source: Option<ModelEngine>,
    key: bool,
) -> Option<Mapping> {
    use Family::*;
    let base = input.base.as_str();
    let mysql = source.is_some_and(ModelEngine::mysql_family);
    if mysql && !matches!(base, "BOOL" | "BOOLEAN" | "SERIAL") {
        if let Some(width) = input.integer() {
            let signed_bits = width + u8::from(input.unsigned());
            let target = if width == 8 && input.unsigned() {
                "TINYINT"
            } else if signed_bits <= 16 {
                "SMALLINT"
            } else if signed_bits <= 32 {
                "INT"
            } else if signed_bits <= 64 {
                "BIGINT"
            } else {
                "DECIMAL(20,0)"
            };
            let mapping = Mapping::new(target);
            return Some(if input.unsigned() && target != "TINYINT" {
                mapping.warn("대상에서 원본의 부호 없는 값 제한을 확인하세요.")
            } else {
                mapping
            });
        }
    }
    let special = match base {
        "SERIAL" if mysql => Some(
            Mapping::new("DECIMAL(20,0)")
                .warn("원본 SERIAL의 부호 없는 값 제한과 UNIQUE 동작을 검토하세요."),
        ),
        "SMALLINT" | "INT2" | "SMALLSERIAL" | "SERIAL2" if source != Some(ModelEngine::Sqlite) => {
            Some(Mapping::new("SMALLINT"))
        }
        "INT" | "INT4" | "INTEGER" | "SERIAL" | "SERIAL4"
            if source == Some(ModelEngine::Postgres) =>
        {
            Some(Mapping::new("INT"))
        }
        "BIT" if mysql => {
            let width = input.length().unwrap_or(1);
            if !(1..=64).contains(&width) {
                return None;
            }
            Some(
                Mapping::new(format!("BINARY({})", width.div_ceil(8)))
                    .warn("비트열을 바이너리로 바꾸며 원본 비트 길이와 연산이 달라집니다."),
            )
        }
        "YEAR" if mysql => {
            Some(Mapping::new("SMALLINT").warn("연도의 값 범위와 입력 규칙이 달라집니다."))
        }
        "ENUM" | "SET" if mysql => {
            Some(text(input, key).warn("열거 값 또는 집합 제약을 제외합니다."))
        }
        "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" if mysql => Some(text(input, key)),
        "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" if mysql => Some(binary(input, key)),
        "REAL" if !mysql && source != Some(ModelEngine::Sqlite) => Some(Mapping::new("REAL")),
        "FLOAT4" => Some(Mapping::new("REAL")),
        _ => None,
    };
    if special.is_some() {
        return special;
    }
    let scalar = family(declared, source)?;
    Some(match scalar {
        Integer | Serial => Mapping::new("BIGINT"),
        Real if mysql
            && base == "FLOAT"
            && input.length().is_none_or(|precision| precision <= 24) =>
        {
            Mapping::new("REAL")
        }
        Real => Mapping::new("FLOAT(53)"),
        Numeric if input.arguments.is_some() || mysql => {
            let (precision, scale) = input.decimal().or_else(|| {
                mysql
                    .then_some((10, 0))
                    .filter(|_| input.arguments.is_none())
            })?;
            if !(1..=38).contains(&precision) || scale > precision {
                return None;
            }
            Mapping::new(format!("DECIMAL({precision},{scale})"))
        }
        Numeric => Mapping::new("DECIMAL(38,10)")
            .warn("원본 수치의 자릿수를 정수부 28자리와 소수부 10자리로 제한합니다."),
        Text => text(input, key),
        TextRepresentation | Json => text(input, key)
            .warn("텍스트로 저장하며 원본 자료형의 값 검증과 전용 연산을 제외합니다."),
        Binary => binary(input, key),
        Boolean => {
            let mapping = Mapping::new("BIT");
            if mysql {
                mapping.warn("원본 BOOLEAN 별칭의 정수 값이 0 또는 1인지 확인하세요.")
            } else {
                mapping
            }
        }
        Date => Mapping::new("DATE").warn(TEMPORAL_RANGE),
        Time | TimeZone => {
            let precision = temporal_precision(input, if mysql { 0 } else { 6 }, 7)?;
            let mapping = Mapping::new(format!("TIME({precision})")).warn(TEMPORAL_RANGE);
            if matches!(scalar, TimeZone) {
                mapping.warn("대상 TIME에서 시간대 오프셋을 제외합니다.")
            } else {
                mapping
            }
        }
        Timestamp | TimestampZone => {
            let precision = temporal_precision(input, if mysql { 0 } else { 6 }, 7)?;
            if matches!(scalar, TimestampZone) || mysql && base == "TIMESTAMP" {
                Mapping::new(format!("DATETIMEOFFSET({precision})"))
                    .warn("기존 시간대 변환 동작과 입력값의 오프셋을 확인하세요.")
            } else {
                Mapping::new(format!("DATETIME2({precision})")).warn(TEMPORAL_RANGE)
            }
        }
        Uuid => Mapping::new("UNIQUEIDENTIFIER").warn("UUID의 정렬 순서가 달라질 수 있습니다."),
    })
}

fn text(input: &Declaration<'_>, key: bool) -> Mapping {
    let fixed = matches!(input.base.as_str(), "CHAR" | "CHARACTER" | "NCHAR");
    let base = if fixed { "NCHAR" } else { "NVARCHAR" };
    let limit = if key { 450 } else { 4_000 };
    match input.length().or_else(|| fixed.then_some(1)) {
        Some(length) if (1..=limit).contains(&length) => {
            Mapping::new(format!("{base}({length})")).warn(TEXT_LENGTH)
        }
        _ if key => Mapping::new("NVARCHAR(450)")
            .warn("문자열 키를 UTF-16 코드 단위 450개로 제한합니다. 원본 값의 길이를 확인하세요."),
        _ => Mapping::new("NVARCHAR(MAX)").warn(TEXT_LENGTH),
    }
}

fn binary(input: &Declaration<'_>, key: bool) -> Mapping {
    let fixed = input.base == "BINARY";
    let base = if fixed { "BINARY" } else { "VARBINARY" };
    let limit = if key { 900 } else { 8_000 };
    match input.length().or_else(|| fixed.then_some(1)) {
        Some(length) if (1..=limit).contains(&length) => Mapping::new(format!("{base}({length})")),
        _ if key => Mapping::new("VARBINARY(450)")
            .warn("바이너리 키를 450바이트로 제한합니다. 원본 값의 길이를 확인하세요."),
        _ => Mapping::new("VARBINARY(MAX)").warn(BINARY_LENGTH),
    }
}

fn temporal_precision(input: &Declaration<'_>, default: u32, max: u32) -> Option<u32> {
    let precision = if input.arguments.is_none() {
        default
    } else {
        input.length()?
    };
    (precision <= max).then_some(precision)
}

fn from_sql_server(
    input: &Declaration<'_>,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
    identity: bool,
) -> Option<Mapping> {
    let sqlite = target == ModelEngine::Sqlite;
    let mysql = target.mysql_family();
    let base = input.base.as_str();
    Some(match base {
        "TINYINT" | "SMALLINT" | "INT" | "INTEGER" | "BIGINT" => {
            let kind = if sqlite {
                if single_primary && !identity {
                    "BIGINT"
                } else {
                    "INTEGER"
                }
            } else {
                match base {
                    "TINYINT" if mysql => "TINYINT UNSIGNED",
                    "TINYINT" | "SMALLINT" => "SMALLINT",
                    "INT" | "INTEGER" => "INTEGER",
                    _ => "BIGINT",
                }
            };
            let mapping = Mapping::new(kind);
            if base == "TINYINT" && !mysql {
                mapping.warn("원본 TINYINT의 0~255 값 제한을 제외합니다.")
            } else {
                mapping
            }
        }
        "BIT" => {
            if sqlite || mysql {
                Mapping::new(if sqlite && single_primary {
                    "BIGINT"
                } else if sqlite {
                    "INTEGER"
                } else {
                    "BOOLEAN"
                })
                .warn("불리언을 정수로 저장합니다. 0과 1의 값 제한을 확인하세요.")
            } else {
                Mapping::new("BOOLEAN")
            }
        }
        "NUMERIC" | "DECIMAL" | "DEC" | "MONEY" | "SMALLMONEY" => {
            let (precision, scale) = match base {
                "MONEY" => (19, 4),
                "SMALLMONEY" => (10, 4),
                _ if input.arguments.is_none() => (18, 0),
                _ => input.decimal()?,
            };
            if sqlite {
                Mapping::new("NUMERIC")
                    .warn("SQLite의 고정밀 수치 저장과 반올림은 원본과 다를 수 있습니다.")
            } else {
                if target == ModelEngine::Mysql && scale > 30 {
                    return None;
                }
                let kind = if mysql { "DECIMAL" } else { "NUMERIC" };
                let mapping = Mapping::new(format!("{kind}({precision},{scale})"));
                if matches!(base, "MONEY" | "SMALLMONEY") {
                    mapping.warn("통화형의 값 범위와 반올림이 달라질 수 있습니다.")
                } else {
                    mapping
                }
            }
        }
        "FLOAT" | "REAL" => {
            let single = base == "REAL" || input.length().is_some_and(|precision| precision <= 24);
            Mapping::new(if sqlite || single && !mysql {
                "REAL"
            } else if single {
                "FLOAT"
            } else if mysql {
                "DOUBLE"
            } else {
                "DOUBLE PRECISION"
            })
        }
        "CHAR" | "NCHAR" | "VARCHAR" | "NVARCHAR" | "SYSNAME" | "TEXT" | "NTEXT" => {
            let fixed = matches!(base, "CHAR" | "NCHAR");
            let length = if base == "SYSNAME" {
                Some(128)
            } else {
                input.length().or_else(|| {
                    (input.arguments.is_none()
                        && matches!(base, "CHAR" | "NCHAR" | "VARCHAR" | "NVARCHAR"))
                    .then_some(1)
                })
            };
            let kind = if sqlite {
                "TEXT".into()
            } else if let Some(length) = length {
                if fixed && (!mysql || length <= 255) {
                    format!("CHAR({length})")
                } else {
                    format!("VARCHAR({length})")
                }
            } else if mysql && key {
                "VARCHAR(191)".into()
            } else if mysql {
                "LONGTEXT".into()
            } else {
                "TEXT".into()
            };
            Mapping::new(kind).warn("대상 문자열의 길이 단위와 비교·정렬 규칙이 달라집니다.")
        }
        "BINARY" | "VARBINARY" | "IMAGE" => {
            let kind = if sqlite {
                "BLOB".into()
            } else if mysql {
                if let Some(length) = input
                    .length()
                    .or_else(|| (input.arguments.is_none() && base != "IMAGE").then_some(1))
                {
                    format!("{base}({length})")
                } else if key {
                    "VARBINARY(191)".into()
                } else {
                    "LONGBLOB".into()
                }
            } else {
                "BYTEA".into()
            };
            Mapping::new(kind).warn(BINARY_LENGTH)
        }
        "ROWVERSION" | "TIMESTAMP" => Mapping::new(if sqlite {
            "BLOB"
        } else if mysql {
            "BINARY(8)"
        } else {
            "BYTEA"
        })
        .warn("행 버전을 바이너리로 저장하며 갱신 시 자동으로 발급되는 값의 동작을 제외합니다."),
        "DATE" => Mapping::new(if sqlite { "TEXT" } else { "DATE" }).warn(TEMPORAL_RANGE),
        "TIME" | "DATETIME" | "SMALLDATETIME" | "DATETIME2" | "DATETIMEOFFSET" => {
            let default = match base {
                "DATETIME" => 3,
                "SMALLDATETIME" => 0,
                _ => 7,
            };
            let precision = temporal_precision(input, default, 7)?.min(6);
            let kind = match base {
                "TIME" => "TIME",
                _ if mysql => "DATETIME",
                "DATETIMEOFFSET" => "TIMESTAMPTZ",
                _ => "TIMESTAMP",
            };
            let mapping = Mapping::new(if sqlite {
                "TEXT".into()
            } else {
                format!("{kind}({precision})")
            })
            .warn(TEMPORAL_RANGE);
            if base == "DATETIMEOFFSET" && !sqlite {
                mapping.warn("대상에서 원본 시간대 오프셋을 직접 보존하지 않습니다.")
            } else {
                mapping
            }
        }
        "UNIQUEIDENTIFIER" => {
            if sqlite || target == ModelEngine::Mysql {
                Mapping::new(if sqlite { "TEXT" } else { "CHAR(36)" })
                    .warn("UUID를 텍스트로 저장합니다. 원본의 값 검증과 정렬 규칙을 확인하세요.")
            } else {
                Mapping::new("UUID")
            }
        }
        "XML" if input.arguments.is_none() => Mapping::new(if sqlite {
            "TEXT"
        } else if mysql {
            "LONGTEXT"
        } else {
            "XML"
        })
        .warn("대상의 XML 구문 검증과 연산이 달라집니다."),
        "JSON" => Mapping::new(if sqlite {
            "TEXT"
        } else if mysql {
            "JSON"
        } else {
            "JSONB"
        })
        .warn("대상의 JSON 값 검증과 전용 연산이 달라집니다."),
        _ => return None,
    })
}

pub(super) fn fits_text(value: &str, target: &Declaration<'_>) -> bool {
    matches!(target.base.as_str(), "NCHAR" | "NVARCHAR")
        && (target
            .arguments
            .is_some_and(|arg| arg.trim().eq_ignore_ascii_case("MAX"))
            || target
                .length()
                .is_some_and(|length| value.encode_utf16().count() <= length as usize))
}

pub(super) fn integer_default(value: &str, target: &str) -> bool {
    match target {
        "BIT" => matches!(value, "0" | "1"),
        "TINYINT" => value.parse::<u8>().is_ok(),
        "SMALLINT" => value.parse::<i16>().is_ok(),
        "INT" | "INTEGER" => value.parse::<i32>().is_ok(),
        "BIGINT" => value.parse::<i64>().is_ok(),
        _ => false,
    }
}

pub(super) fn indexable(value: &str) -> bool {
    let target = Declaration::parse(value);
    !matches!(
        target.base.as_str(),
        "XML" | "TEXT" | "NTEXT" | "IMAGE" | "JSON"
    ) && !target
        .arguments
        .is_some_and(|arg| arg.trim().eq_ignore_ascii_case("MAX"))
}

pub(super) fn identity_type(value: &str) -> bool {
    let target = Declaration::parse(value);
    matches!(
        target.base.as_str(),
        "TINYINT" | "SMALLINT" | "INT" | "INTEGER" | "BIGINT"
    ) || matches!(target.base.as_str(), "DECIMAL" | "NUMERIC")
        && (target.arguments.is_none() || target.decimal().is_some_and(|(_, scale)| scale == 0))
}

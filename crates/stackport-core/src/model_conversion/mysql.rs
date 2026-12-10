use super::{family, mapped_type, Family};
use crate::ModelEngine;
use sqlparser::ast::Expr;

pub(super) const TYPES: &[&str] = &[
    "BIGINT",
    "BIGINT UNSIGNED",
    "INT",
    "SMALLINT",
    "TINYINT",
    "DOUBLE",
    "DECIMAL(65,30)",
    "BOOLEAN",
    "CHAR(36)",
    "VARCHAR(64)",
    "VARCHAR(191)",
    "VARCHAR(255)",
    "LONGTEXT",
    "BINARY(16)",
    "VARBINARY(191)",
    "LONGBLOB",
    "DATE",
    "TIME(6)",
    "DATETIME(6)",
    "TIMESTAMP(6)",
    "JSON",
];

pub(super) const MARIADB_TYPES: &[&str] = &["UUID", "DECIMAL(65,38)"];

const UNSIGNED_RANGE: &str =
    "부호 없는 값 범위가 바뀝니다. 원본의 음수 제한을 대상에서 검토하세요.";
const INTEGER_TEXT: &str =
    "부호 없는 64비트 정수는 정밀도를 보존하기 위해 SQLite에서 텍스트로 저장합니다.";
const DECIMAL_LIMIT: &str = "대상 DECIMAL의 정수부와 소수부 자릿수에 맞는 값인지 확인하세요.";
const JSON_DIFFERENCE: &str = "JSON의 저장 방식과 전용 연산이 대상 엔진에서 달라집니다.";
const UUID_TEXT: &str = "UUID를 문자열로 저장합니다. UUID 형식 검증은 별도로 확인하세요.";
const PORTABLE_TEXT: &str =
    "텍스트 저장으로 바뀌며 원본 자료형의 값 검증과 전용 연산이 사라집니다.";
const SERIAL_LOSS: &str =
    "시퀀스 또는 자동 증가 속성을 제외합니다. 대상에서 키를 생성하는 방식을 확인하세요.";
const TEMPORAL_RANGE: &str = "대상에서 시간의 허용 범위와 정밀도가 달라질 수 있습니다.";

pub(super) struct Mapping {
    pub data_type: String,
    pub warnings: Vec<&'static str>,
}

impl Mapping {
    fn new(data_type: impl Into<String>) -> Self {
        Self {
            data_type: data_type.into(),
            warnings: Vec::new(),
        }
    }

    fn warn(mut self, warning: &'static str) -> Self {
        self.warnings.push(warning);
        self
    }
}

pub(super) struct Declaration<'a> {
    pub base: String,
    pub arguments: Option<&'a str>,
    suffix: String,
}

impl<'a> Declaration<'a> {
    pub fn parse(value: &'a str) -> Self {
        let value = value.trim();
        let (base, arguments, suffix) = match value.split_once('(').and_then(|(base, rest)| {
            rest.rsplit_once(')')
                .map(|(arguments, suffix)| (base, Some(arguments), suffix))
        }) {
            Some(parts) => parts,
            None => (value, None, ""),
        };
        let base = canonical(base);
        let suffix = canonical(suffix);
        let index = [base.find(" UNSIGNED"), base.find(" ZEROFILL")]
            .into_iter()
            .flatten()
            .min()
            .unwrap_or(base.len());
        let (base, attributes) = base.split_at(index);
        Self {
            base: base.to_owned(),
            arguments,
            suffix: [attributes, &suffix].join(" ").trim().to_owned(),
        }
    }

    pub fn unsigned(&self) -> bool {
        self.suffix
            .split_whitespace()
            .any(|word| matches!(word, "UNSIGNED" | "ZEROFILL"))
    }

    pub fn length(&self) -> Option<u32> {
        self.arguments?.trim().parse().ok()
    }

    pub fn decimal(&self) -> Option<(u32, u32)> {
        let args = self.arguments?;
        let (precision, scale) = args.split_once(',').unwrap_or((args, "0"));
        Some((precision.trim().parse().ok()?, scale.trim().parse().ok()?))
    }

    pub fn integer(&self) -> Option<u8> {
        Some(match self.base.as_str() {
            "BOOL" | "BOOLEAN" | "TINYINT" => 8,
            "SMALLINT" => 16,
            "MEDIUMINT" => 24,
            "INT" | "INTEGER" => 32,
            "BIGINT" | "SERIAL" => 64,
            _ => return None,
        })
    }
}

fn canonical(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase()
}

pub(super) fn convert(
    value: &str,
    source: Option<ModelEngine>,
    target: ModelEngine,
    key: bool,
    single_primary: bool,
) -> Option<Mapping> {
    let input = Declaration::parse(value);
    if source.is_some_and(ModelEngine::mysql_family) {
        from_mysql(value, &input, source?, target, single_primary)
    } else {
        to_mysql(&input, family(value, source)?, source, target, key)
    }
}

fn from_mysql(
    value: &str,
    input: &Declaration<'_>,
    source: ModelEngine,
    target: ModelEngine,
    single_primary: bool,
) -> Option<Mapping> {
    let Mapping {
        data_type,
        mut warnings,
    } = if target.mysql_family() {
        between_mysql(value, input, source, target)?
    } else {
        from_mysql_to_portable(value, input, source, target, single_primary)?
    };
    if !target.mysql_family()
        && input
            .suffix
            .split_whitespace()
            .any(|word| word == "ZEROFILL")
    {
        warnings.push("원본 ZEROFILL 표시 형식을 제외합니다.");
    }
    Some(Mapping {
        data_type,
        warnings,
    })
}

fn between_mysql(
    value: &str,
    input: &Declaration<'_>,
    source: ModelEngine,
    target: ModelEngine,
) -> Option<Mapping> {
    let base = input.base.as_str();
    if input
        .suffix
        .split_whitespace()
        .any(|option| !matches!(option, "UNSIGNED" | "ZEROFILL"))
    {
        return None;
    }
    match base {
        "JSON" => return Some(Mapping::new("JSON").warn(JSON_DIFFERENCE)),
        "SERIAL" => return Some(Mapping::new("BIGINT UNSIGNED").warn(SERIAL_LOSS)),
        "UUID" if target == ModelEngine::Mysql => {
            return Some(Mapping::new("CHAR(36)").warn(UUID_TEXT))
        }
        "UUID" => return Some(Mapping::new("UUID")),
        "INET4" | "INET6" if source == ModelEngine::MariaDb => {
            return Some(
                Mapping::new(if base == "INET4" {
                    "VARCHAR(15)"
                } else {
                    "VARCHAR(39)"
                })
                .warn(PORTABLE_TEXT),
            );
        }
        "DECIMAL" | "NUMERIC" | "DEC" => {
            if input.arguments.is_some()
                && !input
                    .decimal()
                    .is_some_and(|(p, s)| (1..=65).contains(&p) && s <= p && s <= max_scale(target))
            {
                return None;
            }
        }
        "ENUM" | "SET" | "BIT" | "CHAR" | "CHARACTER" | "VARCHAR" | "NCHAR" | "NVARCHAR"
        | "TINYTEXT" | "TEXT" | "MEDIUMTEXT" | "LONGTEXT" | "TINYBLOB" | "BLOB" | "MEDIUMBLOB"
        | "LONGBLOB" | "BINARY" | "VARBINARY" | "DATE" | "TIME" | "TIMESTAMP" | "DATETIME"
        | "YEAR" | "REAL" | "FLOAT" | "DOUBLE" | "DOUBLE PRECISION" | "GEOMETRY" | "POINT"
        | "LINESTRING" | "POLYGON" | "MULTIPOINT" | "MULTILINESTRING" | "MULTIPOLYGON"
        | "GEOMETRYCOLLECTION" => {}
        _ if input.integer().is_some() => {}
        _ => return None,
    }
    Some(Mapping::new(value.trim()))
}

fn from_mysql_to_portable(
    value: &str,
    input: &Declaration<'_>,
    source: ModelEngine,
    target: ModelEngine,
    single_primary: bool,
) -> Option<Mapping> {
    use Family::*;
    let sqlite = target == ModelEngine::Sqlite;
    let base = input.base.as_str();
    if input.integer() == Some(64) && (input.unsigned() || base == "SERIAL") {
        let mut mapping = if sqlite {
            Mapping::new("TEXT").warn(INTEGER_TEXT)
        } else {
            Mapping::new("NUMERIC(20,0)").warn(UNSIGNED_RANGE)
        };
        if base == "SERIAL" {
            mapping = mapping.warn(SERIAL_LOSS);
        }
        return Some(mapping);
    }
    if !sqlite && !matches!(base, "BOOL" | "BOOLEAN") {
        if let Some(width) = input.integer() {
            let signed_bits = width + u8::from(input.unsigned());
            let target = if signed_bits <= 16 {
                "SMALLINT"
            } else if signed_bits <= 32 {
                "INTEGER"
            } else {
                "BIGINT"
            };
            let mapping = Mapping::new(target);
            return Some(if input.unsigned() {
                mapping.warn(UNSIGNED_RANGE)
            } else {
                mapping
            });
        }
    }
    let mapped = match base {
        "ENUM" | "SET" => {
            Mapping::new("TEXT").warn("대상에서 열거 값과 순서 또는 집합 제약을 제외합니다.")
        }
        "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" => {
            Mapping::new("TEXT").warn("대상에서 원본 텍스트 크기 한도가 달라집니다.")
        }
        "TINYBLOB" | "MEDIUMBLOB" | "LONGBLOB" => {
            Mapping::new(if sqlite { "BLOB" } else { "BYTEA" })
                .warn("대상에서 원본 바이너리 크기 한도가 달라집니다.")
        }
        "BIT" if !sqlite => Mapping::new(format!("BIT({})", input.length().unwrap_or(1))),
        "BIT" => Mapping::new("BLOB").warn("비트 길이와 비트 연산을 별도로 검토하세요."),
        "YEAR" => Mapping::new("BIGINT").warn("연도 고유의 값 범위와 입력 규칙을 제외합니다."),
        "TIME" => {
            Mapping::new("TEXT").warn("경과 시간을 포함하는 원본 TIME을 텍스트로 저장합니다.")
        }
        "DATETIME" if !sqlite => Mapping::new(temporal("TIMESTAMP", input.length())),
        "TIMESTAMP" if !sqlite => {
            Mapping::new(temporal("TIMESTAMPTZ", input.length())).warn(TEMPORAL_RANGE)
        }
        "INET4" | "INET6" if source == ModelEngine::MariaDb && !sqlite => {
            Mapping::new("INET").warn("대상의 네트워크 주소 범위가 달라집니다.")
        }
        "INET4" | "INET6" if source == ModelEngine::MariaDb => {
            Mapping::new("TEXT").warn(PORTABLE_TEXT)
        }
        "UUID" if sqlite => Mapping::new("TEXT").warn(PORTABLE_TEXT),
        "JSON" => Mapping::new(if sqlite { "TEXT" } else { "JSONB" }).warn(JSON_DIFFERENCE),
        "CHAR" | "VARCHAR" if !sqlite && input.length().is_some() => {
            Mapping::new(format!("{base}({})", input.length()?))
        }
        "DECIMAL" | "NUMERIC" | "DEC" => {
            if sqlite {
                Mapping::new("NUMERIC")
                    .warn("고정밀 수치의 정밀도와 반올림 동작이 SQLite에서 달라질 수 있습니다.")
            } else if let Some((p, s)) = input
                .decimal()
                .or_else(|| input.arguments.is_none().then_some((10, 0)))
            {
                Mapping::new(format!("NUMERIC({p},{s})"))
            } else {
                return None;
            }
        }
        _ => {
            let scalar = if input.integer().is_some() && !matches!(base, "BOOL" | "BOOLEAN") {
                Integer
            } else {
                family(value, Some(source)).or_else(|| family(base, Some(source)))?
            };
            let mapping = Mapping::new(mapped_type(scalar, target, single_primary)?);
            if sqlite && matches!(scalar, Date | Timestamp | Uuid) {
                mapping.warn(PORTABLE_TEXT)
            } else {
                mapping
            }
        }
    };
    Some(if input.unsigned() {
        mapped.warn(UNSIGNED_RANGE)
    } else {
        mapped
    })
}

fn max_scale(target: ModelEngine) -> u32 {
    if target == ModelEngine::MariaDb {
        38
    } else {
        30
    }
}

fn temporal(base: &str, precision: Option<u32>) -> String {
    format!("{base}({})", precision.unwrap_or(0))
}

fn to_mysql(
    input: &Declaration<'_>,
    scalar: Family,
    source: Option<ModelEngine>,
    target: ModelEngine,
    key: bool,
) -> Option<Mapping> {
    use Family::*;
    Some(match scalar {
        Integer => Mapping::new("BIGINT"),
        Serial => Mapping::new("BIGINT").warn(SERIAL_LOSS),
        Real => Mapping::new("DOUBLE"),
        Numeric if input.arguments.is_some() => {
            let (p, s) = input.decimal()?;
            if p == 0 || p > 65 || s > p || s > max_scale(target) {
                return None;
            }
            Mapping::new(format!("DECIMAL({p},{s})"))
        }
        Numeric => Mapping::new(format!("DECIMAL(65,{})", max_scale(target))).warn(DECIMAL_LIMIT),
        Text | TextRepresentation => {
            let fixed = matches!(input.base.as_str(), "CHAR" | "CHARACTER" | "NCHAR");
            let base = if fixed { "CHAR" } else { "VARCHAR" };
            let length = input.length().or_else(|| fixed.then_some(1));
            match length {
                Some(length) if (1..=if fixed { 255 } else { 16_383 }).contains(&length) => {
                    Mapping::new(format!("{base}({length})"))
                }
                _ if key => Mapping::new("VARCHAR(191)")
                    .warn("문자열 키를 최대 191자로 제한합니다. 원본 값의 길이를 확인하세요."),
                _ if length.is_some() => {
                    Mapping::new("LONGTEXT").warn("원본 문자열 길이 제약을 제외합니다.")
                }
                _ if matches!(scalar, TextRepresentation) => {
                    Mapping::new("LONGTEXT").warn(PORTABLE_TEXT)
                }
                _ => Mapping::new("LONGTEXT"),
            }
        }
        Binary if key => {
            Mapping::new("VARBINARY(191)").warn("바이너리 키를 최대 191바이트로 제한합니다.")
        }
        Binary => Mapping::new("LONGBLOB"),
        Boolean => Mapping::new("BOOLEAN")
            .warn("대상 BOOLEAN은 정수 별칭입니다. 0과 1의 값 제한을 검토하세요."),
        Date => Mapping::new("DATE"),
        Time | TimeZone => {
            let precision = input.length().unwrap_or(6);
            if precision > 6 {
                return None;
            }
            let mapping = Mapping::new(temporal("TIME", Some(precision)));
            if matches!(scalar, TimeZone) {
                mapping.warn("대상 TIME에서 시간대 정보를 제외합니다.")
            } else {
                mapping
            }
        }
        Timestamp | TimestampZone => {
            let precision = input.length().unwrap_or(6);
            if precision > 6 {
                return None;
            }
            let mapping = Mapping::new(temporal("DATETIME", Some(precision)));
            if matches!(scalar, TimestampZone) {
                mapping.warn("대상 DATETIME에서 시간대 변환 동작을 제외합니다.")
            } else if source == Some(ModelEngine::Postgres) {
                mapping.warn(TEMPORAL_RANGE)
            } else {
                mapping
            }
        }
        Uuid if target == ModelEngine::MariaDb => {
            Mapping::new("UUID").warn("네이티브 UUID는 MariaDB 10.7 이상에서 지원합니다.")
        }
        Uuid => Mapping::new("CHAR(36)").warn(UUID_TEXT),
        Json => Mapping::new("JSON").warn(JSON_DIFFERENCE),
    })
}

pub(super) fn integer_default(value: &str, target: &Declaration<'_>) -> bool {
    if matches!(target.base.as_str(), "BOOL" | "BOOLEAN") {
        return false;
    }
    let Some(width) = target.integer() else {
        return false;
    };
    let Ok(value) = value.parse::<i128>() else {
        return false;
    };
    if target.unsigned() || target.base == "SERIAL" {
        (0..(1_i128 << width)).contains(&value)
    } else {
        let half = 1_i128 << (width - 1);
        (-half..half).contains(&value)
    }
}

pub(super) fn temporal_default(
    expression: &Expr,
    engine: ModelEngine,
    target: &Declaration<'_>,
) -> Option<String> {
    if !(engine.mysql_family() && matches!(target.base.as_str(), "DATETIME" | "TIMESTAMP")
        || engine == ModelEngine::Postgres
            && matches!(target.base.as_str(), "TIMESTAMP" | "TIMESTAMPTZ"))
    {
        return None;
    }
    let text = expression.to_string().to_ascii_uppercase();
    let arguments = text.strip_prefix("CURRENT_TIMESTAMP")?;
    let valid = arguments.is_empty()
        || arguments
            .strip_prefix('(')
            .and_then(|args| args.strip_suffix(')'))
            .is_some_and(|args| args.is_empty() || args.parse::<u32>().is_ok_and(|n| n <= 6));
    valid.then(|| match target.length().unwrap_or(0) {
        0 => "CURRENT_TIMESTAMP".to_owned(),
        precision => format!("CURRENT_TIMESTAMP({precision})"),
    })
}

pub(super) fn can_index(value: &str) -> bool {
    !matches!(
        Declaration::parse(value).base.as_str(),
        "TINYTEXT"
            | "TEXT"
            | "MEDIUMTEXT"
            | "LONGTEXT"
            | "TINYBLOB"
            | "BLOB"
            | "MEDIUMBLOB"
            | "LONGBLOB"
            | "JSON"
            | "GEOMETRY"
            | "POINT"
            | "LINESTRING"
            | "POLYGON"
            | "MULTIPOINT"
            | "MULTILINESTRING"
            | "MULTIPOLYGON"
            | "GEOMETRYCOLLECTION"
    )
}

pub(super) fn key_type(value: &str) -> String {
    let input = Declaration::parse(value);
    if let Some(width) = input.integer() {
        return format!(
            "integer/{width}/{}",
            input.unsigned() || input.base == "SERIAL"
        );
    }
    match input.base.as_str() {
        "DECIMAL" | "NUMERIC" | "DEC" => format!(
            "decimal/{:?}/{}",
            input.decimal().unwrap_or((10, 0)),
            input.unsigned()
        ),
        "CHAR" | "VARCHAR" => "character".into(),
        "BINARY" | "VARBINARY" => "binary".into(),
        "ENUM" | "SET" => value.trim().into(),
        _ => canonical(value),
    }
}

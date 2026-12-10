use crate::{
    model_ddl_export::{engine_dialect, fragment},
    preview_schema_model_ddl,
    schema_model::{ModelCardinality, ModelEntity, ModelKind, ModelRelation},
    ModelDefinition, ModelEngine, Result,
};
use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::{Expr, UnaryOperator, Value},
    parser::Parser,
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const SQLITE_TYPES: &[&str] = &["INTEGER", "BIGINT", "REAL", "NUMERIC", "TEXT", "BLOB"];
const POSTGRES_TYPES: &[&str] = &[
    "BIGINT",
    "BIGSERIAL",
    "DOUBLE PRECISION",
    "NUMERIC",
    "TEXT",
    "BYTEA",
    "BOOLEAN",
    "DATE",
    "TIME",
    "TIME WITH TIME ZONE",
    "TIMESTAMP",
    "TIMESTAMPTZ",
    "UUID",
    "JSONB",
];

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelConversionOverride {
    entity: Uuid,
    column: Uuid,
    data_type: String,
}

#[derive(Serialize)]
pub struct ModelConversion {
    pub document: Option<ModelDefinition>,
    pub mappings: Vec<ColumnMapping>,
    pub issues: Vec<ConversionIssue>,
    pub target_types: &'static [&'static str],
}

#[derive(Serialize)]
pub struct ColumnMapping {
    pub entity: Uuid,
    pub column: Uuid,
    pub table: String,
    pub name: String,
    pub source: String,
    pub automatic: Option<String>,
}

#[derive(Serialize)]
pub struct ConversionIssue {
    pub object: String,
    pub message: String,
    pub blocked: bool,
}

fn issue(object: &str, message: &str, blocked: bool) -> ConversionIssue {
    ConversionIssue {
        object: object.into(),
        message: message.into(),
        blocked,
    }
}

fn label(entity: &ModelEntity) -> String {
    match &entity.schema {
        Some(schema) => format!("{schema}.{}", entity.name),
        None => entity.name.clone(),
    }
}

#[derive(Clone, Copy)]
enum Family {
    Integer,
    Serial,
    Real,
    Numeric,
    Text,
    Binary,
    Boolean,
    Date,
    Time,
    TimeZone,
    Timestamp,
    TimestampZone,
    Uuid,
    Json,
    TextRepresentation,
}

fn family(declared: &str, source: Option<ModelEngine>) -> Option<Family> {
    use Family::*;
    let declared = declared
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    let base = match declared.split_once('(') {
        Some((prefix, rest)) => {
            let (modifier, suffix) = rest.split_once(')')?;
            if modifier.is_empty()
                || modifier
                    .chars()
                    .any(|ch| !ch.is_ascii_digit() && !matches!(ch, ',' | ' ' | '-'))
            {
                return None;
            }
            format!("{} {}", prefix.trim_end(), suffix.trim())
                .trim_end()
                .into()
        }
        None => declared.clone(),
    };
    let base = base.strip_prefix("PG_CATALOG.").unwrap_or(&base);
    let known = match base {
        "SMALLINT" | "INT2" | "INTEGER" | "INT" | "INT4" | "BIGINT" | "INT8" => Integer,
        "SERIAL" | "SERIAL2" | "SERIAL4" | "SERIAL8" | "SMALLSERIAL" | "BIGSERIAL"
            if source != Some(ModelEngine::Sqlite) =>
        {
            Serial
        }
        "REAL" | "DOUBLE" | "DOUBLE PRECISION" | "FLOAT" | "FLOAT4" | "FLOAT8" => Real,
        "NUMERIC" | "DECIMAL" | "DEC" => Numeric,
        "TEXT" | "CHAR" | "CHARACTER" | "VARCHAR" | "CHARACTER VARYING" | "NCHAR" | "NVARCHAR"
        | "CLOB" => Text,
        "BLOB" | "BYTEA" | "BINARY" | "VARBINARY" => Binary,
        "BOOL" | "BOOLEAN" => Boolean,
        "DATE" => Date,
        "TIME" | "TIME WITHOUT TIME ZONE" => Time,
        "TIMETZ" | "TIME WITH TIME ZONE" => TimeZone,
        "DATETIME" | "TIMESTAMP" | "TIMESTAMP WITHOUT TIME ZONE" => Timestamp,
        "TIMESTAMPTZ" | "TIMESTAMP WITH TIME ZONE" => TimestampZone,
        "UUID" => Uuid,
        "JSON" | "JSONB" => Json,
        "INET" | "CIDR" | "MACADDR" | "MACADDR8" | "INTERVAL" | "XML"
            if source == Some(ModelEngine::Postgres) =>
        {
            TextRepresentation
        }
        "" | "ANY" => return None,
        _ if source == Some(ModelEngine::Sqlite) => {
            if declared.contains("INT") {
                Integer
            } else if ["CHAR", "CLOB", "TEXT"]
                .iter()
                .any(|text| declared.contains(text))
            {
                Text
            } else if declared.contains("BLOB") {
                Binary
            } else if ["REAL", "FLOA", "DOUB"]
                .iter()
                .any(|text| declared.contains(text))
            {
                Real
            } else {
                Numeric
            }
        }
        _ => return None,
    };
    Some(known)
}

fn mapped_type(family: Family, engine: ModelEngine, single_primary: bool) -> Option<&'static str> {
    use Family::*;
    Some(match engine {
        ModelEngine::Sqlite => match family {
            Integer | Boolean if single_primary => "BIGINT",
            Integer | Serial | Boolean => "INTEGER",
            Real => "REAL",
            Numeric => "NUMERIC",
            Binary => "BLOB",
            _ => "TEXT",
        },
        ModelEngine::Postgres => match family {
            Integer => "BIGINT",
            Serial => "BIGSERIAL",
            Real => "DOUBLE PRECISION",
            Numeric => "NUMERIC",
            Text | TextRepresentation => "TEXT",
            Binary => "BYTEA",
            Boolean => "BOOLEAN",
            Date => "DATE",
            Time => "TIME",
            TimeZone => "TIME WITH TIME ZONE",
            Timestamp => "TIMESTAMP",
            TimestampZone => "TIMESTAMPTZ",
            Uuid => "UUID",
            Json => "JSONB",
        },
        ModelEngine::Mysql | ModelEngine::MariaDb => return None,
    })
}

fn logical_postgres_type(declared: &str) -> Option<String> {
    let (name, parameters) = declared.trim().strip_suffix(')')?.split_once('(')?;
    let name = name
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    let (precision, scale) = parameters
        .split_once(',')
        .map_or((parameters, None), |(first, second)| (first, Some(second)));
    let precision = precision.trim().parse::<u32>().ok()?;
    match name.as_str() {
        "CHAR" | "CHARACTER" | "VARCHAR" | "CHARACTER VARYING"
            if scale.is_none() && (1..=10_485_760).contains(&precision) =>
        {
            let kind = if matches!(name.as_str(), "CHAR" | "CHARACTER") {
                "CHAR"
            } else {
                "VARCHAR"
            };
            Some(format!("{kind}({precision})"))
        }
        "NUMERIC" | "DECIMAL" | "DEC" if (1..=1000).contains(&precision) => {
            let scale = scale.unwrap_or("0").trim().parse::<u32>().ok()?;
            (scale <= precision).then(|| format!("NUMERIC({precision},{scale})"))
        }
        _ => None,
    }
}

fn fits_text(value: &str, target: &str) -> bool {
    target == "TEXT"
        || ["VARCHAR(", "CHAR("].iter().any(|prefix| {
            target
                .strip_prefix(prefix)
                .and_then(|length| length.strip_suffix(')'))
                .and_then(|length| length.parse::<usize>().ok())
                .is_some_and(|length| value.chars().count() <= length)
        })
}

fn fits_exact_numeric(sql: &str, target: &str) -> bool {
    let Some((precision, scale)) = target
        .strip_prefix("NUMERIC(")
        .and_then(|limits| limits.strip_suffix(')'))
        .and_then(|limits| limits.split_once(','))
        .and_then(|(p, s)| Some((p.parse::<usize>().ok()?, s.parse::<usize>().ok()?)))
    else {
        return false;
    };
    let unsigned = sql.trim_start_matches(['-', '+']);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    whole
        .bytes()
        .chain(fraction.bytes())
        .all(|digit| digit.is_ascii_digit())
        && whole.trim_start_matches('0').len() <= precision.saturating_sub(scale)
        && fraction.trim_end_matches('0').len() <= scale
}

fn portable_default(sql: &str, source: ModelEngine, target: &str) -> Option<String> {
    let mut value = fragment(engine_dialect(source), sql, Parser::parse_expr)?;
    loop {
        value = match value {
            Expr::Nested(inner) => *inner,
            Expr::Cast {
                data_type,
                expr,
                format: None,
                ..
            } if target == "TEXT" && data_type.to_string().eq_ignore_ascii_case("TEXT") => *expr,
            _ => break,
        };
    }
    let (value, sign) = match value {
        Expr::Value(value) => (value.value, ""),
        Expr::UnaryOp {
            op: op @ (UnaryOperator::Minus | UnaryOperator::Plus),
            expr,
        } => {
            let sign = if op == UnaryOperator::Minus { "-" } else { "+" };
            match *expr {
                Expr::Value(value) if matches!(value.value, Value::Number(..)) => {
                    (value.value, sign)
                }
                _ => return None,
            }
        }
        _ => return None,
    };
    match value {
        Value::Null if target != "BIGSERIAL" => Some("NULL".into()),
        Value::SingleQuotedString(value) if !value.contains('\0') && fits_text(&value, target) => {
            Some(format!("'{}'", value.replace('\'', "''")))
        }
        Value::Boolean(value) if target == "BOOLEAN" => {
            Some(if value { "TRUE" } else { "FALSE" }.into())
        }
        Value::Boolean(value) if matches!(target, "INTEGER" | "BIGINT") => {
            Some(if value { "1" } else { "0" }.into())
        }
        Value::Number(value, false) => {
            let sql = format!("{sign}{value}");
            match target {
                "INTEGER" | "BIGINT" if sql.parse::<i64>().is_ok() => Some(sql),
                "REAL" | "DOUBLE PRECISION" | "NUMERIC"
                    if sql.parse::<f64>().is_ok_and(f64::is_finite) =>
                {
                    Some(sql)
                }
                "BOOLEAN" if sql == "0" || sql == "1" => {
                    Some(if sql == "1" { "TRUE" } else { "FALSE" }.into())
                }
                _ if fits_exact_numeric(&sql, target) => Some(sql),
                _ => None,
            }
        }
        _ => None,
    }
}

fn relation_problem(
    relation: &ModelRelation,
    source: &ModelEntity,
    target: &ModelEntity,
    engine: ModelEngine,
) -> Option<&'static str> {
    let target_key: HashSet<_> = target
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .map(|column| column.id)
        .collect();
    if relation.fields.is_empty() {
        return Some("외래 키 열 대응이 없는 관계를 제외합니다.");
    }
    if target_key.len() != relation.fields.len()
        || relation
            .fields
            .iter()
            .any(|pair| !target_key.contains(&pair.target))
    {
        return Some("대상의 전체 기본 키를 참조하지 않는 관계를 제외합니다.");
    }
    let type_key = |value: &str| {
        let upper = value.to_ascii_uppercase();
        match upper.split('(').next().unwrap_or(&upper) {
            "BIGSERIAL" => "BIGINT".into(),
            "VARCHAR" | "CHARACTER VARYING" => "TEXT".into(),
            "NUMERIC" | "DECIMAL" | "DEC" => "NUMERIC".into(),
            _ => upper,
        }
    };
    let source_types: HashMap<_, _> = source
        .columns
        .iter()
        .map(|column| (column.id, type_key(&column.data_type)))
        .collect();
    let target_types: HashMap<_, _> = target
        .columns
        .iter()
        .map(|column| (column.id, type_key(&column.data_type)))
        .collect();
    if engine == ModelEngine::Postgres
        && relation
            .fields
            .iter()
            .any(|pair| source_types.get(&pair.source) != target_types.get(&pair.target))
    {
        return Some(
            "대상 자료형이 서로 다른 외래 키를 제외합니다. 대응하는 열에 같은 자료형을 지정하세요.",
        );
    }
    None
}

pub fn preview_schema_model_conversion(
    mut document: ModelDefinition,
    engine: ModelEngine,
    overrides: Vec<ModelConversionOverride>,
) -> Result<ModelConversion> {
    document.validate_for_save()?;
    if document.entities.is_empty() {
        return Err("모델에 변환할 엔터티를 추가하세요.".into());
    }
    let source = document.engine;
    let target_types = match engine {
        ModelEngine::Sqlite => SQLITE_TYPES,
        ModelEngine::Postgres => POSTGRES_TYPES,
        ModelEngine::Mysql | ModelEngine::MariaDb => return Err("변환 대상 엔진은 SQLite와 PostgreSQL에서 선택하세요.".into()),
    };
    let mut choices = HashMap::new();
    for entry in overrides {
        if !target_types.contains(&entry.data_type.as_str())
            || choices
                .insert((entry.entity, entry.column), entry.data_type)
                .is_some()
        {
            return Err("변환 대상 열과 자료형 선택을 확인하세요.".into());
        }
    }
    let mut issues = Vec::new();
    if source == Some(ModelEngine::Sqlite) && engine == ModelEngine::Postgres {
        issues.push(issue("SQLite → PostgreSQL", "열의 선언 자료형을 바탕으로 변환합니다. PostgreSQL에 데이터를 옮길 때는 실제 값의 자료형을 확인하세요.", false));
    }
    if engine == ModelEngine::Sqlite && source != Some(engine) {
        issues.push(issue("SQLite", "열의 저장 형식을 지정합니다. SQLite의 자료형 동작은 원본 엔진의 값 검증과 다를 수 있습니다.", false));
    }
    let mut mappings = Vec::new();
    let mut table_names = HashSet::new();
    for entity in &mut document.entities {
        let table = label(entity);
        match engine {
            ModelEngine::Sqlite if source != Some(engine) => {
                if let Some(schema) = entity.schema.take() {
                    if schema != "public" {
                        entity.name = format!("{schema}__{}", entity.name);
                    }
                    issues.push(issue(
                        &table,
                        &format!("SQLite main 스키마의 {} 테이블로 옮깁니다.", entity.name),
                        false,
                    ));
                }
                if entity.name.to_ascii_lowercase().starts_with("sqlite_") {
                    entity.name = format!("model__{}", entity.name);
                    issues.push(issue(
                        &table,
                        &format!(
                            "SQLite 예약 접두어가 있어 {} 이름을 사용합니다.",
                            entity.name
                        ),
                        false,
                    ));
                }
            }
            ModelEngine::Postgres if source == Some(ModelEngine::Sqlite) => {
                if entity
                    .schema
                    .take()
                    .is_some_and(|name| name.eq_ignore_ascii_case("temp"))
                {
                    issues.push(issue(
                        &table,
                        "임시 스키마를 대상의 public 스키마로 옮깁니다.",
                        false,
                    ));
                }
            }
            _ => {}
        }
        let table_key = match engine {
            ModelEngine::Sqlite => (
                entity
                    .schema
                    .as_deref()
                    .unwrap_or("main")
                    .to_ascii_lowercase(),
                entity.name.to_ascii_lowercase(),
            ),
            _ => (
                entity.schema.as_deref().unwrap_or("public").to_owned(),
                entity.name.clone(),
            ),
        };
        if !table_names.insert(table_key) {
            issues.push(issue(
                &table,
                "대상 스키마에서 테이블 이름이 중복됩니다. 원본 모델의 이름을 조정하세요.",
                true,
            ));
        }
        if entity.columns.is_empty() {
            issues.push(issue(&table, "테이블에 열을 추가하세요.", true));
        }
        let primary = entity
            .columns
            .iter()
            .filter(|column| column.primary_key)
            .count();
        let mut column_names = HashSet::new();
        for column in &mut entity.columns {
            let object = format!("{table}.{}", column.name);
            let original = column.data_type.clone();
            let single_primary = primary == 1 && column.primary_key;
            let family = family(&original, source);
            let automatic = (source == Some(engine) && !original.trim().is_empty())
                .then(|| original.clone())
                .or_else(|| {
                    if engine == ModelEngine::Postgres && source.is_none() {
                        logical_postgres_type(&original)
                    } else {
                        None
                    }
                })
                .or_else(|| {
                    family.and_then(|family| mapped_type(family, engine, single_primary)).map(str::to_owned)
                });
            let proposed = choices
                .remove(&(entity.id, column.id))
                .or_else(|| automatic.clone());
            if engine == ModelEngine::Sqlite
                && !column_names.insert(column.name.to_ascii_lowercase())
            {
                issues.push(issue(
                    &object,
                    "SQLite에서 대소문자를 무시하면 열 이름이 중복됩니다.",
                    true,
                ));
            }
            mappings.push(ColumnMapping {
                entity: entity.id,
                column: column.id,
                table: table.clone(),
                name: column.name.clone(),
                source: original.clone(),
                automatic: automatic.clone(),
            });
            let Some(proposed) = proposed else {
                issues.push(issue(
                    &object,
                    "자동으로 대응할 자료형이 없습니다. 대상 자료형을 지정하세요.",
                    true,
                ));
                continue;
            };
            if source != Some(engine) || proposed != original {
                if automatic.as_deref() != Some(proposed.as_str()) {
                    issues.push(issue(&object, "직접 지정한 자료형을 사용합니다. 원본 자료형의 값 제한과 연산을 검토하세요.", false));
                }
                if original.contains('(') && !proposed.contains('(') {
                    issues.push(issue(
                        &object,
                        "대상 자료형에서 선언된 길이·정밀도·스케일 옵션이 제거됩니다.",
                        false,
                    ));
                }
                if let Some(default) = column.default_sql.take() {
                    column.default_sql =
                        portable_default(&default, source.unwrap_or(engine), &proposed);
                    if column.default_sql.is_none() {
                        issues.push(issue(
                            &object,
                            "대상에서 같은 동작을 확인하기 어려운 기본값을 제외합니다.",
                            false,
                        ));
                    }
                }
                if engine == ModelEngine::Sqlite && matches!(family, Some(Family::Serial)) {
                    let message = if single_primary && proposed == "INTEGER" {
                        "시퀀스를 SQLite INTEGER 기본 키의 행 ID 자동 생성으로 바꿉니다."
                    } else {
                        "원본 시퀀스의 자동 증가가 대상 열에서 제외됩니다."
                    };
                    issues.push(issue(&object, message, false));
                }
                if engine == ModelEngine::Sqlite && source == Some(ModelEngine::Postgres) {
                    let change = match (family, proposed.as_str()) {
                        (Some(Family::Boolean), "INTEGER" | "BIGINT") => Some("불리언을 정수로 바꿉니다. 0과 1을 허용하는 값 검사를 별도로 검토하세요."),
                        (Some(Family::Numeric), "NUMERIC") => Some("고정밀 수치의 정밀도와 반올림 동작이 SQLite에서 달라질 수 있습니다."),
                        (Some(Family::Date | Family::Time | Family::TimeZone | Family::Timestamp | Family::TimestampZone
                            | Family::Uuid | Family::Json | Family::TextRepresentation), "TEXT") => {
                            Some("텍스트 저장으로 바뀌며 원본 자료형의 값 검증과 전용 연산이 사라집니다.")
                        }
                        _ => None,
                    };
                    if let Some(change) = change {
                        issues.push(issue(&object, change, false));
                    }
                    if single_primary
                        && proposed == "INTEGER"
                        && !matches!(family, Some(Family::Serial))
                    {
                        issues.push(issue(
                            &object,
                            "SQLite INTEGER 기본 키가 행 ID를 자동 생성할 수 있습니다.",
                            false,
                        ));
                    }
                }
                if engine == ModelEngine::Postgres
                    && source == Some(ModelEngine::Sqlite)
                    && single_primary
                    && original.eq_ignore_ascii_case("INTEGER")
                    && proposed != "BIGSERIAL"
                {
                    issues.push(issue(
                        &object,
                        "SQLite의 행 ID 자동 생성이 필요하면 대상 자료형을 BIGSERIAL로 지정하세요.",
                        false,
                    ));
                }
                if (column.primary_key && source != Some(engine) || proposed == "BIGSERIAL")
                    && !column.required
                {
                    column.required = true;
                    let message = if column.primary_key {
                        "대상의 기본 키를 NOT NULL로 변환합니다."
                    } else {
                        "대상의 자동 증가 열을 NOT NULL로 변환합니다."
                    };
                    issues.push(issue(&object, message, false));
                }
            }
            column.data_type = proposed;
        }
    }
    if !choices.is_empty() {
        return Err("지정한 대상 자료형에 해당하는 열이 없습니다.".into());
    }
    if !issues.iter().any(|item| item.blocked) {
        let tables: HashMap<_, _> = document
            .entities
            .iter()
            .map(|entity| (entity.id, entity))
            .collect();
        document.relationships.retain(|relation| {
            let source = tables[&relation.source];
            let target = tables[&relation.target];
            let object = format!("{} → {}", label(source), label(target));
            if let Some(problem) = relation_problem(relation, source, target, engine) {
                issues.push(issue(&object, problem, false));
                return false;
            }
            if let ModelCardinality::ManyToMany = relation.cardinality {
                issues.push(issue(
                    &object,
                    "다대다 관계를 구현할 연결 테이블과 키는 대상 모델에서 구성하세요.",
                    false,
                ));
            }
            true
        });
        document.engine = Some(engine);
        document.kind = ModelKind::Physical;
        document.format = 2;
        match preview_schema_model_ddl(&document, engine) {
            Ok(preview) => issues.extend(
                preview
                    .warnings()
                    .iter()
                    .map(|warning| issue("대상 DDL", warning, false)),
            ),
            Err(error) => issues.push(issue("대상 DDL", &error, true)),
        }
    }
    let document = (!issues.iter().any(|item| item.blocked)).then_some(document);
    Ok(ModelConversion {
        document,
        mappings,
        issues,
        target_types,
    })
}

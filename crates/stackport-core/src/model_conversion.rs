use crate::{
    model_ddl_export::{engine_dialect, fragment, quoted_for, same_key_columns},
    preview_schema_model_ddl,
    schema_model::{
        ModelCardinality, ModelEntity, ModelIdentity, ModelKind, ModelRelation,
        ModelTableConstraint,
    },
    ModelDefinition, ModelEngine, Result,
};
use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::{Expr, UnaryOperator, Value},
    parser::Parser,
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

mod mysql;
mod oracle;
mod snowflake;
mod sql_server;

struct Mapping {
    data_type: String,
    warnings: Vec<&'static str>,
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

const SQLITE_TYPES: &[&str] = &["INTEGER", "BIGINT", "REAL", "NUMERIC", "TEXT", "BLOB"];
const POSTGRES_TYPES: &[&str] = &[
    "SMALLINT",
    "INTEGER",
    "BIGINT",
    "BIGSERIAL",
    "DOUBLE PRECISION",
    "NUMERIC",
    "NUMERIC(20,0)",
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
    pub target_types: Vec<&'static str>,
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
        ModelEngine::Mysql
        | ModelEngine::MariaDb
        | ModelEngine::SqlServer
        | ModelEngine::Oracle
        | ModelEngine::Snowflake => return None,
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

fn fits_text(value: &str, target: &mysql::Declaration<'_>) -> bool {
    match target.base.as_str() {
        "TEXT" | "TINYTEXT" | "MEDIUMTEXT" | "LONGTEXT" => true,
        "VARCHAR" | "CHAR" | "CHARACTER" | "NCHAR" | "NVARCHAR" => target
            .length()
            .or_else(|| matches!(target.base.as_str(), "CHAR" | "NCHAR" | "CHARACTER").then_some(1))
            .is_some_and(|length| value.chars().count() <= length as usize),
        _ => false,
    }
}

fn fits_exact_numeric(sql: &str, target: &mysql::Declaration<'_>, mysql: bool) -> bool {
    if !matches!(
        target.base.as_str(),
        "NUMERIC" | "DECIMAL" | "DEC" | "NUMBER"
    ) || target.unsigned() && sql.starts_with('-')
    {
        return false;
    }
    let Some((precision, scale)) = target
        .decimal()
        .or_else(|| (mysql && target.arguments.is_none()).then_some((10, 0)))
    else {
        return false;
    };
    let unsigned = sql.trim_start_matches(['-', '+']);
    let (whole, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    whole
        .bytes()
        .chain(fraction.bytes())
        .all(|digit| digit.is_ascii_digit())
        && whole.trim_start_matches('0').len() <= precision.saturating_sub(scale) as usize
        && fraction.trim_end_matches('0').len() <= scale as usize
}

fn portable_default(
    sql: &str,
    source: ModelEngine,
    engine: ModelEngine,
    target: &str,
    required: bool,
) -> Option<String> {
    let target = target.to_ascii_uppercase();
    let target = target.as_str();
    let declared = mysql::Declaration::parse(target);
    let mysql = engine.mysql_family();
    let sql_server = engine == ModelEngine::SqlServer;
    let oracle = engine == ModelEngine::Oracle;
    let snowflake = engine == ModelEngine::Snowflake;
    let mut value = fragment(engine_dialect(source), sql, Parser::parse_expr)?;
    loop {
        value = match value {
            Expr::Nested(inner) => *inner,
            Expr::Cast {
                data_type,
                expr,
                format: None,
                ..
            } if {
                let source_type = data_type.to_string().to_ascii_uppercase();
                (target == "TEXT"
                    || mysql && fits_text("", &declared)
                    || snowflake && declared.base == "VARCHAR"
                    || oracle
                        && matches!(
                            declared.base.as_str(),
                            "VARCHAR2" | "CHAR" | "NCHAR" | "NVARCHAR2"
                        )
                    || sql_server && sql_server::fits_text("", &declared))
                    && source_type == "TEXT"
                    || mysql && target == "JSON" && matches!(source_type.as_str(), "JSON" | "JSONB")
            } =>
            {
                *expr
            }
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
        expression if source.mysql_family() || mysql => {
            return mysql::temporal_default(&expression, engine, &declared)
        }
        _ => return None,
    };
    let value = match value {
        Value::QuoteDelimitedStringLiteral(text)
        | Value::NationalQuoteDelimitedStringLiteral(text) => Value::SingleQuotedString(text.value),
        value => value,
    };
    match value {
        Value::Null if target != "BIGSERIAL" && !((mysql || sql_server || oracle || snowflake) && required) => {
            Some("NULL".into())
        }
        Value::SingleQuotedString(value) | Value::NationalStringLiteral(value)
            if !value.contains('\0')
                && (if sql_server {
                    sql_server::fits_text(&value, &declared)
                } else if oracle {
                    oracle::fits_text(&value, &declared)
                } else if snowflake && target == "VARCHAR" {
                    true
                } else {
                    fits_text(&value, &declared)
                } || mysql
                    && (matches!(declared.base.as_str(), "ENUM" | "SET")
                        || target == "JSON"
                            && serde_json::from_str::<serde::de::IgnoredAny>(&value).is_ok())) =>
        {
            if snowflake {
                return Some(crate::snowflake::string_literal(&value));
            }
            let value = value.replace('\'', "''");
            let value = if mysql {
                value.replace('\\', "\\\\")
            } else {
                value
            };
            let national = oracle && matches!(declared.base.as_str(), "NCHAR" | "NVARCHAR2");
            let prefix = if sql_server || national { "N" } else { "" };
            Some(format!("{prefix}'{value}'"))
        }
        Value::Boolean(value) if target == "BOOLEAN" => {
            Some(if value { "TRUE" } else { "FALSE" }.into())
        }
        Value::Boolean(value)
            if matches!(target, "INTEGER" | "BIGINT")
                || sql_server && target == "BIT"
                || oracle && declared.base == "NUMBER"
                || mysql && declared.integer().is_some() =>
        {
            Some(if value { "1" } else { "0" }.into())
        }
        Value::Number(value, false) => {
            let sql = format!("{sign}{value}");
            match target {
                "SMALLINT" if sql.parse::<i16>().is_ok() => Some(sql),
                "INTEGER" if engine == ModelEngine::Postgres && sql.parse::<i32>().is_ok() => {
                    Some(sql)
                }
                "INTEGER" | "BIGINT" if engine != ModelEngine::Postgres || target == "BIGINT" => {
                    sql.parse::<i64>().ok().map(|_| sql)
                }
                "REAL" | "DOUBLE" | "DOUBLE PRECISION" | "FLOAT" | "FLOAT(53)" | "NUMERIC"
                    if sql.parse::<f64>().is_ok_and(f64::is_finite) =>
                {
                    Some(sql)
                }
                "BINARY_DOUBLE" if oracle && sql.parse::<f64>().is_ok_and(f64::is_finite) => {
                    Some(sql)
                }
                "NUMBER"
                    if oracle
                        && !sql.contains(['e', 'E'])
                        && sql.bytes().filter(u8::is_ascii_digit).count() <= 38
                        && sql.parse::<f64>().is_ok_and(|value| {
                            value == 0.0 || (1e-130..1e126).contains(&value.abs())
                        }) =>
                {
                    Some(sql)
                }
                "BOOLEAN" if sql == "0" || sql == "1" => Some(if mysql {
                    sql
                } else if sql == "1" {
                    "TRUE".into()
                } else {
                    "FALSE".into()
                }),
                _ if sql_server && sql_server::integer_default(&sql, target) => Some(sql),
                _ if mysql && mysql::integer_default(&sql, &declared) => Some(sql),
                _ if fits_exact_numeric(&sql, &declared, mysql) => Some(sql),
                "TEXT" if source.mysql_family() => sql
                    .parse::<u64>()
                    .ok()
                    .map(|integer| format!("'{integer}'")),
                "TEXT" if matches!(source, ModelEngine::Oracle | ModelEngine::Snowflake) => {
                    Some(format!("'{sql}'"))
                }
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
    let primary: Vec<_> = target
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .map(|column| column.id)
        .collect();
    if relation.fields.is_empty() {
        return Some("외래 키 열 대응이 없는 관계를 제외합니다.");
    }
    let fields: Vec<_> = relation.fields.iter().map(|pair| pair.target).collect();
    let indexed_key = !matches!(engine, ModelEngine::Oracle | ModelEngine::Snowflake)
        && target.indexes.iter().any(|index| index.unique && index.where_sql.is_none()
            && same_key_columns(&index.columns.iter().map(|part| part.column).collect::<Vec<_>>(), &fields));
    if !same_key_columns(&primary, &fields)
        && !target.constraints.iter().any(|constraint| matches!(constraint, ModelTableConstraint::Unique { columns, .. } if same_key_columns(columns, &fields)))
        && !indexed_key
    {
        return Some("대상의 전체 기본 키 또는 UNIQUE 키를 참조하지 않는 관계를 제외합니다.");
    }
    let type_key = |value: &str| {
        if engine.mysql_family() {
            return mysql::key_type(value);
        }
        if engine == ModelEngine::SqlServer {
            return value
                .split_whitespace()
                .collect::<String>()
                .to_ascii_uppercase();
        }
        if matches!(engine, ModelEngine::Oracle | ModelEngine::Snowflake) {
            return value
                .split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .to_ascii_uppercase();
        }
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
    let indexable = match engine {
        ModelEngine::SqlServer => sql_server::indexable,
        ModelEngine::Oracle => oracle::indexable,
        _ => mysql::can_index,
    };
    if (engine.mysql_family() || matches!(engine, ModelEngine::SqlServer | ModelEngine::Oracle))
        && relation.fields.iter().any(|pair| {
            source
                .columns
                .iter()
                .find(|column| column.id == pair.source)
                .is_some_and(|column| !indexable(&column.data_type))
                || target
                    .columns
                    .iter()
                    .find(|column| column.id == pair.target)
                    .is_some_and(|column| !indexable(&column.data_type))
        })
    {
        return Some("대상에서 외래 키에 사용할 수 없는 자료형이 있어 관계를 제외합니다.");
    }
    if engine != ModelEngine::Sqlite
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

fn mysql_identity_keys(entity: &ModelEntity) -> HashSet<Uuid> {
    entity
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .min_by_key(|column| column.primary_key_position.unwrap_or(u32::MAX))
        .map(|column| column.id)
        .into_iter()
        .chain(
            entity
                .constraints
                .iter()
                .filter_map(|constraint| match constraint {
                    ModelTableConstraint::Unique { columns, .. } => columns.first().copied(),
                    _ => None,
                }),
        )
        .chain(
            entity
                .indexes
                .iter()
                .filter(|index| index.where_sql.is_none())
                .filter_map(|index| {
                    index
                        .columns
                        .first()
                        .filter(|column| !column.descending)
                        .map(|column| column.column)
                }),
        )
        .collect()
}

fn review_cross_engine_constraints(
    entity: &mut ModelEntity,
    table: &str,
    source: Option<ModelEngine>,
    engine: ModelEngine,
    issues: &mut Vec<ConversionIssue>,
) {
    let nullable: HashSet<_> = entity
        .columns
        .iter()
        .filter(|column| !column.required && !column.primary_key)
        .map(|column| column.id)
        .collect();
    let types: HashMap<_, _> = entity
        .columns
        .iter()
        .map(|column| (column.id, column.data_type.as_str()))
        .collect();
    let columns = &entity.columns;
    let null_check = |sql: &str| {
        let mut expression = fragment(
            engine_dialect(source.unwrap_or(engine)),
            sql,
            Parser::parse_expr,
        )?;
        while let Expr::Nested(inner) = expression {
            expression = *inner;
        }
        let (value, operator) = match expression {
            Expr::IsNull(value) => (value, "IS NULL"),
            Expr::IsNotNull(value) => (value, "IS NOT NULL"),
            _ => return None,
        };
        let Expr::Identifier(ident) = *value else {
            return None;
        };
        let name = match (source, ident.quote_style) {
            (Some(ModelEngine::Postgres), None) => ident.value.to_ascii_lowercase(),
            (Some(ModelEngine::Oracle | ModelEngine::Snowflake), None) => ident.value.to_ascii_uppercase(),
            _ => ident.value,
        };
        let column = columns.iter().find(|column| column.name == name)?;
        Some(format!("{} {operator}", quoted_for(&column.name, engine)))
    };
    entity.constraints.retain_mut(|constraint| {
        let object = constraint
            .name()
            .map_or_else(|| table.into(), |name| format!("{table}.{name}"));
        match constraint {
            ModelTableConstraint::Check { expression, .. } => {
                if let Some(sql) = null_check(expression) {
                    *expression = sql;
                    return true;
                }
                issues.push(issue(
                    &object,
                    "대상에서 같은 동작을 확인하기 어려운 CHECK 조건을 제외합니다.",
                    false,
                ));
                false
            }
            ModelTableConstraint::Unique { columns, .. } => {
                if columns.iter().any(|column| match engine {
                    ModelEngine::Mysql | ModelEngine::MariaDb => !mysql::can_index(types[column]),
                    ModelEngine::Oracle => !oracle::indexable(types[column]),
                    _ => false,
                }) {
                    issues.push(issue(
                        &object,
                        "대상에서 인덱싱할 수 없는 자료형이 있어 UNIQUE 제약을 제외합니다.",
                        false,
                    ));
                    return false;
                }
                if columns.iter().any(|column| nullable.contains(column)) {
                    issues.push(issue(
                        &object,
                        "UNIQUE 제약에서 NULL이 포함된 키의 중복 허용 방식이 달라집니다.",
                        false,
                    ));
                }
                true
            }
        }
    });
    entity.indexes.retain_mut(|index| {
        let object = format!("{table}.{}", index.name);
        if let Some(predicate) = &mut index.where_sql {
            if let Some(sql) = (!engine.mysql_family() && engine != ModelEngine::Oracle)
                .then(|| null_check(predicate))
                .flatten()
            {
                *predicate = sql;
            } else {
                issues.push(issue(
                    &object,
                    "대상에서 같은 필터 동작을 확인하기 어려워 인덱스를 제외합니다.",
                    false,
                ));
                return false;
            }
        }
        let invalid = index.columns.iter().any(|column| match engine {
            ModelEngine::SqlServer => !sql_server::indexable(types[&column.column]),
            ModelEngine::Oracle => !oracle::indexable(types[&column.column]),
            ModelEngine::Mysql | ModelEngine::MariaDb => !mysql::can_index(types[&column.column]),
            _ => false,
        });
        if invalid {
            issues.push(issue(
                &object,
                "대상에서 인덱싱할 수 없는 자료형이 있어 인덱스를 제외합니다.",
                false,
            ));
            return false;
        }
        if index.unique
            && index
                .columns
                .iter()
                .any(|column| nullable.contains(&column.column))
        {
            issues.push(issue(
                &object,
                "고유 인덱스에서 NULL이 포함된 키의 중복 허용 방식이 달라집니다.",
                false,
            ));
        }
        true
    });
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
    let mut target_types = match engine {
        ModelEngine::Sqlite => SQLITE_TYPES,
        ModelEngine::Postgres => POSTGRES_TYPES,
        ModelEngine::Mysql | ModelEngine::MariaDb => mysql::TYPES,
        ModelEngine::SqlServer => sql_server::TYPES,
        ModelEngine::Oracle => oracle::TYPES,
        ModelEngine::Snowflake => snowflake::TYPES,
    }
    .to_vec();
    if engine == ModelEngine::MariaDb {
        target_types.extend_from_slice(mysql::MARIADB_TYPES);
    }
    let sql_server_route =
        engine == ModelEngine::SqlServer || source == Some(ModelEngine::SqlServer);
    let oracle_route = engine == ModelEngine::Oracle || source == Some(ModelEngine::Oracle);
    let snowflake_route = engine == ModelEngine::Snowflake || source == Some(ModelEngine::Snowflake);
    let native_route = sql_server_route || oracle_route || snowflake_route;
    let mysql_route = engine.mysql_family() || source.is_some_and(ModelEngine::mysql_family);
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
    if source == Some(ModelEngine::Sqlite) && engine != ModelEngine::Sqlite {
        let label = format!("SQLite → {}", engine.label());
        issues.push(issue(&label, "열의 선언 자료형을 바탕으로 변환합니다. 데이터를 옮길 때는 실제 값의 자료형을 확인하세요.", false));
    }
    if engine == ModelEngine::Sqlite && source != Some(engine) {
        issues.push(issue("SQLite", "열의 저장 형식을 지정합니다. SQLite의 자료형 동작은 원본 엔진의 값 검증과 다를 수 있습니다.", false));
    }
    let mut mappings = Vec::new();
    let mut table_names = HashSet::new();
    let foreign_key_fields: HashSet<_> = document
        .relationships
        .iter()
        .flat_map(|relation| {
            relation.fields.iter().flat_map(move |pair| {
                [
                    (relation.source, pair.source),
                    (relation.target, pair.target),
                ]
            })
        })
        .collect();
    for entity in &mut document.entities {
        let table = label(entity);
        if snowflake_route && source != Some(engine) {
            snowflake::prepare_table(entity, &table, engine, &mut issues);
        }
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
            _ if source == Some(ModelEngine::Sqlite) && engine != ModelEngine::Sqlite => {
                if entity
                    .schema
                    .take()
                    .is_some_and(|name| name.eq_ignore_ascii_case("temp"))
                {
                    issues.push(issue(
                        &table,
                        if engine.mysql_family() {
                            "임시 스키마의 테이블을 대상의 기본 데이터베이스로 옮깁니다."
                        } else if engine == ModelEngine::SqlServer {
                            "임시 스키마를 대상의 dbo 스키마로 옮깁니다."
                        } else if engine == ModelEngine::Oracle {
                            "임시 스키마의 테이블을 대상의 현재 Oracle 스키마로 옮깁니다."
                        } else if engine == ModelEngine::Snowflake {
                            "임시 스키마의 테이블을 Snowflake PUBLIC 스키마로 옮깁니다."
                        } else {
                            "임시 스키마를 대상의 public 스키마로 옮깁니다."
                        },
                        false,
                    ));
                }
            }
            _ => {}
        }
        if engine.mysql_family()
            && source != Some(engine)
            && entity
                .primary_key_name
                .as_ref()
                .is_some_and(|name| !name.eq_ignore_ascii_case("PRIMARY"))
        {
            entity.primary_key_name = Some("PRIMARY".into());
            issues.push(issue(
                &table,
                "대상 엔진의 기본 키 이름을 PRIMARY로 바꿉니다.",
                false,
            ));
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
            ModelEngine::Postgres => (
                entity.schema.as_deref().unwrap_or("public").to_owned(),
                entity.name.clone(),
            ),
            ModelEngine::SqlServer => (
                entity.schema.as_deref().unwrap_or("dbo").to_lowercase(),
                entity.name.to_lowercase(),
            ),
            ModelEngine::Snowflake => (
                entity.schema.as_deref().unwrap_or("PUBLIC").to_owned(),
                entity.name.clone(),
            ),
            ModelEngine::Oracle | ModelEngine::Mysql | ModelEngine::MariaDb => (
                entity.schema.clone().unwrap_or_default(),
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
        let unique_fields: HashSet<_> = entity
            .constraints
            .iter()
            .filter_map(|constraint| match constraint {
                ModelTableConstraint::Unique { columns, .. } => Some(columns),
                _ => None,
            })
            .flatten()
            .copied()
            .collect();
        let index_fields: HashSet<_> = entity
            .indexes
            .iter()
            .filter(|index| index.where_sql.is_none())
            .flat_map(|index| index.columns.iter().map(|part| part.column))
            .collect();
        let identity_keys = if native_route && engine.mysql_family() {
            mysql_identity_keys(entity)
        } else {
            HashSet::new()
        };
        let mut identity_assigned = false;
        let mut column_names = HashSet::new();
        for column in &mut entity.columns {
            let object = format!("{table}.{}", column.name);
            let original = column.data_type.clone();
            let single_primary = primary == 1 && column.primary_key;
            let family = family(&original, source);
            let relationship_key = foreign_key_fields.contains(&(entity.id, column.id));
            let mapping = if native_route && source != Some(engine) {
                let key = column.primary_key
                    || relationship_key
                    || unique_fields.contains(&column.id)
                    || index_fields.contains(&column.id);
                let convert = if snowflake_route {
                    snowflake::convert
                } else if oracle_route {
                    oracle::convert
                } else {
                    sql_server::convert
                };
                convert(
                    &original,
                    source,
                    engine,
                    key,
                    single_primary,
                    column.identity.is_some(),
                )
            } else if mysql_route && source != Some(engine) {
                let key = column.primary_key || relationship_key;
                mysql::convert(&original, source, engine, key, single_primary)
            } else {
                None
            };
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
                    if mysql_route || native_route {
                        mapping.as_ref().map(|mapping| mapping.data_type.clone())
                    } else {
                        family
                            .and_then(|family| mapped_type(family, engine, single_primary))
                            .map(str::to_owned)
                    }
                });
            let proposed = choices
                .remove(&(entity.id, column.id))
                .or_else(|| automatic.clone());
            if (engine == ModelEngine::Sqlite
                || engine.mysql_family()
                || engine == ModelEngine::SqlServer)
                && !column_names.insert(if engine == ModelEngine::SqlServer {
                    column.name.to_lowercase()
                } else {
                    column.name.to_ascii_lowercase()
                })
            {
                issues.push(issue(
                    &object,
                    &format!(
                        "{}에서 대소문자를 무시하면 열 이름이 중복됩니다.",
                        engine.label()
                    ),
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
            if engine.mysql_family() && column.primary_key && !mysql::can_index(&proposed) {
                issues.push(issue(&object, "대상의 기본 키에 이 자료형을 사용할 수 없습니다. 키에 맞는 대상 자료형을 지정하세요.", true));
            }
            if engine == ModelEngine::SqlServer
                && (column.primary_key || unique_fields.contains(&column.id))
                && !sql_server::indexable(&proposed)
            {
                issues.push(issue(&object, "SQL Server의 기본 키 또는 UNIQUE 키에 이 자료형을 사용할 수 없습니다. 키에 맞는 자료형을 지정하세요.", true));
            }
            if engine == ModelEngine::Oracle && column.primary_key && !oracle::indexable(&proposed)
            {
                issues.push(issue(&object, "Oracle 기본 키에 이 자료형을 사용할 수 없습니다. 키에 맞는 자료형을 지정하세요.", true));
            }
            if source != Some(engine) || proposed != original {
                if automatic.as_deref() != Some(proposed.as_str()) {
                    issues.push(issue(&object, "직접 지정한 자료형을 사용합니다. 원본 자료형의 값 제한과 연산을 검토하세요.", false));
                }
                if let Some(mapping) = mapping.filter(|mapping| mapping.data_type == proposed) {
                    issues.extend(
                        mapping
                            .warnings
                            .iter()
                            .map(|warning| issue(&object, warning, false)),
                    );
                }
                let sized_source = if mysql_route {
                    mysql::Declaration::parse(&original)
                        .arguments
                        .is_some_and(|args| {
                            args.bytes()
                                .all(|ch| ch.is_ascii_digit() || b" ,+-".contains(&ch))
                        })
                } else {
                    original.contains('(')
                };
                if sized_source && !proposed.contains('(') {
                    issues.push(issue(
                        &object,
                        "대상 자료형에서 선언된 길이·정밀도·스케일 옵션이 제거됩니다.",
                        false,
                    ));
                }
                if let Some(default) = column.default_sql.take() {
                    column.default_sql = portable_default(
                        &default,
                        source.unwrap_or(engine),
                        engine,
                        &proposed,
                        column.required || column.primary_key,
                    );
                    if column.default_sql.is_none() {
                        issues.push(issue(
                            &object,
                            "대상에서 같은 동작을 확인하기 어려운 기본값을 제외합니다.",
                            false,
                        ));
                    }
                }
                if native_route && source != Some(engine) {
                    if column.snowflake_identity.take().is_some() {
                        issues.push(issue(&object, "자동 증가 시작값·간격과 ORDER 설정을 제외합니다. 대상에서 다음 값을 확인하세요.", false));
                    }
                    let serial = matches!(family, Some(Family::Serial));
                    if column.identity.is_some() || serial {
                        let supports_identity = match engine {
                            ModelEngine::Snowflake => crate::model_ddl_export::snowflake_generation::identity_type(&proposed),
                            ModelEngine::Oracle => {
                                let declared = mysql::Declaration::parse(&proposed);
                                declared.base == "NUMBER"
                                    && declared.decimal().is_none_or(|(_, scale)| scale == 0)
                            }
                            ModelEngine::SqlServer => sql_server::identity_type(&proposed),
                            ModelEngine::Postgres => {
                                matches!(proposed.as_str(), "SMALLINT" | "INTEGER" | "BIGINT")
                            }
                            ModelEngine::Sqlite => single_primary && proposed == "INTEGER",
                            ModelEngine::Mysql | ModelEngine::MariaDb => {
                                identity_keys.contains(&column.id)
                                    && mysql::Declaration::parse(&proposed).integer().is_some()
                                    && proposed != "BOOLEAN"
                            }
                        };
                        let serial_type =
                            engine == ModelEngine::Postgres && proposed == "BIGSERIAL";
                        if (supports_identity || serial_type) && !identity_assigned {
                            let mode =
                                if matches!(engine, ModelEngine::Oracle | ModelEngine::Postgres) {
                                    column.identity.unwrap_or(ModelIdentity::ByDefault)
                                } else {
                                    ModelIdentity::ByDefault
                                };
                            column.identity = (!serial_type).then_some(mode);
                            if column.default_sql.take().is_some() {
                                issues.push(issue(
                                    &object,
                                    "자동 증가를 유지하기 위해 별도 기본값을 제외합니다.",
                                    false,
                                ));
                            }
                            identity_assigned = !matches!(engine, ModelEngine::Postgres | ModelEngine::Snowflake);
                            issues.push(issue(&object, "대상의 자동 증가를 사용합니다. 직접 값을 지정하는 방식과 시퀀스 동작이 달라질 수 있습니다.", false));
                        } else {
                            column.identity = None;
                            issues.push(issue(
                                &object,
                                "선택한 대상 자료형 또는 키에서 원본의 자동 증가를 제외합니다.",
                                false,
                            ));
                        }
                    } else if matches!(engine, ModelEngine::SqlServer | ModelEngine::Oracle | ModelEngine::Snowflake)
                        && source == Some(ModelEngine::Sqlite)
                        && single_primary
                        && original.eq_ignore_ascii_case("INTEGER")
                    {
                        issues.push(issue(&object, "SQLite의 행 ID 자동 생성이 필요한 경우 대상의 IDENTITY 열을 지정하세요.", false));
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
                if engine.mysql_family()
                    && source == Some(ModelEngine::Sqlite)
                    && single_primary
                    && original.eq_ignore_ascii_case("INTEGER")
                {
                    issues.push(issue(
                        &object,
                        "SQLite의 INTEGER 기본 키 행 ID 자동 생성을 제외합니다.",
                        false,
                    ));
                }
                if ((column.primary_key || column.identity.is_some()) && source != Some(engine)
                    || proposed == "BIGSERIAL")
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
        if native_route && source != Some(engine) {
            review_cross_engine_constraints(entity, &table, source, engine, &mut issues);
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
        document.relationships.retain_mut(|relation| {
            let source = tables[&relation.source];
            let target = tables[&relation.target];
            let object = format!("{} → {}", label(source), label(target));
            if let Some(problem) = relation_problem(relation, source, target, engine) {
                issues.push(issue(&object, problem, false));
                return false;
            }
            if engine.mysql_family() {
                let required_source = source.columns.iter().any(|column| (column.required || column.primary_key)
                    && relation.fields.iter().any(|pair| pair.source == column.id));
                for (event, action) in [("삭제", &mut relation.on_delete), ("갱신", &mut relation.on_update)] {
                    if let Some(previous) = action.as_deref().filter(|value| *value == "SET DEFAULT" || (required_source && *value == "SET NULL")) {
                        issues.push(issue(&object, &format!("대상 InnoDB에서 지원하지 않는 {event} 동작 {previous}을 RESTRICT로 바꿉니다."), false));
                        *action = Some("RESTRICT".into());
                    }
                }
            }
            if engine == ModelEngine::SqlServer {
                for (event, action) in [("삭제", &mut relation.on_delete), ("갱신", &mut relation.on_update)] {
                    let Some(previous) = action.as_deref() else { continue };
                    let invalid = previous == "RESTRICT" || source.columns.iter().any(|column| {
                        (column.required || column.primary_key || column.identity.is_some())
                            && (previous == "SET NULL" || previous == "SET DEFAULT" && column.default_sql.is_none())
                            && relation.fields.iter().any(|pair| pair.source == column.id)
                    });
                    if invalid {
                        issues.push(issue(&object, &format!("SQL Server에서 {event} 동작 {previous}을 NO ACTION으로 바꿉니다."), false));
                        *action = Some("NO ACTION".into());
                    }
                }
            }
            if engine == ModelEngine::Oracle {
                if relation.on_update.as_deref().is_some_and(|action| !matches!(action, "NO ACTION" | "RESTRICT")) {
                    issues.push(issue(&object, "Oracle에서 UPDATE 외래 키 동작을 NO ACTION으로 바꿉니다.", false));
                    relation.on_update = Some("NO ACTION".into());
                }
                let required_source = source.columns.iter().any(|column| (column.required || column.primary_key || column.identity.is_some())
                    && relation.fields.iter().any(|pair| pair.source == column.id));
                if relation.on_delete.as_deref() == Some("SET DEFAULT") || required_source && relation.on_delete.as_deref() == Some("SET NULL") {
                    issues.push(issue(&object, "대상 열에서 지원하지 않는 Oracle DELETE 외래 키 동작을 NO ACTION으로 바꿉니다.", false));
                    relation.on_delete = Some("NO ACTION".into());
                }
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

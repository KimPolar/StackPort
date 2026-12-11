use super::{fragment, quoted_for, Table};
use crate::{
    schema_model::{ModelColumn, ModelEntity},
    sql_file::validate_definition,
    ModelDefinition, ModelEngine, Result,
};
use sqlparser::{
    ast::{Expr, UnaryOperator, Value},
    dialect::Dialect,
    parser::Parser,
    tokenizer::{Token, Tokenizer, Whitespace},
};
use std::collections::HashSet;

pub(super) fn qualified_table(entity: &ModelEntity, engine: ModelEngine) -> Result<(&str, String)> {
    let table = quoted_for(&entity.name, engine);
    let valid = |name: &str| {
        name.chars().count() <= 64 && !name.ends_with(' ') && !name.contains(['.', '/', '\\'])
    };
    if !valid(&entity.name)
        || entity
            .schema
            .as_deref()
            .is_some_and(|schema| !valid(schema))
    {
        return Err(format!("{table}의 데이터베이스와 테이블 이름은 64자까지 사용할 수 있으며 마침표, 경로 구분자, 끝 공백을 사용할 수 없습니다."));
    }
    Ok(match entity.schema.as_deref() {
        Some(schema) => (schema, format!("{}.{table}", quoted_for(schema, engine))),
        None => ("", table),
    })
}

// Retain the source spelling of validated fragments, including ENUM literals and their escapes.
fn clean_fragment(dialect: &dyn Dialect, value: &str) -> Option<()> {
    let tokens = Tokenizer::new(dialect, value).tokenize().ok()?;
    (!tokens.iter().any(|token| {
        matches!(
            token,
            Token::SemiColon
                | Token::Backslash
                | Token::Placeholder(_)
                | Token::Whitespace(
                    Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)
                )
        )
    }))
    .then_some(())
}

pub(super) fn column_name(
    column: &ModelColumn,
    table: &str,
    engine: ModelEngine,
) -> Result<String> {
    let name = quoted_for(&column.name, engine);
    if column.name.chars().count() > 64 || column.name.ends_with(' ') {
        return Err(format!(
            "{table}.{name}의 열 이름은 64자까지 사용할 수 있으며 공백으로 끝날 수 없습니다."
        ));
    }
    Ok(name)
}

pub(super) fn column(
    column: &ModelColumn,
    table: &str,
    engine: ModelEngine,
    dialect: &dyn Dialect,
) -> Result<String> {
    let name = column_name(column, table, engine)?;
    let declared = column.data_type.trim();
    clean_fragment(dialect, declared)
        .and_then(|()| fragment(dialect, declared, Parser::parse_data_type))
        .ok_or_else(|| format!("{table}.{name}에 대상 엔진의 자료형을 입력하세요."))?;
    let required = column.required || column.primary_key || column.identity.is_some();
    let nullability = if required { "NOT NULL" } else { "NULL" };
    let mut sql = format!("{name} {declared} {nullability}");
    if column.identity.is_some() {
        sql.push_str(" AUTO_INCREMENT");
    }
    if let Some(value) = &column.default_sql {
        let (value, _) = default_value(column, table, engine, dialect, value)?;
        sql.push_str(&format!(" DEFAULT {value}"));
    }
    if let Some(comment) = &column.comment {
        if comment.chars().count() > 1024 {
            return Err(format!(
                "{table}.{name}의 열 주석은 1,024자까지 사용할 수 있습니다."
            ));
        }
        let literal = comment.replace('\\', "\\\\").replace('\'', "''");
        sql.push_str(&format!(" COMMENT '{literal}'"));
    }
    Ok(sql)
}

pub(super) fn default_value(
    column: &ModelColumn,
    table: &str,
    engine: ModelEngine,
    dialect: &dyn Dialect,
    value: &str,
) -> Result<(String, bool)> {
    let name = column_name(column, table, engine)?;
    let value = value.trim();
    let expr = clean_fragment(dialect, value)
        .and_then(|()| fragment(dialect, value, Parser::parse_expr))
        .ok_or_else(|| format!("{table}.{name}의 기본값 표현식을 확인하세요."))?;
    let null_default = matches!(&expr, Expr::Value(value) if value.value == Value::Null);
    if (column.required || column.primary_key) && null_default {
        return Err(format!(
            "{table}.{name}은 필수 열이라 기본값을 NULL로 설정할 수 없습니다."
        ));
    }
    let type_name = column
        .data_type
        .trim()
        .split(|ch: char| ch.is_whitespace() || ch == '(')
        .next()
        .unwrap_or_default()
        .to_ascii_uppercase();
    let default_needs_expression = engine == ModelEngine::Mysql
        && matches!(
            type_name.as_str(),
            "TINYBLOB"
                | "BLOB"
                | "MEDIUMBLOB"
                | "LONGBLOB"
                | "TINYTEXT"
                | "TEXT"
                | "MEDIUMTEXT"
                | "LONGTEXT"
                | "JSON"
                | "GEOMETRY"
                | "POINT"
                | "LINESTRING"
                | "POLYGON"
                | "MULTIPOINT"
                | "MULTILINESTRING"
                | "MULTIPOLYGON"
                | "GEOMETRYCOLLECTION"
        );
    let timestamp =
        matches!(type_name.as_str(), "TIMESTAMP" | "DATETIME") && current_timestamp(value);
    let literal = matches!(&expr, Expr::Value(_) | Expr::Prefixed { .. })
        || matches!(&expr, Expr::UnaryOp { op: UnaryOperator::Plus | UnaryOperator::Minus, expr }
                if matches!(expr.as_ref(), Expr::Value(value) if matches!(&value.value, Value::Number(..))));
    let default = if null_default
        || timestamp
        || matches!(expr, Expr::Nested(_))
        || (literal && !default_needs_expression)
    {
        value.to_owned()
    } else {
        format!("({value})")
    };
    Ok((default, !null_default))
}

fn current_timestamp(value: &str) -> bool {
    let expression = value
        .split_whitespace()
        .collect::<String>()
        .to_ascii_uppercase();
    expression
        .strip_prefix("CURRENT_TIMESTAMP")
        .is_some_and(|arguments| {
            arguments.is_empty()
                || arguments
                    .strip_prefix('(')
                    .and_then(|value| value.strip_suffix(')'))
                    .is_some_and(|precision| precision.bytes().all(|byte| byte.is_ascii_digit()))
        })
}

pub(super) fn validate_foreign_key(
    engine: ModelEngine,
    label: &str,
    columns: &[&ModelColumn],
    actions: [&Option<String>; 2],
) -> Result<()> {
    for action in actions.into_iter().flatten() {
        if action == "SET DEFAULT" {
            return Err(format!(
                "{label} 관계의 SET DEFAULT 동작은 {} InnoDB에서 지원하지 않습니다.",
                engine.label()
            ));
        }
        if action == "SET NULL"
            && columns
                .iter()
                .any(|column| column.required || column.primary_key)
        {
            return Err(format!(
                "{label} 관계에 SET NULL을 사용하려면 모든 외래 키 열이 NULL을 허용해야 합니다."
            ));
        }
    }
    Ok(())
}

pub(super) fn warnings(
    document: &ModelDefinition,
    tables: &[Table<'_>],
    duplicate_maria_keys: bool,
    warnings: &mut Vec<String>,
) {
    warnings.push("데이터베이스·테이블 생성과 외래 키 추가는 각각 반영됩니다. 중간에 오류가 나면 앞서 생성된 객체가 남을 수 있습니다.".into());
    if tables.iter().any(|table| table.schema.is_empty()) {
        warnings.push(
            "데이터베이스를 지정하지 않은 테이블은 실행할 때 선택된 데이터베이스에 생성됩니다."
                .into(),
        );
    }
    let mut names = HashSet::new();
    if document.entities.iter().zip(tables).any(|(entity, table)| {
        !names.insert((table.schema.to_lowercase(), entity.name.to_lowercase()))
    }) {
        warnings.push("대소문자만 다른 데이터베이스·테이블 이름이 있습니다. 대상 서버의 lower_case_table_names에 따라 충돌할 수 있습니다.".into());
    }
    if document.entities.iter().any(|entity| {
        entity
            .primary_key_name
            .as_deref()
            .is_some_and(|name| !name.eq_ignore_ascii_case("PRIMARY"))
    }) {
        warnings.push("이 엔진의 기본 키 이름은 PRIMARY로 생성됩니다.".into());
    }
    if duplicate_maria_keys {
        warnings.push(
            "같은 데이터베이스의 중복 외래 키 이름은 MariaDB 12.1부터 사용할 수 있습니다.".into(),
        );
    }
}

pub(crate) const MYSQL_MODEL_MODE: [&str; 2] = [
    "SET @stackport_model_sql_mode = @@SESSION.sql_mode;",
    "SET SESSION sql_mode = TRIM(BOTH ',' FROM
  REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(
    CONCAT(',', @stackport_model_sql_mode, ','),
    ',NO_BACKSLASH_ESCAPES,', ','), ',ANSI_QUOTES,', ','), ',ANSI,', ','),
    ',ORACLE,', ','), ',MSSQL,', ','), ',DB2,', ','),
    ',MAXDB,', ','), ',POSTGRESQL,', ',')
);",
];

pub(super) fn script(mut statements: Vec<String>, warnings: &mut Vec<String>) -> Result<String> {
    if statements.iter().any(|sql| sql.contains(['\\', '"'])) {
        statements.splice(0..0, MYSQL_MODEL_MODE.map(str::to_owned));
        statements.push("SET SESSION sql_mode = @stackport_model_sql_mode;".into());
        statements.push("SET @stackport_model_sql_mode = NULL;".into());
        warnings.push(
            "문자열 해석에 필요한 세션 SQL 모드를 조정하고 스크립트의 마지막에서 복구합니다."
                .into(),
        );
    }
    let sql = statements.join("\n\n") + "\n";
    validate_definition(&sql)?;
    Ok(sql)
}

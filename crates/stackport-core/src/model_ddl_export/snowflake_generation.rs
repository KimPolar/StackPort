use super::{check_expression, create_table_sql, fragment, names, quoted, table_metadata, Table};
use crate::{
    schema_model::{ModelColumn, ModelEntity, ModelIndex, ModelRelation},
    snowflake::{string_literal, valid_identifier},
    ModelEngine, Result,
};
use sqlparser::{dialect::Dialect, parser::Parser};
use std::collections::BTreeSet;

mod changes;
pub(crate) use changes::selected_creations;

pub(crate) struct ExistingSnowflakeTable {
    pub(crate) hybrid: bool,
    pub(crate) keys: Vec<Vec<String>>,
}

pub(super) fn create_statement(table: &Table<'_>, hybrid: bool) -> String {
    if hybrid {
        format!("CREATE HYBRID TABLE {} (\n  {}\n);", table.name, table.definitions.join(",\n  "))
    } else {
        create_table_sql(table, "")
    }
}

pub(super) fn identifier(value: &str, location: &str) -> Result<()> {
    if !valid_identifier(value) {
        return Err(format!("{location}의 Snowflake 식별자를 255자 이내로 입력하세요."));
    }
    Ok(())
}

pub(crate) fn qualified_table(entity: &ModelEntity) -> Result<(&str, String)> {
    let name = quoted(&entity.name);
    identifier(&entity.name, &name)?;
    let schema = entity.schema.as_deref().unwrap_or("PUBLIC");
    identifier(schema, &name)?;
    Ok((schema, format!("{}.{name}", quoted(schema))))
}

pub(crate) fn column(column: &ModelColumn, table: &str, dialect: &dyn Dialect) -> Result<String> {
    let name = quoted(&column.name);
    let label = format!("{table}.{name}");
    identifier(&column.name, &label)?;
    let declared = fragment(dialect, column.data_type.trim(), Parser::parse_data_type)
        .ok_or_else(|| format!("{label}의 Snowflake 자료형을 확인하세요."))?;
    let mut sql = format!("{name} {declared}");
    if column.identity.is_some() {
        sql.push_str(" AUTOINCREMENT");
        if let Some(options) = &column.snowflake_identity {
            let (start, step) = options.numbers().ok_or_else(|| format!("{label}의 자동 증가 값을 확인하세요."))?;
            sql.push_str(&format!(" START {start} INCREMENT {step}"));
            if let Some(ordered) = options.ordered {
                sql.push_str(if ordered { " ORDER" } else { " NOORDER" });
            }
        }
    } else if let Some(default) = &column.default_sql {
        let expression = check_expression(default, ModelEngine::Snowflake, dialect)
            .ok_or_else(|| format!("{label}의 Snowflake 기본값 표현식을 확인하세요."))?;
        sql.push_str(&format!(" DEFAULT {expression}"));
    }
    if column.required {
        sql.push_str(" NOT NULL");
    }
    if let Some(comment) = &column.comment {
        sql.push_str(&format!(" COMMENT {}", string_literal(comment)));
    }
    Ok(sql)
}

pub(crate) fn identity_type(declared: &str) -> bool {
    let base = declared.split(['(', ' ']).next().unwrap_or_default().to_ascii_uppercase();
    matches!(base.as_str(), "NUMBER" | "NUMERIC" | "DECIMAL" | "FIXED" | "INT" | "INTEGER"
        | "BIGINT" | "SMALLINT" | "TINYINT" | "BYTEINT" | "FLOAT" | "FLOAT4" | "FLOAT8" | "REAL" | "DOUBLE")
}

pub(crate) fn index_supported_type(declared: &str, included: bool) -> bool {
    let base = declared.split('(').next().unwrap_or_default().trim().to_ascii_uppercase();
    match base.as_str() {
        "GEOGRAPHY" | "GEOMETRY" | "VARIANT" | "ARRAY" | "OBJECT" => false,
        "VECTOR" | "TIMESTAMP_TZ" | "TIMESTAMPTZ" | "TIMESTAMP WITH TIME ZONE" => included,
        _ => true,
    }
}

pub(crate) fn index_sql(entity: &ModelEntity, index: &ModelIndex, label: &str, target: &str) -> Result<String> {
    let table = table_metadata(entity, ModelEngine::Snowflake)?;
    let columns = index_columns(entity, &table, index, label)?;
    Ok(format!("CREATE INDEX {} ON {target} {columns};", quoted(&index.name)))
}

pub(super) fn index(entity: &ModelEntity, table: &Table<'_>, index: &ModelIndex, label: &str) -> Result<String> {
    let columns = index_columns(entity, table, index, label)?;
    Ok(format!("INDEX {} {columns}", quoted(&index.name)))
}

fn index_columns(entity: &ModelEntity, table: &Table<'_>, index: &ModelIndex, label: &str) -> Result<String> {
    identifier(&index.name, label)?;
    if !entity.snowflake_hybrid {
        return Err(format!("{label}을 사용하려면 Snowflake 하이브리드 테이블로 지정하세요."));
    }
    if index.unique || index.where_sql.is_some() || index.columns.iter().any(|column| column.descending) {
        return Err(format!("{label}의 UNIQUE, WHERE 또는 DESC 옵션을 확인하세요. Snowflake 보조 인덱스는 열 목록과 INCLUDE를 사용합니다."));
    }
    let fields = index.columns.iter().map(|part| (&part.column, false))
        .chain(index.include.iter().map(|id| (id, true)));
    for (id, included) in fields {
        let column = table.columns[id];
        identifier(&column.name, label)?;
        if !index_supported_type(&column.data_type, included) {
            return Err(format!("{label}에서 {} 열의 자료형을 사용할 수 없습니다.", quoted(&column.name)));
        }
    }
    let keys = names(index.columns.iter().map(|part| table.columns[&part.column]), ModelEngine::Snowflake);
    let mut sql = format!("({keys})");
    if !index.include.is_empty() {
        let included = names(index.include.iter().map(|id| table.columns[id]), ModelEngine::Snowflake);
        sql.push_str(&format!(" INCLUDE ({included})"));
    }
    Ok(sql)
}

pub(super) fn validate_foreign_key(
    label: &str,
    source: &ModelEntity,
    target: &ModelEntity,
    relation: &ModelRelation,
) -> Result<()> {
    if source.snowflake_hybrid != target.snowflake_hybrid {
        return Err(format!("{label}의 외래 키는 같은 종류의 Snowflake 테이블을 참조해야 합니다."));
    }
    if source.snowflake_hybrid && [&relation.on_delete, &relation.on_update].into_iter().flatten()
        .any(|action| !matches!(action.as_str(), "NO ACTION" | "RESTRICT"))
    {
        return Err(format!("{label}의 하이브리드 외래 키 동작에 NO ACTION 또는 RESTRICT를 선택하세요."));
    }
    Ok(())
}

pub(super) fn creation_order(dependencies: &[(usize, usize)], count: usize) -> (Vec<usize>, Vec<usize>) {
    let mut remaining = vec![0; count];
    let mut dependents = vec![Vec::new(); count];
    for &(source, target) in dependencies {
        if source != target {
            remaining[source] += 1;
            dependents[target].push(source);
        }
    }
    let mut pending: BTreeSet<_> = (0..count).collect();
    let mut ready: BTreeSet<_> = pending.iter().copied().filter(|index| remaining[*index] == 0).collect();
    let mut ordered = Vec::with_capacity(count);
    let mut ranks = vec![0; count];
    while let Some(index) = ready.pop_first().or_else(|| pending.first().copied()) {
        pending.remove(&index);
        ranks[index] = ordered.len();
        ordered.push(index);
        for &source in &dependents[index] {
            if pending.contains(&source) {
                remaining[source] -= 1;
                if remaining[source] == 0 {
                    ready.insert(source);
                }
            }
        }
    }
    (ordered, ranks)
}

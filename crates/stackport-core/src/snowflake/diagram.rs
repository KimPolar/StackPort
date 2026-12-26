use super::{
    api::Row,
    catalog::{declared_type, exact, identifier, object_id, object_names, quote, string_literal},
    profiles::valid_identifier,
    Manager, Session,
};
use crate::{
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelIdentity, SnowflakeIdentity, COLUMN_COMMENT_LIMIT},
    ForeignKeyInfo, Result,
};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

mod model_metadata;
mod model_baseline;
pub(super) use model_baseline::Review;
pub use model_baseline::{
    SnowflakeModelBaseline, SnowflakeModelChange, SnowflakeModelSyncPreview, SnowflakeModelSyncReport,
};

const TABLE_LIMIT: usize = 150;
const COLUMN_LIMIT: usize = 16_000;
const KEY_LIMIT: usize = 4_000;
const LIMIT: &str = "Snowflake 관계도 조회 한도를 넘었습니다. 테이블 한 개를 선택하거나 조회 범위를 줄이세요.";
const CHANGED: &str = "Snowflake 테이블의 구조 또는 조회 권한이 달라졌습니다. 관계도를 새로고침하세요.";

type ObjectName = [String; 2];
type Tables = BTreeMap<ObjectName, SnowflakeDiagramTable>;

#[derive(Serialize)]
pub struct SnowflakeDiagramTable {
    id: String,
    source: Source,
    label: String,
    hybrid: bool,
    unmodeled_options: usize,
    #[serde(skip_serializing)]
    ordinary_table: bool,
    #[serde(skip_serializing)]
    unknown_checks: bool,
    #[serde(flatten)]
    table: DiagramTable,
}

#[derive(Serialize)]
struct Source {
    schema: String,
    name: String,
}

#[derive(PartialEq, Eq)]
struct KeyColumn {
    target: Option<[String; 3]>,
    from: String,
    to: Option<String>,
    update: String,
    delete: String,
}

impl Manager {
    pub async fn schema_diagram(
        &self,
        id: &str,
        schema: String,
        object: Option<String>,
    ) -> Result<Vec<SnowflakeDiagramTable>> {
        let object = object.as_deref().map(object_names).transpose()?;
        if !valid_identifier(&schema) || object.as_ref().is_some_and(|[owner, _]| owner != &schema) {
            return Err("관계도를 열 Snowflake 스키마와 테이블을 확인하세요.".into());
        }
        let session = self.session(id)?;
        let _operation = session.operation()?;
        read_diagram(&session, &schema, object.as_ref().map(|[_, name]| name.as_str())).await
    }
}

async fn rows(session: &Session, query: String, bindings: &[&str], limit: usize) -> Result<Vec<Row>> {
    let result = session.api.query(&query, bindings, limit + 1).await?;
    if result.len() > limit {
        return Err(LIMIT.into());
    }
    Ok(result)
}

async fn read_diagram(session: &Session, schema: &str, name: Option<&str>) -> Result<Vec<SnowflakeDiagramTable>> {
    let database = quote(&session.database);
    let qualified_schema = format!("{database}.{}", quote(schema));
    let scope = match name {
        Some(name) => format!("TABLE {qualified_schema}.{}", quote(name)),
        None => format!("SCHEMA {qualified_schema}"),
    };
    let (predicate, bindings) = match name {
        Some(name) => ("TABLE_SCHEMA = ? AND TABLE_NAME = ?", vec![schema, name]),
        None => ("TABLE_SCHEMA = ?", vec![schema]),
    };
    let mut tables = read_tables(session, predicate, &bindings, TABLE_LIMIT).await?;
    if tables.is_empty() {
        return if name.is_some() { Err(CHANGED.into()) } else { Ok(Vec::new()) };
    }

    let mut keys = BTreeMap::new();
    for command in ["IMPORTED", "EXPORTED"] {
        let query = format!(r#"SHOW {command} KEYS IN {scope} ->> SELECT
            "fk_database_name", "fk_schema_name", "fk_table_name", "fk_name", "fk_column_name",
            "pk_database_name", "pk_schema_name", "pk_table_name", "pk_column_name",
            "key_sequence", "update_rule", "delete_rule"
            FROM $1 LIMIT {}"#, KEY_LIMIT + 1);
        for row in rows(session, query, &[], KEY_LIMIT).await? {
            let [source_db, source_schema, source_table, key, from, target_db, target_schema,
                target_table, to, sequence, update, delete] = exact(row)?;
            let (Some(source_schema), Some(source_table)) = (source_schema, source_table) else {
                continue;
            };
            if source_db.as_deref() != Some(&session.database) {
                continue;
            }
            let source = [identifier(Some(source_schema))?, identifier(Some(source_table))?];
            let target = match (target_db, target_schema, target_table) {
                (Some(database), Some(schema), Some(table)) => {
                    Some([identifier(Some(database))?, identifier(Some(schema))?, identifier(Some(table))?])
                }
                _ => None,
            };
            let reaches_scope = tables.contains_key(&source)
                || same_database_name(&target, &session.database).is_some_and(|target| tables.contains_key(&target));
            if !reaches_scope {
                continue;
            }
            let entry = (source, identifier(key)?, key_position(sequence)?);
            let column = KeyColumn {
                target,
                from: identifier(from)?,
                to: to.map(|name| identifier(Some(name))).transpose()?,
                update: update.unwrap_or_default(),
                delete: delete.unwrap_or_default(),
            };
            match keys.entry(entry) {
                std::collections::btree_map::Entry::Vacant(entry) => { entry.insert(column); }
                std::collections::btree_map::Entry::Occupied(entry) if entry.get() != &column => {
                    return Err(CHANGED.into());
                }
                _ => {}
            }
        }
    }
    if keys.len() > KEY_LIMIT {
        return Err(LIMIT.into());
    }

    let neighbors: BTreeSet<_> = keys.iter()
        .flat_map(|((source, _, _), key)| [Some(source.clone()), same_database_name(&key.target, &session.database)])
        .flatten()
        .filter(|name| !tables.contains_key(name))
        .collect();
    if neighbors.len() > TABLE_LIMIT {
        return Err(LIMIT.into());
    }
    if !neighbors.is_empty() {
        let (predicate, bindings) = table_predicate(neighbors.iter());
        let found = read_tables(session, &predicate, &bindings, TABLE_LIMIT - tables.len()).await?;
        tables.extend(found);
    }
    read_columns(session, &mut tables).await?;
    read_primary_keys(session, &mut tables).await?;
    model_metadata::read(session, &mut tables).await?;
    attach_foreign_keys(&session.database, &mut tables, keys)?;
    Ok(tables.into_values().collect())
}

fn table_predicate<'a>(names: impl ExactSizeIterator<Item = &'a ObjectName>) -> (String, Vec<&'a str>) {
    let predicate = vec!["(TABLE_SCHEMA = ? AND TABLE_NAME = ?)"; names.len()].join(" OR ");
    let bindings = names.flat_map(|[schema, name]| [schema.as_str(), name.as_str()]).collect();
    (format!("({predicate})"), bindings)
}

async fn read_tables(session: &Session, predicate: &str, bindings: &[&str], limit: usize) -> Result<Tables> {
    let query = format!(
        "SELECT TABLE_SCHEMA, TABLE_NAME, IS_HYBRID, IS_TRANSIENT, IS_DYNAMIC, IS_ICEBERG, CLUSTERING_KEY
        FROM {}.INFORMATION_SCHEMA.TABLES
        WHERE TABLE_TYPE = 'BASE TABLE' AND {predicate} LIMIT {}",
        quote(&session.database), limit + 1,
    );
    let mut tables = BTreeMap::new();
    for row in rows(session, query, bindings, limit).await? {
        let [schema, name, hybrid, transient, dynamic, iceberg, clustering] = exact(row)?;
        let schema = identifier(schema)?;
        let name = identifier(name)?;
        let id = object_id(&schema, &name)?;
        let ordinary_table = [transient.as_deref(), dynamic.as_deref(), iceberg.as_deref()]
            .into_iter().all(|value| value != Some("YES"));
        let table = SnowflakeDiagramTable {
            label: format!("{}.{}", quote(&schema), quote(&name)),
            id: id.clone(),
            source: Source { schema: schema.clone(), name: name.clone() },
            hybrid: hybrid.as_deref() == Some("YES"),
            ordinary_table,
            unknown_checks: false,
            unmodeled_options: [transient, dynamic, iceberg].iter().filter(|value| value.as_deref() == Some("YES")).count()
                + usize::from(clustering.is_some_and(|value| !value.is_empty())),
            table: DiagramTable {
                name: id, columns: Vec::new(), foreign_keys: Vec::new(), primary_key_name: None,
                constraints: Vec::new(), unmodeled_unique_keys: 0, indexes: Vec::new(), unmodeled_indexes: 0,
            },
        };
        if tables.insert([schema, name], table).is_some() {
            return Err(CHANGED.into());
        }
    }
    Ok(tables)
}

async fn read_columns(session: &Session, tables: &mut Tables) -> Result<()> {
    let (predicate, bindings) = table_predicate(tables.keys());
    let query = format!(
        "SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT,
            COMMENT, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE,
            IS_IDENTITY, IDENTITY_START, IDENTITY_INCREMENT, IDENTITY_ORDERED, COLLATION_NAME
        FROM {}.INFORMATION_SCHEMA.COLUMNS WHERE {predicate}
        ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT {}",
        quote(&session.database), COLUMN_LIMIT + 1,
    );
    let columns = rows(session, query, &bindings, COLUMN_LIMIT).await?;
    for row in columns {
        let [schema, name, column, data_type, nullable, default_sql, comment, length, precision, scale,
            identity, start, increment, ordered, collation] = exact(row)?;
        let table = tables.get_mut(&[identifier(schema)?, identifier(name)?]).ok_or(CHANGED)?;
        let identity = (identity.as_deref() == Some("YES")).then_some(ModelIdentity::ByDefault);
        let snowflake_identity = match (identity, start, increment, ordered.as_deref()) {
            (Some(_), Some(start), Some(increment), Some(order @ ("YES" | "NO"))) => {
                let options = SnowflakeIdentity { start, increment, ordered: Some(order == "YES") };
                options.numbers().is_some().then_some(options)
            }
            _ => None,
        };
        let supported_comment = comment.as_ref().is_none_or(|value|
            !value.contains('\0') && value.chars().count() <= COLUMN_COMMENT_LIMIT);
        let unmodeled = identity.is_some() && snowflake_identity.is_none() || !supported_comment
            || collation.is_some_and(|value| !value.is_empty());
        table.table.columns.push(DiagramColumn {
            name: identifier(column)?,
            declared_type: declared_type(data_type.ok_or(CHANGED)?, precision, scale, length),
            primary_key_position: 0,
            not_null: nullable.as_deref() == Some("NO"),
            default_sql: default_sql.filter(|_| identity.is_none()),
            comment: comment.filter(|_| supported_comment),
            has_unmodeled_options: unmodeled.then_some(true),
            identity,
            snowflake_identity,
        });
    }
    if tables.values().any(|table| table.table.columns.is_empty()) {
        return Err(CHANGED.into());
    }
    Ok(())
}

async fn read_primary_keys(session: &Session, tables: &mut Tables) -> Result<()> {
    let mut by_schema = BTreeMap::<_, Vec<_>>::new();
    for [schema, name] in tables.keys() {
        by_schema.entry(schema.clone()).or_default().push(string_literal(name));
    }
    let mut remaining = COLUMN_LIMIT;
    for (schema, names) in by_schema {
        let query = format!(r#"SHOW PRIMARY KEYS IN SCHEMA {}.{} ->> SELECT
            "table_name", "constraint_name", "column_name", "key_sequence" FROM $1
            WHERE "table_name" IN ({}) ORDER BY 1, 4 LIMIT {}"#,
            quote(&session.database), quote(&schema), names.join(", "), remaining + 1);
        let keys = rows(session, query, &[], remaining).await?;
        remaining -= keys.len();
        let mut positions = BTreeMap::new();
        for row in keys {
            let [table, key, column, sequence] = exact(row)?;
            let table = identifier(table)?;
            let diagram = &mut tables.get_mut(&[schema.clone(), table.clone()]).ok_or(CHANGED)?.table;
            let name = identifier(key)?;
            let column = identifier(column)?;
            let position = key_position(sequence)?;
            let previous = positions.entry(table).or_insert(0);
            if position != *previous + 1 || diagram.primary_key_name.as_ref().is_some_and(|key| key != &name) {
                return Err(CHANGED.into());
            }
            *previous = position;
            diagram.primary_key_name = Some(name);
            let field = diagram.columns.iter_mut().find(|item| item.name == column).ok_or(CHANGED)?;
            if field.primary_key_position != 0 {
                return Err(CHANGED.into());
            }
            field.primary_key_position = position;
        }
    }
    Ok(())
}

fn key_position(value: Option<String>) -> Result<i64> {
    value.and_then(|value| value.parse::<i64>().ok()).filter(|number| *number > 0).ok_or(CHANGED.into())
}

fn same_database_name(target: &Option<[String; 3]>, database: &str) -> Option<ObjectName> {
    let [owner, schema, name] = target.as_ref()?;
    (owner == database).then(|| [schema.clone(), name.clone()])
}

fn attach_foreign_keys(
    database: &str,
    tables: &mut Tables,
    keys: BTreeMap<(ObjectName, String, i64), KeyColumn>,
) -> Result<()> {
    for ((source, name, position), key) in keys {
        let target = same_database_name(&key.target, database)
            .and_then(|target| tables.get(&target))
            .map(|table| table.id.clone());
        let Some(table) = tables.get_mut(&source) else { continue };
        let target = match (target, key.target) {
            (Some(target), _) => target,
            (None, Some(parts)) => format!("missing:{}", serde_json::to_string(&parts).map_err(|_| CHANGED)?),
            (None, None) => format!("missing:{}:{name}", table.id),
        };
        let last = table.table.foreign_keys.last();
        let continues = last.is_some_and(|entry| entry.name.as_deref() == Some(&name));
        let id = last.map_or(0, |entry| entry.id + i64::from(!continues));
        if continues && last.is_some_and(|entry| {
            entry.target_table != target || entry.on_update != key.update || entry.on_delete != key.delete
        }) {
            return Err(CHANGED.into());
        }
        table.table.foreign_keys.push(ForeignKeyInfo {
            id, sequence: position - 1, target_table: target, from_column: key.from, to_column: key.to,
            on_update: key.update, on_delete: key.delete, name: Some(name),
        });
    }
    Ok(())
}

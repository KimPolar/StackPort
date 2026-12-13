use super::{exact, identifier, key_position, quote, rows, table_predicate, ObjectName, Session, Tables, CHANGED, COLUMN_LIMIT, KEY_LIMIT};
use crate::{
    model_ddl::{DdlConstraint, DdlIndex, DdlIndexColumn},
    schema_model::DEFAULT_SQL_LIMIT,
    Result,
};
use std::collections::{BTreeMap, BTreeSet};

pub(super) async fn read(session: &Session, tables: &mut Tables) -> Result<()> {
    read_unique_keys(session, tables).await?;
    read_checks(session, tables).await?;
    if tables.values().any(|table| table.hybrid) {
        read_indexes(session, tables).await?;
    }
    Ok(())
}

async fn read_unique_keys(session: &Session, tables: &mut Tables) -> Result<()> {
    let mut schemas = BTreeMap::<_, Vec<_>>::new();
    for [schema, table] in tables.keys() {
        schemas.entry(schema.clone()).or_default().push(table.clone());
    }
    let mut remaining = COLUMN_LIMIT;
    for (schema, names) in schemas {
        let database = quote(&session.database);
        let owner = quote(&schema);
        let (scope, filter) = if let [name] = names.as_slice() {
            (format!("TABLE {database}.{owner}.{}", quote(name)), String::new())
        } else {
            let names = names.iter().map(|name| super::string_literal(name)).collect::<Vec<_>>().join(", ");
            (format!("SCHEMA {database}.{owner}"), format!(r#"WHERE "table_name" IN ({names})"#))
        };
        let query = format!(r#"SHOW UNIQUE KEYS IN {scope} ->> SELECT
            "table_name", "constraint_name", "column_name", "key_sequence" FROM $1
            {filter} ORDER BY 1, 2, 4 LIMIT {}"#, remaining + 1);
        let keys = rows(session, query, &[], remaining).await?;
        remaining -= keys.len();
        let mut groups = BTreeMap::<_, Vec<_>>::new();
        for row in keys {
            let [table, constraint, column, position] = exact(row)?;
            groups.entry((identifier(table)?, identifier(constraint)?)).or_default()
                .push((key_position(position)?, identifier(column)?));
        }
        for ((table, constraint), parts) in groups {
            let table = &mut tables.get_mut(&[schema.clone(), table]).ok_or(CHANGED)?.table;
            let mut seen = BTreeSet::new();
            if parts.iter().enumerate().any(|(offset, (position, name))|
                *position != offset as i64 + 1 || !seen.insert(name) || !table.columns.iter().any(|column| &column.name == name))
            {
                table.unmodeled_unique_keys += 1;
                continue;
            }
            table.constraints.push(DdlConstraint::Unique {
                name: Some(constraint),
                columns: parts.into_iter().map(|(_, name)| name).collect(),
            });
        }
    }
    Ok(())
}

async fn read_checks(session: &Session, tables: &mut Tables) -> Result<()> {
    let (predicate, bindings) = table_predicate(tables.keys());
    let query = format!("SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CHECK_CLAUSE FROM (
        SELECT CONSTRAINT_SCHEMA AS TABLE_SCHEMA, CONSTRAINT_TABLE AS TABLE_NAME, CONSTRAINT_NAME, CHECK_CLAUSE
        FROM {}.INFORMATION_SCHEMA.CHECK_CONSTRAINTS
    ) WHERE {predicate} ORDER BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME LIMIT {}",
        quote(&session.database), KEY_LIMIT + 1);
    let checks = rows(session, query, &bindings, KEY_LIMIT).await?;
    for row in checks {
        let [schema, table, name, expression] = exact(row)?;
        let table = tables.get_mut(&[identifier(schema)?, identifier(table)?]).ok_or(CHANGED)?;
        if let Some(expression) = expression.filter(|value| !value.trim().is_empty()
            && !value.contains('\0') && value.chars().count() <= DEFAULT_SQL_LIMIT)
        {
            table.table.constraints.push(DdlConstraint::Check { name: Some(identifier(name)?), expression });
        } else {
            table.unmodeled_options += 1;
            table.unknown_checks = true;
        }
    }
    Ok(())
}

#[derive(Default)]
struct IndexParts {
    keys: Vec<(i64, String)>,
    include: Vec<String>,
    unsupported: bool,
}

async fn read_indexes(session: &Session, tables: &mut Tables) -> Result<()> {
    let hybrid: Vec<_> = tables.iter().filter_map(|(id, table)| table.hybrid.then_some(id)).collect();
    let (predicate, bindings) = table_predicate(hybrid.into_iter());
    let query = format!("SELECT TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, NAME, KEY_SEQUENCE, IS_INCLUDED_COLUMN, IS_UNIQUE, STATUS
        FROM {}.INFORMATION_SCHEMA.INDEX_COLUMNS WHERE {predicate} AND CONSTRAINT_NAME IS NULL
        ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, KEY_SEQUENCE, NAME LIMIT {}",
        quote(&session.database), COLUMN_LIMIT + 1);
    let index_rows = rows(session, query, &bindings, COLUMN_LIMIT).await?;
    let mut indexes = BTreeMap::<(ObjectName, String), IndexParts>::new();
    for row in index_rows {
        let [schema, table, name, column, sequence, included, unique, status] = exact(row)?;
        let index = indexes.entry(([identifier(schema)?, identifier(table)?], identifier(name)?)).or_default();
        index.unsupported |= unique.as_deref() != Some("NO") || status.as_deref() != Some("ACTIVE");
        let column = identifier(column)?;
        if included.as_deref() == Some("YES") {
            index.include.push(column);
        } else {
            index.keys.push((key_position(sequence)?, column));
        }
    }
    for ((table, name), index) in indexes {
        let table = &mut tables.get_mut(&table).ok_or(CHANGED)?.table;
        let mut seen = BTreeSet::new();
        if index.unsupported || index.keys.is_empty() || index.keys.iter().enumerate().any(|(offset, (position, _))|
            *position != offset as i64 + 1)
            || index.keys.iter().map(|(_, name)| name).chain(&index.include).any(|name|
                !seen.insert(name) || !table.columns.iter().any(|column| &column.name == name))
        {
            table.unmodeled_indexes += 1;
            continue;
        }
        table.indexes.push(DdlIndex {
            name, unique: false, where_sql: None, include: index.include,
            columns: index.keys.into_iter().map(|(_, column)| DdlIndexColumn { column, descending: false }).collect(),
        });
    }
    Ok(())
}

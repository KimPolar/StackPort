use super::{Conn, KeyColumn, MysqlDiagramTable, ReadError, ReadResult, TableKey, Value};
use crate::{
    model_ddl::{DdlIndex, DdlIndexColumn},
    model_ddl_export::CreatedIndex,
    mysql::structure::{index_groups, MysqlIndex},
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const INDEX_LIMIT: usize = 4_096;

#[derive(Serialize)]
pub(in crate::mysql) struct CatalogIndex {
    pub(in crate::mysql) name: String,
    pub(in crate::mysql) can_drop: bool,
    pub(in crate::mysql) fingerprint: String,
    #[serde(skip_serializing)]
    pub(in crate::mysql) definition: Option<DdlIndex>,
    #[serde(skip_serializing)]
    leading_columns: Vec<String>,
    #[serde(skip_serializing)]
    unique: bool,
}

impl CatalogIndex {
    fn read(index: MysqlIndex) -> ReadResult<Self> {
        let key_parts: Vec<_> = index
            .parts
            .iter()
            .map(|part| {
                (
                    part.column.as_deref(),
                    part.order.as_deref(),
                    part.prefix,
                    part.expression_digest.as_deref(),
                )
            })
            .collect();
        let encoded = serde_json::to_vec(&(
            &index.name,
            &index.method,
            index.unique,
            index.visible,
            &index.comment,
            &index.status,
            key_parts,
        ))
        .map_err(|_| ReadError::Shape)?;
        let mut leading_columns = Vec::new();
        if index.method == "BTREE" && index.status.is_empty() {
            for part in &index.parts {
                let Some(column) = part
                    .column
                    .as_ref()
                    .filter(|_| part.prefix.is_none() && part.expression.is_none())
                else {
                    break;
                };
                leading_columns.push(column.clone());
            }
        }
        let modelable = !index.name.eq_ignore_ascii_case("PRIMARY")
            && index.visible != Some(false)
            && index.method == "BTREE"
            && index.status.is_empty()
            && index.comment.is_empty();
        let definition = if modelable {
            let mut used = BTreeSet::new();
            let keys: Option<Vec<_>> = index
                .parts
                .iter()
                .map(|part| {
                    let name = part
                        .column
                        .as_ref()
                        .filter(|_| part.prefix.is_none() && part.expression.is_none())?;
                    let descending = match part.order.as_deref()? {
                        "A" => false,
                        "D" => true,
                        _ => return None,
                    };
                    used.insert(name.to_lowercase()).then(|| DdlIndexColumn {
                        column: name.clone(),
                        descending,
                    })
                })
                .collect();
            keys.filter(|keys| !keys.is_empty())
                .map(|columns| DdlIndex {
                    name: index.name.clone(),
                    unique: index.unique,
                    columns,
                    where_sql: None,
                    include: Vec::new(),
                })
        } else {
            None
        };
        Ok(Self {
            name: index.name,
            can_drop: definition.is_some(),
            fingerprint: format!("{:x}", Sha256::digest(encoded)),
            definition,
            leading_columns,
            unique: index.unique,
        })
    }

    pub(in crate::mysql) fn matches(&self, expected: &CreatedIndex) -> bool {
        self.definition.as_ref().is_some_and(|index| {
            index.name == expected.name
                && index.unique == expected.unique
                && index
                    .columns
                    .iter()
                    .map(|part| (part.column.to_lowercase(), part.descending))
                    .eq(expected
                        .columns
                        .iter()
                        .map(|(name, descending)| (name.to_lowercase(), *descending)))
        })
    }

    pub(in crate::mysql) fn could_be_fk_helper(&self, columns: &[String]) -> bool {
        !self.unique
            && self
                .leading_columns
                .iter()
                .map(|name| name.to_lowercase())
                .eq(columns.iter().cloned())
    }
}

pub(super) async fn read(
    connection: &mut Conn,
    tables: &mut BTreeMap<TableKey, MysqlDiagramTable>,
    keys: &[KeyColumn],
) -> ReadResult<()> {
    if tables.is_empty() {
        return Ok(());
    }
    let pairs = vec!["(CAST(? AS BINARY), CAST(? AS BINARY))"; tables.len()].join(", ");
    let scope = format!("(CAST(TABLE_SCHEMA AS BINARY), CAST(TABLE_NAME AS BINARY)) IN ({pairs})");
    let parameters = tables
        .keys()
        .flat_map(|(schema, name)| [Value::from(schema.as_str()), Value::from(name.as_str())])
        .collect();
    let indexes = index_groups(connection, &scope, parameters, 0, INDEX_LIMIT + 1).await?;
    if indexes.len() > INDEX_LIMIT {
        return Err(ReadError::InvalidQuery(
            "관계도에 표시할 인덱스가 4,096개를 넘습니다.".into(),
        ));
    }
    for (schema, name, index) in indexes {
        let table = tables.get_mut(&(schema, name)).ok_or(ReadError::Shape)?;
        let mut index = CatalogIndex::read(index)?;
        if index.definition.as_ref().is_some_and(|definition| {
            definition.columns.iter().any(|part| {
                !table.diagram.columns.iter().any(|column| {
                    column.name == part.column && column.has_unmodeled_options != Some(true)
                })
            })
        }) {
            index.definition = None;
            index.can_drop = false;
        }
        table.index_catalog.push(index);
    }
    protect_key_indexes(tables, keys);
    for table in tables.values_mut() {
        table.diagram.indexes = table
            .index_catalog
            .iter()
            .filter_map(|index| index.definition.clone())
            .collect();
        table.diagram.unmodeled_indexes = table
            .index_catalog
            .iter()
            .filter(|index| {
                index.definition.is_none() && !index.name.eq_ignore_ascii_case("PRIMARY")
            })
            .count();
    }
    Ok(())
}

fn protect_key_indexes(tables: &mut BTreeMap<TableKey, MysqlDiagramTable>, keys: &[KeyColumn]) {
    let mut groups = BTreeMap::new();
    for key in keys {
        let (from, to) = groups
            .entry((&key.source, &key.target, &key.constraint))
            .or_insert_with(|| (Vec::new(), Vec::new()));
        from.push(key.column.to_lowercase());
        to.push(key.target_column.as_deref().map(str::to_lowercase));
    }
    for ((source, target, _), (from, to)) in groups {
        if let Some(table) = tables.get_mut(source) {
            protect_only_supporting_index(table, &from);
        }
        if let (Some(table), Some(to)) = (
            tables.get_mut(target),
            to.into_iter().collect::<Option<Vec<_>>>(),
        ) {
            protect_only_supporting_index(table, &to);
        }
    }
    for table in tables.values_mut() {
        if let Some(column) = table
            .diagram
            .columns
            .iter()
            .find(|column| column.identity.is_some())
        {
            protect_only_supporting_index(table, &[column.name.to_lowercase()]);
        }
    }
}

fn protect_only_supporting_index(table: &mut MysqlDiagramTable, columns: &[String]) {
    let mut choices = table.index_catalog.iter_mut().filter(|index| {
        index.leading_columns.len() >= columns.len()
            && index
                .leading_columns
                .iter()
                .zip(columns)
                .all(|(column, expected)| column.to_lowercase() == *expected)
    });
    if let Some(index) = choices.next() {
        if choices.next().is_none() {
            index.can_drop = false;
        }
    }
}

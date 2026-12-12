use super::{
    compile_index_changes, create_table, create_table_sql, created_constraints, engine_dialect,
    foreign_key_columns, foreign_key_sql, indexes, partition_index_requests, quoted, split_model_changes,
    table_metadata, CreatedIndex, ModelDdlChange, ModelDdlStep, ModelIndexChange,
};
use crate::{schema_model::ModelIdentity, ModelDefinition, ModelEngine, Result};
use std::collections::{HashMap, HashSet};

pub(crate) struct PostgresModelCreate {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) label: String,
    pub(crate) sql: String,
    pub(crate) primary_name: Option<String>,
    pub(crate) columns: Vec<CreatedColumn>,
    pub(crate) constraints: Vec<super::CreatedConstraint>,
    pub(crate) indexes: Vec<CreatedIndex>,
    pub(crate) foreign_keys: Vec<CreatedForeignKey>,
    pub(crate) comments: Vec<String>,
}

pub(crate) struct CreatedColumn {
    pub(crate) name: String,
    pub(crate) not_null: bool,
    pub(crate) has_default: Option<bool>,
    pub(crate) primary_position: i32,
    pub(crate) comment: Option<String>,
    pub(crate) identity: Option<ModelIdentity>,
}

pub(crate) struct CreatedForeignKey {
    pub(crate) target: (String, String),
    pub(crate) from: Vec<String>,
    pub(crate) to: Vec<String>,
    pub(crate) name: Option<String>,
    pub(crate) on_delete: String,
    pub(crate) on_update: String,
    pub(crate) sql: String,
}

impl PostgresModelCreate {
    pub(crate) fn finish_sql(&self) -> impl Iterator<Item = &str> {
        self.indexes
            .iter()
            .map(|index| index.sql.as_str())
            .chain(self.foreign_keys.iter().map(|key| key.sql.as_str()))
            .chain(self.comments.iter().map(String::as_str))
    }
}

pub(crate) fn postgres_model_steps(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
) -> Result<(Vec<PostgresModelCreate>, Vec<ModelDdlStep>, Vec<ModelIndexChange>)> {
    let engine = ModelEngine::Postgres;
    if changes.is_empty() || changes.len() > 30_000 {
        return Err("대상 엔진과 변경 항목을 확인하세요.".into());
    }
    let (index_requests, table_requests) = partition_index_requests(changes);
    let (selected, alterations) = split_model_changes(document, &table_requests, engine)?;
    let by_id: HashMap<_, _> = document
        .entities
        .iter()
        .map(|entity| (entity.id, entity))
        .collect();
    let mut names = HashSet::new();
    let new_entities = selected.iter().map(|entity| entity.id).collect();
    for entity in &selected {
        let schema = entity.schema.as_deref().unwrap_or("public");
        if schema.starts_with("pg_") || schema == "information_schema" {
            return Err("PostgreSQL 사용자 스키마를 선택하세요.".into());
        }
        indexes::claim_namespace(&mut names, schema, entity, engine)?;
    }
    let mut created = Vec::with_capacity(selected.len());
    for entity in selected {
        let table = create_table(entity, engine, engine_dialect(engine))?;
        let mut foreign_keys = Vec::new();
        for relation in document
            .relationships
            .iter()
            .filter(|relation| relation.source == entity.id)
        {
            let other = by_id[&relation.target];
            let target = table_metadata(other, engine)?;
            let (from, to) = foreign_key_columns(&table, &target, relation, engine)?;
            let definition = foreign_key_sql(&table, &target.name, relation, &from, &to, engine)?;
            foreign_keys.push(CreatedForeignKey {
                target: (target.schema.to_owned(), other.name.clone()),
                from: from.iter().map(|column| column.name.clone()).collect(),
                to: to.iter().map(|column| column.name.clone()).collect(),
                name: relation.name.clone(),
                on_delete: relation
                    .on_delete
                    .clone()
                    .unwrap_or_else(|| "NO ACTION".into()),
                on_update: relation
                    .on_update
                    .clone()
                    .unwrap_or_else(|| "NO ACTION".into()),
                sql: format!("ALTER TABLE {} ADD {definition};", table.name),
            });
        }
        let mut comments = Vec::new();
        let columns = entity
            .columns
            .iter()
            .map(|column| {
                if let Some(comment) = &column.comment {
                    comments.push(column_comment(
                        &format!("{}.{}", table.name, quoted(&column.name)),
                        comment,
                    ));
                }
                let primary_position = table
                    .primary
                    .iter()
                    .position(|key| key.id == column.id)
                    .map_or(0, |index| index as i32 + 1);
                let serial = matches!(
                    column.data_type.trim().to_ascii_uppercase().as_str(),
                    "SERIAL" | "SMALLSERIAL" | "BIGSERIAL" | "SERIAL2" | "SERIAL4" | "SERIAL8"
                );
                CreatedColumn {
                    name: column.name.clone(),
                    not_null: column.required
                        || serial
                        || primary_position > 0
                        || column.identity.is_some(),
                    identity: column.identity,
                    has_default: if serial {
                        Some(true)
                    } else if column.identity.is_none() && column.default_sql.is_none() {
                        Some(false)
                    } else {
                        None
                    },
                    primary_position,
                    comment: column.comment.clone().filter(|comment| !comment.is_empty()),
                }
            })
            .collect();
        created.push(PostgresModelCreate {
            schema: table.schema.to_owned(),
            table: entity.name.clone(),
            sql: create_table_sql(&table, ""),
            label: table.name,
            primary_name: entity
                .primary_key_name
                .clone()
                .filter(|_| !table.primary.is_empty()),
            columns,
            constraints: created_constraints::expected(entity),
            indexes: table.indexes,
            foreign_keys,
            comments,
        });
    }
    let indexes = compile_index_changes(engine, index_requests, &by_id, &new_entities, &mut names)?;
    Ok((created, alterations, indexes))
}

pub(super) fn column_comment(column: &str, comment: &str) -> String {
    let literal = comment.replace('\\', "\\\\").replace('\'', "''");
    format!("COMMENT ON COLUMN {column} IS E'{literal}';")
}

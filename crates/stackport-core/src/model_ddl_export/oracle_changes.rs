use super::{
    compile_index_changes, create_table, create_table_sql, engine_dialect, foreign_key_columns,
    foreign_key_sql, oracle_generation, partition_index_requests, quoted, split_model_changes,
    table_metadata, ModelDdlChange, ModelIndexChange,
};
use crate::schema_model::ModelTableConstraint;
use crate::{ModelDefinition, ModelEngine, Result};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(crate) fn oracle_change_sql(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
    existing_keys: &HashMap<Uuid, Vec<Vec<Uuid>>>,
) -> Result<String> {
    let engine = ModelEngine::Oracle;
    let dialect = engine_dialect(engine);
    let (index_requests, table_requests) = partition_index_requests(changes);
    let (selected, columns) = split_model_changes(document, &table_requests, engine)?;
    let entities = document
        .entities
        .iter()
        .map(|entity| (entity.id, entity))
        .collect::<HashMap<_, _>>();
    let new_entities = selected
        .iter()
        .map(|entity| entity.id)
        .collect::<HashSet<_>>();
    let mut namespace = oracle_generation::Namespace::default();
    let mut new_indexes = HashSet::new();
    let mut tables = Vec::new();
    for entity in selected {
        let table = create_table(entity, engine, dialect)?;
        namespace.table(entity, &table)?;
        new_indexes.extend(
            table
                .indexes
                .iter()
                .map(|index| (table.schema, index.name.clone())),
        );
        new_indexes.extend(
            entity
                .primary_key_name
                .iter()
                .chain(entity.constraints.iter().filter_map(|rule| match rule {
                    ModelTableConstraint::Unique { name, .. } => name.as_ref(),
                    _ => None,
                }))
                .map(|name| (table.schema, name.clone())),
        );
        tables.push((entity, table));
    }
    let indexes = compile_index_changes(
        engine,
        index_requests,
        &entities,
        &new_entities,
        &mut new_indexes,
    )?;
    let mut links = Vec::new();
    let mut comments = Vec::new();
    for (entity, table) in &tables {
        for relation in document
            .relationships
            .iter()
            .filter(|relation| relation.source == entity.id)
        {
            let target = entities[&relation.target];
            let mut target_table = table_metadata(target, engine)?;
            if !new_entities.contains(&target.id) {
                target_table.keys = existing_keys.get(&target.id).cloned().ok_or_else(|| {
                    format!(
                        "{}의 참조 대상 {}을 비교 범위에서 확인하거나 생성 항목에 포함하세요.",
                        table.name, target_table.name
                    )
                })?;
            }
            let (from, to) = foreign_key_columns(table, &target_table, relation, engine)?;
            oracle_generation::validate_foreign_key(
                &format!("{} → {}", table.name, target_table.name),
                relation,
                &from,
            )?;
            if let Some(name) = &relation.name {
                namespace.constraint(table.schema, name)?;
            }
            let definition =
                foreign_key_sql(table, &target_table.name, relation, &from, &to, engine)?;
            links.push(format!("ALTER TABLE {} ADD {definition};", table.name));
        }
        for column in &entity.columns {
            if let Some(comment) = &column.comment {
                let name = format!("{}.{}", table.name, quoted(&column.name));
                comments.push(oracle_generation::column_comment(&name, comment)?);
            }
        }
    }
    oracle_generation::script(
        std::iter::once("-- Oracle commits DDL statements independently. Stop on the first error and compare the schema again.".into())
            .chain(tables.iter().map(|(_, table)| create_table_sql(table, "")))
            .chain(columns.into_iter().map(|step| step.sql(engine)))
            .chain(tables.iter().flat_map(|(_, table)| &table.indexes).map(|index| index.sql.clone()))
            .chain(indexes.iter().flat_map(ModelIndexChange::statements))
            .chain(links)
            .chain(comments),
    )
}

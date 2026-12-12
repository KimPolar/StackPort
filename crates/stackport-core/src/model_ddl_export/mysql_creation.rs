use super::{
    create_table, create_table_sql, created_constraints, engine_dialect, foreign_key_columns,
    foreign_key_sql, mysql_change_script, mysql_generation, split_model_changes, table_metadata,
    CreatedIndex, ModelDdlStep,
};
use crate::{schema_model::ModelIdentity, ModelDdlChange, ModelDefinition, ModelEngine, Result};
use std::collections::{HashMap, HashSet};

pub(crate) struct MysqlModelCreate {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) label: String,
    pub(crate) sql: String,
    pub(crate) key_sql: Option<String>,
    pub(crate) columns: Vec<CreatedColumn>,
    pub(crate) constraints: Vec<super::CreatedConstraint>,
    pub(crate) indexes: Vec<CreatedIndex>,
    pub(crate) keys: Vec<CreatedKey>,
}

pub(crate) struct CreatedColumn {
    pub(crate) name: String,
    pub(crate) not_null: bool,
    pub(crate) primary_position: i64,
    pub(crate) default_present: bool,
    pub(crate) comment: Option<String>,
    pub(crate) identity: Option<ModelIdentity>,
}

pub(crate) struct CreatedKey {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) name: Option<String>,
    pub(crate) pairs: Vec<(String, String)>,
    pub(crate) on_update: Option<String>,
    pub(crate) on_delete: Option<String>,
}

pub(crate) fn mysql_model_steps(
    document: &ModelDefinition,
    engine: ModelEngine,
    changes: &[ModelDdlChange],
) -> Result<(Vec<MysqlModelCreate>, Vec<ModelDdlStep>)> {
    if changes.is_empty() || changes.len() > 30_000 {
        return Err("대상 엔진과 변경 항목을 확인하세요.".into());
    }
    let (selected, alterations) = split_model_changes(document, changes, engine)?;
    let by_id: HashMap<_, _> = document
        .entities
        .iter()
        .map(|item| (item.id, item))
        .collect();
    let mut names = HashSet::new();
    let mut mysql_key_names = HashSet::new();
    let mut created = Vec::with_capacity(selected.len());
    for entity in selected {
        let table = create_table(entity, engine, engine_dialect(engine))?;
        if !names.insert((table.schema, &entity.name)) {
            return Err(format!("출력 스키마에서 {} 이름이 중복됩니다.", table.name));
        }
        let mut keys = Vec::new();
        let mut clauses = Vec::new();
        for relation in document
            .relationships
            .iter()
            .filter(|key| key.source == entity.id)
        {
            let referenced = by_id[&relation.target];
            let target = table_metadata(referenced, engine)?;
            let (from, to) = foreign_key_columns(&table, &target, relation, engine)?;
            let label = format!("{} → {}", table.name, target.name);
            mysql_generation::validate_foreign_key(
                engine,
                &label,
                &from,
                [&relation.on_delete, &relation.on_update],
            )?;
            if let Some(name) = &relation.name {
                if engine == ModelEngine::Mysql
                    && !mysql_key_names.insert((table.schema, name.to_lowercase()))
                {
                    return Err(format!(
                        "{label} 관계의 외래 키 이름이 같은 데이터베이스에서 중복됩니다."
                    ));
                }
            }
            clauses.push(format!(
                "ADD {}",
                foreign_key_sql(&table, &target.name, relation, &from, &to, engine)?
            ));
            keys.push(CreatedKey {
                schema: target.schema.to_owned(),
                table: referenced.name.clone(),
                name: relation.name.clone(),
                pairs: from
                    .iter()
                    .zip(to)
                    .map(|(source, target)| (source.name.clone(), target.name.clone()))
                    .collect(),
                on_update: relation.on_update.clone(),
                on_delete: relation.on_delete.clone(),
            });
        }
        let columns = entity
            .columns
            .iter()
            .map(|column| CreatedColumn {
                name: column.name.clone(),
                not_null: column.required || column.primary_key || column.identity.is_some(),
                identity: column.identity,
                primary_position: table
                    .primary
                    .iter()
                    .position(|key| key.id == column.id)
                    .map_or(0, |index| index as i64 + 1),
                default_present: column
                    .default_sql
                    .as_ref()
                    .is_some_and(|value| !value.trim().eq_ignore_ascii_case("NULL")),
                comment: column.comment.clone().filter(|comment| !comment.is_empty()),
            })
            .collect();
        created.push(MysqlModelCreate {
            schema: table.schema.to_owned(),
            table: entity.name.clone(),
            sql: create_table_sql(&table, " ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4"),
            key_sql: (!clauses.is_empty())
                .then(|| format!("ALTER TABLE {}\n  {};", table.name, clauses.join(",\n  "))),
            label: table.name,
            columns,
            constraints: created_constraints::expected(entity),
            indexes: table.indexes,
            keys,
        });
    }
    Ok((created, alterations))
}

pub(crate) fn mysql_model_script(
    tables: &[MysqlModelCreate],
    alterations: impl IntoIterator<Item = String>,
) -> Result<String> {
    let keys = tables.iter().filter_map(|table| table.key_sql.clone());
    let enforce_keys = tables.iter().any(|table| table.key_sql.is_some());
    mysql_change_script(
        enforce_keys.then_some("SET @stackport_model_fk_checks = @@SESSION.foreign_key_checks;\nSET SESSION foreign_key_checks = 1;".to_owned())
            .into_iter()
            .chain(tables.iter().map(|table| table.sql.clone()))
            .chain(keys)
            .chain(alterations)
            .chain(enforce_keys.then_some("SET SESSION foreign_key_checks = @stackport_model_fk_checks;\nSET @stackport_model_fk_checks = NULL;".to_owned())),
    )
}

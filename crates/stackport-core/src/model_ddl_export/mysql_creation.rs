use super::{
    compile_index_changes, create_table, create_table_sql, created_constraints, engine_dialect,
    foreign_key_columns, foreign_key_sql, mysql_change_script, mysql_generation, partition_index_requests,
    split_model_changes, table_metadata, CreatedIndex, ModelDdlStep, ModelIndexChange,
};
use crate::{schema_model::ModelIdentity, ModelDdlChange, ModelDefinition, ModelEngine, Result};
use std::collections::{BTreeMap, HashMap, HashSet};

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

#[derive(Default)]
pub(crate) struct MysqlModelAlter {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) columns: Vec<ModelDdlStep>,
    pub(crate) indexes: Vec<ModelIndexChange>,
    pub(crate) implicit_index_drops: Vec<String>,
}

impl MysqlModelAlter {
    pub(crate) fn sql(&self) -> String {
        let clauses = self.columns.iter().map(|step| step.clause.clone())
            .chain(self.indexes.iter().flat_map(ModelIndexChange::mysql_clauses))
            .collect::<Vec<_>>().join(",\n  ");
        let schema = crate::mysql::quoted(&self.schema);
        let table = crate::mysql::quoted(&self.table);
        let label = if self.schema.is_empty() { table } else { format!("{schema}.{table}") };
        let algorithm = if self.indexes.is_empty() { "INSTANT" } else { "INPLACE" };
        format!("ALTER TABLE {label}\n  {clauses},\n  ALGORITHM={algorithm};")
    }

    pub(crate) fn script(&self, engine: ModelEngine) -> Vec<String> {
        if self.indexes.is_empty() {
            self.columns.iter().map(|change| change.sql(engine)).collect()
        } else {
            vec![self.reviewed_sql()]
        }
    }

    pub(crate) fn reviewed_sql(&self) -> String {
        let sql = self.sql();
        if self.implicit_index_drops.is_empty() {
            return sql;
        }
        let names = self.implicit_index_drops.iter().map(|name| {
            let safe: String = name.chars().filter(|character| !character.is_control()).collect();
            crate::mysql::quoted(&safe)
        }).collect::<Vec<_>>().join(", ");
        format!("-- 기존 외래 키 보조 인덱스가 자동으로 정리될 수 있습니다. {names}\n{sql}")
    }
}

pub(crate) fn mysql_model_steps(
    document: &ModelDefinition,
    engine: ModelEngine,
    changes: &[ModelDdlChange],
) -> Result<(Vec<MysqlModelCreate>, Vec<MysqlModelAlter>)> {
    if changes.is_empty() || changes.len() > 30_000 {
        return Err("대상 엔진과 변경 항목을 확인하세요.".into());
    }
    let (index_requests, table_requests) = partition_index_requests(changes);
    let (selected, columns) = split_model_changes(document, &table_requests, engine)?;
    let by_id: HashMap<_, _> = document
        .entities
        .iter()
        .map(|item| (item.id, item))
        .collect();
    let mut names = HashSet::new();
    let mut mysql_key_names = HashSet::new();
    let new_entities = selected.iter().map(|entity| entity.id).collect();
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
    let indexes = compile_index_changes(engine, index_requests, &by_id, &new_entities, &mut HashSet::new())?;
    let mut alterations = BTreeMap::new();
    for column in columns {
        alterations.entry((column.schema.clone(), column.table.clone())).or_insert_with(MysqlModelAlter::default).columns.push(column);
    }
    for index in indexes {
        alterations.entry((index.schema.clone(), index.table.clone())).or_insert_with(MysqlModelAlter::default).indexes.push(index);
    }
    Ok((created, alterations.into_iter().map(|((schema, table), change)| MysqlModelAlter { schema, table, ..change }).collect()))
}

pub(crate) fn mysql_model_script(
    tables: &[MysqlModelCreate],
    alterations: impl IntoIterator<Item = String>,
    indexes_changed: bool,
) -> Result<String> {
    let keys = tables.iter().filter_map(|table| table.key_sql.clone());
    let enforce_keys = indexes_changed || tables.iter().any(|table| table.key_sql.is_some());
    mysql_change_script(
        enforce_keys.then_some("SET @stackport_model_fk_checks = @@SESSION.foreign_key_checks;\nSET SESSION foreign_key_checks = 1;".to_owned())
            .into_iter()
            .chain(tables.iter().map(|table| table.sql.clone()))
            .chain(keys)
            .chain(alterations)
            .chain(enforce_keys.then_some("SET SESSION foreign_key_checks = @stackport_model_fk_checks;\nSET @stackport_model_fk_checks = NULL;".to_owned())),
    )
}

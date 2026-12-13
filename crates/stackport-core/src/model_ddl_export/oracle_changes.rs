use super::{
    compile_index_changes, create_table, create_table_sql,
    created_constraints::{self, CreatedConstraint},
    engine_dialect, foreign_key_columns, foreign_key_sql, oracle_generation,
    partition_index_requests, quoted, split_model_changes, table_metadata, ModelDdlChange,
    ModelDdlOperation,
};
use crate::{
    model_ddl::{DdlIndex, DdlIndexColumn},
    schema_model::{ModelColumn, ModelIdentity, ModelTableConstraint},
};
use crate::{ModelDefinition, ModelEngine, Result};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

pub(crate) struct OracleChangePlan {
    pub(crate) steps: Vec<OracleDdlStep>,
}

impl OracleChangePlan {
    pub(crate) fn script(&self) -> Result<String> {
        oracle_generation::script(std::iter::once(
            "-- Oracle commits DDL statements independently. Stop on the first error and compare the schema again.".into(),
        ).chain(self.steps.iter().map(|step| step.sql.clone())))
    }
}

pub(crate) struct OracleDdlStep {
    pub(crate) table: String,
    pub(crate) sql: String,
    pub(crate) effect: OracleDdlEffect,
}

pub(crate) struct OracleColumnShape {
    pub(crate) name: String,
    pub(crate) data_type: String,
    pub(crate) required: bool,
    pub(crate) identity: Option<ModelIdentity>,
    pub(crate) default_sql: Option<String>,
}

impl From<&ModelColumn> for OracleColumnShape {
    fn from(column: &ModelColumn) -> Self {
        Self {
            name: column.name.clone(),
            data_type: column.data_type.clone(),
            required: column.required || column.primary_key || column.identity.is_some(),
            identity: column.identity,
            default_sql: column.default_sql.clone(),
        }
    }
}

pub(crate) enum OracleDdlEffect {
    CreateTable {
        columns: Vec<OracleColumnShape>,
        primary: Vec<String>,
        primary_name: Option<String>,
        constraints: Vec<CreatedConstraint>,
    },
    AddColumn(OracleColumnShape),
    Default {
        column: String,
        value: Option<String>,
    },
    CreateIndex(DdlIndex),
    DropIndex(String),
    ForeignKey {
        name: Option<String>,
        target_schema: String,
        target_table: String,
        columns: Vec<(String, String)>,
        on_delete: String,
    },
    Comment {
        column: String,
        text: String,
    },
}

pub(crate) fn oracle_change_plan(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
    existing_keys: &HashMap<Uuid, Vec<Vec<Uuid>>>,
) -> Result<OracleChangePlan> {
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
            links.push(OracleDdlStep {
                table: entity.name.clone(),
                sql: format!("ALTER TABLE {} ADD {definition};", table.name),
                effect: OracleDdlEffect::ForeignKey {
                    name: relation.name.clone(),
                    target_schema: target_table.schema.into(),
                    target_table: target.name.clone(),
                    columns: from
                        .iter()
                        .zip(&to)
                        .map(|(left, right)| (left.name.clone(), right.name.clone()))
                        .collect(),
                    on_delete: relation
                        .on_delete
                        .as_deref()
                        .filter(|action| matches!(*action, "CASCADE" | "SET NULL"))
                        .unwrap_or("NO ACTION")
                        .into(),
                },
            });
        }
        for column in &entity.columns {
            if let Some(comment) = &column.comment {
                let name = format!("{}.{}", table.name, quoted(&column.name));
                comments.push(OracleDdlStep {
                    table: entity.name.clone(),
                    sql: oracle_generation::column_comment(&name, comment)?,
                    effect: OracleDdlEffect::Comment {
                        column: column.name.clone(),
                        text: comment.clone(),
                    },
                });
            }
        }
    }
    let mut steps = tables
        .iter()
        .map(|(entity, table)| OracleDdlStep {
            table: entity.name.clone(),
            sql: create_table_sql(table, ""),
            effect: OracleDdlEffect::CreateTable {
                columns: entity.columns.iter().map(OracleColumnShape::from).collect(),
                primary: table
                    .primary
                    .iter()
                    .map(|column| column.name.clone())
                    .collect(),
                primary_name: entity.primary_key_name.clone(),
                constraints: created_constraints::expected(entity),
            },
        })
        .collect::<Vec<_>>();
    let table_entities = document
        .entities
        .iter()
        .map(|entity| {
            (
                (entity.schema.as_deref().unwrap_or(""), entity.name.as_str()),
                entity,
            )
        })
        .collect::<HashMap<_, _>>();
    for step in columns {
        let entity = table_entities
            .get(&(step.schema.as_str(), step.table.as_str()))
            .ok_or("Oracle 모델 변경 테이블을 찾을 수 없습니다.")?;
        let column = entity
            .columns
            .iter()
            .find(|column| column.name == step.column)
            .ok_or("Oracle 모델 변경 열을 찾을 수 없습니다.")?;
        let effect = match &step.operation {
            ModelDdlOperation::AddColumn => OracleDdlEffect::AddColumn(column.into()),
            ModelDdlOperation::ChangeDefault { .. } => OracleDdlEffect::Default {
                column: column.name.clone(),
                value: column.default_sql.clone(),
            },
        };
        steps.push(OracleDdlStep {
            sql: step.sql(engine),
            table: step.table,
            effect,
        });
    }
    for (entity, table) in &tables {
        steps.extend(
            table
                .indexes
                .iter()
                .map(|index| index_step(&entity.name, index)),
        );
    }
    for change in indexes {
        if let Some(sql) = change.drop_sql() {
            steps.push(OracleDdlStep {
                table: change.table.clone(),
                sql,
                effect: OracleDdlEffect::DropIndex(change.name.clone()),
            });
        }
        if let Some(index) = &change.create {
            steps.push(index_step(&change.table, index));
        }
    }
    steps.extend(links);
    steps.extend(comments);
    Ok(OracleChangePlan { steps })
}

fn index_step(table: &str, index: &super::CreatedIndex) -> OracleDdlStep {
    OracleDdlStep {
        table: table.into(),
        sql: index.sql.clone(),
        effect: OracleDdlEffect::CreateIndex(DdlIndex {
            name: index.name.clone(),
            unique: index.unique,
            where_sql: None,
            include: Vec::new(),
            columns: index
                .columns
                .iter()
                .map(|(column, descending)| DdlIndexColumn {
                    column: column.clone(),
                    descending: *descending,
                })
                .collect(),
        }),
    }
}

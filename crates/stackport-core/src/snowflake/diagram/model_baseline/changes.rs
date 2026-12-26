use super::{quote, DdlConstraint, Manager, SnowflakeDiagramTable, SnowflakeModelBaseline};
use crate::{
    model_ddl_export::{
        engine_dialect,
        snowflake_generation::{
            self as ddl, ExistingSnowflakeTable, SnowflakeDdlEffect, SnowflakeDdlStep,
        },
    },
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelColumn, ModelEntity, ModelIndex, ModelKind, ModelTableConstraint},
    snowflake::string_literal,
    sql_file::validate_definition,
    ModelDefinition, ModelEngine, Result,
};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum SnowflakeModelChange {
    CreateTable {
        entity: Uuid,
    },
    AddColumn {
        entity: Uuid,
        column: Uuid,
    },
    ChangeComment {
        entity: Uuid,
        column: Uuid,
    },
    SetIndex {
        entity: Uuid,
        index: Uuid,
        replace: bool,
    },
}

#[derive(Default)]
struct Alterations {
    additions: HashSet<Uuid>,
    comments: HashSet<Uuid>,
    indexes: HashSet<Uuid>,
}

impl Manager {
    pub async fn preview_model_changes(
        &self,
        id: &str,
        project_id: &str,
        schema: String,
        fingerprint: &str,
        document: ModelDefinition,
        changes: Vec<SnowflakeModelChange>,
    ) -> Result<String> {
        let snapshot = self.model_baseline(id, project_id, schema).await?;
        if snapshot.fingerprint != fingerprint {
            return Err("Snowflake 스키마 정의가 달라졌습니다. 다시 비교하세요.".into());
        }
        tokio::task::spawn_blocking(move || snapshot.change_script(&document, &changes))
            .await
            .map_err(|_| "Snowflake 변경 SQL을 준비할 수 없습니다.")?
    }
}

impl SnowflakeModelBaseline {
    fn change_script(
        &self,
        document: &ModelDefinition,
        changes: &[SnowflakeModelChange],
    ) -> Result<String> {
        Self::script(&self.change_steps(document, changes)?)
    }

    pub(super) fn change_steps(
        &self,
        document: &ModelDefinition,
        changes: &[SnowflakeModelChange],
    ) -> Result<Vec<SnowflakeDdlStep>> {
        document.encode(false)?;
        if document.engine != Some(ModelEngine::Snowflake)
            || !matches!(document.kind, ModelKind::Physical | ModelKind::Hybrid)
            || changes.is_empty()
            || changes.len() > 30_000
        {
            return Err("Snowflake 물리 모델과 변경 항목을 확인하세요.".into());
        }
        let occupied = self
            .occupied_names
            .as_ref()
            .ok_or("스키마의 개체 이름을 확인할 수 없습니다. 다시 비교하세요.")?;
        let live: HashMap<_, _> = self
            .tables
            .iter()
            .filter(|table| {
                table.source.schema == self.schema
                    && self
                        .coverage
                        .get(&table.id)
                        .is_some_and(|scope| scope.complete_definition)
            })
            .map(|table| (table.source.name.as_str(), table))
            .collect();
        let mut create = HashSet::new();
        let mut alter = HashMap::<Uuid, Alterations>::new();
        for change in changes {
            let inserted = match *change {
                SnowflakeModelChange::CreateTable { entity } => create.insert(entity),
                SnowflakeModelChange::AddColumn { entity, column } => {
                    alter.entry(entity).or_default().additions.insert(column)
                }
                SnowflakeModelChange::ChangeComment { entity, column } => {
                    alter.entry(entity).or_default().comments.insert(column)
                }
                SnowflakeModelChange::SetIndex {
                    entity,
                    index,
                    replace: false,
                } => alter.entry(entity).or_default().indexes.insert(index),
                SnowflakeModelChange::SetIndex { replace: true, .. } => {
                    return Err("새 하이브리드 보조 인덱스를 선택하세요.".into())
                }
            };
            if !inserted {
                return Err("같은 변경 항목을 한 번만 선택하세요.".into());
            }
        }

        let mut names = HashSet::new();
        let mut selected = HashSet::new();
        let mut steps = Vec::new();
        for entity in &document.entities {
            if entity.schema.as_deref().unwrap_or("PUBLIC") != self.schema {
                continue;
            }
            if !names.insert(entity.name.as_str()) {
                return Err("비교할 스키마에 같은 이름의 엔터티가 있습니다.".into());
            }
            if create.contains(&entity.id) {
                if occupied.contains(&entity.name) || alter.contains_key(&entity.id) {
                    return Err(format!(
                        "{} 이름이 사용 중이거나 별도 변경과 함께 선택되었습니다.",
                        quote(&entity.name)
                    ));
                }
                selected.insert(entity.id);
            } else if let Some(request) = alter.remove(&entity.id) {
                let table = live
                    .get(entity.name.as_str())
                    .filter(|table| table.hybrid == entity.snowflake_hybrid)
                    .ok_or("종류와 정의를 확인한 Snowflake 테이블을 선택하세요.")?;
                let (_, name) = ddl::qualified_table(entity)?;
                let target = format!("{}.{name}", quote(&self.database));
                steps.extend(request.steps(document, entity, &table.table, &target)?);
            }
        }
        if !alter.is_empty() || create != selected {
            return Err("비교 중인 스키마에 있는 모델 엔터티만 선택하세요.".into());
        }
        if !create.is_empty() {
            let existing = live
                .into_iter()
                .map(|(name, table)| (name, reference_keys(table)))
                .collect();
            steps.extend(ddl::selected_creations(
                document,
                &self.database,
                &self.schema,
                &create,
                &existing,
            )?);
        }
        Ok(steps)
    }

    pub(super) fn script(steps: &[SnowflakeDdlStep]) -> Result<String> {
        let statements: Vec<_> = steps.iter().map(|step| step.sql.as_str()).collect();
        let sql = format!(
            "-- Snowflake DDL statements commit independently. Stop on error and compare the schema again.\n{}\n",
            statements.join("\n\n")
        );
        validate_definition(&sql)?;
        Ok(sql)
    }
}

pub(super) fn reference_keys(live: &SnowflakeDiagramTable) -> ExistingSnowflakeTable {
    let mut primary: Vec<_> = live
        .table
        .columns
        .iter()
        .filter(|column| column.primary_key_position > 0)
        .collect();
    primary.sort_by_key(|column| column.primary_key_position);
    let mut keys = Vec::new();
    if !primary.is_empty() {
        keys.push(
            primary
                .into_iter()
                .map(|column| column.name.clone())
                .collect(),
        );
    }
    keys.extend(live.table.constraints.iter().filter_map(|rule| match rule {
        DdlConstraint::Unique { columns, .. } => Some(columns.clone()),
        _ => None,
    }));
    ExistingSnowflakeTable {
        hybrid: live.hybrid,
        keys,
    }
}

impl Alterations {
    fn steps(
        mut self,
        document: &ModelDefinition,
        entity: &ModelEntity,
        table: &DiagramTable,
        target: &str,
    ) -> Result<Vec<SnowflakeDdlStep>> {
        let mut steps = Vec::new();
        let live_columns: HashMap<_, _> = table
            .columns
            .iter()
            .map(|column| (column.name.as_str(), column))
            .collect();
        let mut available = HashMap::new();
        let mut primary: Vec<_> = entity
            .columns
            .iter()
            .filter(|column| column.primary_key)
            .collect();
        primary.sort_by_key(|column| column.primary_key_position.unwrap_or(u32::MAX));
        for column in &entity.columns {
            let current = live_columns.get(column.name.as_str()).copied();
            if self.additions.remove(&column.id) {
                if current.is_some()
                    || column.required
                    || column.primary_key
                    || column.identity.is_some()
                    || column.default_sql.is_some()
                    || constrained(document, entity, column.id)
                {
                    return Err(format!(
                        "{target}에 추가할 열은 NULL을 허용해야 하며 키, 기본값, 자동 증가를 지정할 수 없습니다."
                    ));
                }
                let definition =
                    ddl::column(column, target, engine_dialect(ModelEngine::Snowflake))?;
                steps.push(SnowflakeDdlStep {
                    table: entity.name.clone(),
                    sql: format!("ALTER TABLE {target} ADD COLUMN {definition};"),
                    effect: SnowflakeDdlEffect::AddColumn { column: column.id },
                });
                available.insert(column.id, column.data_type.as_str());
            }
            if let Some(live) = current {
                available.insert(column.id, live.declared_type.as_str());
            }
            if self.comments.remove(&column.id) {
                let live = current.ok_or("주석을 변경할 열을 찾을 수 없습니다.")?;
                let position = primary
                    .iter()
                    .position(|field| field.id == column.id)
                    .map_or(0, |index| (index + 1) as i64);
                steps.push(SnowflakeDdlStep {
                    table: entity.name.clone(),
                    sql: comment_sql(target, column, live, position)?,
                    effect: SnowflakeDdlEffect::ChangeComment { column: column.id },
                });
            }
        }
        let mut keys = HashSet::new();
        for index in &entity.indexes {
            if self.indexes.remove(&index.id) {
                check_index(table, index, entity, &available, &mut keys)?;
                steps.push(SnowflakeDdlStep {
                    table: entity.name.clone(),
                    sql: ddl::index_sql(entity, index, &quote(&index.name), target)?,
                    effect: SnowflakeDdlEffect::CreateIndex { index: index.id },
                });
            }
        }
        if !self.additions.is_empty() || !self.comments.is_empty() || !self.indexes.is_empty() {
            return Err(format!(
                "{target}의 선택한 열 또는 인덱스를 찾을 수 없습니다."
            ));
        }
        Ok(steps)
    }
}

fn constrained(document: &ModelDefinition, entity: &ModelEntity, id: Uuid) -> bool {
    entity.constraints.iter().any(|rule| matches!(rule, ModelTableConstraint::Unique { columns, .. } if columns.contains(&id)))
        || document.relationships.iter().any(|relation| {
            relation.source == entity.id && relation.fields.iter().any(|pair| pair.source == id)
                || relation.target == entity.id && relation.fields.iter().any(|pair| pair.target == id)
        })
}

fn comment_sql(
    target: &str,
    desired: &ModelColumn,
    live: &DiagramColumn,
    position: i64,
) -> Result<String> {
    if live.comment == desired.comment
        || live.primary_key_position != position
        || live.not_null != desired.required
        || live.identity != desired.identity
        || live.snowflake_identity != desired.snowflake_identity
        || live.default_sql.as_deref().map(str::trim)
            != desired.default_sql.as_deref().map(str::trim)
        || canonical_type(&live.declared_type) != canonical_type(&desired.data_type)
    {
        return Err("주석만 변경된 열을 선택하세요.".into());
    }
    let clause = match &desired.comment {
        Some(value) => format!("COMMENT {}", string_literal(value)),
        None => "UNSET COMMENT".into(),
    };
    Ok(format!(
        "ALTER TABLE {target} ALTER COLUMN {} {clause};",
        quote(&live.name)
    ))
}

pub(super) fn canonical_type(declared: &str) -> String {
    let declared = declared.trim();
    let (name, args) = match declared.split_once('(') {
        Some((name, args)) => match args.strip_suffix(')') {
            Some(args) if !args.trim().is_empty() => (name, args),
            _ => return declared.to_owned(),
        },
        None => (declared, ""),
    };
    let name = name
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    let args = args.split_whitespace().collect::<String>();
    let base = match name.as_str() {
        "NUMBER" | "DECIMAL" | "NUMERIC" | "FIXED" | "INT" | "INTEGER" | "BIGINT" | "SMALLINT"
        | "TINYINT" | "BYTEINT" => {
            if args.is_empty() {
                return "NUMBER(38,0)".into();
            }
            if !args.contains(',') {
                return format!("NUMBER({args},0)");
            }
            "NUMBER"
        }
        "TEXT" | "STRING" | "CHARACTER VARYING" | "CHAR VARYING" | "NVARCHAR" | "NVARCHAR2" => {
            "VARCHAR"
        }
        "CHAR" | "CHARACTER" | "NCHAR" if args.is_empty() => return "VARCHAR(1)".into(),
        "CHAR" | "CHARACTER" | "NCHAR" => "VARCHAR",
        "VARBINARY" => "BINARY",
        "BOOL" => "BOOLEAN",
        "FLOAT4" | "FLOAT8" | "DOUBLE" | "DOUBLE PRECISION" | "REAL" => "FLOAT",
        _ => &name,
    };
    if args.is_empty() {
        // INFORMATION_SCHEMA expands implicit SQL DDL lengths.
        match base {
            "VARCHAR" => "VARCHAR(16777216)".into(),
            "BINARY" => "BINARY(8388608)".into(),
            _ => base.to_owned(),
        }
    } else {
        format!("{base}({args})")
    }
}

fn check_index(
    table: &DiagramTable,
    index: &ModelIndex,
    entity: &ModelEntity,
    available: &HashMap<Uuid, &str>,
    keys: &mut HashSet<Vec<Uuid>>,
) -> Result<()> {
    let fields = index
        .columns
        .iter()
        .map(|part| (part.column, false))
        .chain(index.include.iter().map(|id| (*id, true)));
    for (id, included) in fields {
        let declared = available
            .get(&id)
            .ok_or("인덱스에서 참조하는 새 열도 함께 선택하세요.")?;
        if !ddl::index_supported_type(declared, included) {
            return Err("인덱스에서 지원하는 자료형을 확인하세요.".into());
        }
    }
    let names: HashMap<_, _> = entity
        .columns
        .iter()
        .map(|column| (column.id, column.name.as_str()))
        .collect();
    let key: Vec<_> = index.columns.iter().map(|part| part.column).collect();
    if table.indexes.iter().any(|old| {
        old.name == index.name
            || old
                .columns
                .iter()
                .map(|part| part.column.as_str())
                .eq(key.iter().map(|id| names[id]))
    }) || !keys.insert(key)
    {
        return Err("같은 이름 또는 키 열 순서의 보조 인덱스가 있습니다.".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests;

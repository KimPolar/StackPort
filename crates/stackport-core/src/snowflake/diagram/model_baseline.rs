use super::{
    exact, identifier, quote, read_diagram, rows, table_predicate, Manager, ObjectName, Session,
    SnowflakeDiagramTable, CHANGED, KEY_LIMIT,
};
use crate::{
    model_ddl::DdlConstraint, schema_model::DEFAULT_SQL_LIMIT,
    workspace_resume::active_project_name, ForeignKeyInfo, Result,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

mod apply;
mod changes;
mod verify;
const OBJECT_LIMIT: usize = 4096;
pub(in crate::snowflake) use apply::Review;
pub use apply::{SnowflakeModelSyncPreview, SnowflakeModelSyncReport};
pub use changes::SnowflakeModelChange;

#[derive(Serialize)]
pub struct SnowflakeModelBaseline {
    database: String,
    schema: String,
    tables: Vec<SnowflakeDiagramTable>,
    occupied_names: Option<BTreeSet<String>>,
    coverage: BTreeMap<String, Coverage>,
    fingerprint: String,
}

#[derive(Serialize)]
struct Coverage {
    table_kind_known: bool,
    primary_key_known: bool,
    unique_keys_known: bool,
    checks_known: bool,
    foreign_keys_known: bool,
    unconfirmed_foreign_keys: Vec<i64>,
    indexes_known: bool,
    complete_definition: bool,
}

#[derive(Default)]
struct Keys {
    primary: BTreeSet<String>,
    unique: BTreeSet<String>,
    foreign: BTreeSet<String>,
}

impl Manager {
    pub async fn model_baseline(
        &self,
        id: &str,
        project_id: &str,
        schema: String,
    ) -> Result<SnowflakeModelBaseline> {
        if !super::valid_identifier(&schema) || schema == "INFORMATION_SCHEMA" {
            return Err("비교할 Snowflake 스키마를 선택하세요.".into());
        }
        let session = self.session(id)?;
        self.validate_model_profile(&session, project_id).await?;
        let _operation = session.operation()?;
        read_baseline(&session, id, schema).await
    }

    async fn validate_model_profile(&self, session: &Session, project_id: &str) -> Result<()> {
        let profile = session.profile.clone();
        if profile.project_id != project_id {
            return Err("같은 프로젝트에 연결된 Snowflake 데이터베이스를 선택하세요.".into());
        }
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let saved = store.snowflake_profile(&profile.id, profile.revision)?;
            if saved.project_id != profile.project_id
                || saved.settings != profile.settings
                || active_project_name(&store.connect()?, &profile.project_id)?.is_none()
            {
                return Err("현재 프로젝트의 Snowflake 연결을 다시 여세요.".into());
            }
            Ok(())
        })
        .await
        .map_err(|_| "Snowflake 연결 설정을 확인할 수 없습니다.")?
    }
}

async fn read_baseline(
    session: &Session,
    id: &str,
    schema: String,
) -> Result<SnowflakeModelBaseline> {
    let information = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
    let query =
        format!("SELECT SCHEMA_NAME FROM {information}.SCHEMATA WHERE SCHEMA_NAME = ? LIMIT 1");
    let schemas = session.api.query(&query, &[&schema], 1).await?;
    if schemas
        .first()
        .and_then(|row| row.first())
        .and_then(Option::as_deref)
        != Some(&schema)
    {
        return Err("현재 역할에서 조회할 수 있는 Snowflake 스키마를 선택하세요.".into());
    }
    let tables = read_diagram(session, &schema, None).await?;
    let selected: Vec<_> = tables
        .iter()
        .filter(|table| table.source.schema == schema)
        .collect();
    let occupied_names = object_inventory(session, &schema, &selected).await?;
    let visible = tables
        .iter()
        .map(|table| (table.id.as_str(), table))
        .collect::<BTreeMap<_, _>>();
    let mut expected_keys = read_keys(session, &selected).await?;
    let mut expected_indexes = read_indexes(session, &selected).await?;
    let coverage = selected
        .into_iter()
        .map(|table| {
            let name = [table.source.schema.clone(), table.source.name.clone()];
            let expected = expected_keys.remove(&name).unwrap_or_default();
            let indexes = expected_indexes.remove(&name).unwrap_or_default();
            (
                table.id.clone(),
                table_coverage(table, &expected, &indexes, &visible),
            )
        })
        .collect::<BTreeMap<_, _>>();
    let encoded = serde_json::to_vec(&(
        id,
        &session.profile.id,
        session.profile.revision,
        &session.database,
        &schema,
        session.api.context()?,
        &tables,
        &occupied_names,
        &coverage,
    ))
    .map_err(|_| "Snowflake 비교 기준을 기록할 수 없습니다.")?;
    let fingerprint = format!("{:x}", Sha256::digest(encoded));
    Ok(SnowflakeModelBaseline {
        database: session.database.clone(),
        schema,
        tables,
        occupied_names,
        coverage,
        fingerprint,
    })
}

// The diagram only contains base tables. Views and other objects can also
// occupy a proposed table name, and temporary tables can shadow a base table.
async fn object_inventory(
    session: &Session,
    schema: &str,
    tables: &[&SnowflakeDiagramTable],
) -> Result<Option<BTreeSet<String>>> {
    let query = format!(
        "SELECT TABLE_NAME, TABLE_TYPE FROM {}.INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = ? LIMIT {}",
        quote(&session.database), OBJECT_LIMIT + 1
    );
    let rows = session.api.query(&query, &[schema], OBJECT_LIMIT + 1).await?;
    if rows.len() > OBJECT_LIMIT {
        return Ok(None);
    }
    let mut names = BTreeSet::new();
    let mut base_tables = BTreeSet::new();
    for row in rows {
        let [name, kind] = exact(row)?;
        let name = identifier(name)?;
        if kind.as_deref() == Some("BASE TABLE") {
            base_tables.insert(name.clone());
        }
        if !names.insert(name) {
            return Ok(None);
        }
    }
    if !same_names(
        &base_tables,
        tables.iter().map(|table| table.source.name.as_str()),
    ) {
        return Err(CHANGED.into());
    }
    Ok(Some(names))
}

async fn read_keys(
    session: &Session,
    tables: &[&SnowflakeDiagramTable],
) -> Result<BTreeMap<ObjectName, Keys>> {
    if tables.is_empty() {
        return Ok(BTreeMap::new());
    }
    let names = tables
        .iter()
        .map(|table| [table.source.schema.clone(), table.source.name.clone()])
        .collect::<Vec<_>>();
    let (predicate, bindings) = table_predicate(names.iter());
    let query = format!(
        "SELECT TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE
        FROM {}.INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE {predicate}
        AND CONSTRAINT_TYPE IN ('PRIMARY KEY', 'UNIQUE', 'UNIQUE KEY', 'FOREIGN KEY') LIMIT {}",
        quote(&session.database),
        KEY_LIMIT + 1
    );
    let mut keys = BTreeMap::<_, Keys>::new();
    for row in rows(session, query, &bindings, KEY_LIMIT).await? {
        let [schema, table, name, kind] = exact(row)?;
        let coverage = keys
            .entry([identifier(schema)?, identifier(table)?])
            .or_default();
        let constraints = match kind.as_deref() {
            Some("PRIMARY KEY") => &mut coverage.primary,
            Some("UNIQUE" | "UNIQUE KEY") => &mut coverage.unique,
            Some("FOREIGN KEY") => &mut coverage.foreign,
            _ => return Err(CHANGED.into()),
        };
        if !constraints.insert(identifier(name)?) {
            return Err(CHANGED.into());
        }
    }
    Ok(keys)
}

async fn read_indexes(
    session: &Session,
    tables: &[&SnowflakeDiagramTable],
) -> Result<BTreeMap<ObjectName, BTreeSet<String>>> {
    let names = tables
        .iter()
        .filter(|table| table.hybrid)
        .map(|table| [table.source.schema.clone(), table.source.name.clone()])
        .collect::<Vec<_>>();
    if names.is_empty() {
        return Ok(BTreeMap::new());
    }
    let (predicate, bindings) = table_predicate(names.iter());
    let query = format!(
        "SELECT TABLE_SCHEMA, TABLE_NAME, NAME FROM {}.INFORMATION_SCHEMA.INDEXES
        WHERE {predicate} AND CONSTRAINT_NAME IS NULL LIMIT {}",
        quote(&session.database),
        KEY_LIMIT + 1
    );
    let mut indexes = BTreeMap::<_, BTreeSet<_>>::new();
    for row in rows(session, query, &bindings, KEY_LIMIT).await? {
        let [schema, table, name] = exact(row)?;
        if !indexes
            .entry([identifier(schema)?, identifier(table)?])
            .or_default()
            .insert(identifier(name)?)
        {
            return Err(CHANGED.into());
        }
    }
    Ok(indexes)
}

fn same_names<'a>(expected: &BTreeSet<String>, names: impl Iterator<Item = &'a str>) -> bool {
    expected
        .iter()
        .map(String::as_str)
        .eq(names.collect::<BTreeSet<_>>())
}

fn table_coverage(
    table: &SnowflakeDiagramTable,
    keys: &Keys,
    indexes: &BTreeSet<String>,
    visible: &BTreeMap<&str, &SnowflakeDiagramTable>,
) -> Coverage {
    let definition = &table.table;
    let primary_key_known = same_names(
        &keys.primary,
        definition.primary_key_name.as_deref().into_iter(),
    );
    let unique_keys_known = definition.unmodeled_unique_keys == 0
        && same_names(
            &keys.unique,
            definition.constraints.iter().filter_map(|rule| match rule {
                DdlConstraint::Unique { name, .. } => name.as_deref(),
                _ => None,
            }),
        );
    let indexes_known = definition.unmodeled_indexes == 0
        && same_names(
            indexes,
            definition.indexes.iter().map(|index| index.name.as_str()),
        );
    let mut foreign_keys = BTreeMap::<_, Vec<&ForeignKeyInfo>>::new();
    for key in &definition.foreign_keys {
        foreign_keys
            .entry(key.name.as_deref().unwrap_or_default())
            .or_default()
            .push(key);
    }
    let unconfirmed_foreign_keys = foreign_keys
        .iter()
        .filter_map(|(name, fields)| {
            let mut source_columns = BTreeSet::new();
            let mut target_columns = BTreeSet::new();
            let verified = keys.foreign.contains(*name)
                && fields.iter().enumerate().all(|(position, field)| {
                    field.sequence == position as i64
                        && valid_action(&field.on_delete)
                        && valid_action(&field.on_update)
                        && visible
                            .get(field.target_table.as_str())
                            .is_some_and(|target| {
                                field.to_column.as_ref().is_some_and(|name| {
                                    target_columns.insert(name)
                                        && target
                                            .table
                                            .columns
                                            .iter()
                                            .any(|column| &column.name == name)
                                })
                            })
                        && source_columns.insert(&field.from_column)
                        && definition
                            .columns
                            .iter()
                            .any(|column| column.name == field.from_column)
                });
            (!verified).then(|| fields[0].id)
        })
        .collect::<Vec<_>>();
    let foreign_keys_known = unconfirmed_foreign_keys.is_empty()
        && same_names(&keys.foreign, foreign_keys.keys().copied());
    let checks_known = !table.unknown_checks;
    let complete_definition = table.ordinary_table
        && table.unmodeled_options == 0
        && primary_key_known
        && unique_keys_known
        && checks_known
        && foreign_keys_known
        && indexes_known
        && definition.columns.iter().all(|column| {
            column.has_unmodeled_options != Some(true)
                && column
                    .default_sql
                    .as_ref()
                    .is_none_or(|value| value.chars().count() <= DEFAULT_SQL_LIMIT)
        });
    Coverage {
        table_kind_known: table.ordinary_table,
        primary_key_known,
        unique_keys_known,
        checks_known,
        foreign_keys_known,
        unconfirmed_foreign_keys,
        indexes_known,
        complete_definition,
    }
}

fn valid_action(action: &str) -> bool {
    matches!(
        action,
        "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT"
    )
}

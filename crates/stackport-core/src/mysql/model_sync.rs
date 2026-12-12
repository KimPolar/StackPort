use super::{
    diagram::read_diagram, quoted, require_identifier, Conn, MysqlDiagramTable, MysqlManager,
    Queryable, ReadError, ReadResult, Session,
};
use crate::{
    model_ddl_export::{
        mysql_model_script, mysql_model_steps, CreatedIndex, ModelDdlOperation, MysqlModelAlter, MysqlModelCreate,
    },
    schema_model::{ModelEntity, ModelTableConstraint},
    ModelDdlChange, ModelDefinition, ModelEngine, Result,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, HashMap}, sync::Arc};

mod apply;
mod creation;
pub(super) use apply::Plan;
pub use apply::{MysqlModelSyncPreview, MysqlModelSyncReport};

#[derive(Serialize)]
pub struct MysqlModelBaseline {
    engine: ModelEngine,
    tables: Vec<MysqlDiagramTable>,
    occupied_names: Vec<String>,
    case_insensitive_names: bool,
    fingerprint: String,
}

impl MysqlManager {
    async fn model_session(&self, id: &str, project: &str) -> Result<(Arc<Session>, ModelEngine)> {
        let session = self.session(id)?;
        if session.project_id != project {
            return Err("현재 프로젝트의 MySQL 또는 MariaDB 연결을 선택하세요.".into());
        }
        let store = self.store.clone();
        let profile = session.profile_id.clone();
        let revision = session.profile_revision;
        tokio::task::spawn_blocking(move || store.mysql_profile(&profile, revision))
            .await
            .map_err(|_| "연결 설정을 확인할 수 없습니다.")??;
        let engine = if session.engine == "MariaDB" {
            ModelEngine::MariaDb
        } else {
            ModelEngine::Mysql
        };
        Ok((session, engine))
    }

    pub async fn model_baseline(
        &self,
        id: &str,
        project: &str,
        database: String,
    ) -> Result<MysqlModelBaseline> {
        require_identifier(&database)?;
        let (_, engine) = self.model_session(id, project).await?;
        self.read(id, |connection| {
            Box::pin(async move { snapshot(connection, &database, engine).await })
        })
        .await
    }

    pub async fn preview_model_changes(
        &self,
        id: &str,
        project: &str,
        database: String,
        fingerprint: String,
        document: ModelDefinition,
        changes: Vec<ModelDdlChange>,
    ) -> Result<String> {
        let (_, engine) = self.model_session(id, project).await?;
        let (creations, mut steps) = scoped_steps(&database, engine, &document, &changes)?;
        self.read(id, |connection| {
            Box::pin(async move {
                let baseline = snapshot(connection, &database, engine).await?;
                validate_changes(
                    connection,
                    &baseline,
                    &database,
                    &fingerprint,
                    &document,
                    &mut steps,
                )
                .await?;
                creation::validate(connection, &baseline, &database, &creations).await?;
                mysql_model_script(&creations, steps.iter().flat_map(|change| change.script(engine)),
                    steps.iter().any(|change| !change.indexes.is_empty()))
                    .map_err(ReadError::InvalidQuery)
            })
        })
        .await
    }
}

fn scoped_steps(
    database: &str,
    engine: ModelEngine,
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
) -> Result<(Vec<MysqlModelCreate>, Vec<MysqlModelAlter>)> {
    require_identifier(database)?;
    let (creations, steps) = mysql_model_steps(document, engine, changes)?;
    if creations.iter().any(|item| item.schema != database)
        || steps.iter().any(|step| step.schema != database)
    {
        return Err("비교한 데이터베이스에 속한 테이블, 열 또는 인덱스를 선택하세요.".into());
    }
    Ok((creations, steps))
}

async fn validate_changes(
    connection: &mut Conn,
    actual: &MysqlModelBaseline,
    database: &str,
    fingerprint: &str,
    document: &ModelDefinition,
    steps: &mut [MysqlModelAlter],
) -> ReadResult<()> {
    if actual.fingerprint != fingerprint {
        return Err(ReadError::InvalidQuery(
            "비교 이후 데이터베이스 구조가 바뀌었습니다. 다시 비교하세요.".into(),
        ));
    }
    let tables: HashMap<_, _> = actual
        .tables
        .iter()
        .filter(|table| table.schema == database)
        .map(|table| (table.object.name.as_str(), table))
        .collect();
    let entities: HashMap<_, _> = document
        .entities
        .iter()
        .filter(|entity| entity.schema.as_deref() == Some(database))
        .map(|entity| (entity.name.as_str(), entity))
        .collect();
    validate_index_order(connection, actual.engine, steps.iter().flat_map(|step| &step.indexes).filter_map(|change| change.create.as_ref()))?;
    for alteration in steps {
        let table = tables.get(alteration.table.as_str()).ok_or_else(|| {
            ReadError::InvalidQuery("선택한 테이블을 현재 계정에서 확인할 수 없습니다.".into())
        })?;
        check_column_access(connection, &qualified(database, &alteration.table)).await?;
        let entity = entities.get(alteration.table.as_str()).copied().ok_or(ReadError::Shape)?;
        validate_indexes(table, entity, alteration)?;
        validate_columns(table, entity, alteration)?;
        alteration.implicit_index_drops = implicit_index_drops(table, alteration);
    }
    Ok(())
}

fn validate_columns(table: &MysqlDiagramTable, entity: &ModelEntity, alteration: &MysqlModelAlter) -> ReadResult<()> {
    for step in &alteration.columns {
        let current = table
            .diagram
            .columns
            .iter()
            .find(|column| column.name.to_lowercase() == step.column.to_lowercase());
        match (&step.operation, current) {
            (ModelDdlOperation::AddColumn, None) => {}
            (ModelDdlOperation::ChangeDefault { .. }, Some(previous)) => {
                let desired = entity.columns.iter().find(|column| column.name == step.column)
                    .ok_or(ReadError::Shape)?;
                if previous.name != desired.name
                    || previous.declared_type != desired.data_type.trim()
                    || previous.not_null != desired.required
                    || (previous.primary_key_position > 0) != desired.primary_key
                    || previous.has_unmodeled_options == Some(true)
                    || previous.identity.is_some()
                    || previous
                        .default_sql
                        .as_ref()
                        .is_some_and(|value| value.chars().count() > 4096)
                {
                    return Err(ReadError::InvalidQuery(format!("{}.{}의 원본 열 속성을 확인하세요. 열 이름·자료형·필수 여부가 같고 생성 옵션에 의존하지 않는 열의 기본값을 변경할 수 있습니다.", step.table, step.column)));
                }
                if same_default(
                    previous.default_sql.as_deref(),
                    desired.default_sql.as_deref(),
                    !previous.not_null,
                ) {
                    return Err(ReadError::InvalidQuery(format!(
                        "{}.{}의 기본값이 이미 같습니다.",
                        step.table, step.column
                    )));
                }
            }
            _ => {
                return Err(ReadError::InvalidQuery(format!(
                    "{}.{}의 현재 열 구성에서 선택한 변경을 준비할 수 없습니다.",
                    step.table, step.column
                )))
            }
        }
    }
    Ok(())
}

fn validate_indexes(table: &MysqlDiagramTable, entity: &ModelEntity, alteration: &MysqlModelAlter) -> ReadResult<()> {
    if alteration.indexes.is_empty() { return Ok(()); }
    if table.object.kind != "BASE TABLE" || table.object.engine.as_deref() != Some("InnoDB") {
        return Err(ReadError::InvalidQuery(format!("{}의 InnoDB 일반 테이블에서 인덱스를 변경하세요.", table.diagram.name)));
    }
    let unsupported = |name: &str| ReadError::InvalidQuery(format!("{}에서 교체하거나 삭제할 수 있는 {name} 인덱스를 확인하세요.", table.diagram.name));
    for change in &alteration.indexes {
        let name_key = change.name.to_lowercase();
        let current = table.index_catalog.iter().find(|index| index.name.to_lowercase() == name_key);
        if change.drop {
            let prior = current.filter(|index| index.can_drop).and_then(|index| index.definition.as_ref())
                .ok_or_else(|| unsupported(&change.name))?;
            if prior.unique && entity.constraints.iter().any(|constraint| {
                let ModelTableConstraint::Unique { name, columns, .. } = constraint else { return false };
                if let Some(name) = name { return name.to_lowercase() == name_key; }
                columns.len() == prior.columns.len() && columns.iter().zip(&prior.columns).all(|(id, actual)| {
                    entity.columns.iter().any(|column| column.id == *id && column.name.to_lowercase() == actual.column.to_lowercase())
                })
            }) {
                return Err(unsupported(&change.name));
            }
        } else if current.is_some() {
            return Err(ReadError::InvalidQuery(format!("{}에서 {} 인덱스 이름이 이미 사용 중입니다.", table.diagram.name, change.name)));
        }
        if let Some(index) = &change.create {
            for (name, _) in &index.columns {
                let key = name.to_lowercase();
                let existing = table.diagram.columns.iter().find(|column| column.name.to_lowercase() == key);
                if existing.is_some_and(|column| column.has_unmodeled_options == Some(true)) {
                    return Err(ReadError::InvalidQuery(format!("{} 인덱스에 지정한 {name} 열에 모델에서 표현할 수 없는 옵션이 있습니다.", index.name)));
                }
                if existing.is_none()
                    && !alteration.columns.iter().any(|step| matches!(step.operation, ModelDdlOperation::AddColumn) && step.column.to_lowercase() == key) {
                    return Err(ReadError::InvalidQuery(format!("{} 인덱스에 필요한 {name} 열을 함께 선택하세요.", index.name)));
                }
            }
        }
    }
    Ok(())
}

fn validate_index_order<'a>(connection: &Conn, engine: ModelEngine, indexes: impl Iterator<Item = &'a CreatedIndex>) -> ReadResult<()> {
    let (minimum, name) = if engine == ModelEngine::MariaDb { ((10, 8, 0), "MariaDB 10.8") } else { ((8, 0, 0), "MySQL 8.0") };
    if connection.server_version() < minimum && indexes.flat_map(|index| &index.columns).any(|(_, descending)| *descending) {
        return Err(ReadError::InvalidQuery(format!("내림차순 인덱스를 적용하려면 {name} 이상에 연결하세요.")));
    }
    Ok(())
}

fn implicit_index_drops(table: &MysqlDiagramTable, alteration: &MysqlModelAlter) -> Vec<String> {
    let mut columns_by_key = BTreeMap::new();
    for key in &table.diagram.foreign_keys {
        columns_by_key.entry(key.id).or_insert_with(Vec::new).push(key.from_column.to_lowercase());
    }
    // InnoDB can discard an automatically created foreign-key index when a new index can serve the same constraint.
    let replaced_keys: Vec<_> = columns_by_key.values().filter(|columns| {
        alteration.indexes.iter().filter_map(|change| change.create.as_ref()).any(|index| {
            index.columns.len() >= columns.len() && index.columns.iter().zip(*columns)
                .all(|((column, descending), expected)| !descending && column.to_lowercase() == *expected)
        })
    }).collect();
    table.index_catalog.iter().filter(|index| {
        replaced_keys.iter().any(|columns| index.could_be_fk_helper(columns))
            && !alteration.indexes.iter().any(|change| change.name.to_lowercase() == index.name.to_lowercase())
    }).map(|index| index.name.clone()).collect()
}

fn qualified(database: &str, table: &str) -> String {
    format!("{}.{}", quoted(database), quoted(table))
}

async fn check_column_access(connection: &mut Conn, qualified: &str) -> ReadResult<()> {
    // Column grants can hide columns in INFORMATION_SCHEMA. Check access without reading any rows.
    if let Err(error) = connection
        .query_drop(format!("SELECT * FROM {qualified} LIMIT 0"))
        .await
    {
        if matches!(&error, super::Error::Server(server) if matches!(server.code, 1142 | 1143)) {
            return Err(ReadError::InvalidQuery(format!(
                "{qualified}의 전체 열을 조회할 수 있는 계정에서 다시 비교하세요."
            )));
        }
        return Err(error.into());
    }
    Ok(())
}

async fn snapshot(
    connection: &mut Conn,
    database: &str,
    engine: ModelEngine,
) -> ReadResult<MysqlModelBaseline> {
    let visible = connection.exec_first::<u8, _, _>(
        "SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ? AND CAST(SCHEMA_NAME AS BINARY) = CAST(? AS BINARY)",
        (database, database),
    ).await?;
    if visible.is_none() {
        return Err(ReadError::InvalidQuery(
            "현재 계정에서 선택한 데이터베이스를 조회할 수 없습니다.".into(),
        ));
    }
    let tables = read_diagram(connection, database, engine == ModelEngine::MariaDb).await?;
    let case_insensitive_names = connection
        .query_first::<u8, _>("SELECT @@lower_case_table_names")
        .await?
        .ok_or(ReadError::Shape)?
        != 0;
    let occupied_names: Vec<String> = connection
        .exec(
            "SELECT TABLE_NAME FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ? AND CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
         ORDER BY CAST(TABLE_NAME AS BINARY) LIMIT 16001",
            (database, database),
        )
        .await?;
    if occupied_names.len() > 16_000 {
        return Err(ReadError::InvalidQuery(
            "선택한 데이터베이스의 객체가 16,000개를 넘습니다.".into(),
        ));
    }
    let encoded = serde_json::to_vec(&(
        engine,
        database,
        &tables,
        &occupied_names,
        case_insensitive_names,
    ))
    .map_err(|_| ReadError::Shape)?;
    let fingerprint = format!("{:x}", Sha256::digest(encoded));
    Ok(MysqlModelBaseline {
        engine,
        tables,
        occupied_names,
        case_insensitive_names,
        fingerprint,
    })
}

fn same_default(previous: Option<&str>, desired: Option<&str>, nullable: bool) -> bool {
    let normalize =
        |value: Option<&str>| value.is_none_or(|value| value.trim().eq_ignore_ascii_case("NULL"));
    previous.map(str::trim) == desired.map(str::trim)
        || nullable && normalize(previous) && normalize(desired)
}

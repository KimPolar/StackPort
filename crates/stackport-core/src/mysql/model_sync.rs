use super::{
    diagram::read_diagram, quoted, require_identifier, Conn, MysqlDiagramTable, MysqlManager,
    Queryable, ReadError, ReadResult, Session,
};
use crate::{
    model_ddl_export::{
        mysql_model_script, mysql_model_steps, ModelDdlOperation, ModelDdlStep, MysqlModelCreate,
    },
    ModelDdlChange, ModelDefinition, ModelEngine, Result,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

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
        let (creations, steps) = scoped_steps(&database, engine, &document, &changes)?;
        self.read(id, |connection| {
            Box::pin(async move {
                let baseline = snapshot(connection, &database, engine).await?;
                validate_changes(
                    connection,
                    &baseline,
                    &database,
                    &fingerprint,
                    &document,
                    &steps,
                )
                .await?;
                creation::validate(connection, &baseline, &database, &creations).await?;
                mysql_model_script(&creations, steps.into_iter().map(|step| step.sql(engine)))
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
) -> Result<(Vec<MysqlModelCreate>, Vec<ModelDdlStep>)> {
    require_identifier(database)?;
    let (creations, steps) = mysql_model_steps(document, engine, changes)?;
    if creations.iter().any(|item| item.schema != database)
        || steps.iter().any(|step| step.schema != database)
    {
        return Err("비교한 데이터베이스에 속한 테이블과 열을 선택하세요.".into());
    }
    Ok((creations, steps))
}

async fn validate_changes(
    connection: &mut Conn,
    actual: &MysqlModelBaseline,
    database: &str,
    fingerprint: &str,
    document: &ModelDefinition,
    steps: &[ModelDdlStep],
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
    let mut checked_tables = HashSet::new();
    for step in steps {
        let table = tables.get(step.table.as_str()).ok_or_else(|| {
            ReadError::InvalidQuery("선택한 테이블을 현재 계정에서 확인할 수 없습니다.".into())
        })?;
        if checked_tables.insert(step.table.as_str()) {
            check_column_access(connection, &qualified(database, &step.table)).await?;
        }
        let current = table
            .diagram
            .columns
            .iter()
            .find(|column| column.name.to_lowercase() == step.column.to_lowercase());
        match (&step.operation, current) {
            (ModelDdlOperation::AddColumn, None) => {}
            (ModelDdlOperation::ChangeDefault { .. }, Some(previous)) => {
                let desired = entities
                    .get(step.table.as_str())
                    .and_then(|entity| {
                        entity
                            .columns
                            .iter()
                            .find(|column| column.name == step.column)
                    })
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

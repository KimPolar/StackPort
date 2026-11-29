use super::{prepare_batch, BackupBatchInput, BatchPrefix, PreparedStep};
use crate::{backup_schedule::execution_policy, db_error, Result, Store, SCHEMA_VERSION};
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use std::{path::Path, time::Duration};

#[derive(Serialize)]
pub struct BackupBatchPreview {
    name: String,
    previewed_at: i64,
    requires_production_confirmation: bool,
    max_parallelism: u8,
    workspace_limit: u8,
    effective_parallelism: u8,
    retry_failed_steps: bool,
    steps: Vec<Step>,
}

#[derive(Serialize)]
struct Step {
    profile_id: String,
    plan_revision: i64,
    project_name: String,
    profile_name: String,
    engine: &'static str,
    environment: String,
    depends_on: Vec<String>,
    on_failure_of: Vec<String>,
    requires_desktop_tunnel: bool,
    timeout_seconds: u32,
    retry_limit: u8,
    retry_delay_minutes: u16,
    server_destination: bool,
    destination_example: String,
    prefix_from_run: Option<String>,
}

impl Store {
    pub fn preview_backup_batch(&self, input: BackupBatchInput) -> Result<BackupBatchPreview> {
        preview_backup_batch_in_workspace(&self.path, input)
    }
}

pub fn preview_backup_batch_in_workspace(
    path: &Path,
    mut input: BackupBatchInput,
) -> Result<BackupBatchPreview> {
    input.validate_new()?;
    let workspace = path
        .canonicalize()
        .map_err(|_| "작업 공간의 위치를 확인할 수 없습니다.")?;
    let mut db = Connection::open_with_flags(
        &workspace,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
    let tx = db.transaction().map_err(db_error)?;
    let version = tx
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(db_error)?;
    if version != SCHEMA_VERSION {
        return Err(format!(
            "배치를 미리 보려면 현재 버전의 StackPort 작업 공간을 열어 주세요 (버전 {version})."
        ));
    }
    let batch = prepare_batch(&tx, &workspace.to_string_lossy(), &input, None)?;
    let workspace_limit = execution_policy(&tx)?.max_concurrent;
    let mut steps = Vec::with_capacity(batch.steps.len());
    for PreparedStep {
        index,
        plan,
        timeout_seconds,
        retry_limit,
        retry_delay_minutes,
        server_destination,
        destination_example,
    } in batch.steps
    {
        let item = &input.items[index];
        let prefix_from_run = match &item.prefix {
            Some(BatchPrefix::PreviousRun { profile_id }) => Some(profile_id.clone()),
            _ => None,
        };
        steps.push(Step {
            profile_id: plan.profile_id,
            plan_revision: plan.revision,
            project_name: plan.project_name,
            profile_name: plan.profile_name,
            engine: plan.engine,
            environment: plan.environment,
            depends_on: item.depends_on.clone(),
            on_failure_of: item.on_failure_of.clone(),
            requires_desktop_tunnel: plan.requires_desktop_tunnel,
            timeout_seconds,
            retry_limit,
            retry_delay_minutes,
            server_destination,
            destination_example: destination_example.to_string_lossy().into_owned(),
            prefix_from_run,
        });
    }
    Ok(BackupBatchPreview {
        name: input.name,
        previewed_at: batch.validated_at,
        requires_production_confirmation: steps.iter().any(|step| step.environment == "PROD"),
        max_parallelism: input.max_parallelism,
        workspace_limit,
        effective_parallelism: input.max_parallelism.min(workspace_limit),
        retry_failed_steps: input.retry_failed_steps,
        steps,
    })
}

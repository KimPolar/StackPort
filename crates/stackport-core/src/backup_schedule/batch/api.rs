use super::{
    read_batch_snapshot, request_batch_cancellation, BackupBatch, BackupBatchInput, BatchExecution,
    BatchRequest,
};
use crate::{
    backup_schedule::{BackupGrant, BackupScope},
    db_error, insert_audit, AuditRecord, Result, Store,
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Serialize;

pub(in crate::backup_schedule) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_api_batches (
        batch_id TEXT PRIMARY KEY NOT NULL REFERENCES backup_batches(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
    );";

#[derive(Serialize)]
pub struct BackupApiBatch {
    id: String,
    status: String,
    started_at: i64,
    finished_at: Option<i64>,
    item_count: u32,
    succeeded_count: u32,
    not_selected_count: u32,
    can_cancel: bool,
    cancel_requested: bool,
    items: Vec<Item>,
    webhook: Option<Delivery>,
    email: Option<Delivery>,
}

#[derive(Serialize)]
struct Item {
    profile_id: String,
    plan_revision: i64,
    status: String,
    run_id: Option<String>,
    started_at: Option<i64>,
    finished_at: Option<i64>,
    branch_not_selected: bool,
    retry_at: Option<i64>,
    attempts: Vec<Attempt>,
}

#[derive(Serialize)]
struct Attempt {
    attempt: u8,
    run_id: String,
    status: String,
    started_at: i64,
    finished_at: Option<i64>,
}

#[derive(Serialize)]
struct Delivery {
    status: String,
    finished_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
}

impl From<BackupBatch> for BackupApiBatch {
    fn from(batch: BackupBatch) -> Self {
        let summary = batch.summary;
        BackupApiBatch {
            can_cancel: summary.status == "running" && !summary.cancel_requested,
            id: summary.id,
            status: summary.status,
            started_at: summary.started_at,
            finished_at: summary.finished_at,
            item_count: summary.item_count,
            succeeded_count: summary.succeeded_count,
            not_selected_count: summary.not_selected_count,
            cancel_requested: summary.cancel_requested,
            items: batch
                .items
                .into_iter()
                .map(|item| Item {
                    profile_id: item.profile_id,
                    plan_revision: item.plan_revision,
                    status: item.status,
                    run_id: item.run_id,
                    started_at: item.started_at,
                    finished_at: item.finished_at,
                    branch_not_selected: item.branch_not_selected,
                    retry_at: item.retry_at,
                    attempts: item
                        .attempts
                        .into_iter()
                        .map(|attempt| Attempt {
                            attempt: attempt.attempt,
                            run_id: attempt.run_id,
                            status: attempt.status,
                            started_at: attempt.started_at,
                            finished_at: attempt.finished_at,
                        })
                        .collect(),
                })
                .collect(),
            webhook: batch.webhook.map(|receipt| Delivery {
                status: receipt.status,
                finished_at: receipt.finished_at,
                http_status: receipt.http_status,
            }),
            email: batch.email.map(|receipt| Delivery {
                status: receipt.status,
                finished_at: receipt.finished_at,
                http_status: None,
            }),
        }
    }
}

impl Store {
    pub fn run_approved_backup_batch(
        &self,
        grant: &BackupGrant,
        mut input: BackupBatchInput,
        confirmation: &str,
        started: impl FnOnce(&str),
    ) -> Result<BackupApiBatch> {
        input.validate_new()?;
        self.execute_backup_batch(
            BatchRequest::New(input),
            BatchExecution {
                confirmation,
                tunnels: None,
                grant: Some(grant),
            },
            started,
        )
        .map(BackupApiBatch::from)
    }

    pub fn approved_backup_batch_status(
        &self,
        grant: &BackupGrant,
        id: &str,
    ) -> Result<Option<BackupApiBatch>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        grant.require(&tx, &workspace, BackupScope::Read)?;
        if !in_project(&tx, &workspace, grant, id)? {
            return Ok(None);
        }
        Ok(Some(read_batch_snapshot(&tx, &workspace, id)?.into()))
    }

    pub fn cancel_approved_backup_batch(
        &self,
        grant: &BackupGrant,
        id: &str,
    ) -> Result<Option<bool>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        grant.require(&tx, &workspace, BackupScope::Cancel)?;
        if !in_project(&tx, &workspace, grant, id)? {
            return Ok(None);
        }
        let requested = request_batch_cancellation(&tx, &workspace, id)?;
        if requested {
            audit(&tx, grant, id, "backup.api.batch.cancel", "succeeded", 1)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(Some(requested))
    }

    pub fn recover_automation_backup_batches(&self) -> Result<()> {
        self.recover_backup_batches(&self.backup_workspace_path()?)
    }
}

fn in_project(db: &Connection, workspace: &str, grant: &BackupGrant, id: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM backup_api_batches a JOIN backup_batches b ON b.id=a.batch_id
        WHERE b.id=?1 AND b.workspace_path=?2 AND a.project_id=?3)",
        params![id, workspace, grant.project_id],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub(super) fn record_admission(
    db: &Connection,
    grant: &BackupGrant,
    id: &str,
    count: usize,
) -> Result<()> {
    db.execute(
        "INSERT INTO backup_api_batches(batch_id, project_id) VALUES (?1, ?2)",
        params![id, grant.project_id],
    )
    .map_err(db_error)?;
    audit(
        db,
        grant,
        id,
        "backup.api.batch.start",
        "started",
        count as i64,
    )
}

fn audit(
    db: &Connection,
    grant: &BackupGrant,
    id: &str,
    operation: &'static str,
    outcome: &'static str,
    count: i64,
) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: id,
            operation,
            project_id: Some(&grant.project_id),
            profile_id: None,
            environment: None,
            object_name: Some(&grant.id),
            outcome,
            affected_count: Some(count),
        },
    )
}

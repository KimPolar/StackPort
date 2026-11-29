mod api;
mod preview;

use super::{
    automation::list_plans, backup_lock, batch_email, batch_webhook, file_name, read_plan,
    request_backup_cancellation, unix_now, variables, ApiAdmission, AutomationBackupPlan, BackupGrant,
    BackupPlan, BackupRun, BackupScope, BackupVariables, PlanEngine, BACKUP_CAPACITY_REACHED,
    MAX_CONCURRENT_BACKUPS,
};
use crate::{db_error, valid_name, Result, SshTunnelManager, Store};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, OpenOptions, TryLockError},
    io::ErrorKind,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant},
};
use uuid::Uuid;
pub use api::BackupApiBatch;
pub(super) use api::SCHEMA as API_SCHEMA;
pub use preview::{preview_backup_batch_in_workspace, BackupBatchPreview};

pub(super) const MAX_STEPS: usize = 32;
const PAGE_SIZE: usize = 40;
const ABANDONED: &str = "배치 실행 프로세스가 종료되었습니다. 작업 결과를 확인하세요.";
const STOPPED: &str = "배치 중단 요청으로 시작하지 않았습니다.";
const DEPENDENCY_SKIPPED: &str =
    "선행 백업 계획의 결과가 실행 조건을 충족하지 않아 시작하지 않았습니다.";
const BRANCH_NOT_SELECTED: &str = "분기 조건에 해당하지 않아 실행하지 않았습니다.";
const BATCH_POLL: Duration = Duration::from_millis(100);
const RETRY_WAIT_POLL: Duration = Duration::from_secs(1);

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_batches (
        id TEXT PRIMARY KEY NOT NULL,
        workspace_path TEXT NOT NULL,
        name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','partial_success','failed','cancelled','interrupted')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        max_parallelism INTEGER NOT NULL DEFAULT 1 CHECK(max_parallelism BETWEEN 1 AND 4),
        retry_failed_steps INTEGER NOT NULL DEFAULT 0 CHECK(retry_failed_steps IN (0,1)),
        resolved_variables TEXT NOT NULL DEFAULT '{}' CHECK(json_type(resolved_variables)='object')
    );
    CREATE INDEX IF NOT EXISTS backup_active_batches ON backup_batches(workspace_path) WHERE status='running';
    CREATE TABLE IF NOT EXISTS backup_batch_items (
        batch_id TEXT NOT NULL REFERENCES backup_batches(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        profile_id TEXT NOT NULL,
        plan_revision INTEGER NOT NULL,
        project_name TEXT NOT NULL,
        profile_name TEXT NOT NULL,
        engine TEXT NOT NULL,
        environment TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','succeeded','failed','cancelled','interrupted','timed_out','skipped','rejected')),
        run_id TEXT,
        started_at INTEGER,
        finished_at INTEGER,
        message TEXT,
        depends_on TEXT NOT NULL DEFAULT '[]' CHECK(json_type(depends_on)='array'),
        on_failure_of TEXT NOT NULL DEFAULT '[]' CHECK(json_type(on_failure_of)='array'),
        branch_not_selected INTEGER NOT NULL DEFAULT 0 CHECK(branch_not_selected IN (0,1)),
        prefix_input TEXT CHECK(prefix_input IS NULL OR json_type(prefix_input)='object'),
        effective_prefix TEXT,
        output TEXT CHECK(output IS NULL OR json_type(output)='object'),
        retry_limit INTEGER NOT NULL DEFAULT 0 CHECK(retry_limit BETWEEN 0 AND 5),
        retry_delay_minutes INTEGER NOT NULL DEFAULT 1 CHECK(retry_delay_minutes BETWEEN 1 AND 1440),
        retry_at INTEGER,
        PRIMARY KEY (batch_id, position),
        UNIQUE (batch_id, profile_id)
    );
    CREATE TABLE IF NOT EXISTS backup_batch_attempts (
        batch_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        attempt INTEGER NOT NULL CHECK(attempt BETWEEN 1 AND 6),
        run_id TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','interrupted','timed_out')),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        message TEXT,
        PRIMARY KEY(batch_id, position, attempt),
        FOREIGN KEY(batch_id, position) REFERENCES backup_batch_items(batch_id, position) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS backup_batch_continuations (
        source_id TEXT PRIMARY KEY NOT NULL REFERENCES backup_batches(id),
        resumed_id TEXT NOT NULL UNIQUE REFERENCES backup_batches(id),
        CHECK(source_id <> resumed_id)
    );";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupBatchInput {
    pub(super) name: String,
    pub(super) items: Vec<BackupBatchPlan>,
    #[serde(default = "sequential")]
    pub(super) max_parallelism: u8,
    #[serde(default)]
    pub(super) retry_failed_steps: bool,
    #[serde(default)]
    pub(super) variables: BackupVariables,
}

impl BackupBatchInput {
    fn validate_new(&mut self) -> Result<()> {
        self.name = valid_name(&self.name)?.to_owned();
        if !(2..=MAX_STEPS).contains(&self.items.len()) {
            return Err(format!("배치에 서로 다른 백업 계획 2~{MAX_STEPS}개를 선택하세요."));
        }
        Ok(())
    }

    pub(super) fn resolve_variables(&self, db: &Connection) -> Result<BackupVariables> {
        variables::resolve(
            db,
            &self.variables,
            self.items.iter().filter_map(|item| match &item.prefix {
                Some(BatchPrefix::Variable { name }) => Some(name.as_str()),
                _ => None,
            }),
        )
    }
}

pub(super) fn sequential() -> u8 {
    1
}

pub(super) fn validate_parallelism(limit: u8) -> Result<()> {
    if !(1..=MAX_CONCURRENT_BACKUPS).contains(&limit) {
        return Err(format!(
            "배치 동시 실행 한도는 1~{MAX_CONCURRENT_BACKUPS}개로 지정하세요."
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct BackupBatchPlan {
    pub(super) profile_id: String,
    pub(super) revision: i64,
    #[serde(default)]
    pub(super) depends_on: Vec<String>,
    #[serde(default)]
    pub(super) on_failure_of: Vec<String>,
    pub(super) prefix: Option<BatchPrefix>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "source", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum BatchPrefix {
    Literal { value: String },
    PreviousRun { profile_id: String },
    Variable { name: String },
}

impl BatchPrefix {
    pub(super) fn validate_reference(&self, depends_on: &[String]) -> Result<()> {
        match self {
            Self::Literal { value } => file_name::validate_prefix(value),
            Self::Variable { name } => variables::validate_name(name),
            Self::PreviousRun { profile_id } if depends_on.contains(profile_id) => Ok(()),
            Self::PreviousRun { .. } => {
                Err("실행 ID를 사용하려면 해당 선행 계획의 조건을 성공 후로 지정하세요.".into())
            }
        }
    }

    pub(super) fn value_for_plan<'a>(
        &'a self,
        saved: &BackupPlan,
        profile_name: &str,
        depends_on: &[String],
        variables: &'a BackupVariables,
    ) -> Result<&'a str> {
        self.validate_reference(depends_on)?;
        let prefix = match self {
            Self::Literal { value } => value.as_str(),
            Self::PreviousRun { .. } => "00000000-0000-0000-0000-000000000000",
            Self::Variable { name } => variables
                .get(name)
                .map(String::as_str)
                .ok_or_else(|| format!("일반 변수 {name}에 값을 지정하세요."))?,
        };
        if !saved.file_name_template.contains("{prefix}") {
            return Err(format!("{profile_name}의 파일 이름 규칙에 {{prefix}}를 넣어야 배치 접두어를 사용할 수 있습니다."));
        }
        file_name::validate_template(&saved.file_name_template, prefix)?;
        Ok(prefix)
    }

}

#[derive(Serialize, Deserialize)]
pub(super) struct BatchOutput {
    pub(super) path: String,
    pub(super) size_bytes: Option<String>,
    pub(super) sha256: Option<String>,
    pub(super) server: bool,
}

#[derive(Serialize)]
pub struct BackupBatch {
    #[serde(flatten)]
    pub summary: BackupBatchSummary,
    source_batch_id: Option<String>,
    resumed_batch_id: Option<String>,
    resolved_variables: BackupVariables,
    retry_failed_steps: bool,
    webhook: Option<batch_webhook::Delivery>,
    email: Option<batch_email::Delivery>,
    items: Vec<BackupBatchItem>,
}

#[derive(Serialize)]
pub(super) struct BatchResult<'a> {
    pub(super) event: &'static str,
    pub(super) batch_id: &'a str,
    pub(super) status: &'a str,
    pub(super) started_at: i64,
    pub(super) finished_at: Option<i64>,
    pub(super) item_count: u32,
    pub(super) succeeded_count: u32,
    pub(super) not_selected_count: u32,
}

#[derive(Serialize)]
pub struct BackupBatchSummary {
    id: String,
    name: String,
    pub status: String,
    cancel_requested: bool,
    started_at: i64,
    finished_at: Option<i64>,
    item_count: u32,
    succeeded_count: u32,
    max_parallelism: u8,
    not_selected_count: u32,
}

#[derive(Serialize)]
struct BackupBatchItem {
    position: u32,
    profile_id: String,
    plan_revision: i64,
    project_name: String,
    profile_name: String,
    engine: String,
    environment: String,
    status: String,
    run_id: Option<String>,
    started_at: Option<i64>,
    finished_at: Option<i64>,
    message: Option<String>,
    depends_on: Vec<String>,
    on_failure_of: Vec<String>,
    branch_not_selected: bool,
    prefix: Option<BatchPrefix>,
    effective_prefix: Option<String>,
    output: Option<BatchOutput>,
    retry_limit: u8,
    retry_delay_minutes: u16,
    retry_at: Option<i64>,
    attempts: Vec<BatchAttempt>,
    unstarted: bool,
    resumable: bool,
}

#[derive(Serialize)]
struct BatchAttempt {
    attempt: u8,
    run_id: String,
    status: String,
    started_at: i64,
    finished_at: Option<i64>,
    message: Option<String>,
}

#[derive(Serialize)]
pub struct BackupBatchPage {
    entries: Vec<BackupBatchSummary>,
    next_before: Option<i64>,
}

enum BatchRequest<'a> {
    New(BackupBatchInput),
    Resume(&'a str),
}

#[derive(Clone, Copy)]
struct BatchExecution<'a> {
    confirmation: &'a str,
    tunnels: Option<&'a SshTunnelManager>,
    grant: Option<&'a BackupGrant>,
}

#[derive(Clone, Copy)]
struct PendingStep {
    index: usize,
    waiting_for_retry: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum StepOutcome {
    Succeeded,
    Failed,
    NotSelected,
    Unavailable,
}

impl StepOutcome {
    fn recorded(status: &str, branch_not_selected: bool) -> Self {
        match status {
            "succeeded" => Self::Succeeded,
            "failed" => Self::Failed,
            "skipped" if branch_not_selected => Self::NotSelected,
            _ => Self::Unavailable,
        }
    }
}

enum Readiness {
    Waiting,
    Ready,
    Blocked,
    NotSelected,
}

fn conditions<'a>(
    depends_on: &'a [String],
    on_failure_of: &'a [String],
) -> impl Iterator<Item = (&'a str, StepOutcome)> {
    depends_on
        .iter()
        .map(|id| (id.as_str(), StepOutcome::Succeeded))
        .chain(
            on_failure_of
                .iter()
                .map(|id| (id.as_str(), StepOutcome::Failed)),
        )
}

fn readiness(item: &BackupBatchPlan, outcomes: &HashMap<&str, StepOutcome>) -> Readiness {
    let mut waiting = false;
    let mut not_selected = false;
    for (id, expected) in conditions(&item.depends_on, &item.on_failure_of) {
        match outcomes.get(id) {
            None => waiting = true,
            Some(&actual) if actual == expected => {}
            Some(StepOutcome::NotSelected | StepOutcome::Succeeded) => not_selected = true,
            Some(_) => return Readiness::Blocked,
        }
    }
    if not_selected {
        Readiness::NotSelected
    } else if waiting {
        Readiness::Waiting
    } else {
        Readiness::Ready
    }
}

#[derive(Clone, Copy)]
pub(super) struct BatchStep<'a> {
    id: &'a str,
    position: usize,
    pub(super) prefix: Option<&'a str>,
}

impl BatchStep<'_> {
    pub(super) fn require_pending(self, db: &Connection, workspace: &str, now: i64) -> Result<()> {
        let pending = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM backup_batch_items i JOIN backup_batches b ON b.id=i.batch_id
              WHERE b.id=?1 AND b.workspace_path=?2 AND b.status='running' AND NOT b.cancel_requested AND i.position=?3 AND i.status='pending'
                AND (i.retry_at IS NULL OR i.retry_at<=?4))",
            params![self.id, workspace, self.position, now], |row| row.get::<_, bool>(0),
        ).map_err(db_error)?;
        if !pending {
            return Err("이 배치 항목은 시작할 수 없습니다.".into());
        }
        Ok(())
    }

    pub(super) fn started(
        self,
        db: &Connection,
        run_id: &str,
        at: i64,
        effective_prefix: &str,
    ) -> Result<()> {
        crate::require_changed(db.execute(
            "UPDATE backup_batch_items SET status='running', run_id=?3, started_at=coalesce(started_at,?4), effective_prefix=?5, retry_at=NULL
             WHERE batch_id=?1 AND position=?2 AND status='pending'",
            params![self.id, self.position, run_id, at, effective_prefix],
        ).map_err(db_error)?, "배치 항목의 시작을 기록하지 못했습니다.")?;
        db.execute("INSERT INTO backup_batch_attempts (batch_id,position,attempt,run_id,status,started_at)
            SELECT ?1,?2,coalesce(max(attempt),0)+1,?3,'running',?4 FROM backup_batch_attempts WHERE batch_id=?1 AND position=?2",
            params![self.id, self.position, run_id, at],
        ).map_err(db_error)?;
        Ok(())
    }

    pub(super) fn finished(
        self,
        db: &Connection,
        status: &str,
        at: i64,
        message: Option<&str>,
        output: Option<BatchOutput>,
        retryable_failure: bool,
    ) -> Result<()> {
        let output = output
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "백업 결과를 기록하지 못했습니다.")?;
        let attempt = db.query_row("UPDATE backup_batch_attempts SET status=?3, finished_at=?4, message=?5
            WHERE batch_id=?1 AND position=?2 AND status='running' RETURNING attempt",
            params![self.id, self.position, status, at, message], |row| row.get::<_, u8>(0),
        ).map_err(db_error)?;
        let retry_at: Option<i64> = if retryable_failure {
            db.query_row("SELECT CASE WHEN NOT b.cancel_requested AND i.retry_limit>=?3 THEN ?4+i.retry_delay_minutes*60 END
                FROM backup_batch_items i JOIN backup_batches b ON b.id=i.batch_id WHERE i.batch_id=?1 AND i.position=?2",
                params![self.id, self.position, attempt, at], |row| row.get(0),
            ).map_err(db_error)?
        } else { None };
        let (status, finished_at, message) = if retry_at.is_some() { ("pending", None, None) } else { (status, Some(at), message) };
        crate::require_changed(db.execute(
            "UPDATE backup_batch_items SET status=?3, finished_at=?4, message=?5, output=?6, retry_at=?7
             WHERE batch_id=?1 AND position=?2 AND status='running'",
            params![self.id, self.position, status, finished_at, message, output, retry_at],
        ).map_err(db_error)?, "배치 항목의 결과를 기록하지 못했습니다.")
    }

    fn retry_at(self, db: &Connection) -> Result<Option<i64>> {
        db.query_row("SELECT retry_at FROM backup_batch_items WHERE batch_id=?1 AND position=?2",
            params![self.id, self.position], |row| row.get(0),
        ).map_err(db_error)
    }

    fn rejected(self, db: &Connection, message: &str) -> Result<()> {
        let tx = db.unchecked_transaction().map_err(db_error)?;
        let ended = unix_now()?;
        tx.execute("UPDATE backup_batch_attempts SET status='interrupted', finished_at=?3, message=?4
                WHERE batch_id=?1 AND position=?2 AND status='running'",
            params![self.id, self.position, ended, message],
        ).map_err(db_error)?;
        tx.execute(
            "UPDATE backup_batch_items SET status=CASE status WHEN 'running' THEN 'interrupted' ELSE 'rejected' END,
                finished_at=?3, message=?4, retry_at=NULL WHERE batch_id=?1 AND position=?2 AND status IN ('pending','running')",
            params![self.id, self.position, ended, message],
        ).map_err(db_error)?;
        tx.commit().map_err(db_error)
    }

    fn dependency_skipped(self, db: &Connection, branch_not_selected: bool) -> Result<()> {
        db.execute(
            "UPDATE backup_batch_items SET status='skipped', finished_at=?3, message=?4, branch_not_selected=?5
              WHERE batch_id=?1 AND position=?2 AND status='pending'",
            params![self.id, self.position, unix_now()?, if branch_not_selected { BRANCH_NOT_SELECTED } else { DEPENDENCY_SKIPPED }, branch_not_selected],
        )
        .map_err(db_error)?;
        Ok(())
    }
}

impl Store {
    pub fn run_backup_batch(
        &self,
        mut input: BackupBatchInput,
        confirmation: &str,
        tunnels: Option<&SshTunnelManager>,
        started: impl FnOnce(&str),
    ) -> Result<BackupBatch> {
        input.validate_new()?;
        self.execute_backup_batch(
            BatchRequest::New(input),
            BatchExecution { confirmation, tunnels, grant: None },
            started,
        )
    }

    pub fn resume_backup_batch(
        &self,
        source_id: &str,
        confirmation: &str,
        tunnels: Option<&SshTunnelManager>,
        started: impl FnOnce(&str),
    ) -> Result<BackupBatch> {
        self.execute_backup_batch(
            BatchRequest::Resume(source_id),
            BatchExecution { confirmation, tunnels, grant: None },
            started,
        )
    }

    fn execute_backup_batch(
        &self,
        request: BatchRequest<'_>,
        execution: BatchExecution<'_>,
        started: impl FnOnce(&str),
    ) -> Result<BackupBatch> {
        let workspace = self.backup_workspace_path()?;
        if matches!(request, BatchRequest::Resume(_)) {
            self.recover_backup_batches(&workspace)?;
        }
        let id = Uuid::new_v4().to_string();
        let lock = batch_lock_path(&workspace, &id);
        let lease = BatchLease {
            file: backup_lock(&lock, false)?,
            path: lock,
        };
        if lease.file.is_none() {
            return Err("배치 실행 잠금을 얻지 못했습니다.".into());
        }
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if let Some(grant) = execution.grant {
            grant.require(&tx, &workspace, BackupScope::Start)?;
        }
        let (mut input, source_id) = match request {
            BatchRequest::New(input) => (input, None),
            BatchRequest::Resume(source_id) => {
                (resume_input(&tx, &workspace, source_id)?, Some(source_id))
            }
        };
        let prepared = prepare_batch(
            &tx, &workspace, &input, execution.grant.map(|grant| grant.project_id.as_str()),
        )?;
        input.variables = prepared.variables;
        tx.execute("INSERT INTO backup_batches (id, workspace_path, name, status, started_at, max_parallelism, retry_failed_steps, resolved_variables)
            VALUES (?1, ?2, ?3, 'running', ?4, ?5, ?6, ?7)",
            params![id, workspace, input.name, unix_now()?, input.max_parallelism, input.retry_failed_steps,
                serde_json::to_string(&input.variables).map_err(|_| "배치에 적용한 변수를 기록하지 못했습니다.")?],
        ).map_err(db_error)?;
        for (position, step) in prepared.steps.iter().enumerate() {
            let item = &input.items[step.index];
            let plan = &step.plan;
            if plan.environment == "PROD" && execution.confirmation != "PROD" {
                return Err("운영 환경을 포함한 배치를 실행하려면 PROD를 입력하세요.".into());
            }
            if plan.requires_desktop_tunnel && execution.tunnels.is_none() {
                return Err(
                    "열린 SSH 터널이 필요한 백업 계획은 데스크톱 앱에서 실행하세요.".into(),
                );
            }
            tx.execute(
                "INSERT INTO backup_batch_items (batch_id, position, profile_id, plan_revision, project_name, profile_name, engine, environment, depends_on, on_failure_of, prefix_input, retry_limit, retry_delay_minutes)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![id, position, plan.profile_id, plan.revision, plan.project_name, plan.profile_name, plan.engine, plan.environment,
                    serde_json::to_string(&item.depends_on).map_err(|_| "선행 백업 계획을 기록하지 못했습니다.")?,
                    serde_json::to_string(&item.on_failure_of).map_err(|_| "실패 분기 조건을 기록하지 못했습니다.")?,
                    item.prefix.as_ref().map(serde_json::to_string).transpose().map_err(|_| "배치 접두어를 기록하지 못했습니다.")?,
                    step.retry_limit, step.retry_delay_minutes],
            ).map_err(db_error)?;
        }
        if let Some(source_id) = source_id {
            tx.execute(
                "INSERT INTO backup_batch_continuations (source_id, resumed_id) VALUES (?1, ?2)",
                params![source_id, id],
            )
            .map_err(db_error)?;
        }
        batch_webhook::queue(&tx, &workspace, &id)?;
        batch_email::queue(&tx, &workspace, &id)?;
        if let Some(grant) = execution.grant {
            api::record_admission(&tx, grant, &id, input.items.len())?;
        }
        tx.commit().map_err(db_error)?;
        started(&id);
        let order = prepared.steps.into_iter().map(|step| step.index).collect();
        self.run_batch_steps(&db, &id, &input, order, execution)?;
        finish_batch(&db, &id, false)?;
        let mut batch = read_batch(&db, &workspace, &id)?;
        if batch.webhook.is_some() || batch.email.is_some() {
            let summary = &batch.summary;
            let result = BatchResult {
                event: "backup.batch.finished",
                batch_id: &summary.id,
                status: &summary.status,
                started_at: summary.started_at,
                finished_at: summary.finished_at,
                item_count: summary.item_count,
                succeeded_count: summary.succeeded_count,
                not_selected_count: summary.not_selected_count,
            };
            if batch.webhook.is_some() {
                if let Ok(delivery) = batch_webhook::deliver(self, &mut db, &workspace, &result) {
                    batch.webhook = delivery;
                }
            }
            if batch.email.is_some() {
                if let Ok(delivery) = batch_email::deliver(self, &mut db, &workspace, &result) {
                    batch.email = delivery;
                }
            }
        }
        Ok(batch)
    }

    fn run_batch_steps(
        &self,
        db: &Connection,
        id: &str,
        input: &BackupBatchInput,
        order: Vec<usize>,
        execution: BatchExecution<'_>,
    ) -> Result<()> {
        let mut pending = order.into_iter().map(|index| Some(PendingStep { index, waiting_for_retry: false })).collect::<Vec<_>>();
        let mut outcomes = HashMap::new();
        let mut successful_runs = HashMap::new();
        let mut capacity_retry_at = Instant::now();
        let coordinator = thread::current();
        thread::scope(|scope| {
            let mut running = Vec::<(
                usize,
                usize,
                thread::ScopedJoinHandle<'_, Result<Option<BackupRun>>>,
            )>::new();
            loop {
                let mut current = 0;
                while current < running.len() {
                    if !running[current].2.is_finished() {
                        current += 1;
                        continue;
                    }
                    let (position, index, worker) = running.swap_remove(current);
                    let step = BatchStep {
                        id,
                        position,
                        prefix: None,
                    };
                    let outcome = worker
                        .join()
                        .map_err(|_| "백업 단계의 실행 스레드가 종료되었습니다.")?;
                    let waiting_for_retry = input.retry_failed_steps && step.retry_at(db)?.is_some();
                    let outcome = match outcome {
                        Ok(Some(_)) if waiting_for_retry => {
                            pending[position] = Some(PendingStep { index, waiting_for_retry });
                            continue;
                        }
                        Ok(Some(run)) => {
                            let outcome = StepOutcome::recorded(&run.status, false);
                            if outcome == StepOutcome::Succeeded {
                                successful_runs
                                    .insert(input.items[index].profile_id.as_str(), run.id);
                            }
                            outcome
                        }
                        Ok(None) if input.max_parallelism > 1 || waiting_for_retry => {
                            pending[position] = Some(PendingStep { index, waiting_for_retry });
                            capacity_retry_at = Instant::now() + BATCH_POLL;
                            continue;
                        }
                        Ok(None) => {
                            step.rejected(db, BACKUP_CAPACITY_REACHED)?;
                            StepOutcome::Unavailable
                        }
                        Err(error) => {
                            step.rejected(db, &error)?;
                            StepOutcome::Unavailable
                        }
                    };
                    outcomes.insert(input.items[index].profile_id.as_str(), outcome);
                }

                let (stopped, workspace_limit) = db.query_row(
                    "SELECT b.cancel_requested, p.max_concurrent FROM backup_batches b, backup_execution_policy p WHERE b.id=?1 AND p.id=1",
                    [id], |row| Ok((row.get::<_, bool>(0)?, row.get::<_, u8>(1)?)),
                ).map_err(db_error)?;
                if !stopped {
                    let limit = usize::from(input.max_parallelism.min(workspace_limit));
                    let now = unix_now()?;
                    for (position, next) in pending.iter_mut().enumerate() {
                        let Some(PendingStep { index, waiting_for_retry }) = *next else { continue };
                        let item = &input.items[index];
                        let step = BatchStep {
                            id,
                            position,
                            prefix: None,
                        };
                        let decision = readiness(item, &outcomes);
                        if matches!(decision, Readiness::Blocked | Readiness::NotSelected) {
                            let not_selected = matches!(decision, Readiness::NotSelected);
                            step.dependency_skipped(db, not_selected)?;
                            outcomes.insert(
                                item.profile_id.as_str(),
                                StepOutcome::recorded("skipped", not_selected),
                            );
                            *next = None;
                        } else if running.len() < limit
                            && Instant::now() >= capacity_retry_at
                            && matches!(decision, Readiness::Ready)
                            && (!waiting_for_retry || step.retry_at(db)?.is_none_or(|at| at <= now))
                        {
                            let prefix = match &item.prefix {
                                Some(BatchPrefix::Literal { value }) => Some(value.clone()),
                                Some(BatchPrefix::Variable { name }) => Some(
                                    input
                                        .variables
                                        .get(name)
                                        .ok_or("배치에 적용한 변수 값을 찾을 수 없습니다.")?
                                        .clone(),
                                ),
                                Some(BatchPrefix::PreviousRun { profile_id }) => Some(
                                    successful_runs
                                        .get(profile_id.as_str())
                                        .ok_or("선행 백업의 실행 ID를 찾을 수 없습니다.")?
                                        .clone(),
                                ),
                                None => None,
                            };
                            let coordinator = &coordinator;
                            let worker = thread::Builder::new()
                                .spawn_scoped(scope, move || {
                                    let step = BatchStep {
                                        prefix: prefix.as_deref(),
                                        ..step
                                    };
                                    let approved = execution.grant.map(|grant| ApiAdmission {
                                        grant,
                                        confirmation: execution.confirmation,
                                        accepted: &|_| {},
                                    });
                                    let result = self.run_automation_backup(
                                        &item.profile_id,
                                        item.revision,
                                        execution.confirmation,
                                        approved,
                                        Some(step),
                                        execution.tunnels,
                                    );
                                    coordinator.unpark();
                                    result
                                })
                                .map_err(|_| "백업 단계의 실행 스레드를 시작할 수 없습니다.")?;
                            running.push((position, index, worker));
                            *next = None;
                        }
                    }
                }
                if running.is_empty() && (stopped || pending.iter().all(Option::is_none)) {
                    return Ok(());
                }
                if running.is_empty() && pending.iter().flatten().any(|step| step.waiting_for_retry) {
                    thread::park_timeout(RETRY_WAIT_POLL);
                } else {
                    thread::park_timeout(BATCH_POLL);
                }
            }
        })
    }

    pub fn list_backup_batches(&self, before: Option<i64>) -> Result<BackupBatchPage> {
        if before.is_some_and(|rowid| rowid <= 0) {
            return Err("유효하지 않은 배치 페이지입니다.".into());
        }
        let workspace = self.backup_workspace_path()?;
        self.recover_backup_batches(&workspace)?;
        let db = self.connect()?;
        let mut query = db.prepare(&format!(
            "SELECT {SUMMARY_COLUMNS}, b.rowid FROM backup_batches b
                WHERE b.workspace_path=?1 AND (?2 IS NULL OR b.rowid<?2) ORDER BY b.rowid DESC LIMIT ?3"
        )).map_err(db_error)?;
        let rows = query
            .query_map(params![workspace, before, PAGE_SIZE + 1], |row| {
                Ok((row.get(10)?, summary(row)?))
            })
            .map_err(db_error)?;
        let mut records = rows
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        let next_before = if records.len() > PAGE_SIZE {
            records.pop();
            records.last().map(|(position, _)| *position)
        } else {
            None
        };
        Ok(BackupBatchPage {
            entries: records.into_iter().map(|(_, record)| record).collect(),
            next_before,
        })
    }

    pub fn backup_batch_status(&self, id: &str) -> Result<BackupBatch> {
        let workspace = self.backup_workspace_path()?;
        self.recover_backup_batches(&workspace)?;
        read_batch(&self.connect()?, &workspace, id)
    }

    pub fn cancel_backup_batch(&self, id: &str) -> Result<bool> {
        let workspace = self.backup_workspace_path()?;
        self.recover_backup_batches(&workspace)?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let changed = request_batch_cancellation(&tx, &workspace, id)?;
        tx.commit().map_err(db_error)?;
        Ok(changed)
    }

    fn recover_backup_batches(&self, workspace: &str) -> Result<()> {
        let mut db = self.connect()?;
        let active: bool = db
            .query_row(
                &format!("SELECT EXISTS({ACTIVE_BATCHES})"),
                [workspace],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if !active {
            return Ok(());
        }
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let ids = {
            let mut query = tx.prepare(ACTIVE_BATCHES).map_err(db_error)?;
            let rows = query
                .query_map([workspace], |row| row.get::<_, String>(0))
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)?
        };
        let mut leases = Vec::new();
        for id in ids {
            if Uuid::parse_str(&id)
                .ok()
                .is_none_or(|parsed| parsed.to_string() != id)
            {
                return Err("배치 실행 ID가 유효하지 않습니다.".into());
            }
            let path = batch_lock_path(workspace, &id);
            let file = match OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => match file.try_lock() {
                    Ok(()) => Some(file),
                    Err(TryLockError::WouldBlock) => continue,
                    Err(TryLockError::Error(_)) => {
                        return Err("배치 실행 잠금을 확인하지 못했습니다.".into())
                    }
                },
                Err(error) if error.kind() == ErrorKind::NotFound => None,
                Err(_) => return Err("배치 실행 잠금을 열 수 없습니다.".into()),
            };
            let ended = unix_now()?;
            tx.execute("UPDATE backup_batch_attempts SET status='interrupted', finished_at=?2, message=?3
                WHERE batch_id=?1 AND status='running'", params![id, ended, ABANDONED]).map_err(db_error)?;
            let interrupted = tx.execute("UPDATE backup_batch_items SET status=CASE status WHEN 'running' THEN 'interrupted' ELSE 'skipped' END,
                finished_at=?2, message=?3, retry_at=NULL WHERE batch_id=?1 AND status IN ('pending','running')",
                params![id, ended, ABANDONED]).map_err(db_error)?;
            finish_batch(&tx, &id, interrupted != 0)?;
            batch_webhook::abandon(&tx, &id)?;
            batch_email::abandon(&tx, &id)?;
            leases.push(BatchLease { file, path });
        }
        tx.commit().map_err(db_error)?;
        if !leases.is_empty() {
            self.recover_automation_backup_runs()?;
        }
        Ok(())
    }
}

const ACTIVE_BATCHES: &str =
    "SELECT id FROM backup_batches WHERE workspace_path=?1 AND status='running'
    UNION SELECT b.id FROM backup_webhook_deliveries w JOIN backup_batches b ON b.id=w.batch_id
    WHERE b.workspace_path=?1 AND w.status IN ('pending','sending')
    UNION SELECT b.id FROM backup_email_deliveries e JOIN backup_batches b ON b.id=e.batch_id
    WHERE b.workspace_path=?1 AND e.status IN ('pending','sending')";

fn request_batch_cancellation(db: &Connection, workspace: &str, id: &str) -> Result<bool> {
    let changed = db.execute(
        "UPDATE backup_batches SET cancel_requested=1 WHERE id=?1 AND workspace_path=?2 AND status='running' AND NOT cancel_requested",
        params![id, workspace],
    ).map_err(db_error)?;
    if changed == 0 {
        return Ok(false);
    }
    db.execute("UPDATE backup_batch_items SET status='skipped', finished_at=?2, message=?3, retry_at=NULL WHERE batch_id=?1 AND status='pending'",
        params![id, unix_now()?, STOPPED]).map_err(db_error)?;
    let mut query = db.prepare("SELECT profile_id, run_id FROM backup_batch_items WHERE batch_id=?1 AND status='running'").map_err(db_error)?;
    let running = query
        .query_map([id], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    for (profile, run) in running {
        request_backup_cancellation(db, workspace, &profile, &run)?;
    }
    Ok(true)
}

struct PreparedBatch {
    validated_at: i64,
    variables: BackupVariables,
    steps: Vec<PreparedStep>,
}

struct PreparedStep {
    index: usize,
    plan: AutomationBackupPlan,
    timeout_seconds: u32,
    retry_limit: u8,
    retry_delay_minutes: u16,
    server_destination: bool,
    destination_example: PathBuf,
}

fn prepare_batch(db: &Connection, workspace: &str, input: &BackupBatchInput, project: Option<&str>) -> Result<PreparedBatch> {
    validate_parallelism(input.max_parallelism)?;
    let variables = input.resolve_variables(db)?;
    let order = dependency_order(input.items.iter().map(|item| {
        (item.profile_id.as_str(), item.depends_on.as_slice(), item.on_failure_of.as_slice())
    }))?;
    let mut plans = list_plans(db, workspace, project)?
        .into_iter()
        .map(|plan| (plan.profile_id.clone(), plan))
        .collect::<HashMap<_, _>>();
    let validated_at = unix_now()?;
    let mut steps = Vec::with_capacity(order.len());
    for index in order {
        let item = &input.items[index];
        let plan = plans
            .remove(&item.profile_id)
            .ok_or("서로 다른 활성 백업 계획을 선택하세요.")?;
        if plan.requires_review || plan.revision != item.revision {
            return Err(format!(
                "{}의 백업 계획을 다시 검토하세요.",
                plan.profile_name
            ));
        }
        let saved = read_plan(db, &item.profile_id)?.ok_or("백업 계획을 저장하세요.")?;
        let prefix = match &item.prefix {
            Some(prefix) => {
                prefix.value_for_plan(&saved, &plan.profile_name, &item.depends_on, &variables)?
            }
            None => &saved.prefix,
        };
        let engine = saved.engine();
        let example = file_name::backup_file_name(
            &saved.file_name_template, prefix, validated_at, engine, "manual", Uuid::nil(),
        )?;
        steps.push(PreparedStep {
            index,
            plan,
            timeout_seconds: saved.timeout_seconds,
            retry_limit: if input.retry_failed_steps { saved.retry_limit } else { 0 },
            retry_delay_minutes: saved.retry_delay_minutes,
            server_destination: matches!(engine, PlanEngine::SqlServer | PlanEngine::Oracle),
            destination_example: saved.destination(&example)?,
        });
    }
    Ok(PreparedBatch {
        validated_at,
        variables,
        steps,
    })
}

pub(super) fn dependency_order<'a>(
    plans: impl IntoIterator<Item = (&'a str, &'a [String], &'a [String])>,
) -> Result<Vec<usize>> {
    let plans = plans.into_iter().collect::<Vec<_>>();
    let ids = plans.iter().map(|(id, _, _)| *id).collect::<HashSet<_>>();
    if ids.len() != plans.len() {
        return Err("서로 다른 활성 백업 계획을 선택하세요.".into());
    }
    for &(id, depends_on, on_failure_of) in &plans {
        let mut seen = HashSet::new();
        if conditions(depends_on, on_failure_of).any(|(dependency, _)| {
            dependency == id || !ids.contains(dependency) || !seen.insert(dependency)
        }) {
            return Err("선행 계획에는 배치에 포함된 다른 계획을 중복 없이 지정하세요.".into());
        }
    }
    let mut ordered = Vec::with_capacity(plans.len());
    let mut ready = HashSet::new();
    while ordered.len() < plans.len() {
        let (index, &(id, _, _)) = plans
            .iter()
            .enumerate()
            .find(|(_, (id, depends_on, on_failure_of))| {
                !ready.contains(id)
                    && conditions(depends_on, on_failure_of)
                        .all(|(dependency, _)| ready.contains(dependency))
            })
            .ok_or("선행 백업 계획이 서로를 기다리지 않도록 순환 의존성을 제거하세요.")?;
        ready.insert(id);
        ordered.push(index);
    }
    Ok(ordered)
}

struct BatchLease {
    file: Option<File>,
    path: PathBuf,
}

impl Drop for BatchLease {
    fn drop(&mut self) {
        // A lease without a file never acquired the lock or observed an absent file.
        if let Some(file) = self.file.take() {
            drop(file);
            let _ = fs::remove_file(&self.path);
        }
    }
}

fn batch_lock_path(workspace: &str, id: &str) -> PathBuf {
    let mut path = Path::new(workspace).as_os_str().to_owned();
    path.push(format!(".backup-batch-{id}.lock"));
    path.into()
}

fn finish_batch(db: &Connection, id: &str, orphan: bool) -> Result<()> {
    db.execute(
        "UPDATE backup_batches SET finished_at=?2, status=CASE
          WHEN NOT EXISTS(SELECT 1 FROM backup_batch_items WHERE batch_id=?1 AND status<>'succeeded' AND NOT branch_not_selected) THEN 'succeeded'
          WHEN EXISTS(SELECT 1 FROM backup_batch_items WHERE batch_id=?1 AND status='succeeded') THEN 'partial_success'
          WHEN ?3 OR EXISTS(SELECT 1 FROM backup_batch_items WHERE batch_id=?1 AND status='interrupted') THEN 'interrupted'
          WHEN cancel_requested THEN 'cancelled' ELSE 'failed' END WHERE id=?1 AND status='running'",
        params![id, unix_now()?, orphan],
    ).map_err(db_error)?;
    Ok(())
}

const SUMMARY_COLUMNS: &str =
    "b.id, b.name, b.status, b.cancel_requested, b.started_at, b.finished_at,
    (SELECT count(*) FROM backup_batch_items i WHERE i.batch_id=b.id),
    (SELECT count(*) FROM backup_batch_items i WHERE i.batch_id=b.id AND i.status='succeeded'), b.max_parallelism,
    (SELECT count(*) FROM backup_batch_items i WHERE i.batch_id=b.id AND i.branch_not_selected)";

fn summary(row: &Row<'_>) -> rusqlite::Result<BackupBatchSummary> {
    Ok(BackupBatchSummary {
        id: row.get(0)?,
        name: row.get(1)?,
        status: row.get(2)?,
        cancel_requested: row.get(3)?,
        started_at: row.get(4)?,
        finished_at: row.get(5)?,
        item_count: row.get(6)?,
        succeeded_count: row.get(7)?,
        max_parallelism: row.get(8)?,
        not_selected_count: row.get(9)?,
    })
}

fn read_batch(db: &Connection, workspace: &str, id: &str) -> Result<BackupBatch> {
    let tx = db.unchecked_transaction().map_err(db_error)?;
    let batch = read_batch_snapshot(&tx, workspace, id)?;
    tx.commit().map_err(db_error)?;
    Ok(batch)
}

fn decode_json<T: serde::de::DeserializeOwned>(value: &str, index: usize) -> rusqlite::Result<T> {
    serde_json::from_str(value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn read_optional_json<T: serde::de::DeserializeOwned>(
    row: &Row<'_>,
    index: usize,
) -> rusqlite::Result<Option<T>> {
    row.get::<_, Option<String>>(index)?
        .as_deref()
        .map(|value| decode_json(value, index))
        .transpose()
}

fn read_batch_snapshot(db: &Connection, workspace: &str, id: &str) -> Result<BackupBatch> {
    let (summary, source_batch_id, resumed_batch_id, resolved_variables, retry_failed_steps) = db
        .query_row(
            &format!(
                "SELECT {SUMMARY_COLUMNS},
          (SELECT source_id FROM backup_batch_continuations WHERE resumed_id=b.id),
          (SELECT resumed_id FROM backup_batch_continuations WHERE source_id=b.id), b.resolved_variables, b.retry_failed_steps
         FROM backup_batches b WHERE b.id=?1 AND b.workspace_path=?2"
            ),
            params![id, workspace],
            |row| Ok((summary(row)?, row.get(10)?, row.get(11)?, decode_json(&row.get::<_, String>(12)?, 12)?, row.get(13)?)),
        )
        .optional()
        .map_err(db_error)?
        .ok_or("이 작업 공간에 해당 배치가 없습니다.")?;
    let mut items = {
        let mut query = db.prepare("SELECT i.position, i.profile_id, i.plan_revision, i.project_name, i.profile_name, i.engine, i.environment,
            i.status, i.run_id, i.started_at, i.finished_at, i.message, i.depends_on, i.on_failure_of, i.branch_not_selected,
            i.prefix_input, i.effective_prefix, i.output, r.path, CAST(r.size_bytes AS TEXT), a.sha256, r.server_artifact IS NOT NULL,
            i.retry_limit, i.retry_delay_minutes, i.retry_at
            FROM backup_batch_items i
            LEFT JOIN backup_runs r ON i.output IS NULL AND i.status='succeeded' AND r.status='succeeded'
                AND r.id=i.run_id AND r.profile_id=i.profile_id AND r.workspace_path=?2
            LEFT JOIN backup_artifacts a ON a.run_id=r.id
            WHERE i.batch_id=?1 ORDER BY i.position").map_err(db_error)?;
        let rows = query
            .query_map(params![id, workspace], |row| {
                let status: String = row.get(7)?;
                let run_id: Option<String> = row.get(8)?;
                let started_at: Option<i64> = row.get(9)?;
                // Admission assigns both fields before handing work to a backup engine.
                let unstarted = matches!(status.as_str(), "skipped" | "rejected")
                    && run_id.is_none()
                    && started_at.is_none();
                let mut output = read_optional_json(row, 17)?;
                if let (None, Some(path)) = (&output, row.get::<_, Option<String>>(18)?) {
                    output = Some(BatchOutput {
                        path,
                        size_bytes: row.get(19)?,
                        sha256: row.get(20)?,
                        server: row.get(21)?,
                    });
                }
                Ok(BackupBatchItem {
                    position: row.get(0)?,
                    profile_id: row.get(1)?,
                    plan_revision: row.get(2)?,
                    project_name: row.get(3)?,
                    profile_name: row.get(4)?,
                    engine: row.get(5)?,
                    environment: row.get(6)?,
                    status,
                    run_id,
                    started_at,
                    finished_at: row.get(10)?,
                    message: row.get(11)?,
                    depends_on: decode_json(&row.get::<_, String>(12)?, 12)?,
                    on_failure_of: decode_json(&row.get::<_, String>(13)?, 13)?,
                    branch_not_selected: row.get(14)?,
                    prefix: read_optional_json(row, 15)?,
                    effective_prefix: row.get(16)?,
                    output,
                    retry_limit: row.get(22)?,
                    retry_delay_minutes: row.get(23)?,
                    retry_at: row.get(24)?,
                    attempts: Vec::new(),
                    unstarted,
                    resumable: false,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?
    };
    let mut query = db.prepare("SELECT position, attempt, run_id, status, started_at, finished_at, message
        FROM backup_batch_attempts WHERE batch_id=?1 ORDER BY position, attempt").map_err(db_error)?;
    let rows = query.query_map([id], |row| Ok((row.get::<_, u32>(0)?, BatchAttempt {
        attempt: row.get(1)?, run_id: row.get(2)?, status: row.get(3)?, started_at: row.get(4)?, finished_at: row.get(5)?, message: row.get(6)?,
    }))).map_err(db_error)?;
    for row in rows {
        let (position, attempt) = row.map_err(db_error)?;
        if let Some(item) = items.iter_mut().find(|item| item.position == position) { item.attempts.push(attempt); }
    }
    let mut outcomes = HashMap::new();
    let mut candidates = HashSet::new();
    for item in &mut items {
        item.resumable = item.unstarted
            && !item.branch_not_selected
            && conditions(&item.depends_on, &item.on_failure_of).all(|(id, expected)| {
                candidates.contains(id) || outcomes.get(id) == Some(&expected)
            });
        if item.resumable {
            candidates.insert(item.profile_id.as_str());
        }
        outcomes.insert(
            item.profile_id.as_str(),
            StepOutcome::recorded(&item.status, item.branch_not_selected),
        );
    }
    Ok(BackupBatch {
        summary,
        source_batch_id,
        resumed_batch_id,
        resolved_variables,
        retry_failed_steps,
        webhook: batch_webhook::read_delivery(db, id)?,
        email: batch_email::read_delivery(db, id)?,
        items,
    })
}

fn resume_input(db: &Connection, workspace: &str, source_id: &str) -> Result<BackupBatchInput> {
    let batch = read_batch_snapshot(db, workspace, source_id)?;
    if batch.summary.status == "running" {
        return Err("배치의 실행이 끝난 뒤 이어서 실행할 수 있습니다.".into());
    }
    if batch.resumed_batch_id.is_some() {
        return Err("이미 이어서 실행한 배치입니다. 이어진 배치의 결과를 확인하세요.".into());
    }
    let outcomes = batch
        .items
        .iter()
        .map(|item| {
            (
                item.profile_id.clone(),
                StepOutcome::recorded(&item.status, item.branch_not_selected),
            )
        })
        .collect::<HashMap<_, _>>();
    let completed_runs = batch
        .items
        .iter()
        .filter_map(|item| {
            item.run_id
                .as_ref()
                .map(|id| (item.profile_id.clone(), id.clone()))
        })
        .collect::<HashMap<_, _>>();
    let items = batch
        .items
        .into_iter()
        .filter(|item| item.resumable)
        .map(|item| {
            let prefix = match item.prefix {
                Some(BatchPrefix::PreviousRun { profile_id })
                    if outcomes.get(&profile_id) == Some(&StepOutcome::Succeeded) =>
                {
                    let value = completed_runs
                        .get(&profile_id)
                        .ok_or("이전 백업의 실행 ID를 찾을 수 없습니다.")?
                        .clone();
                    Some(BatchPrefix::Literal { value })
                }
                prefix => prefix,
            };
            Ok(BackupBatchPlan {
                profile_id: item.profile_id,
                revision: item.plan_revision,
                depends_on: item
                    .depends_on
                    .into_iter()
                    .filter(|id| outcomes.get(id) != Some(&StepOutcome::Succeeded))
                    .collect(),
                on_failure_of: item
                    .on_failure_of
                    .into_iter()
                    .filter(|id| outcomes.get(id) != Some(&StepOutcome::Failed))
                    .collect(),
                prefix,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    if items.is_empty() {
        return Err("이어서 실행할 미실행 항목이 없습니다.".into());
    }
    Ok(BackupBatchInput {
        name: batch.summary.name,
        items,
        max_parallelism: batch.summary.max_parallelism,
        retry_failed_steps: batch.retry_failed_steps,
        variables: batch.resolved_variables,
    })
}

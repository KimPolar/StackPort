use stackport_core::{
    backup_artifact::{RemovalPreview, RemovalResult},
    backup_schedule::{
        AutomationBackupPlan, BackupBatch, BackupBatchInput, BackupBatchPage, BackupBatchPreview, BackupBatchTemplate, BackupBatchTemplateSummary,
        BackupCalendar, BackupCapacity, BackupEmailSettings, BackupEmailWrite, BackupExecutionPolicy, BackupHistoryCursor, BackupHistoryFilter,
        BackupHistoryPage, BackupPlanState, BackupPlanValidation, BackupPlanWrite, BackupRun, CalendarOccurrence, ExpiredBackupPage,
        BackupVariables, BackupWebhookSettings, BackupWebhookWrite, BackupWorkspaceVariables, MAX_CONCURRENT_BACKUPS,
    },
    BackupTunnelRoute, PostgresProfile, SshTunnelManager, Store,
};
use std::{
    sync::mpsc::{self, RecvTimeoutError, Sender},
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Emitter, Manager, State};

pub(crate) struct Scheduler(Vec<Sender<()>>);

impl Scheduler {
    pub(crate) fn start(app: AppHandle, store: Store) -> std::io::Result<Self> {
        let mut workers = Vec::with_capacity(usize::from(MAX_CONCURRENT_BACKUPS));
        for index in 1..=MAX_CONCURRENT_BACKUPS {
            let (stop, stopped) = mpsc::channel();
            let app = app.clone();
            let store = store.clone();
            std::thread::Builder::new()
                .name(format!("backup-scheduler-{index}"))
                .spawn(move || {
                    while let Err(RecvTimeoutError::Timeout) =
                        stopped.recv_timeout(Duration::from_secs(2))
                    {
                        if let Ok(Some(run)) = store.run_due_backup(app.state::<SshTunnelManager>().inner()) {
                            let _ = app.emit("backup-finished", (run.engine, run.status));
                        }
                    }
                })?;
            workers.push(stop);
        }
        let (stop, stopped) = mpsc::channel();
        std::thread::Builder::new()
            .name("dictionary-scheduler".into())
            .spawn(move || {
                while let Err(RecvTimeoutError::Timeout) = stopped.recv_timeout(Duration::from_secs(2)) {
                    super::dictionary_schedule::run_due(&app, &store);
                }
            })?;
        workers.push(stop);
        Ok(Self(workers))
    }

    pub(crate) fn stop(&self) {
        for worker in &self.0 {
            let _ = worker.send(());
        }
    }
}

#[tauri::command]
pub(crate) async fn list_backup_history(store: State<'_, Store>, filter: BackupHistoryFilter, before: Option<BackupHistoryCursor>) -> Result<BackupHistoryPage, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_backup_history(filter, before)).await
}

#[tauri::command]
pub(crate) async fn backup_webhook_settings(store: State<'_, Store>) -> Result<BackupWebhookSettings, String> {
    let store = store.inner().clone();
    super::worker(move || store.backup_webhook_settings()).await
}

#[tauri::command]
pub(crate) async fn save_backup_webhook_settings(store: State<'_, Store>, input: BackupWebhookWrite) -> Result<BackupWebhookSettings, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_backup_webhook_settings(input)).await
}

#[tauri::command]
pub(crate) async fn backup_email_settings(store: State<'_, Store>) -> Result<BackupEmailSettings, String> {
    let store = store.inner().clone();
    super::worker(move || store.backup_email_settings()).await
}

#[tauri::command]
pub(crate) async fn save_backup_email_settings(store: State<'_, Store>, input: BackupEmailWrite) -> Result<BackupEmailSettings, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_backup_email_settings(input)).await
}

#[tauri::command]
pub(crate) async fn backup_workspace_variables(store: State<'_, Store>) -> Result<BackupWorkspaceVariables, String> {
    let store = store.inner().clone();
    super::worker(move || store.backup_workspace_variables()).await
}

#[tauri::command]
pub(crate) async fn save_backup_workspace_variables(store: State<'_, Store>, revision: i64, variables: BackupVariables) -> Result<BackupWorkspaceVariables, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_backup_workspace_variables(revision, variables)).await
}

#[tauri::command]
pub(crate) async fn list_project_backup_plans(store: State<'_, Store>, project_id: String) -> Result<Vec<AutomationBackupPlan>, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_project_backup_plans(&project_id)).await
}

#[tauri::command]
pub(crate) async fn list_batch_backup_plans(store: State<'_, Store>) -> Result<Vec<AutomationBackupPlan>, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_automation_backup_plans()).await
}

#[tauri::command]
pub(crate) async fn list_backup_batches(store: State<'_, Store>, before: Option<i64>) -> Result<BackupBatchPage, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_backup_batches(before)).await
}

#[tauri::command]
pub(crate) async fn backup_batch_status(store: State<'_, Store>, id: String) -> Result<BackupBatch, String> {
    let store = store.inner().clone();
    super::worker(move || store.backup_batch_status(&id)).await
}

#[tauri::command]
pub(crate) async fn preview_backup_batch(store: State<'_, Store>, input: BackupBatchInput) -> Result<BackupBatchPreview, String> {
    let store = store.inner().clone();
    super::worker(move || store.preview_backup_batch(input)).await
}

#[tauri::command]
pub(crate) async fn run_backup_batch(app: AppHandle, store: State<'_, Store>, input: BackupBatchInput, confirmation: String, progress: Channel<String>) -> Result<BackupBatch, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_backup_batch(input, &confirmation, Some(app.state::<SshTunnelManager>().inner()), |id| {
        let _ = progress.send(id.to_owned());
    })).await
}

#[tauri::command]
pub(crate) async fn resume_backup_batch(app: AppHandle, store: State<'_, Store>, source_id: String, confirmation: String, progress: Channel<String>) -> Result<BackupBatch, String> {
    let store = store.inner().clone();
    super::worker(move || store.resume_backup_batch(&source_id, &confirmation, Some(app.state::<SshTunnelManager>().inner()), |id| {
        let _ = progress.send(id.to_owned());
    })).await
}

#[tauri::command]
pub(crate) async fn cancel_backup_batch(store: State<'_, Store>, id: String) -> Result<bool, String> {
    let store = store.inner().clone();
    super::worker(move || store.cancel_backup_batch(&id)).await
}

#[tauri::command]
pub(crate) async fn list_backup_batch_templates(store: State<'_, Store>) -> Result<Vec<BackupBatchTemplateSummary>, String> {
    let store = store.inner().clone();
    super::worker(move || store.list_backup_batch_templates()).await
}

#[tauri::command]
pub(crate) async fn backup_batch_template_history(store: State<'_, Store>, id: String) -> Result<Vec<BackupBatchTemplateSummary>, String> {
    let store = store.inner().clone();
    super::worker(move || store.backup_batch_template_history(&id)).await
}

#[tauri::command]
pub(crate) async fn read_backup_batch_template(store: State<'_, Store>, id: String, revision: Option<i64>) -> Result<BackupBatchTemplate, String> {
    let store = store.inner().clone();
    super::worker(move || store.read_backup_batch_template(&id, revision)).await
}

#[tauri::command]
pub(crate) async fn save_backup_batch_template(store: State<'_, Store>, previous: Option<(String, i64)>, input: BackupBatchInput) -> Result<BackupBatchTemplate, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_backup_batch_template(previous.as_ref().map(|(id, revision)| (id.as_str(), *revision)), input)).await
}

#[tauri::command]
pub(crate) async fn duplicate_backup_batch_template(store: State<'_, Store>, id: String, revision: i64, name: String) -> Result<BackupBatchTemplate, String> {
    let store = store.inner().clone();
    super::worker(move || store.duplicate_backup_batch_template(&id, revision, name)).await
}

#[tauri::command]
pub(crate) async fn import_backup_batch_template(store: State<'_, Store>) -> Result<Option<BackupBatchTemplate>, String> {
    let store = store.inner().clone();
    super::worker(move || rfd::FileDialog::new().add_filter("JSON", &["json"])
        .set_title("백업 배치 템플릿 가져오기").pick_file()
        .map(|path| store.import_backup_batch_template_file(&path)).transpose()).await
}

#[tauri::command]
pub(crate) async fn export_backup_batch_template(store: State<'_, Store>, id: String, revision: i64) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    super::worker(move || {
        let path = rfd::FileDialog::new().add_filter("JSON", &["json"])
            .set_title("백업 배치 템플릿 내보내기").set_file_name("stackport-backup-batch-template.json").save_file();
        let Some(path) = path else { return Ok(None); };
        let path = path.to_string_lossy();
        store.export_backup_batch_template_file(&id, revision, &path)?;
        Ok(Some(path.into_owned()))
    }).await
}

#[tauri::command]
pub(crate) async fn validate_sqlite_backup_plan(store: State<'_, Store>, profile_id: String, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_sqlite_backup_plan(&profile_id, &input))).await
}

#[tauri::command]
pub(crate) async fn validate_postgres_backup_plan(app: AppHandle, store: State<'_, Store>, profile: PostgresProfile, confirmation: String, input: BackupPlanWrite, tunnel: Option<BackupTunnelRoute>) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || {
        let manager = app.state::<SshTunnelManager>();
        Ok(store.validate_postgres_backup_plan(&profile, &confirmation, &input, tunnel.as_ref().map(|route| (manager.inner(), route))))
    }).await
}

#[tauri::command]
pub(crate) async fn set_backup_concurrency(store: State<'_, Store>, revision: i64, max_concurrent: u8) -> Result<BackupExecutionPolicy, String> {
    let store = store.inner().clone();
    super::worker(move || store.set_backup_concurrency(revision, max_concurrent)).await
}

#[tauri::command]
pub(crate) async fn preview_backup_calendar(input: BackupCalendar) -> Result<Vec<CalendarOccurrence>, String> {
    super::worker(move || stackport_core::backup_schedule::preview_backup_calendar(input)).await
}

#[tauri::command]
pub(crate) fn preview_backup_file_name(prefix: String, template: String, postgres: bool, mysql: Option<bool>, redis: Option<bool>, mongo: Option<bool>, sql_server: Option<bool>, oracle: Option<bool>, scheduled: bool) -> Result<String, String> {
    if oracle.unwrap_or(false) {
        stackport_core::backup_schedule::preview_oracle_backup_file_name(&prefix, &template, scheduled)
    } else if sql_server.unwrap_or(false) {
        stackport_core::backup_schedule::preview_sql_server_backup_file_name(&prefix, &template, scheduled)
    } else if mongo.unwrap_or(false) {
        stackport_core::backup_schedule::preview_mongo_backup_file_name(&prefix, &template, scheduled)
    } else if redis.unwrap_or(false) {
        stackport_core::backup_schedule::preview_redis_backup_file_name(&prefix, &template, scheduled)
    } else if mysql.unwrap_or(false) {
        stackport_core::backup_schedule::preview_mysql_backup_file_name(&prefix, &template, scheduled)
    } else {
        stackport_core::backup_schedule::preview_backup_file_name(&prefix, &template, postgres, scheduled)
    }
}

#[tauri::command]
pub(crate) async fn postgres_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.postgres_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn postgres_backup_capacity(app: AppHandle, store: State<'_, Store>, profile: PostgresProfile, directory: String, tunnel: Option<BackupTunnelRoute>) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || {
        let manager = app.state::<SshTunnelManager>();
        store.postgres_backup_capacity(&profile, &directory, tunnel.as_ref().map(|route| (manager.inner(), route)))
    }).await
}

#[tauri::command]
pub(crate) fn postgres_backup_tunnel_options(tunnels: State<'_, SshTunnelManager>, profile: PostgresProfile) -> Result<Vec<BackupTunnelRoute>, String> {
    tunnels.local_backup_routes(&profile.project_id, &profile.settings.host, profile.settings.port)
}

#[tauri::command]
pub(crate) async fn save_postgres_backup_plan(app: AppHandle, store: State<'_, Store>, profile: PostgresProfile, confirmation: String, input: BackupPlanWrite, tunnel: Option<BackupTunnelRoute>) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || {
        let manager = app.state::<SshTunnelManager>();
        store.save_postgres_backup_plan(&profile, &confirmation, input, tunnel.as_ref().map(|route| (manager.inner(), route)))
    }).await
}

#[tauri::command]
pub(crate) async fn run_postgres_backup_plan(app: AppHandle, store: State<'_, Store>, profile: PostgresProfile, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_postgres_backup_plan(&profile, revision, &confirmation, app.state::<SshTunnelManager>().inner())).await
}

#[tauri::command]
pub(crate) async fn pause_postgres_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_postgres_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn mysql_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.mysql_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn mysql_backup_capacity(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, directory: String) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || store.mysql_backup_capacity(&profile_id, profile_revision, &confirmation, &directory)).await
}

#[tauri::command]
pub(crate) async fn validate_mysql_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, tools: String, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_mysql_backup_plan(&profile_id, profile_revision, &confirmation, &tools, &input))).await
}

#[tauri::command]
pub(crate) async fn save_mysql_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, tools: String, input: BackupPlanWrite) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_mysql_backup_plan(&profile_id, profile_revision, &confirmation, &tools, input)).await
}

#[tauri::command]
pub(crate) async fn run_mysql_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_mysql_backup_plan(&profile_id, profile_revision, revision, &confirmation)).await
}

#[tauri::command]
pub(crate) async fn pause_mysql_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_mysql_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn redis_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.redis_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn redis_backup_capacity(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, use_saved_password: bool, directory: String) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || store.redis_backup_capacity(&profile_id, profile_revision, &confirmation, use_saved_password, &directory)).await
}

#[tauri::command]
pub(crate) async fn validate_redis_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, tools: String, use_saved_password: bool, include_all_databases: bool, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_redis_backup_plan(&profile_id, profile_revision, &confirmation, &tools, use_saved_password, include_all_databases, &input))).await
}

#[tauri::command]
pub(crate) async fn save_redis_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, tools: String, use_saved_password: bool, include_all_databases: bool, input: BackupPlanWrite) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_redis_backup_plan(&profile_id, profile_revision, &confirmation, &tools, use_saved_password, include_all_databases, input)).await
}

#[tauri::command]
pub(crate) async fn run_redis_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_redis_backup_plan(&profile_id, profile_revision, revision, &confirmation)).await
}

#[tauri::command]
pub(crate) async fn pause_redis_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_redis_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn mongo_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.mongo_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn mongo_backup_capacity(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, database: String, directory: String) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || store.mongo_backup_capacity(&profile_id, profile_revision, &confirmation, &database, &directory)).await
}

#[tauri::command]
pub(crate) async fn validate_mongo_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, database: String, tools: String, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_mongo_backup_plan(&profile_id, profile_revision, &confirmation, &database, &tools, &input))).await
}

#[tauri::command]
pub(crate) async fn save_mongo_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, database: String, tools: String, input: BackupPlanWrite) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_mongo_backup_plan(&profile_id, profile_revision, &confirmation, &database, &tools, input)).await
}

#[tauri::command]
pub(crate) async fn run_mongo_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_mongo_backup_plan(&profile_id, profile_revision, revision, &confirmation)).await
}

#[tauri::command]
pub(crate) async fn pause_mongo_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_mongo_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn sql_server_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.sql_server_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn sql_server_backup_capacity(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, compression: bool, directory: String) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || store.sql_server_backup_capacity(&profile_id, profile_revision, &confirmation, compression, &directory)).await
}

#[tauri::command]
pub(crate) async fn validate_sql_server_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, compression: bool, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_sql_server_backup_plan(&profile_id, profile_revision, &confirmation, compression, &input))).await
}

#[tauri::command]
pub(crate) async fn save_sql_server_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, compression: bool, input: BackupPlanWrite) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_sql_server_backup_plan(&profile_id, profile_revision, &confirmation, compression, input)).await
}

#[tauri::command]
pub(crate) async fn run_sql_server_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_sql_server_backup_plan(&profile_id, profile_revision, revision, &confirmation)).await
}

#[tauri::command]
pub(crate) async fn pause_sql_server_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_sql_server_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn oracle_backup_plan(store: State<'_, Store>, profile_id: String) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.oracle_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn oracle_backup_source(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, directory: String) -> Result<stackport_core::oracle::BackupSource, String> {
    let store = store.inner().clone();
    super::worker(move || store.oracle_backup_source(&profile_id, profile_revision, &confirmation, &directory)).await
}

#[tauri::command]
pub(crate) async fn validate_oracle_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, input: BackupPlanWrite) -> Result<BackupPlanValidation, String> {
    let store = store.inner().clone();
    super::worker(move || Ok(store.validate_oracle_backup_plan(&profile_id, profile_revision, &confirmation, &input))).await
}

#[tauri::command]
pub(crate) async fn save_oracle_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, confirmation: String, reviewed: stackport_core::oracle::BackupScope, input: BackupPlanWrite) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_oracle_backup_plan(&profile_id, profile_revision, &confirmation, &reviewed, input)).await
}

#[tauri::command]
pub(crate) async fn run_oracle_backup_plan(store: State<'_, Store>, profile_id: String, profile_revision: i64, revision: i64, confirmation: String) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_oracle_backup_plan(&profile_id, profile_revision, revision, &confirmation)).await
}

#[tauri::command]
pub(crate) async fn pause_oracle_backup_plan(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_oracle_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn sqlite_backup_plan(
    store: State<'_, Store>,
    profile_id: String,
) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.sqlite_backup_plan(&profile_id)).await
}

#[tauri::command]
pub(crate) async fn sqlite_backup_capacity(
    store: State<'_, Store>,
    profile_id: String,
    directory: String,
) -> Result<BackupCapacity, String> {
    let store = store.inner().clone();
    super::worker(move || store.sqlite_backup_capacity(&profile_id, &directory)).await
}

#[tauri::command]
pub(crate) async fn save_sqlite_backup_plan(
    store: State<'_, Store>,
    profile_id: String,
    input: BackupPlanWrite,
) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.save_sqlite_backup_plan(&profile_id, input)).await
}

#[tauri::command]
pub(crate) async fn run_sqlite_backup_plan(
    store: State<'_, Store>,
    profile_id: String,
    revision: i64,
) -> Result<BackupRun, String> {
    let store = store.inner().clone();
    super::worker(move || store.run_sqlite_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn cancel_backup_plan_run(store: State<'_, Store>, profile_id: String, run_id: String) -> Result<bool, String> {
    let store = store.inner().clone();
    super::worker(move || store.cancel_backup_plan_run(&profile_id, &run_id)).await
}

#[tauri::command]
pub(crate) async fn pause_sqlite_backup_plan(
    store: State<'_, Store>,
    profile_id: String,
    revision: i64,
) -> Result<BackupPlanState, String> {
    let store = store.inner().clone();
    super::worker(move || store.pause_sqlite_backup_plan(&profile_id, revision)).await
}

#[tauri::command]
pub(crate) async fn verify_sqlite_backup_file(
    store: State<'_, Store>,
    profile_id: String,
    run_id: String,
) -> Result<i64, String> {
    let store = store.inner().clone();
    super::worker(move || store.verify_sqlite_backup_file(&profile_id, &run_id)).await
}

#[tauri::command]
pub(crate) async fn expired_sqlite_backups(
    store: State<'_, Store>,
    profile_id: String,
    before: Option<i64>,
) -> Result<ExpiredBackupPage, String> {
    let store = store.inner().clone();
    super::worker(move || store.expired_sqlite_backups(&profile_id, before)).await
}

#[tauri::command]
pub(crate) async fn preview_sqlite_backup_removal(
    store: State<'_, Store>,
    profile_id: String,
    run_id: String,
) -> Result<RemovalPreview, String> {
    let store = store.inner().clone();
    super::worker(move || store.preview_sqlite_backup_removal(&profile_id, &run_id)).await
}

#[tauri::command]
pub(crate) async fn remove_sqlite_backup_file(
    store: State<'_, Store>,
    token: String,
    confirmed: bool,
) -> Result<RemovalResult, String> {
    let store = store.inner().clone();
    super::worker(move || store.remove_sqlite_backup_file(&token, confirmed)).await
}

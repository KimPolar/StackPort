//! Workspace scheduler for verified database backups.
mod activity;
mod automation;
mod automation_auth;
mod batch;
mod batch_email;
mod batch_template;
mod batch_webhook;
mod calendar;
mod execution;
mod file_name;
mod history;
pub(crate) use history::PROFILE_JOINS;
mod validation;
mod variables;

pub use activity::{BackupActivity, BackupActivityRun};
pub use automation::{AutomationBackupPlan, BackupApiRun};
pub use automation_auth::{BackupGrant, BackupScope, BackupToken, IssuedBackupToken};
pub use batch::{preview_backup_batch_in_workspace, BackupApiBatch, BackupBatch, BackupBatchInput, BackupBatchPage, BackupBatchPreview};
pub use batch_email::{BackupEmailSettings, BackupEmailWrite};
pub use batch_template::{BackupBatchTemplate, BackupBatchTemplateFile, BackupBatchTemplateSummary};
pub use batch_webhook::{BackupWebhookSettings, BackupWebhookWrite};
pub use calendar::{preview_backup_calendar, BackupCalendar, CalendarOccurrence};
pub use file_name::{preview_backup_file_name, preview_mongo_backup_file_name, preview_mysql_backup_file_name, preview_oracle_backup_file_name, preview_redis_backup_file_name, preview_sql_server_backup_file_name};
pub(crate) use execution::{RunControl, Stop};
pub use history::{BackupHistoryCursor, BackupHistoryFilter, BackupHistoryPage};
pub use validation::BackupPlanValidation;
pub use variables::{BackupVariables, BackupWorkspaceVariables};
use validation::{validate_settings, ValidatedSettings};
pub(crate) use calendar::CalendarSchedule;
use crate::{
    backup_artifact::{self, ArtifactSummary},
    db_error, db_profiles, mongo, mysql, open_user_db, oracle, postgres, redis, sql_server, BackupTunnelRoute,
    MongoProfile, MongoSettings, MysqlProfile, PostgresProfile, RedisProfile, Result, SshTunnelManager, Store,
};
use rusqlite::hooks::{AuthContext, Authorization};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions, TryLockError},
    path::{Path, PathBuf},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const MAX_RETRIES: u8 = 5;
const DEFAULT_RETRY_DELAY_MINUTES: u16 = 1;
const DEFAULT_POSTGRES_TIMEOUT_SECONDS: u32 = 30 * 60;
const MAX_TIMEOUT_SECONDS: u32 = 86_400;
pub const MAX_CONCURRENT_BACKUPS: u8 = 4;
const BACKUP_CAPACITY_REACHED: &str = "작업 공간의 동시 백업 실행 한도에 도달했습니다. 완료된 뒤 다시 시도하세요.";
pub(crate) const LATEST_START: i64 = 4_102_444_800; // 2100-01-01 UTC
const NO_CALENDAR_OCCURRENCE: &str = "2100년까지 실행할 수 있는 달력 일정이 없습니다.";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlanEngine { Sqlite, Postgres, Mysql, Redis, Mongo, SqlServer, Oracle }

impl PlanEngine {
    fn label(self) -> &'static str {
        match self { Self::Sqlite => "SQLite", Self::Postgres => "PostgreSQL", Self::Mysql => "MySQL · MariaDB", Self::Redis => "Redis", Self::Mongo => "MongoDB", Self::SqlServer => "SQL Server", Self::Oracle => "Oracle" }
    }
}

#[derive(Clone, Copy)]
enum PlanTarget<'a> { Sqlite, Postgres(&'a PostgresProfile), Mysql(&'a MysqlProfile), Redis(&'a RedisProfile), Mongo(&'a MongoProfile), SqlServer(&'a sql_server::Profile, bool), Oracle(&'a oracle::Profile, Option<&'a oracle::BackupScope>) }

#[derive(Clone, Copy)]
struct ManualBackup<'a> {
    profile_id: &'a str,
    revision: i64,
    source_revision: Option<(PlanEngine, i64)>,
    api: Option<ApiAdmission<'a>>,
    batch: Option<batch::BatchStep<'a>>,
}

#[derive(Clone, Copy)]
struct ApiAdmission<'a> {
    grant: &'a BackupGrant,
    confirmation: &'a str,
    accepted: &'a dyn Fn(&str),
}

impl PlanTarget<'_> {
    fn engine(self) -> PlanEngine {
        match self { Self::Sqlite => PlanEngine::Sqlite, Self::Postgres(_) => PlanEngine::Postgres, Self::Mysql(_) => PlanEngine::Mysql, Self::Redis(_) => PlanEngine::Redis, Self::Mongo(_) => PlanEngine::Mongo, Self::SqlServer(..) => PlanEngine::SqlServer, Self::Oracle(..) => PlanEngine::Oracle }
    }

    fn revision(self) -> Option<i64> {
        match self { Self::Sqlite => None, Self::Postgres(profile) => Some(profile.revision), Self::Mysql(profile) => Some(profile.revision), Self::Redis(profile) => Some(profile.revision), Self::Mongo(profile) => Some(profile.revision), Self::SqlServer(profile, _) => Some(profile.revision), Self::Oracle(profile, _) => Some(profile.revision) }
    }
}

pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_execution_policy (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL CHECK(revision>=1),
        max_concurrent INTEGER NOT NULL CHECK(max_concurrent BETWEEN 1 AND 4)
    );
    INSERT INTO backup_execution_policy (id, revision, max_concurrent) VALUES (1, 1, 1)
        ON CONFLICT(id) DO NOTHING;
    CREATE TABLE IF NOT EXISTS backup_plans (
        profile_id TEXT PRIMARY KEY NOT NULL,
        sqlite_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
        postgres_profile_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
        postgres_revision INTEGER,
        postgres_tunnel TEXT CHECK (postgres_tunnel IS NULL OR postgres_profile_id IS NOT NULL),
        mysql_profile_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
        mysql_revision INTEGER CHECK (mysql_revision IS NULL OR mysql_revision>0),
        mysql_tools_directory TEXT,
        redis_profile_id TEXT REFERENCES redis_profiles(id) ON DELETE CASCADE,
        redis_revision INTEGER CHECK (redis_revision IS NULL OR redis_revision>0),
        redis_tools_directory TEXT,
        redis_use_saved_password INTEGER CHECK (redis_use_saved_password IN (0,1)),
        mongo_profile_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
        mongo_revision INTEGER CHECK (mongo_revision IS NULL OR mongo_revision>0),
        mongo_tools_directory TEXT,
        mongo_database TEXT,
        sql_server_profile_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
        sql_server_revision INTEGER CHECK (sql_server_revision IS NULL OR sql_server_revision>0),
        sql_server_compression INTEGER CHECK (sql_server_compression IN (0,1)),
        oracle_profile_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
        oracle_revision INTEGER CHECK (oracle_revision IS NULL OR oracle_revision>0),
        oracle_scope TEXT,
        server_review_required INTEGER NOT NULL DEFAULT 0 CHECK (server_review_required IN (0,1)),
        revision INTEGER NOT NULL,
        workspace_path TEXT NOT NULL,
        directory TEXT NOT NULL,
        prefix TEXT NOT NULL,
        file_name_template TEXT,
        interval_minutes INTEGER,
        calendar TEXT CHECK (calendar IS NULL OR interval_minutes IS NULL),
        retention_days INTEGER NOT NULL,
        retry_limit INTEGER NOT NULL CHECK (retry_limit BETWEEN 0 AND 5),
        retry_delay_minutes INTEGER NOT NULL DEFAULT 1 CHECK (retry_delay_minutes BETWEEN 1 AND 1440),
        retry_attempt INTEGER NOT NULL DEFAULT 1 CHECK (retry_attempt BETWEEN 1 AND 5),
        timeout_seconds INTEGER NOT NULL DEFAULT 0 CHECK (timeout_seconds BETWEEN 0 AND 86400),
        next_at INTEGER,
        next_excluded_at INTEGER,
        retry_at INTEGER,
        CHECK (
            (sqlite_profile_id IS NOT NULL AND sqlite_profile_id=profile_id AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND mysql_profile_id IS NULL AND redis_profile_id IS NULL AND mongo_profile_id IS NULL AND sql_server_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (postgres_profile_id IS NOT NULL AND postgres_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_revision IS NOT NULL AND postgres_revision>0 AND mysql_profile_id IS NULL AND redis_profile_id IS NULL AND mongo_profile_id IS NULL AND sql_server_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (mysql_profile_id IS NOT NULL AND mysql_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND redis_profile_id IS NULL AND mongo_profile_id IS NULL AND sql_server_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (redis_profile_id IS NOT NULL AND redis_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND mysql_profile_id IS NULL AND mongo_profile_id IS NULL AND sql_server_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (mongo_profile_id IS NOT NULL AND mongo_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND mysql_profile_id IS NULL AND redis_profile_id IS NULL AND sql_server_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (sql_server_profile_id IS NOT NULL AND sql_server_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND mysql_profile_id IS NULL AND redis_profile_id IS NULL AND mongo_profile_id IS NULL AND oracle_profile_id IS NULL)
            OR (oracle_profile_id IS NOT NULL AND oracle_profile_id=profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND postgres_revision IS NULL AND mysql_profile_id IS NULL AND redis_profile_id IS NULL AND mongo_profile_id IS NULL AND sql_server_profile_id IS NULL)
        ),
        CHECK ((mysql_profile_id IS NULL AND mysql_revision IS NULL AND mysql_tools_directory IS NULL)
            OR (mysql_profile_id IS NOT NULL AND mysql_revision IS NOT NULL AND mysql_tools_directory IS NOT NULL)),
        CHECK ((redis_profile_id IS NULL AND redis_revision IS NULL AND redis_tools_directory IS NULL AND redis_use_saved_password IS NULL)
            OR (redis_profile_id IS NOT NULL AND redis_revision IS NOT NULL AND redis_tools_directory IS NOT NULL AND redis_use_saved_password IS NOT NULL)),
        CHECK ((mongo_profile_id IS NULL AND mongo_revision IS NULL AND mongo_tools_directory IS NULL AND mongo_database IS NULL)
            OR (mongo_profile_id IS NOT NULL AND mongo_revision IS NOT NULL AND mongo_tools_directory IS NOT NULL AND mongo_database IS NOT NULL)),
        CHECK ((sql_server_profile_id IS NULL AND sql_server_revision IS NULL AND sql_server_compression IS NULL)
            OR (sql_server_profile_id IS NOT NULL AND sql_server_revision IS NOT NULL AND sql_server_compression IS NOT NULL)),
        CHECK ((oracle_profile_id IS NULL AND oracle_revision IS NULL AND oracle_scope IS NULL)
            OR (oracle_profile_id IS NOT NULL AND oracle_revision IS NOT NULL AND oracle_scope IS NOT NULL))
    );
    CREATE TABLE IF NOT EXISTS backup_runs (
        id TEXT PRIMARY KEY NOT NULL,
        profile_id TEXT NOT NULL REFERENCES backup_plans(profile_id) ON DELETE CASCADE,
        workspace_path TEXT NOT NULL,
        trigger_kind TEXT NOT NULL CHECK(trigger_kind IN ('scheduled', 'retry', 'manual')),
        retry_attempt INTEGER NOT NULL DEFAULT 1 CHECK (retry_attempt BETWEEN 1 AND 5),
        status TEXT NOT NULL CHECK(status IN ('running', 'succeeded', 'failed', 'interrupted', 'cancelled', 'timed_out', 'skipped')),
        worker_slot INTEGER CHECK(worker_slot BETWEEN 1 AND 4),
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        expires_at INTEGER,
        path TEXT NOT NULL,
        size_bytes INTEGER,
        message TEXT,
        scheduled_at INTEGER,
        server_artifact TEXT,
        control_phase TEXT CHECK(control_phase IN ('open', 'requested', 'finishing'))
    );
    CREATE INDEX IF NOT EXISTS backup_runs_recent ON backup_runs(profile_id, started_at DESC);
";

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    let legacy: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('backup_plans') WHERE name='profile_id')
          AND NOT EXISTS(SELECT 1 FROM pragma_table_info('backup_plans') WHERE name='sqlite_profile_id')",
        [], |row| row.get(0),
    ).map_err(db_error)?;
    if legacy {
        db.execute_batch(backup_artifact::SCHEMA).map_err(db_error)?;
        db.execute_batch("ALTER TABLE backup_artifacts RENAME TO legacy_backup_artifacts;
            ALTER TABLE backup_runs RENAME TO legacy_backup_runs;
            ALTER TABLE backup_plans RENAME TO legacy_backup_plans;
            DROP INDEX IF EXISTS backup_runs_recent;").map_err(db_error)?;
    }
    db.execute_batch(SCHEMA).map_err(db_error)?;
    db.execute_batch(backup_artifact::SCHEMA).map_err(db_error)?;
    db.execute_batch(automation_auth::SCHEMA).map_err(db_error)?;
    db.execute_batch(batch::SCHEMA).map_err(db_error)?;
    db.execute_batch(batch::API_SCHEMA).map_err(db_error)?;
    db.execute_batch(batch_webhook::SCHEMA).map_err(db_error)?;
    db.execute_batch(batch_email::SCHEMA).map_err(db_error)?;
    db.execute_batch(batch_template::SCHEMA).map_err(db_error)?;
    db.execute_batch(variables::SCHEMA).map_err(db_error)?;
    let has_column = |table, column| db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
        params![table, column], |row| row.get::<_, bool>(0),
    ).map_err(db_error);
    if !has_column("backup_batches", "resolved_variables")? {
        db.execute_batch("ALTER TABLE backup_batches ADD COLUMN resolved_variables TEXT NOT NULL DEFAULT '{}'
            CHECK(json_type(resolved_variables)='object');").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "depends_on")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN depends_on TEXT NOT NULL DEFAULT '[]'
            CHECK(json_type(depends_on)='array');").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "on_failure_of")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN on_failure_of TEXT NOT NULL DEFAULT '[]'
            CHECK(json_type(on_failure_of)='array');").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "branch_not_selected")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN branch_not_selected INTEGER NOT NULL DEFAULT 0
            CHECK(branch_not_selected IN (0,1));").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "prefix_input")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN prefix_input TEXT
            CHECK(prefix_input IS NULL OR json_type(prefix_input)='object');").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "effective_prefix")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN effective_prefix TEXT;").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "output")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN output TEXT
            CHECK(output IS NULL OR json_type(output)='object');").map_err(db_error)?;
    }
    if !has_column("backup_batch_items", "retry_limit")? {
        db.execute_batch("ALTER TABLE backup_batch_items ADD COLUMN retry_limit INTEGER NOT NULL DEFAULT 0 CHECK(retry_limit BETWEEN 0 AND 5);
            ALTER TABLE backup_batch_items ADD COLUMN retry_delay_minutes INTEGER NOT NULL DEFAULT 1 CHECK(retry_delay_minutes BETWEEN 1 AND 1440);
            ALTER TABLE backup_batch_items ADD COLUMN retry_at INTEGER;").map_err(db_error)?;
    }
    if !has_column("backup_batches", "retry_failed_steps")? {
        db.execute_batch("ALTER TABLE backup_batches ADD COLUMN retry_failed_steps INTEGER NOT NULL DEFAULT 0 CHECK(retry_failed_steps IN (0,1));").map_err(db_error)?;
    }
    if !has_column("backup_batches", "max_parallelism")? {
        db.execute_batch("ALTER TABLE backup_batches ADD COLUMN max_parallelism INTEGER NOT NULL DEFAULT 1
            CHECK(max_parallelism BETWEEN 1 AND 4);").map_err(db_error)?;
    }
    if !has_column("backup_plans", "postgres_tunnel")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN postgres_tunnel TEXT
            CHECK (postgres_tunnel IS NULL OR postgres_profile_id IS NOT NULL);").map_err(db_error)?;
    }
    if !has_column("backup_plans", "calendar")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN calendar TEXT
            CHECK (calendar IS NULL OR interval_minutes IS NULL);").map_err(db_error)?;
    }
    if !has_column("backup_plans", "retry_limit")? {
        db.execute_batch("ALTER TABLE backup_plans RENAME COLUMN retry_once TO retry_limit;").map_err(db_error)?;
    }
    if !has_column("backup_plans", "retry_delay_minutes")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN retry_delay_minutes INTEGER NOT NULL DEFAULT 1
            CHECK (retry_delay_minutes BETWEEN 1 AND 1440);").map_err(db_error)?;
    }
    if !has_column("backup_plans", "retry_attempt")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN retry_attempt INTEGER NOT NULL DEFAULT 1
            CHECK (retry_attempt BETWEEN 1 AND 5);").map_err(db_error)?;
    }
    if !has_column("backup_runs", "retry_attempt")? {
        db.execute_batch("ALTER TABLE backup_runs ADD COLUMN retry_attempt INTEGER NOT NULL DEFAULT 1
            CHECK (retry_attempt BETWEEN 1 AND 5);").map_err(db_error)?;
    }
    if !has_column("backup_plans", "timeout_seconds")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN timeout_seconds INTEGER NOT NULL DEFAULT 0
            CHECK (timeout_seconds BETWEEN 0 AND 86400);").map_err(db_error)?;
        db.execute("UPDATE backup_plans SET timeout_seconds=?1 WHERE postgres_profile_id IS NOT NULL",
            [DEFAULT_POSTGRES_TIMEOUT_SECONDS]).map_err(db_error)?;
    }
    if !has_column("backup_plans", "next_excluded_at")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN next_excluded_at INTEGER;").map_err(db_error)?;
        initialize_exclusion_cursors(db)?;
    }
    if !has_column("backup_plans", "file_name_template")? {
        db.execute_batch("ALTER TABLE backup_plans ADD COLUMN file_name_template TEXT;").map_err(db_error)?;
    }
    if legacy {
        db.execute_batch("INSERT INTO backup_plans
            (profile_id, sqlite_profile_id, revision, workspace_path, directory, prefix, interval_minutes, retention_days, retry_limit, next_at, retry_at)
            SELECT profile_id, profile_id, revision, workspace_path, directory, prefix, interval_minutes, retention_days, retry_once, next_at, retry_at FROM legacy_backup_plans;
            INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, status, started_at, finished_at, expires_at, path, size_bytes, message)
            SELECT rowid, id, profile_id, workspace_path, trigger_kind, status, started_at, finished_at, expires_at, path, size_bytes, message FROM legacy_backup_runs;
            INSERT INTO backup_artifacts SELECT * FROM legacy_backup_artifacts;
            DROP TABLE legacy_backup_artifacts;
            DROP TABLE legacy_backup_runs;
            DROP TABLE legacy_backup_plans;").map_err(db_error)?;
    }
    if !has_column("backup_runs", "worker_slot")? {
        db.execute_batch("ALTER TABLE backup_runs ADD COLUMN worker_slot INTEGER
            CHECK(worker_slot BETWEEN 1 AND 4);").map_err(db_error)?;
    }
    if !has_column("backup_runs", "scheduled_at")? {
        db.execute_batch("ALTER TABLE backup_runs ADD COLUMN scheduled_at INTEGER;").map_err(db_error)?;
    }
    let old_run_status: bool = db.query_row(
        "SELECT instr(sql, 'skipped')=0 FROM sqlite_schema WHERE type='table' AND name='backup_runs'",
        [], |row| row.get(0),
    ).map_err(db_error)?;
    if old_run_status {
        db.execute_batch("ALTER TABLE backup_artifacts RENAME TO previous_backup_artifacts;
            ALTER TABLE backup_runs RENAME TO previous_backup_runs;
            DROP INDEX IF EXISTS backup_runs_recent;").map_err(db_error)?;
        db.execute_batch(SCHEMA).map_err(db_error)?;
        db.execute_batch(backup_artifact::SCHEMA).map_err(db_error)?;
        db.execute_batch("INSERT INTO backup_runs
            (rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt, status, started_at, finished_at, expires_at, path, size_bytes, message, worker_slot, scheduled_at)
            SELECT rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt, status, started_at, finished_at,
                expires_at, path, size_bytes, message, worker_slot, scheduled_at FROM previous_backup_runs;
            INSERT INTO backup_artifacts
            SELECT run_id, sha256, file_id, engine_version, verified_at, removal_started_at, removed_at FROM previous_backup_artifacts;
            DROP TABLE previous_backup_artifacts;
            DROP TABLE previous_backup_runs;").map_err(db_error)?;
    }
    if !has_column("backup_plans", "oracle_profile_id")? {
        migrate_extended_plans(db, has_column("backup_plans", "mysql_profile_id")?, has_column("backup_plans", "redis_profile_id")?,
            has_column("backup_plans", "mongo_profile_id")?, has_column("backup_plans", "sql_server_profile_id")?,
            has_column("backup_runs", "server_artifact")?)?;
    }
    if !has_column("backup_runs", "control_phase")? {
        db.execute_batch("ALTER TABLE backup_runs ADD COLUMN control_phase TEXT
            CHECK(control_phase IN ('open', 'requested', 'finishing'));").map_err(db_error)?;
    }
    db.execute_batch("
        CREATE UNIQUE INDEX IF NOT EXISTS backup_running_profile ON backup_runs(workspace_path, profile_id)
            WHERE status='running';
        CREATE UNIQUE INDEX IF NOT EXISTS backup_running_slot ON backup_runs(workspace_path, worker_slot)
            WHERE status='running' AND worker_slot IS NOT NULL;
    ").map_err(db_error)?;
    Ok(())
}

fn migrate_extended_plans(db: &Connection, has_mysql: bool, has_redis: bool, has_mongo: bool, has_sql_server: bool, has_server_artifact: bool) -> Result<()> {
    db.execute_batch("ALTER TABLE backup_artifacts RENAME TO previous_backup_artifacts;
        ALTER TABLE backup_runs RENAME TO previous_backup_runs;
        ALTER TABLE backup_plans RENAME TO previous_backup_plans;
        DROP INDEX IF EXISTS backup_runs_recent;
        DROP INDEX IF EXISTS backup_running_profile;
        DROP INDEX IF EXISTS backup_running_slot;").map_err(db_error)?;
    db.execute_batch(SCHEMA).map_err(db_error)?;
    db.execute_batch(backup_artifact::SCHEMA).map_err(db_error)?;
    let mysql = if has_mysql { ", mysql_profile_id, mysql_revision, mysql_tools_directory" } else { "" };
    let redis = if has_redis { ", redis_profile_id, redis_revision, redis_tools_directory, redis_use_saved_password" } else { "" };
    let mongo = if has_mongo { ", mongo_profile_id, mongo_revision, mongo_tools_directory, mongo_database" } else { "" };
    let sql_server = if has_sql_server { ", sql_server_profile_id, sql_server_revision, sql_server_compression" } else { "" };
    let review_column = if has_sql_server { ", server_review_required" } else { "" };
    let previous_review = if has_sql_server { ", sql_server_review_required" } else { "" };
    let server = if has_server_artifact { ", server_artifact" } else { "" };
    db.execute_batch(&format!("INSERT INTO backup_plans (profile_id, sqlite_profile_id, postgres_profile_id,
            postgres_revision, postgres_tunnel, revision, workspace_path, directory, prefix, file_name_template,
            interval_minutes, calendar, retention_days, retry_limit, retry_delay_minutes, retry_attempt,
            timeout_seconds, next_at, next_excluded_at, retry_at{mysql}{redis}{mongo}{sql_server}{review_column})
        SELECT profile_id, sqlite_profile_id, postgres_profile_id, postgres_revision, postgres_tunnel,
            revision, workspace_path, directory, prefix, file_name_template, interval_minutes, calendar,
            retention_days, retry_limit, retry_delay_minutes, retry_attempt, timeout_seconds, next_at,
            next_excluded_at, retry_at{mysql}{redis}{mongo}{sql_server}{previous_review} FROM previous_backup_plans;
        INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt,
            status, worker_slot, started_at, finished_at, expires_at, path, size_bytes, message, scheduled_at{server})
        SELECT rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt, status, worker_slot,
            started_at, finished_at, expires_at, path, size_bytes, message, scheduled_at{server} FROM previous_backup_runs;
        INSERT INTO backup_artifacts (run_id, sha256, file_id, engine_version, verified_at, removal_started_at, removed_at)
        SELECT run_id, sha256, file_id, engine_version, verified_at, removal_started_at, removed_at FROM previous_backup_artifacts;
        DROP TABLE previous_backup_artifacts;
        DROP TABLE previous_backup_runs;
        DROP TABLE previous_backup_plans;")).map_err(db_error)
}

fn initialize_exclusion_cursors(db: &Connection) -> Result<()> {
    let now = unix_now()?;
    let mut statement = db.prepare("SELECT profile_id, calendar FROM backup_plans WHERE next_at IS NOT NULL AND calendar IS NOT NULL")
        .map_err(db_error)?;
    let plans = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
        .map_err(db_error)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)?;
    for (profile, calendar) in plans {
        let calendar = serde_json::from_str(&calendar).map_err(|_| "저장된 백업 달력 일정을 읽을 수 없습니다.")?;
        let next = CalendarSchedule::parse(&calendar)?.excluded_after(now)?.first().copied();
        db.execute("UPDATE backup_plans SET next_excluded_at=?2 WHERE profile_id=?1", params![profile, next])
            .map_err(db_error)?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct BackupPlanWrite {
    revision: Option<i64>,
    directory: String,
    prefix: String,
    file_name_template: Option<String>,
    interval_minutes: Option<i64>,
    #[serde(default)]
    calendar: Option<BackupCalendar>,
    #[serde(default)]
    calendar_enabled: bool,
    retention_days: i64,
    #[serde(default)]
    retry_once: bool,
    retry_limit: Option<u8>,
    retry_delay_minutes: Option<u16>,
    timeout_seconds: Option<u32>,
    next_at: Option<i64>,
}

#[derive(Serialize)]
pub struct BackupPlan {
    revision: i64,
    #[serde(skip)]
    postgres_revision: Option<i64>,
    #[serde(skip)]
    mysql_revision: Option<i64>,
    mysql_tools_directory: Option<String>,
    #[serde(skip)]
    redis_revision: Option<i64>,
    redis_tools_directory: Option<String>,
    redis_use_saved_password: Option<bool>,
    #[serde(skip)]
    mongo_revision: Option<i64>,
    mongo_tools_directory: Option<String>,
    mongo_database: Option<String>,
    #[serde(skip)]
    sql_server_revision: Option<i64>,
    sql_server_compression: Option<bool>,
    server_review_required: bool,
    #[serde(skip)]
    oracle_revision: Option<i64>,
    oracle_scope: Option<oracle::BackupScope>,
    tunnel: Option<BackupTunnelRoute>,
    #[serde(skip)]
    workspace_path: String,
    directory: String,
    prefix: String,
    file_name_template: String,
    interval_minutes: Option<i64>,
    calendar: Option<BackupCalendar>,
    retention_days: i64,
    retry_once: bool,
    retry_limit: u8,
    retry_delay_minutes: u16,
    retry_attempt: Option<u8>,
    timeout_seconds: u32,
    next_at: Option<i64>,
    next_excluded_at: Option<i64>,
    retry_at: Option<i64>,
    requires_review: bool,
}

impl BackupPlan {
    fn engine(&self) -> PlanEngine {
        if self.oracle_revision.is_some() { PlanEngine::Oracle }
        else if self.sql_server_revision.is_some() { PlanEngine::SqlServer }
        else if self.mongo_revision.is_some() { PlanEngine::Mongo }
        else if self.redis_revision.is_some() { PlanEngine::Redis }
        else if self.mysql_revision.is_some() { PlanEngine::Mysql }
        else if self.postgres_revision.is_some() { PlanEngine::Postgres }
        else { PlanEngine::Sqlite }
    }

    fn source_revision(&self) -> Option<i64> {
        self.postgres_revision.or(self.mysql_revision).or(self.redis_revision).or(self.mongo_revision).or(self.sql_server_revision).or(self.oracle_revision)
    }

    fn destination(&self, file_name: &str) -> Result<PathBuf> {
        if let Some(scope) = &self.oracle_scope {
            Ok(PathBuf::from(scope.destination(file_name)?))
        } else if self.engine() == PlanEngine::SqlServer {
            Ok(PathBuf::from(sql_server::backup_destination(&self.directory, file_name)?))
        } else {
            Ok(Path::new(&self.directory).join(file_name))
        }
    }
}

#[derive(Serialize)]
pub struct BackupRun {
    pub id: String,
    pub profile_id: String,
    pub status: String,
    pub engine: &'static str,
    can_cancel: bool,
    cancel_requested: bool,
    trigger_kind: String,
    retry_attempt: Option<u8>,
    scheduled_at: Option<i64>,
    started_at: i64,
    finished_at: Option<i64>,
    expires_at: Option<i64>,
    path: String,
    size_bytes: Option<u64>,
    message: Option<String>,
    artifact: Option<ArtifactSummary>,
    server_artifact: Option<ServerArtifact>,
}

impl BackupRun {
    pub(crate) fn sql_archive(&self, engine: &str) -> Result<(&str, &str)> {
        if self.engine == engine && self.status == "succeeded" && !self.path.is_empty() {
            if let Some(artifact) = &self.artifact {
                if artifact.removed_at.is_none() && artifact.removal_started_at.is_none() {
                    return Ok((&self.path, &artifact.sha256));
                }
            }
        }
        Err("이 백업 기록에서는 파일과 지문을 확인할 수 없습니다.".into())
    }
}

#[derive(Deserialize, Serialize)]
pub(crate) struct ServerArtifact {
    pub(crate) set_id: Uuid,
    pub(crate) set_name: String,
    pub(crate) engine_version: String,
}

enum CompletedBackup {
    Local(u64, backup_artifact::Evidence, String, Option<String>),
    Server(VerifiedServerBackup),
}

pub(crate) struct VerifiedServerBackup {
    pub(crate) artifact: ServerArtifact,
    pub(crate) bytes: Option<u64>,
    pub(crate) warning: Option<String>,
}

pub(crate) struct BackupRunFailure {
    pub(crate) status: &'static str,
    pub(crate) message: String,
    pub(crate) safe_to_retry: bool,
}

#[derive(Serialize)]
pub struct BackupPlanState {
    plan: Option<BackupPlan>,
    runs: Vec<BackupRun>,
    execution_policy: BackupExecutionPolicy,
}

#[derive(Serialize)]
pub struct BackupExecutionPolicy {
    revision: i64,
    max_concurrent: u8,
    max_supported: u8,
}

#[derive(Serialize)]
pub struct ExpiredBackupPage {
    runs: Vec<BackupRun>,
    next_before: Option<i64>,
}

#[derive(Serialize)]
pub struct BackupCapacity {
    directory: String,
    estimated_bytes: u64,
    available_bytes: Option<u64>,
}

impl Store {
    pub fn sqlite_backup_capacity(
        &self,
        profile_id: &str,
        directory: &str,
    ) -> Result<BackupCapacity> {
        self.sqlite_backup_capacity_with(profile_id, directory, None)
    }

    fn sqlite_backup_capacity_with(
        &self,
        profile_id: &str,
        directory: &str,
        control: Option<&RunControl>,
    ) -> Result<BackupCapacity> {
        let profile = self.profile(profile_id)?;
        let directory = backup_directory(directory)?;
        let estimated_bytes = sqlite_backup_source_size(Path::new(&profile.path), control)?;
        capacity(&directory, estimated_bytes)
    }

    pub fn postgres_backup_capacity(&self, profile: &PostgresProfile, directory: &str, route: Option<(&SshTunnelManager, &BackupTunnelRoute)>) -> Result<BackupCapacity> {
        let directory = backup_directory(directory)?;
        let (_, size) = postgres::scheduled_backup_source(self, profile, route)?;
        capacity(&directory, size)
    }

    pub fn sqlite_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        self.profile(profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Sqlite)
    }

    pub fn postgres_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = self.postgres_profile(profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Postgres(&profile))
    }

    pub fn mysql_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = mysql::profiles::find(&self.connect()?, profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Mysql(&profile))
    }

    pub fn redis_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = redis::profiles::find(&self.connect()?, profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Redis(&profile))
    }

    pub fn mongo_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<MongoSettings>(&self.connect()?, profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Mongo(&profile))
    }

    pub fn sql_server_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<sql_server::ProfileSettings>(&self.connect()?, profile_id)?;
        self.backup_plan(profile_id, PlanTarget::SqlServer(&profile, false))
    }

    pub fn oracle_backup_plan(&self, profile_id: &str) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<oracle::ProfileSettings>(&self.connect()?, profile_id)?;
        self.backup_plan(profile_id, PlanTarget::Oracle(&profile, None))
    }

    pub fn oracle_backup_source(&self, profile_id: &str, revision: i64, confirmation: &str, directory: &str) -> Result<oracle::BackupSource> {
        let profile = self.oracle_profile(profile_id, revision)?;
        oracle::confirm_backup_plan(&profile, confirmation)?;
        oracle::inspect_backup_source(self, &profile, directory.trim())
    }

    pub fn sql_server_backup_capacity(&self, profile_id: &str, revision: i64, confirmation: &str, compression: bool, directory: &str) -> Result<BackupCapacity> {
        let profile = self.sql_server_profile(profile_id, revision)?;
        sql_server::confirm_plan(&profile, confirmation)?;
        let directory = directory.trim();
        let estimated_bytes = sql_server::inspect_plan_source(self, &profile, directory, compression)?;
        Ok(BackupCapacity { directory: directory.into(), estimated_bytes, available_bytes: None })
    }

    pub fn mongo_backup_capacity(&self, profile_id: &str, revision: i64, confirmation: &str, database: &str, directory: &str) -> Result<BackupCapacity> {
        let profile = self.mongo_profile(profile_id, revision)?;
        mongo::confirm_backup(&profile, confirmation, database)?;
        let directory = backup_directory(directory)?;
        let (_, size) = mongo::scheduled_source(self, &profile, database)?;
        capacity(&directory, size)
    }

    pub fn redis_backup_capacity(&self, profile_id: &str, revision: i64, confirmation: &str, use_saved_password: bool, directory: &str) -> Result<BackupCapacity> {
        let profile = self.redis_profile(profile_id, revision)?;
        confirm_redis(&profile, confirmation)?;
        let directory = backup_directory(directory)?;
        let (_, size) = redis::scheduled_backup_source(self, &profile, use_saved_password)?;
        capacity(&directory, size)
    }

    pub fn mysql_backup_capacity(&self, profile_id: &str, revision: i64, confirmation: &str, directory: &str) -> Result<BackupCapacity> {
        let profile = self.mysql_profile(profile_id, revision)?;
        confirm_mysql(&profile, confirmation)?;
        let directory = backup_directory(directory)?;
        let (_, size) = mysql::scheduled_backup_source(self, &profile)?;
        capacity(&directory, size)
    }

    fn backup_plan(&self, profile_id: &str, target: PlanTarget<'_>) -> Result<BackupPlanState> {
        let workspace_path = self.backup_workspace_path()?;
        let db = self.connect()?;
        let mut plan = read_plan(&db, profile_id)?;
        if let Some(plan) = &mut plan {
            plan.requires_review = plan.workspace_path != workspace_path
                || plan.engine() != target.engine()
                || plan.source_revision() != target.revision()
                || plan.server_review_required
                || plan.tunnel.as_ref().is_some_and(|route| match target {
                    PlanTarget::Postgres(profile) => route.verify_saved(&db, &profile.project_id, &profile.settings.host, profile.settings.port).is_err(),
                    _ => true,
                });
        }
        let mut statement = db
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} {RUN_TABLES} WHERE r.profile_id = ?1 ORDER BY r.started_at DESC, r.rowid DESC LIMIT 40"
            ))
            .map_err(db_error)?;
        let runs = statement
            .query_map(params![profile_id, workspace_path], run_from_row)
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        let execution_policy = execution_policy(&db)?;
        Ok(BackupPlanState { plan, runs, execution_policy })
    }

    pub fn set_backup_concurrency(&self, revision: i64, max_concurrent: u8) -> Result<BackupExecutionPolicy> {
        if !(1..=MAX_CONCURRENT_BACKUPS).contains(&max_concurrent) {
            return Err("동시 백업 실행 한도는 1~4개로 설정하세요.".into());
        }
        self.connect()?.query_row(
            "UPDATE backup_execution_policy SET max_concurrent=?1, revision=revision+1 WHERE id=1 AND revision=?2
             RETURNING revision, max_concurrent",
            params![max_concurrent, revision], execution_policy_from_row,
        ).optional().map_err(db_error)?
            .ok_or_else(|| "다른 창에서 동시 실행 한도를 변경했습니다. 값을 확인하고 다시 선택하세요.".into())
    }

    pub fn cancel_backup_plan_run(&self, profile_id: &str, run_id: &str) -> Result<bool> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate).map_err(db_error)?;
        let requested = request_backup_cancellation(&tx, &workspace, profile_id, run_id)?;
        tx.commit().map_err(db_error)?;
        Ok(requested)
    }

    pub fn expired_sqlite_backups(
        &self,
        profile_id: &str,
        before: Option<i64>,
    ) -> Result<ExpiredBackupPage> {
        let directory = self.backup_workspace_path()?;
        let db = self.connect()?;
        let mut statement = db
            .prepare(&format!(
            "SELECT {RUN_COLUMNS} {RUN_TABLES} WHERE r.profile_id=?1 AND r.workspace_path=?2 AND r.status='succeeded'
             AND a.file_id IS NOT NULL AND a.removed_at IS NULL AND r.expires_at<=?3
             AND (?4 IS NULL OR r.rowid<?4) ORDER BY r.rowid DESC LIMIT 41"
        ))
            .map_err(db_error)?;
        let mut results = statement
            .query_map(params![profile_id, directory, unix_now()?, before], |row| {
                Ok((row.get::<_, i64>(17)?, run_from_row(row)?))
            })
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        let next_before = if results.len() == 41 {
            results.pop();
            results.last().map(|(rowid, _)| *rowid)
        } else {
            None
        };
        let runs = results.into_iter().map(|(_, run)| run).collect();
        Ok(ExpiredBackupPage { runs, next_before })
    }

    pub fn save_sqlite_backup_plan(
        &self,
        profile_id: &str,
        input: BackupPlanWrite,
    ) -> Result<BackupPlanState> {
        self.save_backup_plan(profile_id, PlanTarget::Sqlite, None, None, None, None, input)
    }

    pub fn save_postgres_backup_plan(&self, profile: &PostgresProfile, confirmation: &str, input: BackupPlanWrite, route: Option<(&SshTunnelManager, &BackupTunnelRoute)>) -> Result<BackupPlanState> {
        confirm_postgres(profile, confirmation)?;
        if !self.postgres_credential_status(profile)?.usable {
            return Err("예약 백업에는 이 PostgreSQL 연결의 Windows 자격 증명이 필요합니다.".into());
        }
        if let Some((manager, reviewed)) = route {
            manager.backup_tunnel(reviewed, &profile.project_id, &profile.settings.host, profile.settings.port)?;
        }
        self.save_backup_plan(&profile.id, PlanTarget::Postgres(profile), route.map(|(_, reviewed)| reviewed), None, None, None, input)
    }

    pub fn save_mysql_backup_plan(&self, profile_id: &str, profile_revision: i64, confirmation: &str, tools: &str, input: BackupPlanWrite) -> Result<BackupPlanState> {
        let profile = self.mysql_profile(profile_id, profile_revision)?;
        confirm_mysql(&profile, confirmation)?;
        mysql::backup_database(&profile)?;
        if !self.mysql_credential_status(profile_id, profile_revision)?.usable {
            return Err("예약 백업에는 이 MySQL 연결의 Windows 자격 증명이 필요합니다.".into());
        }
        let tools = mysql::tools_directory(tools)?;
        self.save_backup_plan(profile_id, PlanTarget::Mysql(&profile), None, Some(&tools.to_string_lossy()), None, None, input)
    }

    pub fn save_redis_backup_plan(&self, profile_id: &str, profile_revision: i64, confirmation: &str, tools: &str,
        use_saved_password: bool, include_all_databases: bool, input: BackupPlanWrite) -> Result<BackupPlanState> {
        let profile = self.redis_profile(profile_id, profile_revision)?;
        confirm_redis(&profile, confirmation)?;
        confirm_redis_scope(include_all_databases)?;
        redis::validate_scheduled_authentication(self, &profile, use_saved_password)?;
        let tools = redis::tools_directory(tools)?;
        self.save_backup_plan(profile_id, PlanTarget::Redis(&profile), None, Some(&tools.to_string_lossy()), Some(use_saved_password), None, input)
    }

    pub fn save_mongo_backup_plan(&self, profile_id: &str, profile_revision: i64, confirmation: &str, database: &str, tools: &str, input: BackupPlanWrite) -> Result<BackupPlanState> {
        let profile = self.mongo_profile(profile_id, profile_revision)?;
        mongo::confirm_backup(&profile, confirmation, database)?;
        mongo::validate_scheduled_authentication(self, &profile)?;
        let tools = mongo::tools_directory(tools)?;
        self.save_backup_plan(profile_id, PlanTarget::Mongo(&profile), None, Some(&tools.to_string_lossy()), None, Some(database), input)
    }

    pub fn save_sql_server_backup_plan(&self, profile_id: &str, profile_revision: i64, confirmation: &str, compression: bool, input: BackupPlanWrite) -> Result<BackupPlanState> {
        let profile = self.sql_server_profile(profile_id, profile_revision)?;
        sql_server::confirm_plan(&profile, confirmation)?;
        sql_server::inspect_plan_source(self, &profile, input.directory.trim(), compression)?;
        self.save_backup_plan(profile_id, PlanTarget::SqlServer(&profile, compression), None, None, None, None, input)
    }

    pub fn save_oracle_backup_plan(&self, profile_id: &str, profile_revision: i64, confirmation: &str, reviewed: &oracle::BackupScope, mut input: BackupPlanWrite) -> Result<BackupPlanState> {
        let profile = self.oracle_profile(profile_id, profile_revision)?;
        oracle::confirm_backup_plan(&profile, confirmation)?;
        let actual = oracle::inspect_backup_source(self, &profile, input.directory.trim())?;
        if &actual.scope != reviewed {
            return Err("Oracle 스키마 또는 디렉터리 경로가 변경되었습니다. 백업 대상을 다시 확인하세요.".into());
        }
        input.directory = actual.scope.path.clone();
        self.save_backup_plan(profile_id, PlanTarget::Oracle(&profile, Some(&actual.scope)), None, None, None, None, input)
    }

    fn save_backup_plan(&self, profile_id: &str, target: PlanTarget<'_>, route: Option<&BackupTunnelRoute>, tools: Option<&str>, redis_use_saved: Option<bool>, mongo_database: Option<&str>, input: BackupPlanWrite) -> Result<BackupPlanState> {
        let engine = target.engine();
        let now = unix_now()?;
        let ValidatedSettings { prefix, retry_limit, retry_delay_minutes, next_at, next_excluded_at } =
            validate_settings(&input, now)?;
        let directory = if engine == PlanEngine::Oracle {
            input.directory.clone()
        } else if engine == PlanEngine::SqlServer {
            input.directory.trim().to_owned()
        } else if engine != PlanEngine::Sqlite {
            backup_directory(&input.directory)?.to_string_lossy().into_owned()
        } else {
            self.sqlite_backup_capacity(profile_id, &input.directory)?.directory
        };
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if let PlanTarget::Postgres(expected) = target {
            if postgres::find_profile(&tx, profile_id)? != *expected {
                return Err("PostgreSQL 연결 설정이 변경되었습니다. 백업 계획을 다시 검토하세요.".into());
            }
            if let Some(route) = route {
                route.verify_saved(&tx, &expected.project_id, &expected.settings.host, expected.settings.port)?;
            }
        }
        if let PlanTarget::Mysql(expected) = target {
            if mysql::profiles::find(&tx, profile_id)? != *expected {
                return Err("MySQL 연결 설정이 변경되었습니다. 백업 계획을 다시 검토하세요.".into());
            }
        }
        if let PlanTarget::Redis(expected) = target {
            if redis::profiles::current(&tx, profile_id, expected.revision)? != *expected {
                return Err("Redis 연결 설정이 변경되었습니다. 백업 계획을 다시 검토하세요.".into());
            }
        }
        if let PlanTarget::Mongo(expected) = target {
            db_profiles::current::<MongoSettings>(&tx, profile_id, expected.revision)?;
        }
        if let PlanTarget::SqlServer(expected, _) = target {
            db_profiles::current::<sql_server::ProfileSettings>(&tx, profile_id, expected.revision)?;
        }
        if let PlanTarget::Oracle(expected, _) = target {
            db_profiles::current::<oracle::ProfileSettings>(&tx, profile_id, expected.revision)?;
        }
        if !active_profile(&tx, profile_id, engine)? {
            return Err("활성 프로젝트의 연결을 선택하세요.".into());
        }
        let previous = read_plan(&tx, profile_id)?;
        let revision = previous.as_ref().map(|plan| plan.revision);
        if revision != input.revision {
            return Err(
                "다른 창에서 백업 계획을 수정했습니다. 새로고침하고 다시 저장하세요.".into(),
            );
        }
        let template = effective_file_name_template(&input, previous.as_ref());
        file_name::validate_template(template, prefix)?;
        if engine == PlanEngine::SqlServer {
            let name = file_name::preview_sql_server_backup_file_name(prefix, template, true)?;
            sql_server::backup_destination(&directory, &name)?;
        }
        let oracle_scope = if let PlanTarget::Oracle(_, Some(scope)) = target {
            scope.destination(&file_name::preview_oracle_backup_file_name(prefix, template, true)?)?;
            Some(serde_json::to_string(scope).map_err(|_| "Oracle 백업 대상을 저장할 수 없습니다.")?)
        } else { None };
        let tunnel = route.map(serde_json::to_string).transpose()
            .map_err(|_| "백업 계획의 SSH 터널을 저장할 수 없습니다.")?;
        let calendar = input.calendar.as_ref().map(serde_json::to_string).transpose()
            .map_err(|_| "백업 달력 일정을 저장할 수 없습니다.")?;
        let timeout_seconds = input.timeout_seconds.or_else(|| previous.as_ref().map(|plan| plan.timeout_seconds))
            .unwrap_or(if engine != PlanEngine::Sqlite { DEFAULT_POSTGRES_TIMEOUT_SECONDS } else { 0 });
        let next_excluded_at = match &previous {
            Some(previous) if input.calendar_enabled && previous.calendar == input.calendar &&
                (previous.next_at.is_some() || previous.next_excluded_at.is_some()) => previous.next_excluded_at,
            _ => next_excluded_at,
        };
        tx.execute(
            "INSERT INTO backup_plans
             (profile_id, revision, workspace_path, directory, prefix, interval_minutes, retention_days, retry_limit, next_at,
              sqlite_profile_id, postgres_profile_id, postgres_revision, postgres_tunnel, calendar, retry_delay_minutes, timeout_seconds, next_excluded_at, file_name_template,
              mysql_profile_id, mysql_revision, mysql_tools_directory, redis_profile_id, redis_revision, redis_tools_directory, redis_use_saved_password,
              mongo_profile_id, mongo_revision, mongo_tools_directory, mongo_database,
              sql_server_profile_id, sql_server_revision, sql_server_compression, oracle_profile_id, oracle_revision, oracle_scope)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25,
              ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35)
             ON CONFLICT(profile_id) DO UPDATE SET revision=excluded.revision, workspace_path=excluded.workspace_path,
             directory=excluded.directory, prefix=excluded.prefix, interval_minutes=excluded.interval_minutes,
             retention_days=excluded.retention_days, retry_limit=excluded.retry_limit, retry_delay_minutes=excluded.retry_delay_minutes,
             next_at=excluded.next_at, next_excluded_at=excluded.next_excluded_at, retry_at=NULL, retry_attempt=1, timeout_seconds=excluded.timeout_seconds,
             postgres_revision=excluded.postgres_revision, postgres_tunnel=excluded.postgres_tunnel, calendar=excluded.calendar,
             file_name_template=excluded.file_name_template, mysql_revision=excluded.mysql_revision, mysql_tools_directory=excluded.mysql_tools_directory,
             redis_revision=excluded.redis_revision, redis_tools_directory=excluded.redis_tools_directory, redis_use_saved_password=excluded.redis_use_saved_password,
             mongo_revision=excluded.mongo_revision, mongo_tools_directory=excluded.mongo_tools_directory, mongo_database=excluded.mongo_database,
             sql_server_revision=excluded.sql_server_revision, sql_server_compression=excluded.sql_server_compression,
             oracle_revision=excluded.oracle_revision, oracle_scope=excluded.oracle_scope, server_review_required=0",
            params![profile_id, revision.unwrap_or(0) + 1, self.backup_workspace_path()?, directory,
                prefix, input.interval_minutes, input.retention_days, retry_limit, next_at,
                (engine == PlanEngine::Sqlite).then_some(profile_id), (engine == PlanEngine::Postgres).then_some(profile_id),
                if let PlanTarget::Postgres(profile) = target { Some(profile.revision) } else { None },
                tunnel, calendar, retry_delay_minutes, timeout_seconds, next_excluded_at, template,
                (engine == PlanEngine::Mysql).then_some(profile_id),
                if let PlanTarget::Mysql(profile) = target { Some(profile.revision) } else { None }, tools.filter(|_| engine == PlanEngine::Mysql),
                (engine == PlanEngine::Redis).then_some(profile_id),
                if let PlanTarget::Redis(profile) = target { Some(profile.revision) } else { None }, tools.filter(|_| engine == PlanEngine::Redis), redis_use_saved,
                (engine == PlanEngine::Mongo).then_some(profile_id),
                if let PlanTarget::Mongo(profile) = target { Some(profile.revision) } else { None }, tools.filter(|_| engine == PlanEngine::Mongo), mongo_database,
                (engine == PlanEngine::SqlServer).then_some(profile_id),
                if let PlanTarget::SqlServer(profile, _) = target { Some(profile.revision) } else { None },
                if let PlanTarget::SqlServer(_, compression) = target { Some(compression) } else { None },
                (engine == PlanEngine::Oracle).then_some(profile_id),
                if let PlanTarget::Oracle(profile, _) = target { Some(profile.revision) } else { None }, oracle_scope],
        ).map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        self.backup_plan(profile_id, target)
    }

    pub fn run_sqlite_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupRun> {
        self.profile(profile_id)?;
        self.run_backup_plan(profile_id, revision, None, None)
    }

    pub fn run_postgres_backup_plan(&self, profile: &PostgresProfile, revision: i64, confirmation: &str, tunnels: &SshTunnelManager) -> Result<BackupRun> {
        confirm_postgres(profile, confirmation)?;
        if self.postgres_profile(&profile.id)? != *profile {
            return Err("PostgreSQL 연결 설정이 변경되었습니다. 백업 계획을 다시 검토하세요.".into());
        }
        self.run_backup_plan(&profile.id, revision, Some((PlanEngine::Postgres, profile.revision)), Some(tunnels))
    }

    pub fn run_mysql_backup_plan(&self, profile_id: &str, profile_revision: i64, revision: i64, confirmation: &str) -> Result<BackupRun> {
        let profile = self.mysql_profile(profile_id, profile_revision)?;
        confirm_mysql(&profile, confirmation)?;
        self.run_backup_plan(profile_id, revision, Some((PlanEngine::Mysql, profile_revision)), None)
    }

    pub fn run_redis_backup_plan(&self, profile_id: &str, profile_revision: i64, revision: i64, confirmation: &str) -> Result<BackupRun> {
        let profile = self.redis_profile(profile_id, profile_revision)?;
        confirm_redis(&profile, confirmation)?;
        self.run_backup_plan(profile_id, revision, Some((PlanEngine::Redis, profile_revision)), None)
    }

    pub fn run_mongo_backup_plan(&self, profile_id: &str, profile_revision: i64, revision: i64, confirmation: &str) -> Result<BackupRun> {
        let profile = self.mongo_profile(profile_id, profile_revision)?;
        mongo::confirm_production(&profile, confirmation)?;
        self.run_backup_plan(profile_id, revision, Some((PlanEngine::Mongo, profile_revision)), None)
    }

    pub fn run_sql_server_backup_plan(&self, profile_id: &str, profile_revision: i64, revision: i64, confirmation: &str) -> Result<BackupRun> {
        let profile = self.sql_server_profile(profile_id, profile_revision)?;
        sql_server::confirm_plan(&profile, confirmation)?;
        self.run_backup_plan(profile_id, revision, Some((PlanEngine::SqlServer, profile_revision)), None)
    }

    pub fn run_oracle_backup_plan(&self, profile_id: &str, profile_revision: i64, revision: i64, confirmation: &str) -> Result<BackupRun> {
        let profile = self.oracle_profile(profile_id, profile_revision)?;
        oracle::confirm_backup_plan(&profile, confirmation)?;
        self.run_backup_plan(profile_id, revision, Some((PlanEngine::Oracle, profile_revision)), None)
    }

    fn run_backup_plan(&self, profile_id: &str, revision: i64, source_revision: Option<(PlanEngine, i64)>, tunnels: Option<&SshTunnelManager>) -> Result<BackupRun> {
        self.run_manual_backup(ManualBackup { profile_id, revision, source_revision, api: None, batch: None }, tunnels)
    }

    fn run_manual_backup(&self, manual: ManualBackup<'_>, tunnels: Option<&SshTunnelManager>) -> Result<BackupRun> {
        require_backup_capacity(self.process_backup(Some(manual), unix_now()?, tunnels)?)
    }

    pub fn pause_sqlite_backup_plan(
        &self,
        profile_id: &str,
        revision: i64,
    ) -> Result<BackupPlanState> {
        self.profile(profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Sqlite)
    }

    pub fn pause_postgres_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = self.postgres_profile(profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Postgres(&profile))
    }

    pub fn pause_mysql_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = mysql::profiles::find(&self.connect()?, profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Mysql(&profile))
    }

    pub fn pause_redis_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = redis::profiles::find(&self.connect()?, profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Redis(&profile))
    }

    pub fn pause_mongo_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<MongoSettings>(&self.connect()?, profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Mongo(&profile))
    }

    pub fn pause_sql_server_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<sql_server::ProfileSettings>(&self.connect()?, profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::SqlServer(&profile, false))
    }

    pub fn pause_oracle_backup_plan(&self, profile_id: &str, revision: i64) -> Result<BackupPlanState> {
        let profile = db_profiles::find::<oracle::ProfileSettings>(&self.connect()?, profile_id)?;
        self.pause_backup_plan(profile_id, revision, PlanTarget::Oracle(&profile, None))
    }

    fn pause_backup_plan(&self, profile_id: &str, revision: i64, target: PlanTarget<'_>) -> Result<BackupPlanState> {
        let updated = self
            .connect()?
            .execute(
                "UPDATE backup_plans SET revision=revision+1, next_at=NULL, next_excluded_at=NULL, retry_at=NULL, retry_attempt=1
             WHERE profile_id=?1 AND revision=?2",
                params![profile_id, revision],
            )
            .map_err(db_error)?;
        if updated != 1 {
            return Err("백업 계획이 변경되었습니다. 새로고침하고 다시 시도하세요.".into());
        }
        self.backup_plan(profile_id, target)
    }

    pub fn run_due_backup(&self, tunnels: &SshTunnelManager) -> Result<Option<BackupRun>> {
        self.process_backup(None, unix_now()?, Some(tunnels))
    }

    fn process_backup(
        &self,
        manual: Option<ManualBackup<'_>>,
        now: i64,
        tunnels: Option<&SshTunnelManager>,
    ) -> Result<Option<BackupRun>> {
        let accepted = manual.and_then(|request| request.api).map(|api| api.accepted);
        self.process_backup_with_start(manual, now, tunnels, accepted)
    }

    fn process_backup_with_start(
        &self,
        manual: Option<ManualBackup<'_>>,
        now: i64,
        tunnels: Option<&SshTunnelManager>,
        accepted: Option<&dyn Fn(&str)>,
    ) -> Result<Option<BackupRun>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        if manual.is_none() && due_profile(&db, &workspace, now)?.is_none() {
            if !has_running_backups(&db, &workspace)? {
                return Ok(None);
            }
        }
        // Older app instances take this same lock exclusively. Hold a shared lock so they cannot
        // recover or run jobs while workers of this version are active.
        let Some(_compatibility_lock) = backup_lock(&Path::new(&workspace).with_extension("backup.lock"), true)? else {
            return Ok(None);
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let batch_step = manual.and_then(|manual| manual.batch);
        if let Some(step) = batch_step {
            step.require_pending(&tx, &workspace, now)?;
        }
        if let Some(manual) = manual {
            if let Some(api) = manual.api {
                api.grant.require(&tx, &workspace, BackupScope::Start)?;
                if !automation::api_plan_in_project(&tx, &api.grant.project_id, manual.profile_id)? {
                    return Err("승인된 프로젝트에 해당 백업 계획이 없습니다.".into());
                }
                // SQLite has no source revision, so review its current environment in this transaction.
                let sqlite_production: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM profiles WHERE id=?1 AND environment='PROD')",
                    [manual.profile_id], |row| row.get(0),
                ).map_err(db_error)?;
                if sqlite_production && api.confirmation != "PROD" {
                    return Err("운영 환경 백업을 실행하려면 PROD를 확인하세요.".into());
                }
            }
        }
        let slots = lock_backup_slots(&workspace)?;
        recover_backup_runs(&tx, &workspace, now, &slots)?;
        let occupied = slots.iter().filter(|slot| slot.is_none()).count();
        let profile_id = match manual {
            Some(ManualBackup { profile_id: id, .. }) => {
                let running: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM backup_runs WHERE profile_id=?1 AND workspace_path=?2 AND status='running')",
                    params![id, workspace], |row| row.get(0),
                ).map_err(db_error)?;
                if running {
                    tx.commit().map_err(db_error)?;
                    return Err("이 연결의 백업이 이미 실행 중입니다.".into());
                }
                id.to_owned()
            }
            None => match due_profile(&tx, &workspace, now)? {
                Some(id) => id,
                None => {
                    tx.commit().map_err(db_error)?;
                    return Ok(None);
                }
            },
        };
        let plan = read_plan(&tx, &profile_id)?.ok_or("백업 계획을 저장하세요.")?;
        let engine = plan.engine();
        let planned_source = plan.source_revision().map(|revision| (engine, revision));
        if plan.server_review_required {
            return Err("이전 백업의 서버 파일을 확인한 뒤 계획을 다시 저장하세요.".into());
        }
        if !active_profile(&tx, &profile_id, engine)?
            || plan.workspace_path != workspace
            || manual.is_some_and(|manual| manual.revision != plan.revision || manual.source_revision != planned_source)
        {
            return Err(
                "백업 계획의 연결 또는 설정이 변경되었습니다. 계획을 검토하고 다시 시도하세요."
                    .into(),
            );
        }

        let calendar = plan.calendar.as_ref().map(CalendarSchedule::parse).transpose()?;
        if let (None, Some(schedule), Some(first)) = (manual, &calendar, plan.next_excluded_at.filter(|at| *at <= now)) {
            let excluded = schedule.excluded_after(first - 1)?;
            let due = excluded.partition_point(|at| *at <= now);
            tx.execute("UPDATE backup_plans SET next_excluded_at=?2 WHERE profile_id=?1",
                params![profile_id, excluded.get(due)]).map_err(db_error)?;
            let run = if due == 0 {
                None
            } else {
                let message = if due == 1 {
                    format!("달력 제외일 {}의 예약을 건너뛰었습니다.", schedule.local_date(excluded[0])?)
                } else {
                    format!("달력에서 제외한 날짜 {due}일의 예약을 건너뛰었습니다.")
                };
                Some(record_skipped(&tx, &plan, &profile_id, BackupTrigger::scheduled(excluded[0]), now, message)?)
            };
            tx.commit().map_err(db_error)?;
            return Ok(run);
        }

        let trigger = if manual.is_some() {
            BackupTrigger { kind: "manual", at: None, retry_attempt: None }
        } else if let Some(at) = plan.retry_at.filter(|at| *at <= now && plan.next_at.is_none_or(|next| *at <= next)) {
            BackupTrigger::retry(at, plan.retry_attempt.unwrap_or(1))
        } else {
            BackupTrigger::scheduled(plan.next_at.filter(|at| *at <= now).ok_or("실행할 예약을 찾을 수 없습니다.")?)
        };
        let excluded_date = match (&calendar, trigger.at) {
            (Some(schedule), Some(at)) if schedule.is_excluded(at)? => Some(schedule.local_date(at)?),
            (Some(schedule), Some(_)) if schedule.is_excluded(now)? => Some(schedule.local_date(now)?),
            _ => None,
        };
        if excluded_date.is_none() && occupied >= usize::from(execution_policy(&tx)?.max_concurrent) {
            tx.commit().map_err(db_error)?;
            return Ok(None);
        }
        if trigger.kind == "retry" {
            tx.execute(
                "UPDATE backup_plans SET retry_at=NULL, retry_attempt=1 WHERE profile_id=?1",
                [&profile_id],
            )
            .map_err(db_error)?;
        } else if let Some(due) = trigger.at {
            advance_regular_schedule(&tx, &plan, &profile_id, calendar.as_ref(), due, now, excluded_date.is_none())?;
        }
        if let Some(date) = excluded_date {
            let message = format!("달력 제외일 {date}에 실행할 수 없어 이 예약을 건너뛰었습니다.");
            let run = record_skipped(&tx, &plan, &profile_id, trigger, now, message)?;
            tx.commit().map_err(db_error)?;
            return Ok(Some(run));
        }
        let (worker_slot, _worker_lock) = (1..=MAX_CONCURRENT_BACKUPS).zip(slots)
            .find_map(|(slot, lock)| lock.map(|lock| (slot, lock)))
            .ok_or("사용 가능한 백업 실행 잠금을 찾을 수 없습니다.")?;
        let trigger_kind = trigger.kind;
        let retry_attempt = trigger.retry_attempt;
        let run_id = Uuid::new_v4();
        let effective_prefix = batch_step.and_then(|step| step.prefix).unwrap_or(&plan.prefix);
        let file_name = file_name::backup_file_name(
            &plan.file_name_template, effective_prefix, now, engine, trigger_kind, run_id,
        )?;
        let id = run_id.to_string();
        let destination = plan.destination(&file_name)?;
        let path = destination.to_string_lossy();
        let control = RunControl::new(self.connect()?, id.clone(), plan.timeout_seconds)?;
        tx.execute(
            "INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path, retry_attempt, worker_slot, scheduled_at, control_phase)
             VALUES (?1, ?2, ?3, ?4, 'running', ?5, ?6, ?7, ?8, ?9, 'open')",
            params![id, profile_id, workspace, trigger_kind, now, path, retry_attempt.unwrap_or(1), worker_slot, trigger.at],
        ).map_err(db_error)?;
        let api = manual.and_then(|manual| manual.api);
        if let Some(step) = batch_step {
            step.started(&tx, &id, now, effective_prefix)?;
        }
        if let Some(api) = api {
            automation_auth::run_audit(&tx, "backup.api.run.start", api.grant, &profile_id, &id, "started")?;
        }
        tx.commit().map_err(db_error)?;
        if let Some(accepted) = accepted {
            accepted(&id);
        }
        let control = &control;

        let result = if let (Some(revision), Some(scope)) = (plan.oracle_revision, &plan.oracle_scope) {
            self.execute_oracle_backup(&profile_id, revision, scope, file_name, run_id, control).map(CompletedBackup::Server)
        } else if let (Some(revision), Some(compression)) = (plan.sql_server_revision, plan.sql_server_compression) {
            self.execute_sql_server_backup(&profile_id, revision, &path, compression, run_id, control).map(CompletedBackup::Server)
        } else {
            let local = if let Some(revision) = plan.postgres_revision {
                self.execute_postgres_backup(&profile_id, revision, &plan.directory, &path, &id, plan.tunnel.as_ref(), tunnels, control)
            } else if let (Some(revision), Some(tools)) = (plan.mysql_revision, &plan.mysql_tools_directory) {
                self.execute_mysql_backup(&profile_id, revision, &plan.directory, tools, &path, &id, control)
            } else if let (Some(revision), Some(tools), Some(use_saved)) = (plan.redis_revision, &plan.redis_tools_directory, plan.redis_use_saved_password) {
                self.execute_redis_backup(&profile_id, revision, &plan.directory, tools, use_saved, &path, &id, control)
            } else if let (Some(revision), Some(tools), Some(database)) = (plan.mongo_revision, &plan.mongo_tools_directory, &plan.mongo_database) {
                self.execute_mongo_backup(&profile_id, revision, database, &plan.directory, tools, &path, &id, control)
            } else { control.check()
                .and_then(|()| self.sqlite_backup_capacity_with(&profile_id, &plan.directory, Some(control)))
                .and_then(|capacity| {
                    if capacity.directory != plan.directory {
                        return Err(
                            "백업 폴더가 다른 위치를 가리킵니다. 계획에서 저장 폴더를 다시 확인하세요."
                                .into(),
                        );
                    }
                    if capacity
                        .available_bytes
                        .is_some_and(|available| available < capacity.estimated_bytes)
                    {
                        return Err(
                            "백업 폴더의 여유 공간이 원본의 예상 백업 크기보다 작습니다.".into(),
                        );
                    }
                    let (report, evidence) = self.backup_sqlite_with(&profile_id, &path, Some(control),
                        |file| backup_artifact::measure(file, || control.check()))?;
                    Ok((report.size_bytes, evidence, rusqlite::version().to_owned(), report.audit_warning))
                }) };
            control.finish().and(local)
                .map(|(bytes, evidence, version, warning)| CompletedBackup::Local(bytes, evidence, version, warning))
                .map_err(|error| {
                    let (status, message) = match control.stopped() {
                        Some(Stop::Cancelled) => ("cancelled", error),
                        Some(Stop::TimedOut) => ("timed_out", format!("백업 실행 제한 시간({}초)을 초과했습니다.", plan.timeout_seconds)),
                        None => ("failed", error),
                    };
                    BackupRunFailure { status, message, safe_to_retry: status != "cancelled" && matches!(destination.try_exists(), Ok(false)) }
                })
        };
        let finished_at = unix_now()?.max(now);
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let mut server_artifact = None;
        let mut retryable_batch_failure = false;
        let (status, expires_at, size_bytes, message, artifact) = match result {
            Ok(CompletedBackup::Local(size_bytes, evidence, engine_version, warning)) => {
                tx.execute(
                    "INSERT INTO backup_artifacts (run_id, sha256, file_id, engine_version) VALUES (?1, ?2, ?3, ?4)",
                    params![id, evidence.sha256, evidence.file_id, engine_version],
                ).map_err(db_error)?;
                let artifact = ArtifactSummary {
                    sha256: evidence.sha256,
                    engine_version,
                    owned_here: true,
                    removal_supported: cfg!(windows) && evidence.file_id.is_some(),
                    verified_at: None,
                    removal_started_at: None,
                    removed_at: None,
                };
                (
                    "succeeded",
                    Some(finished_at + plan.retention_days * 86_400),
                    Some(size_bytes),
                    warning,
                    Some(artifact),
                )
            }
            Ok(CompletedBackup::Server(report)) => {
                server_artifact = Some(report.artifact);
                ("succeeded", Some(finished_at + plan.retention_days * 86_400), report.bytes, report.warning, None)
            }
            Err(error) => {
                retryable_batch_failure = error.status == "failed" && error.safe_to_retry;
                let next_retry = match trigger_kind {
                    "scheduled" => Some(1),
                    "retry" => retry_attempt.map(|attempt| attempt.saturating_add(1)),
                    _ => None,
                };
                if let Some(attempt) = next_retry.filter(|attempt| error.safe_to_retry && error.status != "cancelled" && *attempt <= plan.retry_limit) {
                    let retry_at = finished_at + i64::from(plan.retry_delay_minutes) * 60;
                    let excluded = calendar.as_ref().map(|rule| rule.is_excluded(retry_at)).transpose()?.unwrap_or(false);
                    let queued_at = (!excluded).then_some(retry_at);
                    let changed = tx.execute(
                        "UPDATE backup_plans SET retry_at=?3, retry_attempt=?4 WHERE profile_id=?1 AND revision=?2 AND retry_at IS NULL",
                        params![profile_id, plan.revision, queued_at, if excluded { 1 } else { attempt }],
                    ).map_err(db_error)?;
                    if excluded && changed == 1 {
                        record_skipped(&tx, &plan, &profile_id, BackupTrigger::retry(retry_at, attempt), finished_at,
                            "예정된 재시도 시각이 달력 제외일에 해당하여 건너뛰었습니다.".into())?;
                    }
                }
                (error.status, None, None, Some(error.message), None)
            }
        };
        let server_json = server_artifact.as_ref().map(serde_json::to_string).transpose()
            .map_err(|_| "서버가 검증한 백업 세트를 기록할 수 없습니다.")?;
        if matches!(engine, PlanEngine::SqlServer | PlanEngine::Oracle) && status == "interrupted" {
            mark_server_backup_for_review(&tx, &profile_id)?;
        }
        let updated = tx.execute(
            "UPDATE backup_runs SET status=?2, finished_at=?3, expires_at=?4, size_bytes=?5, message=?6, server_artifact=?7 WHERE id=?1",
            params![id, status, finished_at, expires_at, size_bytes, message, server_json],
        ).map_err(db_error)?;
        if updated != 1 {
            return Err(
                "백업 도중 연결이 삭제되었습니다. 생성된 파일이 있으면 백업 폴더에서 확인하세요."
                    .into(),
            );
        }
        if let Some(step) = batch_step {
            let output = (status == "succeeded").then(|| batch::BatchOutput {
                path: path.to_string(),
                size_bytes: size_bytes.map(|size| size.to_string()),
                sha256: artifact.as_ref().map(|file| file.sha256.clone()),
                server: server_artifact.is_some(),
            });
            step.finished(&tx, status, finished_at, message.as_deref(), output, retryable_batch_failure)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(Some(BackupRun {
            id,
            profile_id,
            status: status.into(),
            engine: engine.label(),
            can_cancel: false,
            cancel_requested: false,
            trigger_kind: trigger_kind.into(),
            retry_attempt,
            scheduled_at: trigger.at,
            started_at: now,
            finished_at: Some(finished_at),
            expires_at,
            path: path.into_owned(),
            size_bytes,
            message,
            artifact,
            server_artifact,
        }))
    }

    pub(crate) fn backup_workspace_path(&self) -> Result<String> {
        let path = self
            .path
            .canonicalize()
            .map_err(|_| "작업 공간의 위치를 확인할 수 없습니다.")?;
        Ok(path.to_string_lossy().into_owned())
    }
}

#[derive(Clone, Copy)]
struct BackupTrigger {
    kind: &'static str,
    at: Option<i64>,
    retry_attempt: Option<u8>,
}

impl BackupTrigger {
    fn scheduled(at: i64) -> Self {
        Self { kind: "scheduled", at: Some(at), retry_attempt: None }
    }

    fn retry(at: i64, attempt: u8) -> Self {
        Self { kind: "retry", at: Some(at), retry_attempt: Some(attempt) }
    }
}

fn advance_regular_schedule(
    db: &Connection,
    plan: &BackupPlan,
    profile_id: &str,
    calendar: Option<&CalendarSchedule>,
    due: i64,
    now: i64,
    will_run: bool,
) -> Result<()> {
    let (next_at, merged) = if let Some(schedule) = calendar {
        let next = schedule.next_after(now)?.map(|next| next.at);
        let extra = if will_run {
            schedule.next_after(due)?.filter(|other| other.at <= now)
                .map(|other| (other.at, "밀린 달력 예약을 이번 백업에 합쳤습니다.".to_owned()))
        } else { None };
        (next, extra)
    } else if let Some(minutes) = plan.interval_minutes {
        let period = minutes * 60;
        let missed = (now - due) / period;
        let extra = (will_run && missed > 0)
            .then(|| (due + period, format!("밀린 반복 예약 {missed}건을 이번 백업에 합쳤습니다.")));
        (Some(due + (missed + 1) * period), extra)
    } else {
        (None, None)
    };
    db.execute("UPDATE backup_plans SET next_at=?2 WHERE profile_id=?1", params![profile_id, next_at])
        .map_err(db_error)?;
    if let Some((first_skipped, message)) = merged {
        record_skipped(db, plan, profile_id, BackupTrigger::scheduled(first_skipped), now, message)?;
    }
    Ok(())
}

fn record_skipped(
    db: &Connection,
    plan: &BackupPlan,
    profile_id: &str,
    trigger: BackupTrigger,
    now: i64,
    message: String,
) -> Result<BackupRun> {
    let id = Uuid::new_v4().to_string();
    db.execute(
        "INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, retry_attempt, status, scheduled_at, started_at, finished_at, path, message)
         VALUES (?1, ?2, ?3, ?4, ?5, 'skipped', ?6, ?7, ?7, '', ?8)",
        params![id, profile_id, plan.workspace_path, trigger.kind, trigger.retry_attempt.unwrap_or(1), trigger.at, now, message],
    ).map_err(db_error)?;
    db.query_row(&format!("SELECT {RUN_COLUMNS} {RUN_TABLES} WHERE r.id=?1"), params![id, plan.workspace_path], run_from_row)
        .map_err(db_error)
}

// Share the engine label without selecting paths, messages or artifacts for the activity summary.
macro_rules! run_engine_column {
    () => {
        "CASE WHEN p.oracle_profile_id IS NOT NULL THEN 'Oracle'
              WHEN p.sql_server_profile_id IS NOT NULL THEN 'SQL Server'
              WHEN p.mongo_profile_id IS NOT NULL THEN 'MongoDB'
              WHEN p.redis_profile_id IS NOT NULL THEN 'Redis'
              WHEN p.mysql_profile_id IS NOT NULL THEN 'MySQL · MariaDB'
              WHEN p.postgres_profile_id IS NOT NULL THEN 'PostgreSQL'
              ELSE 'SQLite' END"
    };
}
const RUN_ENGINE: &str = run_engine_column!();

const RUN_COLUMNS: &str = concat!(
    "r.id, r.profile_id, r.status, r.trigger_kind, r.started_at, r.finished_at,
    r.expires_at, r.path, r.size_bytes, r.message, a.sha256, a.engine_version, a.verified_at,
    a.removal_started_at, a.removed_at, r.workspace_path = ?2, a.file_id IS NOT NULL, r.rowid, ",
    run_engine_column!(),
    ", CASE WHEN r.trigger_kind='retry' THEN r.retry_attempt END, r.scheduled_at, r.server_artifact,
    r.status='running' AND r.workspace_path=?2 AND r.worker_slot IS NOT NULL AND r.control_phase IS 'open',
    r.status='running' AND r.workspace_path=?2 AND r.control_phase IS 'requested'"
);

const RUN_TABLES: &str =
    "FROM backup_runs r JOIN backup_plans p ON p.profile_id=r.profile_id LEFT JOIN backup_artifacts a ON a.run_id = r.id";

fn run_from_row(row: &Row<'_>) -> rusqlite::Result<BackupRun> {
    Ok(BackupRun {
        id: row.get(0)?,
        profile_id: row.get(1)?,
        status: row.get(2)?,
        engine: match row.get_ref(18)?.as_str()? {
            "MySQL · MariaDB" => PlanEngine::Mysql.label(),
            "Redis" => PlanEngine::Redis.label(),
            "MongoDB" => PlanEngine::Mongo.label(),
            "SQL Server" => PlanEngine::SqlServer.label(),
            "Oracle" => PlanEngine::Oracle.label(),
            "PostgreSQL" => PlanEngine::Postgres.label(),
            _ => PlanEngine::Sqlite.label(),
        },
        can_cancel: row.get(22)?,
        cancel_requested: row.get(23)?,
        trigger_kind: row.get(3)?,
        retry_attempt: row.get(19)?,
        scheduled_at: row.get(20)?,
        started_at: row.get(4)?,
        finished_at: row.get(5)?,
        expires_at: row.get(6)?,
        path: row.get(7)?,
        size_bytes: row.get(8)?,
        message: row.get(9)?,
        artifact: backup_artifact::summary(row)?,
        server_artifact: row.get::<_, Option<String>>(21)?.map(|json| serde_json::from_str(&json)
            .map_err(|error| rusqlite::Error::FromSqlConversionFailure(21, rusqlite::types::Type::Text, Box::new(error)))).transpose()?,
    })
}

fn read_plan(db: &Connection, profile_id: &str) -> Result<Option<BackupPlan>> {
    db.query_row(
        "SELECT revision, workspace_path, directory, prefix, interval_minutes, retention_days, retry_limit, next_at,
                retry_at, postgres_revision, postgres_tunnel, calendar, retry_delay_minutes, CASE WHEN retry_at IS NOT NULL THEN retry_attempt END, timeout_seconds, next_excluded_at, file_name_template,
                mysql_revision, mysql_tools_directory, redis_revision, redis_tools_directory, redis_use_saved_password,
                mongo_revision, mongo_tools_directory, mongo_database, sql_server_revision, sql_server_compression, server_review_required,
                oracle_revision, oracle_scope
         FROM backup_plans WHERE profile_id=?1",
        [profile_id], |row| Ok(BackupPlan {
            revision: row.get(0)?, workspace_path: row.get(1)?, directory: row.get(2)?, prefix: row.get(3)?,
            file_name_template: row.get::<_, Option<String>>(16)?.unwrap_or_else(|| file_name::DEFAULT_TEMPLATE.into()),
            interval_minutes: row.get(4)?, retention_days: row.get(5)?, retry_once: row.get::<_, u8>(6)? > 0,
            retry_limit: row.get(6)?, retry_delay_minutes: row.get(12)?, retry_attempt: row.get(13)?, timeout_seconds: row.get(14)?,
            next_at: row.get(7)?, next_excluded_at: row.get(15)?, retry_at: row.get(8)?, postgres_revision: row.get(9)?, mysql_revision: row.get(17)?,
            mysql_tools_directory: row.get(18)?, redis_revision: row.get(19)?, redis_tools_directory: row.get(20)?,
            redis_use_saved_password: row.get(21)?, mongo_revision: row.get(22)?, mongo_tools_directory: row.get(23)?,
            mongo_database: row.get(24)?, sql_server_revision: row.get(25)?, sql_server_compression: row.get(26)?,
            server_review_required: row.get(27)?, oracle_revision: row.get(28)?, requires_review: false,
            oracle_scope: row.get::<_, Option<String>>(29)?.map(|json| serde_json::from_str(&json)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(29, rusqlite::types::Type::Text, Box::new(error)))).transpose()?,
            tunnel: row.get::<_, Option<String>>(10)?.map(|json| serde_json::from_str(&json)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(10, rusqlite::types::Type::Text, Box::new(error)))).transpose()?,
            calendar: row.get::<_, Option<String>>(11)?.map(|json| serde_json::from_str(&json)
                .map_err(|error| rusqlite::Error::FromSqlConversionFailure(11, rusqlite::types::Type::Text, Box::new(error)))).transpose()?,
        }),
    ).optional().map_err(db_error)
}

fn effective_file_name_template<'a>(input: &'a BackupPlanWrite, previous: Option<&'a BackupPlan>) -> &'a str {
    input.file_name_template.as_deref().map(str::trim)
        .or_else(|| previous.map(|plan| plan.file_name_template.as_str()))
        .unwrap_or(file_name::DEFAULT_TEMPLATE)
}

pub(crate) fn active_profile(db: &Connection, profile_id: &str, engine: PlanEngine) -> Result<bool> {
    let table = match engine {
        PlanEngine::Sqlite => "profiles",
        PlanEngine::Postgres => "postgres_profiles",
        PlanEngine::Mysql => "mysql_profiles",
        PlanEngine::Redis => "redis_profiles",
        PlanEngine::Mongo | PlanEngine::SqlServer | PlanEngine::Oracle => "native_db_profiles",
    };
    let engine_filter = match engine {
        PlanEngine::Mongo => "AND p.engine='mongodb'",
        PlanEngine::SqlServer => "AND p.engine='sql_server'",
        PlanEngine::Oracle => "AND p.engine='oracle'",
        _ => "",
    };
    db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} p WHERE p.id=?1 {engine_filter}
         AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=p.project_id))"),
        [profile_id],
        |row| row.get(0),
    )
    .map_err(db_error)
}

fn due_profile(db: &Connection, workspace: &str, now: i64) -> Result<Option<String>> {
    db.query_row(
        "SELECT b.profile_id FROM backup_plans b LEFT JOIN profiles p ON p.id=b.sqlite_profile_id
         LEFT JOIN postgres_profiles pg ON pg.id=b.postgres_profile_id
         LEFT JOIN mysql_profiles my ON my.id=b.mysql_profile_id
         LEFT JOIN redis_profiles rd ON rd.id=b.redis_profile_id
         LEFT JOIN native_db_profiles mo ON mo.id=b.mongo_profile_id AND mo.engine='mongodb'
         LEFT JOIN native_db_profiles ss ON ss.id=b.sql_server_profile_id AND ss.engine='sql_server'
         LEFT JOIN native_db_profiles ora ON ora.id=b.oracle_profile_id AND ora.engine='oracle'
         WHERE b.workspace_path=?1 AND (b.next_at<=?2 OR b.retry_at<=?2 OR b.next_excluded_at<=?2)
         AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=coalesce(p.project_id, pg.project_id, my.project_id, rd.project_id, mo.project_id, ss.project_id, ora.project_id))
         AND NOT EXISTS(SELECT 1 FROM backup_runs r WHERE r.profile_id=b.profile_id AND r.workspace_path=?1 AND r.status='running')
         ORDER BY min(coalesce(b.next_at, 9223372036854775807), coalesce(b.retry_at, 9223372036854775807),
            coalesce(b.next_excluded_at, 9223372036854775807)), b.profile_id LIMIT 1",
        params![workspace, now], |row| row.get(0),
    ).optional().map_err(db_error)
}

fn confirm_mysql(profile: &MysqlProfile, confirmation: &str) -> Result<()> {
    if profile.settings.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 MySQL 백업을 승인하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

fn confirm_redis(profile: &RedisProfile, confirmation: &str) -> Result<()> {
    if profile.settings.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 Redis 백업을 승인하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

fn confirm_redis_scope(confirmed: bool) -> Result<()> {
    if !confirmed {
        return Err("Redis 서버의 모든 논리 DB를 백업한다는 점을 확인하세요.".into());
    }
    Ok(())
}
fn confirm_postgres(profile: &PostgresProfile, confirmation: &str) -> Result<()> {
    if profile.settings.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 PostgreSQL 백업을 승인하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

pub(crate) fn confirm_backup_directory(directory: &str) -> Result<()> {
    if backup_directory(directory)? != Path::new(directory) {
        return Err("백업 폴더가 다른 위치를 가리킵니다. 계획에서 저장 폴더를 다시 확인하세요.".into());
    }
    Ok(())
}

fn sqlite_backup_source_size(path: &Path, control: Option<&RunControl>) -> Result<u64> {
    let source = open_user_db(path)?;
    // This read-only connection runs only the two fixed size PRAGMAs.
    source.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    let page_value = |pragma| {
        if let Some(control) = control {
            control.check()?;
            source.busy_timeout(control.bounded_wait(Duration::from_secs(5))).map_err(db_error)?;
        }
        source.pragma_query_value(None, pragma, |row| row.get::<_, u64>(0)).map_err(db_error)
    };
    let pages = page_value("page_count")?;
    let page_size = page_value("page_size")?;
    pages.checked_mul(page_size).ok_or_else(|| "원본 데이터베이스 크기를 확인할 수 없습니다.".into())
}

fn capacity(directory: &Path, estimated_bytes: u64) -> Result<BackupCapacity> {
    Ok(BackupCapacity {
        directory: directory.to_string_lossy().into_owned(),
        estimated_bytes,
        available_bytes: free_space(directory)?,
    })
}

fn execution_policy(db: &Connection) -> Result<BackupExecutionPolicy> {
    db.query_row(
        "SELECT revision, max_concurrent FROM backup_execution_policy WHERE id=1",
        [], execution_policy_from_row,
    ).map_err(db_error)
}

fn execution_policy_from_row(row: &Row<'_>) -> rusqlite::Result<BackupExecutionPolicy> {
    Ok(BackupExecutionPolicy { revision: row.get(0)?, max_concurrent: row.get(1)?, max_supported: MAX_CONCURRENT_BACKUPS })
}

fn require_backup_capacity(run: Option<BackupRun>) -> Result<BackupRun> {
    run.ok_or_else(|| BACKUP_CAPACITY_REACHED.into())
}

fn has_running_backups(db: &Connection, workspace: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS(SELECT 1 FROM backup_runs WHERE workspace_path=?1 AND status='running')",
        [workspace], |row| row.get(0),
    ).map_err(db_error)
}

fn request_backup_cancellation(db: &Connection, workspace: &str, profile_id: &str, run_id: &str) -> Result<bool> {
    let slot = db.query_row(
        "SELECT worker_slot FROM backup_runs WHERE id=?1 AND profile_id=?2 AND workspace_path=?3
            AND status='running' AND worker_slot IS NOT NULL AND control_phase='open'",
        params![run_id, profile_id, workspace], |row| row.get::<_, u8>(0),
    ).optional().map_err(db_error)?;
    let Some(slot) = slot else { return Ok(false); };
    if backup_lock(&worker_lock_path(Path::new(workspace), slot), false)?.is_some() {
        return Ok(false);
    }
    db.execute("UPDATE backup_runs SET control_phase='requested' WHERE id=?1", [run_id]).map_err(db_error)?;
    Ok(true)
}

fn lock_backup_slots(workspace: &str) -> Result<Vec<Option<File>>> {
    (1..=MAX_CONCURRENT_BACKUPS)
        .map(|slot| backup_lock(&worker_lock_path(Path::new(workspace), slot), false))
        .collect()
}

fn recover_backup_runs(db: &Connection, workspace: &str, now: i64, slots: &[Option<File>]) -> Result<()> {
    let mut statement = db.prepare("SELECT id, worker_slot, profile_id FROM backup_runs WHERE workspace_path=?1 AND status='running'")
        .map_err(db_error)?;
    let candidates = statement.query_map([workspace], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<u8>>(1)?, row.get::<_, String>(2)?)))
        .map_err(db_error)?.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)?;
    for (id, slot, profile_id) in candidates {
        // A slot lock we acquired proves that no worker owns the recorded run.
        let owner_absent = slot.and_then(|slot| slots.get(usize::from(slot.saturating_sub(1)))).is_none_or(Option::is_some);
        if owner_absent {
            db.execute("UPDATE backup_runs SET status='interrupted', finished_at=?1,
                message='이전 앱이 백업을 완료하기 전에 종료되었습니다. 생성된 파일이 있으면 별도로 검증하세요.' WHERE id=?2",
                params![now, id]).map_err(db_error)?;
            mark_server_backup_for_review(db, &profile_id)?;
        }
    }
    Ok(())
}

fn mark_server_backup_for_review(db: &Connection, profile_id: &str) -> Result<()> {
    db.execute("UPDATE backup_plans SET revision=revision+1, server_review_required=1, next_at=NULL, next_excluded_at=NULL, retry_at=NULL, retry_attempt=1
        WHERE (sql_server_profile_id=?1 OR oracle_profile_id=?1) AND server_review_required=0", [profile_id]).map_err(db_error)?;
    Ok(())
}

fn worker_lock_path(workspace: &Path, slot: u8) -> PathBuf {
    let mut path = workspace.as_os_str().to_owned();
    path.push(format!(".backup-worker-{slot}.lock"));
    path.into()
}

pub(crate) fn backup_lock(path: &Path, shared: bool) -> Result<Option<File>> {
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(path)
        .map_err(|_| "작업 실행 잠금 파일을 열 수 없습니다.")?;
    let result = if shared { lock.try_lock_shared() } else { lock.try_lock() };
    match result {
        Ok(()) => Ok(Some(lock)),
        Err(TryLockError::WouldBlock) => Ok(None),
        Err(TryLockError::Error(_)) => Err("다른 앱과 작업 실행을 조정할 수 없습니다.".into()),
    }
}

pub(crate) fn unix_now() -> Result<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|time| i64::try_from(time.as_secs()).ok())
        .ok_or_else(|| "장치의 현재 시각을 확인하세요.".into())
}

fn backup_directory(value: &str) -> Result<PathBuf> {
    let path = Path::new(value.trim());
    if !path.is_absolute() {
        return Err("기존 백업 폴더의 절대 경로를 지정하세요.".into());
    }
    path.canonicalize()
        .ok()
        .filter(|directory| directory.is_dir())
        .ok_or_else(|| "백업 폴더를 열 수 없습니다. 경로와 권한을 확인하세요.".into())
}

#[cfg(windows)]
fn free_space(path: &Path) -> Result<Option<u64>> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut directory: Vec<u16> = path.as_os_str().encode_wide().collect();
    if !directory.ends_with(&[b'\\' as u16]) {
        directory.push(b'\\' as u16);
    }
    directory.push(0);
    let mut available = 0;
    if unsafe {
        GetDiskFreeSpaceExW(
            directory.as_ptr(),
            &mut available,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    } == 0
    {
        return Err("백업 폴더의 사용 가능한 공간을 확인할 수 없습니다.".into());
    }
    Ok(Some(available))
}

#[cfg(not(windows))]
fn free_space(_: &Path) -> Result<Option<u64>> {
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{DateTime, Utc};
    use std::fs;

    struct Fixture {
        root: tempfile::TempDir,
        workspace: PathBuf,
        output: PathBuf,
        store: Store,
        profile_id: String,
        project_id: String,
        _source: Connection,
    }

    impl Fixture {
        fn new() -> Self {
            let root = tempfile::tempdir().unwrap();
            let workspace = root.path().join("workspace.sqlite");
            let output = root.path().join("backups");
            fs::create_dir(&output).unwrap();
            let store = Store::open(&workspace).unwrap();
            let project = store.create_project("예약 백업 검증").unwrap();
            let source_path = root.path().join("source.sqlite");
            let source = Connection::open(&source_path).unwrap();
            source
                .execute_batch(
                    "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                 CREATE TABLE document(id INTEGER PRIMARY KEY, value TEXT);
                 INSERT INTO document(value) VALUES ('검증 값');",
                )
                .unwrap();
            let profile = store
                .create_sqlite_profile(&project.id, "원본", source_path.to_str().unwrap(), "DEV")
                .unwrap();
            Self {
                root,
                workspace,
                output,
                store,
                profile_id: profile.id,
                project_id: project.id,
                _source: source,
            }
        }

        fn plan(&self, first: i64, interval: Option<i64>) {
            self.store
                .save_sqlite_backup_plan(&self.profile_id, self.plan_input(first, interval))
                .unwrap();
        }

        fn plan_input(&self, first: i64, interval: Option<i64>) -> BackupPlanWrite {
            BackupPlanWrite {
                revision: None,
                directory: self.output.to_str().unwrap().into(),
                prefix: "fixture".into(),
                file_name_template: None,
                interval_minutes: interval,
                calendar: None,
                calendar_enabled: false,
                retention_days: 7,
                retry_once: true,
                retry_limit: None,
                retry_delay_minutes: None,
                timeout_seconds: None,
                next_at: Some(first),
            }
        }

        fn current(&self) -> BackupPlanState {
            self.store.sqlite_backup_plan(&self.profile_id).unwrap()
        }
    }

    // Hold the real worker slot after the claim is committed. An exclusive
    // SQLite lock expires after five seconds and can race slow CI assertions.
    struct HeldBackup {
        id: String,
        resume: std::sync::mpsc::Sender<()>,
        worker: std::thread::JoinHandle<BackupRun>,
    }

    impl HeldBackup {
        fn start(store: &Store, now: i64) -> Self {
            let store = store.clone();
            let (claimed, started) = std::sync::mpsc::channel();
            let (resume, wait) = std::sync::mpsc::channel();
            let worker = std::thread::spawn(move || {
                let hold = |id: &str| {
                    claimed.send(id.to_owned()).unwrap();
                    wait.recv().unwrap();
                };
                store.process_backup_with_start(None, now, None, Some(&hold)).unwrap().unwrap()
            });
            let id = started.recv_timeout(Duration::from_secs(30)).expect("backup slot was not claimed");
            Self { id, resume, worker }
        }

        fn finish(self) -> BackupRun {
            self.resume.send(()).unwrap();
            let run = self.worker.join().unwrap();
            assert_eq!(run.id, self.id);
            run
        }
    }

    #[test]
    fn backup_activity_tracks_pauses_retries_and_archived_projects() {
        let f = Fixture::new();
        let empty = f.store.backup_activity().unwrap();
        assert_eq!((empty.total, empty.enabled, empty.paused, empty.running), (0, 0, 0, 0));
        assert!(empty.next_at.is_none() && empty.recent.is_empty());

        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let db = f.store.connect().unwrap();
        db.execute(
            "UPDATE backup_plans SET retry_at=?1, next_excluded_at=?2",
            params![first - 30, first - 60],
        ).unwrap();
        let active = f.store.backup_activity().unwrap();
        let retry = DateTime::<Utc>::from_timestamp(first - 30, 0).unwrap();
        assert_eq!(active.next_at, Some(retry.to_rfc3339_opts(chrono::SecondsFormat::Secs, true)));
        assert_eq!((active.total, active.enabled, active.paused), (1, 1, 0));
        f.store.archive_project(&f.project_id).unwrap();
        let archived = f.store.backup_activity().unwrap();
        assert_eq!((archived.enabled, archived.paused, archived.next_at), (0, 1, None));
        f.store.unarchive_project(&f.project_id).unwrap();
        db.execute("UPDATE backup_plans SET next_at=NULL", []).unwrap();
        assert_eq!(f.store.backup_activity().unwrap().next_at, active.next_at);
        f.store.pause_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let paused = f.store.backup_activity().unwrap();
        assert_eq!((paused.total, paused.enabled, paused.paused, paused.next_at), (1, 0, 1, None));
        db.execute("UPDATE backup_plans SET workspace_path='copied workspace'", []).unwrap();
        assert_eq!(f.store.backup_activity().unwrap().total, 0);
    }

    #[test]
    fn backup_activity_pins_running_jobs_and_only_exposes_product_fields() {
        let f = Fixture::new();
        f.plan(unix_now().unwrap() + 120, None);
        let project = f.store.create_project("private-project").unwrap();
        let postgres = f.store.create_postgres_profile(&project.id, crate::PostgresProfileInput {
            name: "private-profile".into(), host: "localhost".into(), port: 5432,
            database: "postgres".into(), username: "private-user".into(), environment: "DEV".into(),
            ca_path: None,
        }).unwrap();
        let db = f.store.connect().unwrap();
        db.execute(
            "INSERT INTO backup_plans (profile_id, postgres_profile_id, postgres_revision, revision,
                workspace_path, directory, prefix, retention_days, retry_limit)
             SELECT ?1, ?1, ?2, 1, workspace_path, 'private-directory', 'private-prefix', 7, 0
             FROM backup_plans WHERE profile_id=?3",
            params![postgres.id, postgres.revision, f.profile_id],
        ).unwrap();
        db.execute_batch(
            "INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path)
             SELECT 'private-id', profile_id, workspace_path, 'manual', 'running', 0, 'private-path'
             FROM backup_plans WHERE postgres_profile_id IS NOT NULL;
             INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path)
             SELECT 'copy', profile_id, 'copied workspace', 'manual', 'running', 60, ''
             FROM backup_plans WHERE sqlite_profile_id IS NOT NULL;
             WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<12)
             INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status,
                started_at, finished_at, path, message, server_artifact)
             SELECT 'private-' || i, profile_id, workspace_path, 'scheduled', 'failed',
                i, i+1, 'private-file', 'private-error', 'private-artifact'
             FROM backup_plans, seq WHERE sqlite_profile_id IS NOT NULL;"
        ).unwrap();
        let activity = f.store.backup_activity().unwrap();
        assert_eq!((activity.total, activity.enabled, activity.paused, activity.running), (2, 1, 1, 1));
        assert_eq!(activity.recent.len(), 8);
        let json = serde_json::to_value(&activity).unwrap();
        assert_eq!(json["recent"][0], serde_json::json!({
            "engine": "PostgreSQL", "status": "running", "started_at": "1970-01-01T00:00:00Z", "finished_at": null
        }));
        assert_eq!(json["recent"][1], serde_json::json!({
            "engine": "SQLite", "status": "failed", "started_at": "1970-01-01T00:00:12Z", "finished_at": "1970-01-01T00:00:13Z"
        }));
        assert!(!json.to_string().contains("private-"));
        assert_eq!(serde_json::to_value(f.store.backup_activity().unwrap()).unwrap(), json);
    }

    #[test]
    fn due_schedule_survives_restart_and_coalesces_missed_intervals() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(1));
        let reopened = Store::open(&f.workspace).unwrap();
        assert!(reopened
            .process_backup(None, first - 1, None)
            .unwrap()
            .is_none());
        let overdue = first + 125;
        let run = reopened
            .process_backup(None, overdue, None)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, "succeeded");
        assert_eq!(run.trigger_kind, "scheduled");
        assert_eq!(run.scheduled_at, Some(first));
        assert_eq!(run.expires_at, Some(overdue + 7 * 86_400));
        assert_eq!(f.current().plan.unwrap().next_at, Some(first + 180));
        assert!(reopened
            .process_backup(None, overdue, None)
            .unwrap()
            .is_none());
        let backup = Connection::open(&run.path).unwrap();
        let value: String = backup
            .query_row("SELECT value FROM document", [], |row| row.get(0))
            .unwrap();
        assert_eq!(value, "검증 값");
        let history = f.current().runs;
        assert_eq!(history.len(), 2);
        assert_eq!(history[1].status, "skipped");
        assert_eq!(history[1].scheduled_at, Some(first + 60));
        assert!(history[1].path.is_empty() && history[1].artifact.is_none());
        assert!(history[1].message.as_deref().unwrap().contains("2건"));
    }

    #[test]
    fn v36_migration_preserves_mongo_plan() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let server = f.store.create_mongo_profile(&f.project_id, crate::MongoSettings {
            name: "MongoDB 원본".into(), uri: "mongodb://localhost:27017".into(), username: None,
            auth_database: None, environment: "DEV".into(), tls: false, ca_path: None,
        }).unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute("INSERT INTO backup_plans (profile_id, mongo_profile_id, mongo_revision, mongo_tools_directory,
                    mongo_database, revision, workspace_path, directory, prefix, retention_days, retry_limit, next_at)
                SELECT ?1, ?1, ?2, directory, 'archive_data', 1, workspace_path, directory, 'mongo-fixture', 7, 0, next_at
                FROM backup_plans WHERE profile_id=?3", params![server.id, server.revision, f.profile_id]).unwrap();
            db.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
                ALTER TABLE backup_plans RENAME TO fresh_backup_plans;
                CREATE TABLE backup_plans AS SELECT profile_id, sqlite_profile_id, postgres_profile_id,
                    postgres_revision, postgres_tunnel, mysql_profile_id, mysql_revision, mysql_tools_directory,
                    redis_profile_id, redis_revision, redis_tools_directory, redis_use_saved_password,
                    mongo_profile_id, mongo_revision, mongo_tools_directory, mongo_database,
                    revision, workspace_path, directory, prefix, file_name_template, interval_minutes, calendar,
                    retention_days, retry_limit, retry_delay_minutes, retry_attempt, timeout_seconds,
                    next_at, next_excluded_at, retry_at FROM fresh_backup_plans;
                CREATE UNIQUE INDEX legacy_backup_profile ON backup_plans(profile_id);
                DROP TABLE fresh_backup_plans;
                ALTER TABLE backup_runs DROP COLUMN server_artifact;
                PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON; PRAGMA user_version=36;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let plan = migrated.mongo_backup_plan(&server.id).unwrap().plan.unwrap();
        assert_eq!(plan.mongo_revision, Some(server.revision));
        assert_eq!(plan.mongo_database.as_deref(), Some("archive_data"));
        assert_eq!(plan.next_at, Some(first));
        assert!(!plan.requires_review);
    }

    #[test]
    fn abandoned_sql_server_run_pauses_the_plan_until_review() {
        let f = Fixture::new();
        let now = unix_now().unwrap();
        f.plan(now + 300, None);
        let server = f.store.create_sql_server_profile(&f.project_id, sql_server::ProfileSettings {
            name: "SQL Server 원본".into(), host: "localhost".into(), port: 1433, database: "fixture".into(),
            authentication: sql_server::Authentication::SqlLogin, username: Some("backup".into()),
            encryption: sql_server::Encryption::Required, ca_path: None, environment: "DEV".into(),
        }).unwrap();
        let workspace = f.store.backup_workspace_path().unwrap();
        let db = f.store.connect().unwrap();
        db.execute("INSERT INTO backup_plans (profile_id, sql_server_profile_id, sql_server_revision, sql_server_compression,
                revision, workspace_path, directory, prefix, retention_days, retry_limit, next_at, retry_at)
            VALUES (?1, ?1, ?2, 0, 1, ?3, '/var/backup', 'server', 7, 1, ?4, ?4)",
            params![server.id, server.revision, workspace, now]).unwrap();
        db.execute("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path, worker_slot)
            VALUES ('abandoned-server', ?1, ?2, 'scheduled', 'running', ?3, '/var/backup/abandoned.bak', 1)",
            params![server.id, workspace, now - 60]).unwrap();
        assert!(f.store.process_backup(None, now, None).unwrap().is_none());
        let state = f.store.sql_server_backup_plan(&server.id).unwrap();
        let plan = state.plan.unwrap();
        assert!(plan.requires_review);
        assert_eq!(plan.revision, 2);
        assert!(plan.next_at.is_none() && plan.retry_at.is_none());
        assert_eq!(state.runs[0].status, "interrupted");
        assert!(f.store.run_sql_server_backup_plan(&server.id, server.revision, plan.revision, "").err().unwrap().contains("다시 저장"));
    }

    #[test]
    fn v37_migration_preserves_sql_server_plan_review_and_artifact() {
        let f = Fixture::new();
        let server = f.store.create_sql_server_profile(&f.project_id, sql_server::ProfileSettings {
            name: "SQL Server 원본".into(), host: "localhost".into(), port: 1433, database: "fixture".into(),
            authentication: sql_server::Authentication::SqlLogin, username: Some("backup".into()),
            encryption: sql_server::Encryption::Required, ca_path: None, environment: "DEV".into(),
        }).unwrap();
        let workspace = f.store.backup_workspace_path().unwrap();
        let set_id = Uuid::new_v4();
        let artifact = serde_json::to_string(&ServerArtifact { set_id, set_name: "scheduled".into(), engine_version: "16.0".into() }).unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute("INSERT INTO backup_plans (profile_id, sql_server_profile_id, sql_server_revision, sql_server_compression,
                    revision, workspace_path, directory, prefix, retention_days, retry_limit, server_review_required)
                VALUES (?1, ?1, ?2, 1, 3, ?3, '/var/backup', 'server', 7, 0, 1)",
                params![server.id, server.revision, workspace]).unwrap();
            db.execute("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path, size_bytes, server_artifact)
                VALUES ('verified-server', ?1, ?2, 'scheduled', 'succeeded', 1, '/var/backup/verified.bak', 100, ?3)",
                params![server.id, workspace, artifact]).unwrap();
            db.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
                ALTER TABLE backup_plans RENAME TO fresh_backup_plans;
                CREATE TABLE backup_plans AS SELECT profile_id, sqlite_profile_id, postgres_profile_id,
                    postgres_revision, postgres_tunnel, mysql_profile_id, mysql_revision, mysql_tools_directory,
                    redis_profile_id, redis_revision, redis_tools_directory, redis_use_saved_password,
                    mongo_profile_id, mongo_revision, mongo_tools_directory, mongo_database,
                    sql_server_profile_id, sql_server_revision, sql_server_compression, server_review_required AS sql_server_review_required,
                    revision, workspace_path, directory, prefix, file_name_template, interval_minutes, calendar,
                    retention_days, retry_limit, retry_delay_minutes, retry_attempt, timeout_seconds, next_at,
                    next_excluded_at, retry_at FROM fresh_backup_plans;
                DROP TABLE fresh_backup_plans;
                PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON; PRAGMA user_version=37;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sql_server_backup_plan(&server.id).unwrap();
        let plan = state.plan.unwrap();
        assert_eq!(plan.revision, 3);
        assert_eq!(plan.sql_server_revision, Some(server.revision));
        assert_eq!(plan.sql_server_compression, Some(true));
        assert!(plan.requires_review);
        assert_eq!(state.runs[0].server_artifact.as_ref().unwrap().set_id, set_id);
        assert_eq!(state.runs[0].size_bytes, Some(100));
    }

    #[test]
    fn v35_migration_preserves_redis_plan_and_existing_artifacts() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let redis = f.store.create_redis_profile(&f.project_id, crate::RedisSettings {
            name: "Redis 원본".into(), host: "127.0.0.1".into(), port: 6379,
            database: 0, username: "backup".into(), environment: "PROD".into(),
            tls: false, ca_path: None,
        }).unwrap();
        let tools = f.root.path().to_str().unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute(
                "INSERT INTO backup_plans (profile_id, redis_profile_id, redis_revision, redis_tools_directory,
                    redis_use_saved_password, revision, workspace_path, directory, prefix, retention_days, retry_limit, next_at)
                 SELECT ?1, ?1, ?2, ?3, 1, 1, workspace_path, directory, 'redis-fixture', 7, 0, next_at
                 FROM backup_plans WHERE profile_id=?4",
                params![redis.id, redis.revision, tools, f.profile_id],
            ).unwrap();
            db.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
                ALTER TABLE backup_plans RENAME TO fresh_backup_plans;
                CREATE TABLE backup_plans AS SELECT profile_id, sqlite_profile_id, postgres_profile_id,
                    postgres_revision, postgres_tunnel, mysql_profile_id, mysql_revision, mysql_tools_directory,
                    redis_profile_id, redis_revision, redis_tools_directory, redis_use_saved_password,
                    revision, workspace_path, directory, prefix, file_name_template, interval_minutes, calendar,
                    retention_days, retry_limit, retry_delay_minutes, retry_attempt, timeout_seconds,
                    next_at, next_excluded_at, retry_at FROM fresh_backup_plans;
                CREATE UNIQUE INDEX legacy_backup_profile ON backup_plans(profile_id);
                DROP TABLE fresh_backup_plans;
                PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON; PRAGMA user_version=35;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let plan = migrated.redis_backup_plan(&redis.id).unwrap().plan.unwrap();
        assert!(matches!(plan.engine(), PlanEngine::Redis));
        assert_eq!(plan.redis_revision, Some(redis.revision));
        assert_eq!(plan.redis_tools_directory.as_deref(), Some(tools));
        assert_eq!(plan.redis_use_saved_password, Some(true));
        assert_eq!(plan.next_at, Some(first));
        assert!(!plan.requires_review);
        migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).unwrap();
        let db = migrated.connect().unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn v34_migration_preserves_mysql_plan_and_sqlite_artifact() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let mysql = f.store.create_mysql_profile(&f.project_id, crate::MysqlSettings {
            name: "MySQL 원본".into(), host: "127.0.0.1".into(), port: 3306,
            database: Some("fixture".into()), username: "backup".into(), environment: "DEV".into(),
            tls: false, ca_path: None, client_certificate_path: None, client_key_path: None,
        }).unwrap();
        let tools = f.root.path().to_str().unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute(
                "INSERT INTO backup_plans (profile_id, mysql_profile_id, mysql_revision, mysql_tools_directory,
                    revision, workspace_path, directory, prefix, retention_days, retry_limit, next_at)
                 SELECT ?1, ?1, ?2, ?3, 1, workspace_path, directory, 'mysql-fixture', 7, 0, next_at
                 FROM backup_plans WHERE profile_id=?4",
                params![mysql.id, mysql.revision, tools, f.profile_id],
            ).unwrap();
            db.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON;
                ALTER TABLE backup_plans RENAME TO fresh_backup_plans;
                CREATE TABLE backup_plans AS SELECT profile_id, sqlite_profile_id, postgres_profile_id,
                    postgres_revision, postgres_tunnel, mysql_profile_id, mysql_revision, mysql_tools_directory,
                    revision, workspace_path, directory, prefix, file_name_template, interval_minutes, calendar,
                    retention_days, retry_limit, retry_delay_minutes, retry_attempt, timeout_seconds,
                    next_at, next_excluded_at, retry_at FROM fresh_backup_plans;
                CREATE UNIQUE INDEX legacy_backup_profile ON backup_plans(profile_id);
                DROP TABLE fresh_backup_plans;
                PRAGMA legacy_alter_table=OFF; PRAGMA foreign_keys=ON; PRAGMA user_version=34;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let mysql_plan = migrated.mysql_backup_plan(&mysql.id).unwrap().plan.unwrap();
        assert!(matches!(mysql_plan.engine(), PlanEngine::Mysql));
        assert_eq!(mysql_plan.mysql_revision, Some(mysql.revision));
        assert_eq!(mysql_plan.mysql_tools_directory.as_deref(), Some(tools));
        assert_eq!(mysql_plan.next_at, Some(first));
        assert!(!mysql_plan.requires_review);
        migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).unwrap();
        let db = migrated.connect().unwrap();
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    }

    #[test]
    fn v32_migration_keeps_existing_plans_and_their_file_evidence() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let stored_id = 129;
        {
            let db = f.store.connect().unwrap();
            db.execute("UPDATE backup_runs SET rowid=?1 WHERE id=?2", params![stored_id, run.id]).unwrap();
            db.execute_batch("CREATE TEMP TABLE saved_plans AS SELECT profile_id, sqlite_profile_id, postgres_profile_id,
                    postgres_revision, postgres_tunnel, revision, workspace_path, directory, prefix, file_name_template,
                    interval_minutes, calendar, retention_days, retry_limit, retry_delay_minutes, retry_attempt,
                    timeout_seconds, next_at, next_excluded_at, retry_at FROM backup_plans;
                CREATE TEMP TABLE saved_runs AS SELECT rowid AS original_rowid, id, profile_id, workspace_path,
                    trigger_kind, retry_attempt, status, worker_slot, started_at, finished_at, expires_at,
                    path, size_bytes, message, scheduled_at FROM backup_runs;
                CREATE TEMP TABLE saved_artifacts AS SELECT * FROM backup_artifacts;
                DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans;
                CREATE TABLE backup_plans (
                    profile_id TEXT PRIMARY KEY NOT NULL, sqlite_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
                    postgres_profile_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE, postgres_revision INTEGER, postgres_tunnel TEXT,
                    revision INTEGER, workspace_path TEXT, directory TEXT, prefix TEXT, file_name_template TEXT,
                    interval_minutes INTEGER, calendar TEXT, retention_days INTEGER, retry_limit INTEGER, retry_delay_minutes INTEGER,
                    retry_attempt INTEGER, timeout_seconds INTEGER, next_at INTEGER, next_excluded_at INTEGER, retry_at INTEGER);
                INSERT INTO backup_plans SELECT * FROM saved_plans;").unwrap();
            let (_, runs) = SCHEMA.split_once("CREATE TABLE IF NOT EXISTS backup_runs").unwrap();
            db.execute_batch(&format!("CREATE TABLE IF NOT EXISTS backup_runs{runs}")).unwrap();
            db.execute_batch(backup_artifact::SCHEMA).unwrap();
            db.execute_batch("INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt,
                    status, worker_slot, started_at, finished_at, expires_at, path, size_bytes, message, scheduled_at) SELECT * FROM saved_runs;
                INSERT INTO backup_artifacts SELECT * FROM saved_artifacts;
                PRAGMA user_version=32;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        let plan = state.plan.unwrap();
        assert_eq!(plan.next_at, Some(first));
        assert!(!plan.requires_review);
        assert_eq!(state.runs[0].artifact.as_ref().unwrap().sha256, run.artifact.unwrap().sha256);
        let db = migrated.connect().unwrap();
        assert_eq!(db.query_row("SELECT rowid FROM backup_runs WHERE id=?1", [&run.id], |r| r.get::<_, i64>(0)).unwrap(), stored_id);
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).unwrap();
    }

    #[test]
    fn v31_plans_keep_the_default_and_legacy_edits_keep_a_saved_name_rule() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let old_name = Path::new(&run.path).file_name().unwrap().to_string_lossy();
        assert!(old_name.starts_with("fixture-") && old_name.ends_with(&format!("-{}.sqlite", run.id)));
        f.store.connect().unwrap()
            .execute_batch("ALTER TABLE backup_plans DROP COLUMN file_name_template; PRAGMA user_version=31;").unwrap();
        let migrated = Store::open(&f.workspace).unwrap();
        let plan = migrated.sqlite_backup_plan(&f.profile_id).unwrap().plan.unwrap();
        assert_eq!(plan.file_name_template, file_name::DEFAULT_TEMPLATE);
        assert_eq!(plan.next_at, Some(first));
        assert!(migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).is_ok());

        let mut edit = f.plan_input(first, None);
        edit.revision = Some(plan.revision);
        edit.file_name_template = Some("../{prefix}".into());
        assert!(migrated.save_sqlite_backup_plan(&f.profile_id, edit).is_err());
        let mut edit = f.plan_input(first, None);
        edit.revision = Some(plan.revision);
        edit.file_name_template = Some("보관-{engine}-{trigger}-{prefix}".into());
        let saved = migrated.save_sqlite_backup_plan(&f.profile_id, edit).unwrap().plan.unwrap();
        let mut legacy_edit = f.plan_input(first, None);
        legacy_edit.revision = Some(saved.revision);
        legacy_edit.prefix = "revised".into();
        let updated = migrated.save_sqlite_backup_plan(&f.profile_id, legacy_edit).unwrap().plan.unwrap();
        assert_eq!(updated.file_name_template, saved.file_name_template);
        let named = migrated.run_sqlite_backup_plan(&f.profile_id, updated.revision).unwrap();
        assert_eq!(Path::new(&named.path).file_name().unwrap().to_str().unwrap(),
            format!("보관-sqlite-manual-revised-{}.sqlite", named.id));
        assert!(migrated.verify_sqlite_backup_file(&f.profile_id, &named.id).is_ok());
        assert!(Path::new(&run.path).is_file());
    }

    #[test]
    fn a_failed_one_shot_retries_once_and_can_be_paused_with_missing_storage() {
        let f = Fixture::new();
        let retry_delay = i64::from(DEFAULT_RETRY_DELAY_MINUTES) * 60;
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let gone = f.root.path().join("removed-backups");
        fs::rename(&f.output, &gone).unwrap();
        let run = f.store.process_backup(None, first, None).unwrap().unwrap();
        assert_eq!(run.status, "failed");
        let plan = f.current().plan.unwrap();
        assert_eq!(plan.next_at, None);
        assert_eq!(plan.retry_at, Some(first + retry_delay));
        assert!(f
            .store
            .process_backup(None, first + retry_delay - 1, None)
            .unwrap()
            .is_none());
        fs::rename(&gone, &f.output).unwrap();
        let retry = f
            .store
            .process_backup(None, first + retry_delay, None)
            .unwrap()
            .unwrap();
        assert_eq!(
            (retry.trigger_kind.as_str(), retry.status.as_str()),
            ("retry", "succeeded")
        );
        assert_eq!(f.current().plan.unwrap().retry_at, None);
        assert!(f
            .store
            .process_backup(None, first + 180, None)
            .unwrap()
            .is_none());

        fs::rename(&f.output, &gone).unwrap();
        let paused = f
            .store
            .pause_sqlite_backup_plan(&f.profile_id, 1)
            .unwrap()
            .plan
            .unwrap();
        assert_eq!(
            (paused.revision, paused.next_at, paused.retry_at),
            (2, None, None)
        );
        assert!(f.store.run_sqlite_backup_plan(&f.profile_id, 1).is_err());
    }

    #[test]
    fn duplicate_workers_cannot_claim_and_an_orphaned_run_is_reported() {
        let f = Fixture::new();
        let now = unix_now().unwrap();
        f.plan(now + 120, None);
        let scope = f.store.backup_workspace_path().unwrap();
        let held = backup_lock(&Path::new(&scope).with_extension("backup.lock"), false).unwrap().unwrap();
        f.store.connect().unwrap().execute(
            "INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path)
             VALUES('orphan', ?1, ?2, 'manual', 'running', ?3, 'fixture.sqlite')",
            params![f.profile_id, scope, now]
        ).unwrap();
        let other = Store::open(&f.workspace).unwrap();
        assert!(other.run_sqlite_backup_plan(&f.profile_id, 1).is_err());
        assert!(other.process_backup(None, now, None).unwrap().is_none());
        assert_eq!(f.current().runs[0].status, "running");
        drop(held);
        assert!(other.process_backup(None, now, None).unwrap().is_none());
        assert_eq!(f.current().runs[0].status, "interrupted");
    }

    #[test]
    fn active_profiles_share_the_workspace_limit_and_only_abandoned_slots_are_recovered() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let add_profile = |name, due| {
            let path = f.root.path().join(format!("{name}.sqlite"));
            let source = Connection::open(&path).unwrap();
            source.execute_batch("CREATE TABLE document(value TEXT); INSERT INTO document VALUES ('extra');").unwrap();
            let profile = f.store.create_sqlite_profile(&f.project_id, name, path.to_str().unwrap(), "DEV").unwrap();
            f.store.save_sqlite_backup_plan(&profile.id, f.plan_input(due, None)).unwrap();
            profile.id
        };
        let second = add_profile("second", first + 1);
        let third = add_profile("third", first + 2);
        let other = Store::open(&f.workspace).unwrap();
        let policy = f.current().execution_policy;
        assert_eq!(policy.max_concurrent, 1);
        assert!(other.set_backup_concurrency(policy.revision, MAX_CONCURRENT_BACKUPS + 1).is_err());
        let enabled = other.set_backup_concurrency(policy.revision, 2).unwrap();
        assert!(f.store.set_backup_concurrency(policy.revision, 1).is_err());
        assert_eq!(f.current().execution_policy.max_concurrent, 2);

        let first_run = HeldBackup::start(&f.store, first + 2);
        let second_run = HeldBackup::start(&f.store, first + 2);
        assert_eq!(f.current().runs[0].id, first_run.id);
        assert_eq!(other.sqlite_backup_plan(&second).unwrap().runs[0].id, second_run.id);
        assert!(f.current().runs[0].can_cancel);
        assert!(other.sqlite_backup_plan(&second).unwrap().runs[0].can_cancel);
        assert!(other.run_sqlite_backup_plan(&f.profile_id, 1).err().unwrap().contains("이미 실행 중"));
        assert!(other.run_sqlite_backup_plan(&third, 1).err().unwrap().contains("실행 한도"));

        let scope = f.store.backup_workspace_path().unwrap();
        other.connect().unwrap().execute(
            "INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path, worker_slot)
             VALUES ('orphaned-slot', ?1, ?2, 'manual', 'running', ?3, 'missing.sqlite', 3)",
            params![third, scope, first],
        ).unwrap();
        assert!(other.process_backup(None, first + 2, None).unwrap().is_none());
        let waiting = other.sqlite_backup_plan(&third).unwrap();
        assert_eq!(waiting.runs[0].status, "interrupted");
        assert_eq!(waiting.plan.unwrap().next_at, Some(first + 2));
        assert_eq!(f.current().runs[0].status, "running");
        assert_eq!(other.sqlite_backup_plan(&second).unwrap().runs[0].status, "running");

        other.set_backup_concurrency(enabled.revision, 1).unwrap();
        assert!(other.cancel_backup_plan_run(&f.profile_id, &first_run.id).unwrap());
        assert_eq!(first_run.finish().status, "cancelled");
        assert!(other.process_backup(None, first + 2, None).unwrap().is_none());
        assert!(f.store.cancel_backup_plan_run(&second, &second_run.id).unwrap());
        assert_eq!(second_run.finish().status, "cancelled");
        let third_run = other.process_backup(None, first + 2, None).unwrap().unwrap();
        assert_eq!((third_run.profile_id, third_run.status.as_str()), (third, "succeeded"));
    }

    #[test]
    fn migration_preserves_v38_runs_without_enabling_unobserved_cancellation() {
        let f = Fixture::new();
        let now = unix_now().unwrap();
        f.plan(now + 120, None);
        let workspace = f.store.backup_workspace_path().unwrap();
        let lock = backup_lock(&worker_lock_path(Path::new(&workspace), 1), false).unwrap().unwrap();
        let db = f.store.connect().unwrap();
        db.execute_batch("ALTER TABLE backup_runs DROP COLUMN control_phase; PRAGMA user_version=38;").unwrap();
        db.execute("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, worker_slot, started_at, path)
            VALUES ('old-worker', ?1, ?2, 'manual', 'running', 1, ?3, 'legacy.sqlite')", params![f.profile_id, workspace, now]).unwrap();
        drop(db);
        let migrated = Store::open_existing(&f.workspace).unwrap();
        let active = migrated.automation_backup_status("old-worker").unwrap();
        assert_eq!(active.status, "running");
        assert!(!active.can_cancel);
        assert!(!migrated.cancel_backup_plan_run(&f.profile_id, "old-worker").unwrap());
        drop(lock);
        migrated.recover_automation_backup_runs().unwrap();
        assert_eq!(migrated.automation_backup_status("old-worker").unwrap().status, "interrupted");
    }

    #[test]
    fn scheduled_cancellation_is_scoped_and_does_not_queue_a_retry() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let active = HeldBackup::start(&f.store, first);
        let another_instance = Store::open(&f.workspace).unwrap();
        assert!(another_instance.sqlite_backup_plan(&f.profile_id).unwrap().runs[0].can_cancel);
        assert!(!f.store.cancel_backup_plan_run("other-profile", &active.id).unwrap());
        assert!(another_instance.cancel_backup_plan_run(&f.profile_id, &active.id).unwrap());
        assert!(!f.store.cancel_backup_plan_run(&f.profile_id, &active.id).unwrap());
        let run = active.finish();
        assert_eq!(run.status, "cancelled");
        assert!(run.artifact.is_none());
        assert_eq!(fs::read_dir(&f.output).unwrap().count(), 0);
        let reopened = Store::open(&f.workspace).unwrap().sqlite_backup_plan(&f.profile_id).unwrap();
        assert_eq!(reopened.runs[0].status, "cancelled");
        let plan = reopened.plan.unwrap();
        assert_eq!(plan.retry_at, None);
        assert_eq!(plan.next_at, Some(first + 3600));
    }

    #[test]
    fn scheduled_timeout_survives_an_older_plan_edit_and_retries_with_a_fresh_deadline() {
        // The retry performs a real, durable snapshot alongside the other Windows tests.
        const TIMEOUT_SECONDS: u32 = 5;
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        let mut input = f.plan_input(first, Some(60));
        input.timeout_seconds = Some(MAX_TIMEOUT_SECONDS + 1);
        assert!(f.store.save_sqlite_backup_plan(&f.profile_id, input).is_err());
        let mut input = f.plan_input(first, Some(60));
        input.timeout_seconds = Some(TIMEOUT_SECONDS);
        f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap();
        let mut legacy_edit = f.plan_input(first, Some(60));
        legacy_edit.revision = Some(1);
        let saved = f.store.save_sqlite_backup_plan(&f.profile_id, legacy_edit).unwrap();
        assert_eq!(saved.plan.unwrap().timeout_seconds, TIMEOUT_SECONDS);

        f._source.execute_batch("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;").unwrap();
        let started = std::time::Instant::now();
        let run = f.store.process_backup(None, first, None).unwrap().unwrap();
        f._source.execute_batch("ROLLBACK").unwrap();
        assert!(started.elapsed() < Duration::from_secs(u64::from(TIMEOUT_SECONDS) + 5));
        assert_eq!(run.status, "timed_out");
        assert!(run.message.unwrap().contains(&format!("({TIMEOUT_SECONDS}초)")));
        assert!(run.artifact.is_none());
        assert_eq!(fs::read_dir(&f.output).unwrap().count(), 0);
        assert!(!f.store.cancel_backup_plan_run(&f.profile_id, &run.id).unwrap());

        let reopened = Store::open(&f.workspace).unwrap();
        let state = reopened.sqlite_backup_plan(&f.profile_id).unwrap();
        assert_eq!(state.runs[0].status, "timed_out");
        let plan = state.plan.unwrap();
        assert_eq!(plan.timeout_seconds, TIMEOUT_SECONDS);
        assert_eq!(plan.next_at, Some(first + 3600));
        assert_eq!(plan.retry_at, Some(run.finished_at.unwrap() + 60));
        let retry = reopened.process_backup(None, plan.retry_at.unwrap(), None).unwrap().unwrap();
        assert_eq!(
            (retry.status.as_str(), retry.trigger_kind.as_str()),
            ("succeeded", "retry"),
            "{:?}",
            retry.message,
        );
        assert!(retry.artifact.is_some());
        assert_eq!(reopened.sqlite_backup_plan(&f.profile_id).unwrap().plan.unwrap().retry_at, None);
    }

    #[test]
    fn project_backup_plans_only_include_profiles_in_the_requested_project() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let other = f.store.create_project("다른 프로젝트").unwrap();
        let source = f.root.path().join("source.sqlite");
        let profile = f.store
            .create_sqlite_profile(&other.id, "원본", source.to_str().unwrap(), "DEV")
            .unwrap();
        f.store
            .save_sqlite_backup_plan(&profile.id, f.plan_input(first, None))
            .unwrap();

        assert_eq!(f.store.list_automation_backup_plans().unwrap().len(), 2);
        for (project, expected) in [(&f.project_id, &f.profile_id), (&other.id, &profile.id)] {
            let plans = f.store.list_project_backup_plans(project).unwrap();
            assert_eq!(plans.len(), 1);
            assert_eq!(&plans[0].profile_id, expected);
        }
    }

    #[test]
    fn project_backup_plans_hide_archived_and_unknown_projects() {
        let f = Fixture::new();
        f.plan(unix_now().unwrap() + 120, None);
        assert!(f.store.list_project_backup_plans("").unwrap().is_empty());
        assert!(f.store.list_project_backup_plans("unknown").unwrap().is_empty());
        f.store.archive_project(&f.project_id).unwrap();
        assert!(f.store.list_project_backup_plans(&f.project_id).unwrap().is_empty());
        f.store.unarchive_project(&f.project_id).unwrap();
        assert_eq!(f.store.list_project_backup_plans(&f.project_id).unwrap().len(), 1);
    }

    #[test]
    fn a_workspace_copy_requires_review_and_archival_skips_new_runs() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let cloned = f.root.path().join("copy.sqlite");
        fs::copy(&f.workspace, &cloned).unwrap();
        let copy = Store::open(&cloned).unwrap();
        assert!(
            copy.sqlite_backup_plan(&f.profile_id)
                .unwrap()
                .plan
                .unwrap()
                .requires_review
        );
        assert!(copy.process_backup(None, first, None).unwrap().is_none());
        assert!(copy.run_sqlite_backup_plan(&f.profile_id, 1).is_err());
        f.store.archive_project(&f.project_id).unwrap();
        assert!(f
            .store
            .process_backup(None, first, None)
            .unwrap()
            .is_none());
        assert!(f.store.run_sqlite_backup_plan(&f.profile_id, 1).is_err());
    }

    #[test]
    fn multiple_retries_respect_the_configured_delay_and_limit_after_reopen() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        let input = serde_json::from_value(serde_json::json!({
            "revision": null, "directory": f.output, "prefix": "retry", "retention_days": 7,
            "retry_limit": 2, "retry_delay_minutes": 3, "next_at": first
        })).unwrap();
        f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap();
        std::fs::rename(&f.output, f.root.path().join("unavailable")).unwrap();
        let failed = f.store.process_backup(None, first, None).unwrap().unwrap();
        assert_eq!(failed.retry_attempt, None);
        assert_eq!(failed.status, "failed");
        let first_retry = failed.finished_at.unwrap() + 180;
        let waiting = f.current().plan.unwrap();
        assert_eq!((waiting.retry_at, waiting.retry_attempt), (Some(first_retry), Some(1)));
        assert!(f.store.process_backup(None, first_retry - 1, None).unwrap().is_none());
        let retried = f.store.process_backup(None, first_retry, None).unwrap().unwrap();
        assert_eq!((retried.status.as_str(), retried.retry_attempt), ("failed", Some(1)));
        let second_retry = retried.finished_at.unwrap() + 180;
        let reopened = Store::open(&f.workspace).unwrap();
        let config = reopened.sqlite_backup_plan(&f.profile_id).unwrap().plan.unwrap();
        assert_eq!((config.retry_at, config.retry_attempt), (Some(second_retry), Some(2)));
        let last = reopened.process_backup(None, second_retry, None).unwrap().unwrap();
        assert_eq!((last.status.as_str(), last.retry_attempt), ("failed", Some(2)));
        assert!(reopened.process_backup(None, second_retry + 720, None).unwrap().is_none());
        let final_state = f.current();
        assert_eq!(final_state.runs.iter().map(|run| run.retry_attempt).collect::<Vec<_>>(), [Some(2), Some(1), None]);
        assert_eq!(final_state.plan.unwrap().retry_at, None);
    }

    #[test]
    fn migration_from_v26_keeps_pending_retries_and_marks_legacy_retry_history() {
        let f = Fixture::new();
        let due = unix_now().unwrap() + 120;
        f.plan(due, None);
        let db = f.store.connect().unwrap();
        db.execute("UPDATE backup_plans SET next_at=NULL, retry_at=?2 WHERE profile_id=?1",
            params![f.profile_id, due]).unwrap();
        db.execute("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path)
            VALUES ('retry-fixture', ?1, ?2, 'retry', 'failed', ?3, 'fixture')",
            params![f.profile_id, f.store.backup_workspace_path().unwrap(), due - 60]).unwrap();
        db.execute_batch("ALTER TABLE backup_plans RENAME COLUMN retry_limit TO retry_once;
            ALTER TABLE backup_plans DROP COLUMN retry_delay_minutes;
            ALTER TABLE backup_plans DROP COLUMN retry_attempt;
            ALTER TABLE backup_runs DROP COLUMN retry_attempt;
            PRAGMA user_version=26;").unwrap();
        drop(db);
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        let plan = state.plan.unwrap();
        assert_eq!((plan.retry_limit, plan.retry_delay_minutes, plan.retry_at, plan.retry_attempt), (1, 1, Some(due), Some(1)));
        assert_eq!(state.runs[0].retry_attempt, Some(1));
    }

    #[test]
    fn calendar_plan_reopens_and_advances_past_missed_minutes() {
        let f = Fixture::new();
        let input = serde_json::from_value(serde_json::json!({
            "revision": null, "directory": f.output, "prefix": "calendar", "retention_days": 7,
            "retry_once": true, "calendar_enabled": true,
            "calendar": { "expression": "* * * * *", "time_zone": "UTC" }
        })).unwrap();
        let saved = f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap().plan.unwrap();
        let first = saved.next_at.unwrap();
        let reopened = Store::open(&f.workspace).unwrap();
        let run = reopened.process_backup(None, first + 212, None).unwrap().unwrap();
        assert_eq!(run.status, "succeeded");
        assert_eq!(run.trigger_kind, "scheduled");
        assert_eq!(run.scheduled_at, Some(first));
        assert!(reopened.process_backup(None, first + 212, None).unwrap().is_none());
        let current = f.current();
        assert_eq!(current.runs.len(), 2);
        assert_eq!((current.runs[1].status.as_str(), current.runs[1].scheduled_at), ("skipped", Some(first + 60)));
        assert_eq!(current.plan.unwrap().next_at, Some(first + 240));
        let paused = f.store.pause_sqlite_backup_plan(&f.profile_id, saved.revision).unwrap().plan.unwrap();
        assert!(paused.calendar.is_some());
        assert_eq!(paused.next_at, None);
    }

    #[test]
    fn calendar_exclusions_skip_overdue_jobs_and_retries_but_allow_an_explicit_run() {
        let f = Fixture::new();
        let holiday = (unix_now().unwrap().div_euclid(86_400) + 2) * 86_400;
        let date = DateTime::<Utc>::from_timestamp(holiday, 0).unwrap().format("%Y-%m-%d").to_string();
        let input = serde_json::from_value(serde_json::json!({
            "revision": null, "directory": f.output, "prefix": "calendar", "retention_days": 7,
            "retry_once": true, "calendar_enabled": true,
            "calendar": { "expression": "* * * * *", "time_zone": "UTC", "excluded_dates": [date] }
        })).unwrap();
        let saved = f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap().plan.unwrap();
        assert_eq!(saved.next_excluded_at, Some(holiday));
        let pending_retry = holiday + 86_400 + 30;
        let db = f.store.connect().unwrap();
        db.execute("UPDATE backup_plans SET retry_at=?2, retry_attempt=2 WHERE profile_id=?1",
            params![f.profile_id, pending_retry]).unwrap();
        let date_skip = f.store.process_backup(None, holiday + 120, None).unwrap().unwrap();
        assert_eq!((date_skip.status.as_str(), date_skip.scheduled_at), ("skipped", Some(holiday)));
        assert!(date_skip.message.unwrap().contains(&date));
        let overdue = f.store.process_backup(None, holiday + 120, None).unwrap().unwrap();
        assert_eq!((overdue.status.as_str(), overdue.scheduled_at), ("skipped", saved.next_at));
        assert_eq!(f.current().plan.unwrap().retry_at, Some(pending_retry));

        db.execute("UPDATE backup_plans SET retry_at=?2 WHERE profile_id=?1",
            params![f.profile_id, holiday - 30]).unwrap();
        let retry = f.store.process_backup(None, holiday + 120, None).unwrap().unwrap();
        assert_eq!((retry.status.as_str(), retry.trigger_kind.as_str(), retry.retry_attempt), ("skipped", "retry", Some(2)));
        assert!(f.store.process_backup(None, holiday + 120, None).unwrap().is_none());
        let state = f.current();
        assert_eq!(state.runs.len(), 3);
        assert!(state.runs.iter().all(|run| run.artifact.is_none() && run.path.is_empty()));
        assert_eq!(fs::read_dir(&f.output).unwrap().count(), 0);
        let plan = state.plan.unwrap();
        assert_eq!(plan.retry_at, None);
        assert_eq!(plan.next_at, Some(holiday + 86_400));
        let manual = ManualBackup { profile_id: &f.profile_id, revision: saved.revision, source_revision: None, api: None, batch: None };
        let run = f.store.process_backup(Some(manual), holiday + 120, None)
            .unwrap().unwrap();
        assert_eq!(run.trigger_kind, "manual");
        assert_eq!(run.status, "succeeded");
        assert_eq!(run.scheduled_at, None);
        assert_eq!(f.current().plan.unwrap().next_at, Some(holiday + 86_400));

        let edit = serde_json::from_value(serde_json::json!({
            "revision": saved.revision, "directory": f.output, "prefix": "new-prefix", "retention_days": 7,
            "retry_once": true, "calendar_enabled": true,
            "calendar": { "expression": "* * * * *", "time_zone": "UTC", "excluded_dates": [date] }
        })).unwrap();
        let edited = f.store.save_sqlite_backup_plan(&f.profile_id, edit).unwrap().plan.unwrap();
        assert_eq!(edited.next_excluded_at, None);
    }

    #[test]
    fn a_retry_that_would_land_on_an_excluded_date_is_recorded_without_becoming_due() {
        let f = Fixture::new();
        let holiday = (unix_now().unwrap().div_euclid(86_400) + 2) * 86_400;
        let date = DateTime::<Utc>::from_timestamp(holiday, 0).unwrap().format("%Y-%m-%d").to_string();
        let input = serde_json::from_value(serde_json::json!({
            "revision": null, "directory": f.output, "prefix": "calendar", "retention_days": 7,
            "retry_once": true, "calendar_enabled": true,
            "calendar": { "expression": "* * * * *", "time_zone": "UTC", "excluded_dates": [date] }
        })).unwrap();
        f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap();
        fs::rename(&f.output, f.root.path().join("offline-output")).unwrap();
        let failed = f.store.process_backup(None, holiday - 30, None).unwrap().unwrap();
        assert_eq!(failed.status, "failed");
        let state = f.current();
        let retry = state.runs.iter().find(|run| run.trigger_kind == "retry").unwrap();
        assert_eq!((retry.status.as_str(), retry.retry_attempt, retry.scheduled_at), ("skipped", Some(1), Some(holiday + 30)));
        assert_eq!(state.plan.unwrap().retry_at, None);
    }

    #[test]
    fn v25_interval_plans_preserve_their_cadence() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        f.store.connect().unwrap().execute_batch("ALTER TABLE backup_plans DROP COLUMN calendar; PRAGMA user_version=25;").unwrap();
        let upgraded = Store::open(&f.workspace).unwrap();
        let plan = upgraded.sqlite_backup_plan(&f.profile_id).unwrap().plan.unwrap();
        assert!(plan.calendar.is_none());
        assert_eq!((plan.interval_minutes, plan.next_at), (Some(60), Some(first)));
    }

    #[test]
    fn v24_postgres_plans_preserve_their_direct_route() {
        let f = Fixture::new();
        let profile = f.store.create_postgres_profile(&f.project_id, crate::PostgresProfileInput {
            name: "기존 PostgreSQL".into(), host: "localhost".into(), port: 5432,
            database: "postgres".into(), username: "test".into(), environment: "DEV".into(), ca_path: None,
        }).unwrap();
        let planned = unix_now().unwrap() + 180;
        {
            let db = f.store.connect().unwrap();
            db.execute(
                "INSERT INTO backup_plans (profile_id, postgres_profile_id, postgres_revision, revision, workspace_path,
                 directory, prefix, retention_days, retry_limit, next_at) VALUES (?1, ?1, ?2, 1, ?3, ?4, 'original', 7, 1, ?5)",
                params![profile.id, profile.revision, f.store.backup_workspace_path().unwrap(), f.output.to_string_lossy(), planned],
            ).unwrap();
            db.execute_batch("ALTER TABLE backup_plans DROP COLUMN postgres_tunnel; PRAGMA user_version=24;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let plan = migrated.postgres_backup_plan(&profile.id).unwrap().plan.unwrap();
        assert_eq!(plan.next_at, Some(planned));
        assert_eq!(plan.postgres_revision, Some(profile.revision));
        assert!(!plan.requires_review);
        assert!(plan.tunnel.is_none());
    }

    #[test]
    fn v23_migration_preserves_plan_run_rowid_and_file_evidence() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let run = f.store.process_backup(None, first, None).unwrap().unwrap();
        let rowid: i64;
        {
            let db = f.store.connect().unwrap();
            rowid = db.query_row("SELECT rowid FROM backup_runs WHERE id=?1", [&run.id], |row| row.get(0)).unwrap();
            db.execute_batch("CREATE TEMP TABLE saved_plans AS SELECT profile_id, revision, workspace_path, directory, prefix,
                interval_minutes, retention_days, retry_limit AS retry_once, next_at, retry_at FROM backup_plans;
                CREATE TEMP TABLE saved_runs AS SELECT rowid AS original_rowid, id, profile_id, workspace_path, trigger_kind,
                    status, started_at, finished_at, expires_at, path, size_bytes, message FROM backup_runs;
                CREATE TEMP TABLE saved_artifacts AS SELECT * FROM backup_artifacts;
                DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans;
                CREATE TABLE backup_plans (profile_id TEXT PRIMARY KEY NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
                    revision INTEGER NOT NULL, workspace_path TEXT NOT NULL, directory TEXT NOT NULL, prefix TEXT NOT NULL,
                    interval_minutes INTEGER, retention_days INTEGER NOT NULL, retry_once INTEGER NOT NULL, next_at INTEGER, retry_at INTEGER);
                INSERT INTO backup_plans SELECT * FROM saved_plans;").unwrap();
            let (_, run_schema) = SCHEMA.split_once("CREATE TABLE IF NOT EXISTS backup_runs").unwrap();
            db.execute_batch(&format!("CREATE TABLE IF NOT EXISTS backup_runs{run_schema}")).unwrap();
            db.execute_batch(backup_artifact::SCHEMA).unwrap();
            db.execute_batch("INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, status, started_at,
                finished_at, expires_at, path, size_bytes, message) SELECT * FROM saved_runs;
                INSERT INTO backup_artifacts SELECT * FROM saved_artifacts;
                PRAGMA user_version=23;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        assert_eq!(state.plan.unwrap().next_at, Some(first + 3600));
        assert_eq!(state.runs[0].id, run.id);
        assert_eq!(state.runs[0].artifact.as_ref().unwrap().sha256, run.artifact.unwrap().sha256);
        let db = migrated.connect().unwrap();
        assert_eq!(db.query_row("SELECT rowid FROM backup_runs WHERE id=?1", [&run.id], |row| row.get::<_, i64>(0)).unwrap(), rowid);
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert!(migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).is_ok());
    }

    #[test]
    fn pre_v23_backup_history_is_preserved_without_inventing_creation_evidence() {
        let f = Fixture::new();
        f.plan(unix_now().unwrap() + 120, None);
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let db = f.store.connect().unwrap();
        db.execute_batch("DROP TABLE backup_artifacts; PRAGMA user_version=22;")
            .unwrap();
        drop(db);
        let reopened = Store::open(&f.workspace).unwrap();
        let history = reopened.sqlite_backup_plan(&f.profile_id).unwrap();
        assert_eq!(history.runs[0].path, run.path);
        assert!(history.runs[0].artifact.is_none());
        assert!(reopened
            .preview_sqlite_backup_removal(&f.profile_id, &run.id)
            .is_err());
        assert!(Path::new(&run.path).is_file());
    }

    #[test]
    fn v28_migration_preserves_cancelled_runs_retry_history_and_file_evidence() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, Some(60));
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let postgres = f.store.create_postgres_profile(&f.project_id, crate::PostgresProfileInput {
            name: "기존 PostgreSQL 계획".into(), host: "localhost".into(), port: 5432,
            database: "postgres".into(), username: "test".into(), environment: "DEV".into(), ca_path: None,
        }).unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute(
                "INSERT INTO backup_plans (profile_id, postgres_profile_id, postgres_revision, revision, workspace_path,
                 directory, prefix, retention_days, retry_limit, next_at)
                 VALUES (?1, ?1, ?2, 1, ?3, ?4, 'original', 7, 1, ?5)",
                params![postgres.id, postgres.revision, f.store.backup_workspace_path().unwrap(), f.output.to_string_lossy(), first],
            ).unwrap();
            db.execute_batch("UPDATE backup_runs SET rowid=17, trigger_kind='retry', retry_attempt=3;
                INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, finished_at, path)
                SELECT 'cancelled-run', profile_id, workspace_path, 'manual', 'cancelled', started_at-2, started_at-1, 'cancelled.sqlite'
                    FROM backup_runs;
                UPDATE backup_plans SET retry_at=next_at+60, retry_attempt=4 WHERE sqlite_profile_id IS NOT NULL;
                CREATE TEMP TABLE saved_runs AS SELECT rowid AS original_rowid, id, profile_id, workspace_path, trigger_kind,
                    retry_attempt, status, started_at, finished_at, expires_at, path, size_bytes, message FROM backup_runs;
                CREATE TEMP TABLE saved_artifacts AS SELECT * FROM backup_artifacts;
                DROP TABLE backup_artifacts; DROP TABLE backup_runs;
                ALTER TABLE backup_plans DROP COLUMN timeout_seconds;").unwrap();
            db.execute_batch(&SCHEMA.replace(", 'timed_out', 'skipped'", "")).unwrap();
            db.execute_batch(backup_artifact::SCHEMA).unwrap();
            db.execute_batch("INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, retry_attempt,
                status, started_at, finished_at, expires_at, path, size_bytes, message) SELECT * FROM saved_runs;
                INSERT INTO backup_artifacts SELECT * FROM saved_artifacts;
                PRAGMA user_version=28;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        let plan = state.plan.unwrap();
        assert_eq!(plan.timeout_seconds, 0);
        assert_eq!((plan.next_at, plan.retry_at, plan.retry_attempt), (Some(first), Some(first + 60), Some(4)));
        let old_run = &state.runs[0];
        assert_eq!((old_run.id.as_str(), old_run.retry_attempt), (run.id.as_str(), Some(3)));
        assert_eq!(old_run.artifact.as_ref().unwrap().sha256, run.artifact.unwrap().sha256);
        assert_eq!((state.runs[1].id.as_str(), state.runs[1].status.as_str()), ("cancelled-run", "cancelled"));
        let postgres_plan = migrated.postgres_backup_plan(&postgres.id).unwrap().plan.unwrap();
        assert_eq!(postgres_plan.timeout_seconds, DEFAULT_POSTGRES_TIMEOUT_SECONDS);
        assert_eq!(postgres_plan.next_at, Some(first));
        let db = migrated.connect().unwrap();
        assert_eq!(db.query_row("SELECT rowid FROM backup_runs WHERE id=?1", [&run.id], |row| row.get::<_, i64>(0)).unwrap(), 17);
        assert_eq!(db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
        assert!(migrated.verify_sqlite_backup_file(&f.profile_id, &run.id).is_ok());
    }

    #[test]
    fn v29_migration_defaults_to_one_worker_and_recovers_legacy_runs() {
        let f = Fixture::new();
        let first = unix_now().unwrap() + 120;
        f.plan(first, None);
        let completed = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let scope = f.store.backup_workspace_path().unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute("INSERT INTO backup_runs (id, profile_id, workspace_path, trigger_kind, status, started_at, path)
                VALUES ('previous-worker', ?1, ?2, 'manual', 'running', ?3, 'orphan.sqlite')",
                params![f.profile_id, scope, first - 10]).unwrap();
            db.execute_batch("DROP INDEX backup_running_slot; DROP INDEX backup_running_profile;
                ALTER TABLE backup_runs DROP COLUMN worker_slot;
                DROP TABLE backup_execution_policy; PRAGMA user_version=29;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        assert!(migrated.process_backup(None, first - 1, None).unwrap().is_none());
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        assert_eq!(state.execution_policy.max_concurrent, 1);
        assert!(state.runs.iter().any(|run| run.id == "previous-worker" && run.status == "interrupted"));
        assert_eq!(state.plan.unwrap().next_at, Some(first));
        assert!(migrated.verify_sqlite_backup_file(&f.profile_id, &completed.id).is_ok());
    }

    #[test]
    fn v30_migration_adds_exclusions_and_preserves_a_running_worker_slot() {
        let f = Fixture::new();
        let holiday = (unix_now().unwrap().div_euclid(86_400) + 2) * 86_400;
        let date = DateTime::<Utc>::from_timestamp(holiday, 0).unwrap().format("%Y-%m-%d").to_string();
        let input = serde_json::from_value(serde_json::json!({
            "revision": null, "directory": f.output, "prefix": "calendar", "retention_days": 7,
            "calendar_enabled": true,
            "calendar": { "expression": "* * * * *", "time_zone": "UTC", "excluded_dates": [date] }
        })).unwrap();
        let plan = f.store.save_sqlite_backup_plan(&f.profile_id, input).unwrap().plan.unwrap();
        let scope = f.store.backup_workspace_path().unwrap();
        let slot = backup_lock(&worker_lock_path(Path::new(&scope), 2), false).unwrap().unwrap();
        {
            let db = f.store.connect().unwrap();
            db.execute_batch("DROP TABLE backup_artifacts; DROP TABLE backup_runs;
                ALTER TABLE backup_plans DROP COLUMN next_excluded_at;").unwrap();
            db.execute_batch(&SCHEMA.replace(", 'skipped'", "")).unwrap();
            db.execute_batch(backup_artifact::SCHEMA).unwrap();
            db.execute("INSERT INTO backup_runs (rowid, id, profile_id, workspace_path, trigger_kind, status, worker_slot, started_at, path)
                VALUES (7, 'v30-worker', ?1, ?2, 'manual', 'running', 2, ?3, 'in-flight.sqlite')",
                params![f.profile_id, scope, unix_now().unwrap()]).unwrap();
            db.execute_batch("ALTER TABLE backup_runs DROP COLUMN scheduled_at; PRAGMA user_version=30;").unwrap();
        }
        let migrated = Store::open(&f.workspace).unwrap();
        let state = migrated.sqlite_backup_plan(&f.profile_id).unwrap();
        let new_plan = state.plan.unwrap();
        assert_eq!((new_plan.next_at, new_plan.next_excluded_at), (plan.next_at, Some(holiday)));
        let before_due = plan.next_at.unwrap() - 1;
        assert!(migrated.process_backup(None, before_due, None).unwrap().is_none());
        let db = migrated.connect().unwrap();
        let run = db.query_row("SELECT rowid, status, worker_slot FROM backup_runs WHERE id='v30-worker'", [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, u8>(2)?))).unwrap();
        assert_eq!(run, (7, "running".into(), 2));
        drop(slot);
        assert!(migrated.process_backup(None, before_due, None).unwrap().is_none());
        assert_eq!(migrated.sqlite_backup_plan(&f.profile_id).unwrap().runs[0].status, "interrupted");
    }

    #[cfg(windows)]
    #[test]
    fn expired_file_pages_reach_back_beyond_recent_runs_without_duplicates() {
        let f = Fixture::new();
        f.plan(unix_now().unwrap() + 120, None);
        let original = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let mut db = f.store.connect().unwrap();
        let tx = db.transaction().unwrap();
        tx.execute(
            "UPDATE backup_runs SET expires_at=0 WHERE id=?1",
            [&original.id],
        )
        .unwrap();
        for i in 0..41 {
            let id = format!("backup-{i}");
            tx.execute(
                "INSERT INTO backup_runs(id, profile_id, workspace_path, trigger_kind, status, started_at, expires_at, path)
                 SELECT ?2, profile_id, workspace_path, 'manual', 'succeeded', started_at, 0, path FROM backup_runs WHERE id=?1",
                params![original.id, id],
            ).unwrap();
            tx.execute(
                "INSERT INTO backup_artifacts(run_id, sha256, file_id, engine_version)
                 SELECT ?2, sha256, file_id, engine_version FROM backup_artifacts WHERE run_id=?1",
                params![original.id, id],
            )
            .unwrap();
        }
        tx.commit().unwrap();
        assert!(!f.current().runs.iter().any(|run| run.id == original.id));
        let first = f.store.expired_sqlite_backups(&f.profile_id, None).unwrap();
        assert_eq!(first.runs.len(), 40);
        let last = f
            .store
            .expired_sqlite_backups(&f.profile_id, first.next_before)
            .unwrap();
        assert_eq!(last.runs.len(), 2);
        assert!(last.next_before.is_none());
        assert_eq!(last.runs[1].id, original.id);
        assert!(!last
            .runs
            .iter()
            .any(|old| first.runs.iter().any(|new| new.id == old.id)));
    }

    #[cfg(windows)]
    #[test]
    fn retention_rechecks_identity_hash_links_and_confirmation_before_unlinking() {
        let f = Fixture::new();
        f.plan(unix_now().unwrap() + 120, None);
        let run = f.store.run_sqlite_backup_plan(&f.profile_id, 1).unwrap();
        let path = Path::new(&run.path);
        let original_bytes = fs::read(path).unwrap();
        assert!(f
            .store
            .verify_sqlite_backup_file(&f.profile_id, &run.id)
            .is_ok());
        let expired = || {
            f.store
                .preview_sqlite_backup_removal(&f.profile_id, &run.id)
        };
        assert!(expired().err().unwrap().contains("보존 기간"));
        f.store
            .connect()
            .unwrap()
            .execute("UPDATE backup_runs SET expires_at=0 WHERE id=?1", [&run.id])
            .unwrap();

        let preview = serde_json::to_value(expired().unwrap()).unwrap();
        let token = preview["token"].as_str().unwrap();
        assert!(f.store.remove_sqlite_backup_file(token, false).is_err());
        let mut changed = original_bytes.clone();
        *changed.last_mut().unwrap() ^= 1;
        fs::write(path, &changed).unwrap();
        assert!(f
            .store
            .remove_sqlite_backup_file(token, true)
            .err()
            .unwrap()
            .contains("변경"));
        assert_eq!(fs::read(path).unwrap(), changed);
        fs::write(path, &original_bytes).unwrap();
        assert!(f.store.remove_sqlite_backup_file(token, true).is_err());

        let preview = serde_json::to_value(expired().unwrap()).unwrap();
        let original = f.output.join("original.sqlite");
        fs::rename(path, &original).unwrap();
        fs::write(path, &original_bytes).unwrap();
        assert!(f
            .store
            .remove_sqlite_backup_file(preview["token"].as_str().unwrap(), true)
            .err()
            .unwrap()
            .contains("교체"));
        assert_eq!(fs::read(path).unwrap(), original_bytes);
        fs::remove_file(path).unwrap();
        fs::rename(&original, path).unwrap();

        let alias = f.output.join("alias.sqlite");
        fs::hard_link(path, &alias).unwrap();
        let preview = serde_json::to_value(expired().unwrap()).unwrap();
        assert!(f
            .store
            .remove_sqlite_backup_file(preview["token"].as_str().unwrap(), true)
            .err()
            .unwrap()
            .contains("하드 링크"));
        fs::remove_file(alias).unwrap();
        let preview = serde_json::to_value(expired().unwrap()).unwrap();
        f.store
            .remove_sqlite_backup_file(preview["token"].as_str().unwrap(), true)
            .unwrap();
        assert!(!path.exists());
        assert!(f.current().runs[0]
            .artifact
            .as_ref()
            .unwrap()
            .removed_at
            .is_some());
    }
}

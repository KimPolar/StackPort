use super::{
    backup_lock, has_running_backups, history::PROFILE_JOINS, lock_backup_slots, read_plan,
    recover_backup_runs, run_from_row, unix_now, BackupRun, PlanEngine, RUN_COLUMNS, RUN_TABLES,
};
use crate::{db_error, Result, SshTunnelManager, Store};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
pub struct AutomationBackupPlan {
    profile_id: String,
    revision: i64,
    project_id: String,
    project_name: String,
    profile_name: String,
    engine: &'static str,
    environment: String,
    next_at: Option<i64>,
    requires_review: bool,
    requires_desktop_tunnel: bool,
}

impl Store {
    pub fn list_automation_backup_plans(&self) -> Result<Vec<AutomationBackupPlan>> {
        let workspace = self.backup_workspace_path()?;
        let db = self.connect()?;
        let mut query = db.prepare(&format!(
            "SELECT p.profile_id, p.revision, project.id, project.name,
                coalesce(s.name, pg.name, my.name, rd.name, mo.name, ss.name, ora.name) AS profile_name,
                CASE WHEN p.oracle_profile_id IS NOT NULL THEN 'oracle' WHEN p.sql_server_profile_id IS NOT NULL THEN 'sql_server'
                    WHEN p.mongo_profile_id IS NOT NULL THEN 'mongodb' WHEN p.redis_profile_id IS NOT NULL THEN 'redis'
                    WHEN p.mysql_profile_id IS NOT NULL THEN 'mysql' WHEN p.postgres_profile_id IS NOT NULL THEN 'postgres' ELSE 'sqlite' END,
                coalesce(s.environment, pg.environment, rd.environment, json_extract(my.settings_json, '$.environment'),
                    json_extract(mo.settings_json, '$.environment'), json_extract(ss.settings_json, '$.environment'), json_extract(ora.settings_json, '$.environment')),
                p.next_at,
                p.workspace_path<>?1 OR p.server_review_required<>0
                    OR coalesce(p.postgres_revision, p.mysql_revision, p.redis_revision, p.mongo_revision, p.sql_server_revision, p.oracle_revision)
                        IS NOT coalesce(pg.revision, my.revision, rd.revision, mo.revision, ss.revision, ora.revision),
                p.postgres_tunnel IS NOT NULL
             FROM backup_plans p {PROFILE_JOINS}
             WHERE archive.project_id IS NULL ORDER BY project.name COLLATE NOCASE, profile_name COLLATE NOCASE, p.profile_id"
        )).map_err(db_error)?;
        let rows = query
            .query_map([workspace], |row| {
                let engine = match row.get_ref(5)?.as_str()? {
                    "oracle" => PlanEngine::Oracle,
                    "sql_server" => PlanEngine::SqlServer,
                    "mongodb" => PlanEngine::Mongo,
                    "redis" => PlanEngine::Redis,
                    "mysql" => PlanEngine::Mysql,
                    "postgres" => PlanEngine::Postgres,
                    _ => PlanEngine::Sqlite,
                };
                Ok(AutomationBackupPlan {
                    profile_id: row.get(0)?,
                    revision: row.get(1)?,
                    project_id: row.get(2)?,
                    project_name: row.get(3)?,
                    profile_name: row.get(4)?,
                    engine: engine.label(),
                    environment: row.get(6)?,
                    next_at: row.get(7)?,
                    requires_review: row.get(8)?,
                    requires_desktop_tunnel: row.get(9)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn automation_backup_status(&self, run_id: &str) -> Result<BackupRun> {
        let workspace = self.backup_workspace_path()?;
        self.connect()?
            .query_row(
                &format!("SELECT {RUN_COLUMNS} {RUN_TABLES} WHERE r.id=?1 AND r.workspace_path=?2"),
                params![run_id, workspace],
                run_from_row,
            )
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| "이 작업 공간에 해당 백업 실행 기록이 없습니다.".into())
    }

    pub fn recover_automation_backup_runs(&self) -> Result<()> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        if !has_running_backups(&db, &workspace)? {
            return Ok(());
        }
        let Some(_compatibility_lock) =
            backup_lock(&Path::new(&workspace).with_extension("backup.lock"), true)?
        else {
            return Ok(());
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let slots = lock_backup_slots(&workspace)?;
        recover_backup_runs(&tx, &workspace, unix_now()?, &slots)?;
        tx.commit().map_err(db_error)
    }

    pub fn run_automation_backup_plan(
        &self,
        profile_id: &str,
        revision: i64,
        confirmation: &str,
    ) -> Result<BackupRun> {
        let plan = read_plan(&self.connect()?, profile_id)?.ok_or("백업 계획을 저장하세요.")?;
        if plan.revision != revision {
            return Err(
                "백업 계획의 설정이 변경되었습니다. 계획을 검토하고 다시 시도하세요.".into(),
            );
        }
        if plan.tunnel.is_some() {
            return Err(
                "이 PostgreSQL 계획은 데스크톱에서 열린 SSH 터널이 필요합니다. 앱에서 실행하세요."
                    .into(),
            );
        }
        if let Some(source_revision) = plan.source_revision() {
            return match plan.engine() {
                PlanEngine::Postgres => self.run_postgres_backup_plan(
                    &self.postgres_profile(profile_id)?,
                    revision,
                    confirmation,
                    &SshTunnelManager::new(self.clone()),
                ),
                PlanEngine::Mysql => {
                    self.run_mysql_backup_plan(profile_id, source_revision, revision, confirmation)
                }
                PlanEngine::Redis => {
                    self.run_redis_backup_plan(profile_id, source_revision, revision, confirmation)
                }
                PlanEngine::Mongo => {
                    self.run_mongo_backup_plan(profile_id, source_revision, revision, confirmation)
                }
                PlanEngine::SqlServer => self.run_sql_server_backup_plan(
                    profile_id,
                    source_revision,
                    revision,
                    confirmation,
                ),
                PlanEngine::Oracle => {
                    self.run_oracle_backup_plan(profile_id, source_revision, revision, confirmation)
                }
                PlanEngine::Sqlite => unreachable!("SQLite backup plans have no source revision"),
            };
        }
        if self.profile(profile_id)?.environment == "PROD" && confirmation != "PROD" {
            return Err("운영 환경 백업을 실행하려면 PROD를 입력하세요.".into());
        }
        self.run_sqlite_backup_plan(profile_id, revision)
    }
}

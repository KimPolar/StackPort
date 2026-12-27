use super::{
    automation_auth::run_audit, backup_lock, confirm_mysql, confirm_postgres, confirm_redis,
    has_running_backups, history::PROFILE_JOINS, lock_backup_slots, read_plan, recover_backup_runs,
    request_backup_cancellation, run_from_row, unix_now, ApiAdmission, BackupGrant, BackupRun,
    BackupScope, ManualBackup, PlanEngine, RUN_COLUMNS, RUN_TABLES,
};
use crate::{db_error, mongo, oracle, sql_server, Result, SshTunnelManager, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
pub struct AutomationBackupPlan {
    pub(super) profile_id: String,
    pub(super) revision: i64,
    project_id: String,
    pub(super) project_name: String,
    pub(super) profile_name: String,
    pub(super) engine: &'static str,
    pub(super) environment: String,
    next_at: Option<i64>,
    pub(super) requires_review: bool,
    pub(super) requires_desktop_tunnel: bool,
}

#[derive(Serialize)]
pub struct BackupApiRun {
    id: String,
    profile_id: String,
    engine: &'static str,
    status: String,
    started_at: i64,
    finished_at: Option<i64>,
    can_cancel: bool,
    cancel_requested: bool,
}

impl From<BackupRun> for BackupApiRun {
    fn from(run: BackupRun) -> Self {
        Self {
            id: run.id,
            profile_id: run.profile_id,
            engine: run.engine,
            status: run.status,
            started_at: run.started_at,
            finished_at: run.finished_at,
            can_cancel: run.can_cancel,
            cancel_requested: run.cancel_requested,
        }
    }
}

impl Store {
    pub fn list_automation_backup_plans(&self) -> Result<Vec<AutomationBackupPlan>> {
        let workspace = self.backup_workspace_path()?;
        list_plans(&self.connect()?, &workspace, None)
    }

    pub fn list_project_backup_plans(&self, project: &str) -> Result<Vec<AutomationBackupPlan>> {
        let workspace = self.backup_workspace_path()?;
        list_plans(&self.connect()?, &workspace, Some(project))
    }

    pub fn list_approved_backup_plans(
        &self,
        grant: &BackupGrant,
    ) -> Result<Vec<AutomationBackupPlan>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        grant.require(&tx, &workspace, BackupScope::Read)?;
        list_plans(&tx, &workspace, Some(&grant.project_id))
    }

    pub fn approved_backup_status(
        &self,
        grant: &BackupGrant,
        id: &str,
    ) -> Result<Option<BackupApiRun>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        grant.require(&tx, &workspace, BackupScope::Read)?;
        let run = tx
            .query_row(
                &format!(
                    "SELECT {RUN_COLUMNS} {RUN_TABLES} {PROFILE_JOINS}
                WHERE r.id=?1 AND r.workspace_path=?2 AND project.id=?3"
                ),
                params![id, workspace, grant.project_id],
                run_from_row,
            )
            .optional()
            .map_err(db_error)?;
        Ok(run.map(BackupApiRun::from))
    }

    pub fn cancel_approved_backup(
        &self,
        grant: &BackupGrant,
        run_id: &str,
    ) -> Result<Option<bool>> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        grant.require(&tx, &workspace, BackupScope::Cancel)?;
        let profile_id = tx
            .query_row(
                &format!(
                    "SELECT r.profile_id {RUN_TABLES} {PROFILE_JOINS}
                WHERE r.id=?1 AND r.workspace_path=?2 AND project.id=?3"
                ),
                params![run_id, workspace, grant.project_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(db_error)?;
        let Some(profile_id) = profile_id else {
            return Ok(None);
        };
        let requested = request_backup_cancellation(&tx, &workspace, &profile_id, run_id)?;
        if requested {
            run_audit(
                &tx,
                "backup.api.run.cancel",
                grant,
                &profile_id,
                run_id,
                "succeeded",
            )?;
        }
        tx.commit().map_err(db_error)?;
        Ok(Some(requested))
    }
}

pub(super) fn api_plan_in_project(
    db: &Connection,
    project_id: &str,
    profile_id: &str,
) -> Result<bool> {
    db.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM backup_plans p {PROFILE_JOINS}
            WHERE p.profile_id=?1 AND project.id=?2 AND archive.project_id IS NULL)"
        ),
        params![profile_id, project_id],
        |row| row.get(0),
    )
    .map_err(db_error)
}

pub(super) fn list_plans(
    db: &Connection,
    workspace: &str,
    project: Option<&str>,
) -> Result<Vec<AutomationBackupPlan>> {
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
             WHERE archive.project_id IS NULL AND (?2 IS NULL OR project.id=?2)
             ORDER BY project.name COLLATE NOCASE, profile_name COLLATE NOCASE, p.profile_id"
        )).map_err(db_error)?;
    let rows = query
        .query_map(params![workspace, project], |row| {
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

impl Store {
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
        super::require_backup_capacity(self.run_automation_backup(
            profile_id,
            revision,
            confirmation,
            None,
            None,
            None,
        )?)
    }

    pub fn run_approved_automation_backup_plan(
        &self,
        grant: &BackupGrant,
        profile_id: &str,
        revision: i64,
        confirmation: &str,
        accepted: &dyn Fn(&str),
    ) -> Result<BackupRun> {
        super::require_backup_capacity(self.run_automation_backup(
            profile_id,
            revision,
            confirmation,
            Some(ApiAdmission {
                grant,
                confirmation,
                accepted,
            }),
            None,
            None,
        )?)
    }

    pub(super) fn run_automation_backup(
        &self,
        profile_id: &str,
        revision: i64,
        confirmation: &str,
        api: Option<ApiAdmission<'_>>,
        batch: Option<super::batch::BatchStep<'_>>,
        tunnels: Option<&SshTunnelManager>,
    ) -> Result<Option<BackupRun>> {
        let db = self.connect()?;
        if let Some(api) = api {
            api.grant
                .require(&db, &self.backup_workspace_path()?, BackupScope::Start)?;
            if !api_plan_in_project(&db, &api.grant.project_id, profile_id)? {
                return Err("승인된 프로젝트에 해당 백업 계획이 없습니다.".into());
            }
        }
        let plan = read_plan(&db, profile_id)?.ok_or("백업 계획을 저장하세요.")?;
        drop(db);
        if plan.revision != revision {
            return Err(
                "백업 계획의 설정이 변경되었습니다. 계획을 검토하고 다시 시도하세요.".into(),
            );
        }
        if plan.tunnel.is_some() && tunnels.is_none() {
            return Err(
                "이 PostgreSQL 계획은 데스크톱에서 열린 SSH 터널이 필요합니다. 앱에서 실행하세요."
                    .into(),
            );
        }
        let engine = plan.engine();
        let source_revision = plan.source_revision();
        match (engine, source_revision) {
            (PlanEngine::Sqlite, None) => {
                if self.profile(profile_id)?.environment == "PROD" && confirmation != "PROD" {
                    return Err("운영 환경 백업을 실행하려면 PROD를 입력하세요.".into());
                }
            }
            (PlanEngine::Postgres, Some(saved)) => {
                let profile = self.postgres_profile(profile_id)?;
                if saved != profile.revision {
                    return Err(
                        "PostgreSQL 연결 설정이 변경되었습니다. 백업 계획을 다시 검토하세요."
                            .into(),
                    );
                }
                confirm_postgres(&profile, confirmation)?;
            }
            (PlanEngine::Mysql, Some(saved)) => {
                confirm_mysql(&self.mysql_profile(profile_id, saved)?, confirmation)?
            }
            (PlanEngine::Redis, Some(saved)) => {
                confirm_redis(&self.redis_profile(profile_id, saved)?, confirmation)?
            }
            (PlanEngine::Mongo, Some(saved)) => {
                mongo::confirm_production(&self.mongo_profile(profile_id, saved)?, confirmation)?
            }
            (PlanEngine::SqlServer, Some(saved)) => sql_server::confirm_plan(
                &self.sql_server_profile(profile_id, saved)?,
                confirmation,
            )?,
            (PlanEngine::Oracle, Some(saved)) => {
                oracle::confirm_backup_plan(&self.oracle_profile(profile_id, saved)?, confirmation)?
            }
            _ => return Err("백업 계획의 연결 버전을 확인할 수 없습니다.".into()),
        }
        self.process_backup(
            Some(ManualBackup {
                profile_id,
                revision,
                source_revision: source_revision.map(|saved| (engine, saved)),
                api,
                batch,
            }),
            super::unix_now()?,
            tunnels,
        )
    }
}

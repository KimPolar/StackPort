use crate::{
    backup_schedule::{backup_lock, unix_now, BackupCalendar, CalendarSchedule, LATEST_START},
    db_error, insert_audit,
    local_file::NewFile,
    schema_document::{MAX_BYTES, TOO_LARGE},
    AuditRecord, BackupTunnelRoute, ModelDictionaryFormat, Result, SchemaDictionary,
    SshTunnelManager, Store,
};
use cronexpr::jiff::Timestamp;
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    io::Write,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS dictionary_plans (
        id TEXT PRIMARY KEY NOT NULL,
        profile_id TEXT NOT NULL,
        sqlite_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
        postgres_profile_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
        mysql_profile_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
        native_profile_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision>0),
        workspace_path TEXT NOT NULL,
        source_path TEXT NOT NULL,
        source_revision INTEGER,
        scope TEXT NOT NULL CHECK(json_type(scope)='object'),
        environment TEXT NOT NULL,
        settings TEXT NOT NULL CHECK(json_type(settings)='object'),
        next_at INTEGER,
        CHECK ((sqlite_profile_id IS NOT NULL AND profile_id=sqlite_profile_id AND postgres_profile_id IS NULL AND mysql_profile_id IS NULL AND native_profile_id IS NULL
                AND source_revision IS NULL AND json_extract(scope,'$.engine') IS 'sqlite')
            OR (postgres_profile_id IS NOT NULL AND profile_id=postgres_profile_id AND sqlite_profile_id IS NULL AND mysql_profile_id IS NULL AND native_profile_id IS NULL
                AND source_revision IS NOT NULL AND source_revision>0 AND json_extract(scope,'$.engine') IS 'postgres')
            OR (mysql_profile_id IS NOT NULL AND profile_id=mysql_profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND native_profile_id IS NULL
                AND source_revision IS NOT NULL AND source_revision>0 AND json_extract(scope,'$.engine') IS 'mysql')
            OR (native_profile_id IS NOT NULL AND profile_id=native_profile_id AND sqlite_profile_id IS NULL AND postgres_profile_id IS NULL AND mysql_profile_id IS NULL
                AND source_revision IS NOT NULL AND source_revision>0
                AND coalesce(json_extract(scope,'$.engine') IN ('sql_server','oracle','snowflake'),0)))
    );
    CREATE INDEX IF NOT EXISTS dictionary_plans_next ON dictionary_plans(workspace_path, next_at) WHERE next_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS dictionary_plans_profile ON dictionary_plans(profile_id);
    CREATE TABLE IF NOT EXISTS dictionary_runs (
        id TEXT PRIMARY KEY NOT NULL,
        plan_id TEXT NOT NULL REFERENCES dictionary_plans(id) ON DELETE CASCADE,
        workspace_path TEXT NOT NULL,
        scheduled_at INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','cancelled','interrupted','skipped')),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK(cancel_requested IN (0,1)),
        path TEXT NOT NULL,
        objects INTEGER,
        size_bytes INTEGER,
        message TEXT
    );
    CREATE INDEX IF NOT EXISTS dictionary_runs_plan ON dictionary_runs(plan_id, started_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS dictionary_runs_in_progress ON dictionary_runs(workspace_path) WHERE status='running';
";

const STALE: &str = "다른 창에서 데이터 사전 예약이 바뀌었습니다. 설정을 새로고침하세요.";
const NEEDS_REVIEW: &str =
    "작업 공간 또는 연결이 바뀌었습니다. 저장 위치와 예약을 다시 확인하세요.";
const CANCELLED: &str = "파일을 게시하기 전에 실행이 취소되었습니다.";
const DUE_PLANS: &str = "SELECT p.id FROM dictionary_plans p
    LEFT JOIN profiles s ON s.id=p.sqlite_profile_id
    LEFT JOIN postgres_profiles pg ON pg.id=p.postgres_profile_id
    LEFT JOIN mysql_profiles my ON my.id=p.mysql_profile_id
    LEFT JOIN native_db_profiles n ON n.id=p.native_profile_id AND n.engine=json_extract(p.scope,'$.engine')
    WHERE p.workspace_path=?1 AND p.next_at<=?2
      AND ((s.id IS NOT NULL AND p.source_path=s.path AND p.environment=s.environment)
           OR pg.revision=p.source_revision OR my.revision=p.source_revision OR n.revision=p.source_revision)
      AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=coalesce(s.project_id,pg.project_id,my.project_id,n.project_id))";

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    let (previous, mixed): (bool, bool) = db.query_row("SELECT
        EXISTS(SELECT 1 FROM pragma_table_info('dictionary_plans') WHERE name='profile_id')
        AND NOT EXISTS(SELECT 1 FROM pragma_table_info('dictionary_plans') WHERE name='native_profile_id'),
        EXISTS(SELECT 1 FROM pragma_table_info('dictionary_plans') WHERE name='sqlite_profile_id')",
        [], |row| Ok((row.get(0)?, row.get(1)?))).map_err(db_error)?;
    if previous {
        db.execute_batch(
            "ALTER TABLE dictionary_runs RENAME TO prior_dictionary_runs;
            ALTER TABLE dictionary_plans RENAME TO prior_dictionary_plans;
            DROP INDEX dictionary_plans_next; DROP INDEX dictionary_plans_profile;
            DROP INDEX dictionary_runs_plan; DROP INDEX dictionary_runs_in_progress;",
        )
        .map_err(db_error)?;
    }
    db.execute_batch(SCHEMA).map_err(db_error)?;
    if previous {
        let plans = if mixed {
            "INSERT INTO dictionary_plans
                (rowid,id,profile_id,sqlite_profile_id,postgres_profile_id,mysql_profile_id,revision,workspace_path,source_path,source_revision,scope,environment,settings,next_at)
                SELECT rowid,id,profile_id,sqlite_profile_id,postgres_profile_id,mysql_profile_id,revision,workspace_path,source_path,source_revision,scope,environment,settings,next_at
                FROM prior_dictionary_plans;"
        } else {
            r#"INSERT INTO dictionary_plans (rowid,id,profile_id,sqlite_profile_id,revision,workspace_path,source_path,scope,environment,settings,next_at)
                SELECT rowid,id,profile_id,profile_id,revision,workspace_path,source_path,'{"engine":"sqlite"}',environment,settings,next_at FROM prior_dictionary_plans;"#
        };
        db.execute_batch(plans).map_err(db_error)?;
        db.execute_batch("INSERT INTO dictionary_runs (rowid,id,plan_id,workspace_path,scheduled_at,started_at,finished_at,status,cancel_requested,path,objects,size_bytes,message)
            SELECT rowid,* FROM prior_dictionary_runs;
            DROP TABLE prior_dictionary_runs; DROP TABLE prior_dictionary_plans;").map_err(db_error)?;
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DictionaryEngine {
    Sqlite,
    Postgres,
    Mysql,
    SqlServer,
    Oracle,
    Snowflake,
}

impl DictionaryEngine {
    fn native(self) -> bool {
        matches!(self, Self::SqlServer | Self::Oracle | Self::Snowflake)
    }

    fn operation(self) -> &'static str {
        match self {
            Self::Sqlite => "SQLite 데이터 사전 예약 실행",
            Self::Postgres => "PostgreSQL 데이터 사전 예약 실행",
            Self::Mysql => "MySQL 계열 데이터 사전 예약 실행",
            Self::SqlServer => "SQL Server 데이터 사전 예약 실행",
            Self::Oracle => "Oracle 데이터 사전 예약 실행",
            Self::Snowflake => "Snowflake 데이터 사전 예약 실행",
        }
    }

    fn cancelled(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite.dictionary.schedule.cancel",
            Self::Postgres => "postgres.dictionary.schedule.cancel",
            Self::Mysql => "mysql.dictionary.schedule.cancel",
            Self::SqlServer => "sql_server.dictionary.schedule.cancel",
            Self::Oracle => "oracle.dictionary.schedule.cancel",
            Self::Snowflake => "snowflake.dictionary.schedule.cancel",
        }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "engine", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum DictionaryScope {
    Sqlite,
    Postgres {
        schema: String,
        tunnel: Option<BackupTunnelRoute>,
    },
    Mysql {
        database: String,
        tunnel: Option<BackupTunnelRoute>,
    },
    SqlServer {
        schema: String,
    },
    Oracle {
        schema: String,
    },
    Snowflake {
        schema: String,
        role: String,
        warehouse: String,
    },
}

impl DictionaryScope {
    fn engine(&self) -> DictionaryEngine {
        match self {
            Self::Sqlite => DictionaryEngine::Sqlite,
            Self::Postgres { .. } => DictionaryEngine::Postgres,
            Self::Mysql { .. } => DictionaryEngine::Mysql,
            Self::SqlServer { .. } => DictionaryEngine::SqlServer,
            Self::Oracle { .. } => DictionaryEngine::Oracle,
            Self::Snowflake { .. } => DictionaryEngine::Snowflake,
        }
    }

    fn name(&self) -> Option<&str> {
        match self {
            Self::Sqlite => None,
            Self::Postgres { schema, .. }
            | Self::SqlServer { schema }
            | Self::Oracle { schema }
            | Self::Snowflake { schema, .. } => Some(schema),
            Self::Mysql { database, .. } => Some(database),
        }
    }

    fn tunnel(&self) -> Option<&BackupTunnelRoute> {
        match self {
            Self::Postgres { tunnel, .. } | Self::Mysql { tunnel, .. } => tunnel.as_ref(),
            Self::Sqlite
            | Self::SqlServer { .. }
            | Self::Oracle { .. }
            | Self::Snowflake { .. } => None,
        }
    }
}

pub struct ReviewedDictionarySource {
    pub(crate) profile_id: String,
    pub(crate) revision: i64,
    pub(crate) scope: DictionaryScope,
    pub(crate) object: Option<String>,
    pub(crate) document: SchemaDictionary,
}

pub(crate) async fn require_native_schedule_credential<
    T: crate::db_profiles::Settings + 'static,
>(
    store: &Store,
    profile: &crate::db_profiles::DatabaseProfile<T>,
    engine: &'static str,
    missing: &'static str,
) -> Result<()> {
    let store = store.clone();
    let id = profile.id.clone();
    let revision = profile.revision;
    let status = tokio::task::spawn_blocking(move || {
        store.native_db_credential_status::<T>(&id, revision, engine)
    })
    .await
    .map_err(|_| "이 연결의 저장 인증 상태를 확인할 수 없습니다.")??;
    if !status.usable {
        return Err(missing.into());
    }
    Ok(())
}

struct ScheduleProfile {
    id: String,
    project_id: String,
    environment: String,
    path: String,
    revision: Option<i64>,
    endpoint: Option<(String, u16)>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DictionaryCadence {
    Once { start_at: i64 },
    Interval { start_at: i64, minutes: u32 },
    Calendar { calendar: BackupCalendar },
}

impl DictionaryCadence {
    fn first(&self, now: i64) -> Result<i64> {
        match self {
            Self::Interval { minutes, .. } if !(1..=43_200).contains(minutes) => {
                Err("반복 간격은 1분에서 30일 사이로 지정하세요.".into())
            }
            Self::Once { start_at } | Self::Interval { start_at, .. }
                if *start_at <= now || *start_at > LATEST_START =>
            {
                Err("첫 실행 시각은 현재 이후부터 2100년까지 지정할 수 있습니다.".into())
            }
            Self::Once { start_at } | Self::Interval { start_at, .. } => Ok(*start_at),
            Self::Calendar { calendar } => CalendarSchedule::parse(calendar)?
                .next_after(now)?
                .map(|occurrence| occurrence.at)
                .ok_or_else(|| "2100년까지 실행할 수 있는 일정이 없습니다.".into()),
        }
    }

    fn advance(&self, due: i64, now: i64) -> Result<(Option<i64>, bool)> {
        match self {
            Self::Once { .. } => Ok((None, false)),
            Self::Interval { minutes, .. } => {
                let step = i64::from(*minutes) * 60;
                if step == 0 {
                    return Err("저장된 예약 간격이 올바르지 않습니다.".into());
                }
                let next = due + ((now - due) / step + 1) * step;
                Ok(((next <= LATEST_START).then_some(next), false))
            }
            Self::Calendar { calendar } => {
                let schedule = CalendarSchedule::parse(calendar)?;
                let skipped = schedule.is_excluded(now)? || schedule.is_excluded(due)?;
                Ok((schedule.next_after(now)?.map(|next| next.at), skipped))
            }
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DictionaryPlanSettings {
    pub name: String,
    pub object: Option<String>,
    pub directory: String,
    pub format: ModelDictionaryFormat,
    pub cadence: DictionaryCadence,
}

#[derive(Debug, Serialize)]
pub struct DictionaryPlan {
    pub id: String,
    pub profile_id: String,
    pub revision: i64,
    pub settings: DictionaryPlanSettings,
    pub next_at: Option<i64>,
    pub requires_review: bool,
    pub scope_name: Option<String>,
    #[serde(skip)]
    workspace: String,
    #[serde(skip)]
    source_path: String,
    #[serde(skip)]
    source_revision: Option<i64>,
    #[serde(skip)]
    scope: DictionaryScope,
    #[serde(skip)]
    environment: String,
}

impl DictionaryPlan {
    fn reviewed(&self, workspace: &str, profile: &ScheduleProfile) -> bool {
        self.workspace == workspace
            && self.source_path == profile.path
            && self.source_revision == profile.revision
            && self.environment == profile.environment
    }
}

#[derive(Debug, Serialize)]
pub struct DictionaryRun {
    pub id: String,
    pub plan_id: String,
    pub scheduled_at: Option<i64>,
    pub started_at: i64,
    pub finished_at: Option<i64>,
    pub status: String,
    pub cancel_requested: bool,
    pub path: String,
    pub objects: Option<usize>,
    pub size_bytes: Option<usize>,
    pub message: Option<String>,
}

const PLAN_COLUMNS: &str =
    "id, profile_id, revision, settings, next_at, workspace_path, source_path, environment, source_revision, scope";
const RUN_COLUMNS: &str = "id, plan_id, scheduled_at, started_at, finished_at, status, cancel_requested, path, objects, size_bytes, message";

impl Store {
    pub fn sqlite_dictionary_plans(&self, profile_id: &str) -> Result<Vec<DictionaryPlan>> {
        self.dictionary_plans(DictionaryEngine::Sqlite, profile_id)
    }

    pub fn dictionary_plans(
        &self,
        engine: DictionaryEngine,
        profile_id: &str,
    ) -> Result<Vec<DictionaryPlan>> {
        let workspace = self.dictionary_workspace()?;
        let db = self.connect()?;
        let profile = schedule_profile(&db, engine, profile_id)?;
        let mut statement = db
            .prepare(&format!(
                "SELECT {PLAN_COLUMNS} FROM dictionary_plans WHERE profile_id=?1 ORDER BY rowid"
            ))
            .map_err(db_error)?;
        let mut plans = statement
            .query_map([profile_id], plan_row)
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        plans.retain(|plan| plan.scope.engine() == engine);
        for plan in &mut plans {
            plan.requires_review = !plan.reviewed(&workspace, &profile)
                || verify_route(&db, &plan.scope, &profile).is_err();
        }
        Ok(plans)
    }

    pub fn save_sqlite_dictionary_plan(
        &self,
        profile_id: &str,
        previous: Option<(String, i64)>,
        settings: DictionaryPlanSettings,
    ) -> Result<DictionaryPlan> {
        let profile = schedule_profile(&self.connect()?, DictionaryEngine::Sqlite, profile_id)?;
        let document = self.sqlite_schema_dictionary(profile_id, settings.object.as_deref())?;
        self.save_dictionary_plan(
            profile,
            DictionaryScope::Sqlite,
            previous,
            settings,
            document,
        )
    }

    pub fn save_reviewed_dictionary_plan(
        &self,
        source: ReviewedDictionarySource,
        previous: Option<(String, i64)>,
        settings: DictionaryPlanSettings,
    ) -> Result<DictionaryPlan> {
        let profile =
            schedule_profile(&self.connect()?, source.scope.engine(), &source.profile_id)?;
        if profile.revision != Some(source.revision) || settings.object != source.object {
            return Err(NEEDS_REVIEW.into());
        }
        self.save_dictionary_plan(profile, source.scope, previous, settings, source.document)
    }

    fn save_dictionary_plan(
        &self,
        profile: ScheduleProfile,
        scope: DictionaryScope,
        previous: Option<(String, i64)>,
        mut settings: DictionaryPlanSettings,
        document: SchemaDictionary,
    ) -> Result<DictionaryPlan> {
        let engine = scope.engine();
        settings.name = crate::valid_name(&settings.name)?.into();
        let directory = dictionary_directory(&settings.directory)?;
        settings.directory = path_string(&directory)?;
        let workspace = self.dictionary_workspace()?;
        document.render(settings.format, None)?;
        let next = settings.cadence.first(unix_now()?)?;
        let encoded = serde_json::to_string(&settings)
            .map_err(|_| "데이터 사전 설정을 저장할 수 없습니다.")?;
        let encoded_scope =
            serde_json::to_string(&scope).map_err(|_| "데이터 사전 범위를 저장할 수 없습니다.")?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let current = active_schedule_profile(&tx, engine, &profile.id)?;
        if current.path != profile.path
            || current.revision != profile.revision
            || current.environment != profile.environment
        {
            return Err(NEEDS_REVIEW.into());
        }
        verify_route(&tx, &scope, &current)?;
        let id = if let Some((id, revision)) = previous {
            let plan = read_plan(&tx, &id)?;
            if plan.scope.engine() != engine || plan.scope.name() != scope.name() {
                return Err("예약에 저장된 스키마 또는 데이터베이스를 열어 수정하세요.".into());
            }
            if tx.execute("UPDATE dictionary_plans SET revision=revision+1, workspace_path=?1, source_path=?2, environment=?3,
                    settings=?4, next_at=?5, source_revision=?6, scope=?7 WHERE id=?8 AND profile_id=?9 AND revision=?10",
                params![workspace, profile.path, profile.environment, encoded, next, profile.revision, encoded_scope, id, profile.id, revision]).map_err(db_error)? != 1 {
                return Err(STALE.into());
            }
            id
        } else {
            let id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO dictionary_plans (id,profile_id,revision,workspace_path,source_path,environment,settings,next_at,source_revision,scope,
                    sqlite_profile_id,postgres_profile_id,mysql_profile_id,native_profile_id) VALUES (?1,?2,1,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
                params![id, profile.id, workspace, profile.path, profile.environment, encoded, next, profile.revision, encoded_scope,
                    (engine == DictionaryEngine::Sqlite).then_some(&profile.id), (engine == DictionaryEngine::Postgres).then_some(&profile.id),
                    (engine == DictionaryEngine::Mysql).then_some(&profile.id), engine.native().then_some(&profile.id)]).map_err(db_error)?;
            id
        };
        audit(
            &tx,
            &profile,
            &id,
            "데이터 사전 예약 저장",
            "succeeded",
            None,
        )?;
        let plan = read_plan(&tx, &id)?;
        tx.commit().map_err(db_error)?;
        Ok(plan)
    }

    pub fn pause_dictionary_plan(&self, id: &str, revision: i64) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let plan = read_plan(&tx, id)?;
        if tx.execute("UPDATE dictionary_plans SET revision=revision+1, next_at=NULL WHERE id=?1 AND revision=?2",
            params![id, revision]).map_err(db_error)? != 1 { return Err(STALE.into()); }
        let profile = schedule_profile(&tx, plan.scope.engine(), &plan.profile_id)?;
        audit(
            &tx,
            &profile,
            id,
            "데이터 사전 예약 중지",
            "succeeded",
            None,
        )?;
        tx.commit().map_err(db_error)
    }

    pub fn dictionary_runs(&self, id: &str) -> Result<Vec<DictionaryRun>> {
        let db = self.connect()?;
        let workspace = self.dictionary_workspace()?;
        let mut statement = db
            .prepare(&format!(
                "SELECT {RUN_COLUMNS} FROM dictionary_runs
            WHERE plan_id=?1 AND workspace_path=?2 ORDER BY started_at DESC, rowid DESC LIMIT 20"
            ))
            .map_err(db_error)?;
        let runs = statement
            .query_map(params![id, workspace], run_row)
            .map_err(db_error)?
            .collect::<rusqlite::Result<_>>()
            .map_err(db_error)?;
        Ok(runs)
    }

    pub fn cancel_dictionary_run(&self, id: &str) -> Result<bool> {
        let workspace = self.dictionary_workspace()?;
        self.connect()?
            .execute(
                "UPDATE dictionary_runs SET cancel_requested=1
            WHERE id=?1 AND workspace_path=?2 AND status='running' AND cancel_requested=0",
                params![id, workspace],
            )
            .map(|changed| changed == 1)
            .map_err(db_error)
    }

    pub fn run_due_dictionary(
        &self,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<Option<DictionaryRun>> {
        self.run_due_dictionary_with_tunnels(None, pdf)
    }

    pub fn run_due_dictionary_with_tunnels(
        &self,
        tunnels: Option<&SshTunnelManager>,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<Option<DictionaryRun>> {
        self.execute_dictionary(None, tunnels, pdf)
    }

    pub fn run_sqlite_dictionary_plan(
        &self,
        id: &str,
        revision: i64,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<DictionaryRun> {
        self.run_dictionary_plan(id, revision, None, pdf)
    }

    pub fn run_dictionary_plan(
        &self,
        id: &str,
        revision: i64,
        tunnels: Option<&SshTunnelManager>,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<DictionaryRun> {
        self.execute_dictionary(Some((id, revision)), tunnels, pdf)?
            .ok_or_else(|| "다른 데이터 사전 작업이 실행 중입니다. 완료 후 다시 시도하세요.".into())
    }

    fn dictionary_workspace(&self) -> Result<String> {
        path_string(
            &self
                .path
                .canonicalize()
                .map_err(|_| "작업 공간 경로를 확인할 수 없습니다.")?,
        )
    }

    fn execute_dictionary(
        &self,
        manual: Option<(&str, i64)>,
        tunnels: Option<&SshTunnelManager>,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<Option<DictionaryRun>> {
        let workspace = self.dictionary_workspace()?;
        let mut db = self.connect()?;
        let now = unix_now()?;
        if manual.is_none()
            && !db
                .query_row(
                    &format!(
                        "SELECT EXISTS({DUE_PLANS}
            UNION ALL SELECT 1 FROM dictionary_runs WHERE workspace_path=?1 AND status='running')"
                    ),
                    params![workspace, now],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(db_error)?
        {
            return Ok(None);
        }
        let Some(_lock) = backup_lock(
            Path::new(&format!("{workspace}.dictionary-worker.lock")),
            false,
        )?
        else {
            return Ok(None);
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let now = unix_now()?;
        tx.execute("UPDATE dictionary_runs SET status='interrupted', finished_at=?1,
            message='이전 앱이 작업을 완료하기 전에 종료되었습니다. 생성된 파일이 있으면 확인하세요.'
            WHERE workspace_path=?2 AND status='running'", params![now, workspace]).map_err(db_error)?;
        let plan = if let Some((id, revision)) = manual {
            let plan = read_plan(&tx, id)?;
            if plan.revision != revision {
                return Err(STALE.into());
            }
            plan
        } else {
            let candidate: Option<String> = tx
                .query_row(
                    &format!("{DUE_PLANS} ORDER BY p.next_at, p.id LIMIT 1"),
                    params![workspace, now],
                    |r| r.get(0),
                )
                .optional()
                .map_err(db_error)?;
            let Some(id) = candidate else {
                tx.commit().map_err(db_error)?;
                return Ok(None);
            };
            read_plan(&tx, &id)?
        };
        let engine = plan.scope.engine();
        let profile = active_schedule_profile(&tx, engine, &plan.profile_id)?;
        if !plan.reviewed(&workspace, &profile) {
            return Err(NEEDS_REVIEW.into());
        }
        let route_review = verify_route(&tx, &plan.scope, &profile);
        let scheduled_at = if manual.is_none() { plan.next_at } else { None };
        let skipped = if let Some(due) = scheduled_at {
            let (next, skipped) = plan.settings.cadence.advance(due, now)?;
            let next = if route_review.is_err() { None } else { next };
            tx.execute(
                "UPDATE dictionary_plans SET next_at=?1 WHERE id=?2",
                params![next, plan.id],
            )
            .map_err(db_error)?;
            skipped
        } else {
            false
        };
        let id = Uuid::new_v4().to_string();
        let stamp = Timestamp::from_second(now)
            .map_err(|_| "실행 시각을 확인할 수 없습니다.")?
            .strftime("%Y%m%dT%H%M%SZ")
            .to_string();
        let destination = Path::new(&plan.settings.directory).join(format!(
            "StackPort-dictionary-{stamp}-{id}.{}",
            plan.settings.format.extension()
        ));
        let destination = if skipped {
            String::new()
        } else {
            path_string(&destination)?
        };
        tx.execute("INSERT INTO dictionary_runs (id,plan_id,workspace_path,scheduled_at,started_at,status,path)
            VALUES (?1,?2,?3,?4,?5,'running',?6)", params![id, plan.id, workspace, scheduled_at, now, destination]).map_err(db_error)?;
        audit(&tx, &profile, &id, engine.operation(), "started", None)?;
        tx.commit().map_err(db_error)?;

        let result = if let Err(error) = route_review {
            Err(error)
        } else if skipped {
            Ok(None)
        } else {
            self.stage_dictionary(&plan, &destination, tunnels, pdf)
                .map(Some)
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let still_current = read_plan(&tx, &plan.id)
            .is_ok_and(|current| current.revision == plan.revision)
            && active_schedule_profile(&tx, engine, &profile.id)
                .is_ok_and(|current| plan.reviewed(&workspace, &current));
        let run = tx
            .query_row(
                &format!("SELECT {RUN_COLUMNS} FROM dictionary_runs WHERE id=?1"),
                [&id],
                run_row,
            )
            .optional()
            .map_err(db_error)?;
        let Some(run) = run else {
            return Err("예약이나 연결이 삭제되어 파일을 저장하지 않았습니다.".into());
        };
        let (status, objects, size_bytes, message) = if run.cancel_requested || !still_current {
            ("cancelled", None, None, Some(CANCELLED.to_owned()))
        } else {
            match result {
                Ok(None) => (
                    "skipped",
                    None,
                    None,
                    Some("제외 날짜에 해당해 실행을 건너뛰었습니다.".into()),
                ),
                Ok(Some((file, objects, size))) => {
                    match verify_route(&tx, &plan.scope, &profile)
                        .and_then(|()| confirm_directory(&plan.settings.directory))
                        .and_then(|()| file.publish())
                    {
                        Ok(()) => ("succeeded", Some(objects), Some(size), None),
                        Err(error) => ("failed", None, None, Some(error)),
                    }
                }
                Err(error) => ("failed", None, None, Some(error)),
            }
        };
        let finished_at = unix_now()?;
        tx.execute("UPDATE dictionary_runs SET status=?1,finished_at=?2,objects=?3,size_bytes=?4,message=?5 WHERE id=?6",
            params![status, finished_at, objects, size_bytes, message, id]).map_err(db_error)?;
        let (operation, outcome) = match status {
            "cancelled" => (engine.cancelled(), "failed"),
            "skipped" => ("데이터 사전 예약 건너뜀", "succeeded"),
            _ => (engine.operation(), status),
        };
        audit(
            &tx,
            &profile,
            &id,
            operation,
            outcome,
            objects.map(|count| count as i64),
        )?;
        tx.commit().map_err(db_error)?;
        Ok(Some(DictionaryRun {
            status: status.into(),
            finished_at: Some(finished_at),
            objects,
            size_bytes,
            message,
            ..run
        }))
    }

    fn stage_dictionary(
        &self,
        plan: &DictionaryPlan,
        destination: &str,
        tunnels: Option<&SshTunnelManager>,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<(NewFile, usize, usize)> {
        confirm_directory(&plan.settings.directory)?;
        let dictionary = self.read_planned_dictionary(plan, tunnels)?;
        let format = plan.settings.format;
        let text = dictionary.render(format, None)?;
        let bytes = if matches!(format, ModelDictionaryFormat::Pdf) {
            pdf(text)?
        } else {
            text.into_bytes()
        };
        if bytes.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        let file = NewFile::stage(
            destination,
            Some(format.extension()),
            ".stackport-dictionary-",
        )?;
        file.writer()?
            .write_all(&bytes)
            .map_err(|error| format!("데이터 사전을 기록할 수 없습니다. {error}"))?;
        Ok((file, dictionary.objects.len(), bytes.len()))
    }

    fn read_planned_dictionary(
        &self,
        plan: &DictionaryPlan,
        tunnels: Option<&SshTunnelManager>,
    ) -> Result<SchemaDictionary> {
        if plan.scope.engine() == DictionaryEngine::Sqlite {
            return self
                .sqlite_schema_dictionary(&plan.profile_id, plan.settings.object.as_deref());
        }
        let revision = plan.source_revision.ok_or(NEEDS_REVIEW)?;
        let object = plan.settings.object.as_deref();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| "데이터 사전 연결을 준비할 수 없습니다.")?;
        runtime.block_on(async {
            match &plan.scope {
                DictionaryScope::Postgres { schema, tunnel } => {
                    crate::PostgresManager::new(self.clone())
                        .read_scheduled_dictionary(
                            &plan.profile_id,
                            revision,
                            schema,
                            object,
                            tunnels,
                            tunnel.as_ref(),
                        )
                        .await
                }
                DictionaryScope::Mysql { database, tunnel } => {
                    crate::MysqlManager::new(self.clone())
                        .read_scheduled_dictionary(
                            &plan.profile_id,
                            revision,
                            database,
                            object,
                            tunnels,
                            tunnel.as_ref(),
                        )
                        .await
                }
                DictionaryScope::Sqlite => unreachable!(),
                DictionaryScope::SqlServer { schema } => {
                    crate::sql_server::Manager::new(self.clone())
                        .read_scheduled_dictionary(&plan.profile_id, revision, schema, object)
                        .await
                }
                DictionaryScope::Oracle { schema } => {
                    crate::oracle::Manager::new(self.clone())
                        .read_scheduled_dictionary(&plan.profile_id, revision, schema, object)
                        .await
                }
                DictionaryScope::Snowflake {
                    schema,
                    role,
                    warehouse,
                } => {
                    crate::snowflake::Manager::new(self.clone())
                        .read_scheduled_dictionary(
                            &plan.profile_id,
                            revision,
                            schema,
                            object,
                            (role, warehouse),
                        )
                        .await
                }
            }
        })
    }
}

fn path_string(path: &Path) -> Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| "파일 경로를 텍스트로 읽을 수 없습니다.".into())
}

fn dictionary_directory(value: &str) -> Result<PathBuf> {
    let path = Path::new(value.trim());
    if !path.is_absolute() {
        return Err("저장할 기존 폴더의 절대 경로를 입력하세요.".into());
    }
    path.canonicalize()
        .ok()
        .filter(|directory| directory.is_dir())
        .ok_or_else(|| "저장할 폴더를 열 수 없습니다. 경로와 권한을 확인하세요.".into())
}

fn confirm_directory(directory: &str) -> Result<()> {
    if dictionary_directory(directory)? != Path::new(directory) {
        return Err("저장 폴더가 다른 위치를 가리킵니다. 예약을 다시 확인하세요.".into());
    }
    Ok(())
}

fn schedule_profile(
    db: &Connection,
    engine: DictionaryEngine,
    id: &str,
) -> Result<ScheduleProfile> {
    match engine {
        DictionaryEngine::Sqlite => {
            let profile = db
                .query_row(
                    "SELECT id,project_id,name,path,environment FROM profiles WHERE id=?1",
                    [id],
                    crate::profile_from_row,
                )
                .map_err(db_error)?;
            Ok(ScheduleProfile {
                id: profile.id,
                project_id: profile.project_id,
                environment: profile.environment,
                path: profile.path,
                revision: None,
                endpoint: None,
            })
        }
        DictionaryEngine::Postgres => {
            let profile = crate::postgres::find_profile(db, id)?;
            Ok(ScheduleProfile {
                id: profile.id,
                project_id: profile.project_id,
                environment: profile.settings.environment,
                path: String::new(),
                revision: Some(profile.revision),
                endpoint: Some((profile.settings.host, profile.settings.port)),
            })
        }
        DictionaryEngine::Mysql => {
            let profile = crate::mysql::profiles::find(db, id)?;
            Ok(ScheduleProfile {
                id: profile.id,
                project_id: profile.project_id,
                environment: profile.settings.environment,
                path: String::new(),
                revision: Some(profile.revision),
                endpoint: Some((profile.settings.host, profile.settings.port)),
            })
        }
        DictionaryEngine::SqlServer => {
            native_schedule_profile::<crate::sql_server::ProfileSettings>(db, id)
        }
        DictionaryEngine::Oracle => {
            native_schedule_profile::<crate::oracle::ProfileSettings>(db, id)
        }
        DictionaryEngine::Snowflake => {
            native_schedule_profile::<crate::snowflake::ProfileSettings>(db, id)
        }
    }
}

fn native_schedule_profile<T: crate::db_profiles::Settings>(
    db: &Connection,
    id: &str,
) -> Result<ScheduleProfile> {
    let profile = crate::db_profiles::find::<T>(db, id)?;
    Ok(ScheduleProfile {
        id: profile.id,
        project_id: profile.project_id,
        environment: profile.settings.environment().to_owned(),
        path: String::new(),
        revision: Some(profile.revision),
        endpoint: None,
    })
}

fn active_schedule_profile(
    db: &Connection,
    engine: DictionaryEngine,
    id: &str,
) -> Result<ScheduleProfile> {
    let profile = schedule_profile(db, engine, id)?;
    let archived: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM project_archives WHERE project_id=?1)",
            [&profile.project_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if archived {
        return Err("활성 프로젝트의 데이터베이스 연결을 선택하세요.".into());
    }
    Ok(profile)
}

fn verify_route(db: &Connection, scope: &DictionaryScope, profile: &ScheduleProfile) -> Result<()> {
    if let Some(route) = scope.tunnel() {
        let (host, port) = profile.endpoint.as_ref().ok_or(NEEDS_REVIEW)?;
        route
            .verify_saved(db, &profile.project_id, host, *port)
            .map_err(|_| "저장된 SSH 경로가 바뀌었습니다. 예약을 다시 확인하세요.")?;
    }
    Ok(())
}

pub(crate) fn reviewed_tunnel(
    store: &Store,
    manager: Option<&SshTunnelManager>,
    route: Option<&BackupTunnelRoute>,
    project: &str,
    host: &str,
    port: u16,
) -> Result<Option<crate::ssh_tunnel::DatabaseTunnel>> {
    route
        .map(|route| {
            route
                .verify_saved(&store.connect()?, project, host, port)
                .map_err(|_| "저장된 SSH 경로가 바뀌었습니다. 예약을 다시 확인하세요.")?;
            manager
                .ok_or("예약에 저장된 SSH 터널을 먼저 시작하세요.")?
                .backup_tunnel(route, project, host, port)
                .map_err(|_| "예약과 같은 경로의 SSH 터널을 시작하세요.".into())
        })
        .transpose()
}

fn read_plan(db: &Connection, id: &str) -> Result<DictionaryPlan> {
    db.query_row(
        &format!("SELECT {PLAN_COLUMNS} FROM dictionary_plans WHERE id=?1"),
        [id],
        plan_row,
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "데이터 사전 예약을 찾을 수 없습니다.".into())
}

fn plan_row(row: &Row<'_>) -> rusqlite::Result<DictionaryPlan> {
    let encoded: String = row.get(3)?;
    let settings = serde_json::from_str(&encoded).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(error))
    })?;
    let encoded_scope: String = row.get(9)?;
    let scope: DictionaryScope = serde_json::from_str(&encoded_scope).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(9, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(DictionaryPlan {
        id: row.get(0)?,
        profile_id: row.get(1)?,
        revision: row.get(2)?,
        settings,
        next_at: row.get(4)?,
        workspace: row.get(5)?,
        source_path: row.get(6)?,
        environment: row.get(7)?,
        source_revision: row.get(8)?,
        scope_name: scope.name().map(str::to_owned),
        scope,
        requires_review: false,
    })
}

fn run_row(row: &Row<'_>) -> rusqlite::Result<DictionaryRun> {
    Ok(DictionaryRun {
        id: row.get(0)?,
        plan_id: row.get(1)?,
        scheduled_at: row.get(2)?,
        started_at: row.get(3)?,
        finished_at: row.get(4)?,
        status: row.get(5)?,
        cancel_requested: row.get(6)?,
        path: row.get(7)?,
        objects: row.get(8)?,
        size_bytes: row.get(9)?,
        message: row.get(10)?,
    })
}

fn audit(
    db: &Connection,
    profile: &ScheduleProfile,
    id: &str,
    operation: &'static str,
    outcome: &'static str,
    count: Option<i64>,
) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: id,
            operation,
            project_id: Some(&profile.project_id),
            profile_id: Some(&profile.id),
            environment: Some(&profile.environment),
            object_name: None,
            outcome,
            affected_count: count,
        },
    )
}

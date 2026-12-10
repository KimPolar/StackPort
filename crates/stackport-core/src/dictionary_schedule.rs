use crate::{
    backup_schedule::{
        active_profile, backup_lock, unix_now, BackupCalendar, CalendarSchedule, PlanEngine,
        LATEST_START,
    },
    db_error, insert_audit,
    local_file::NewFile,
    profile_from_row,
    schema_document::{MAX_BYTES, TOO_LARGE},
    AuditRecord, ModelDictionaryFormat, Profile, Result, Store,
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
        profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision>0),
        workspace_path TEXT NOT NULL,
        source_path TEXT NOT NULL,
        environment TEXT NOT NULL,
        settings TEXT NOT NULL CHECK(json_type(settings)='object'),
        next_at INTEGER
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
const OPERATION: &str = "SQLite 데이터 사전 예약 실행";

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
    #[serde(skip)]
    workspace: String,
    #[serde(skip)]
    source_path: String,
    #[serde(skip)]
    environment: String,
}

impl DictionaryPlan {
    fn reviewed(&self, workspace: &str, profile: &Profile) -> bool {
        self.workspace == workspace
            && self.source_path == profile.path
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
    "id, profile_id, revision, settings, next_at, workspace_path, source_path, environment";
const RUN_COLUMNS: &str = "id, plan_id, scheduled_at, started_at, finished_at, status, cancel_requested, path, objects, size_bytes, message";

impl Store {
    pub fn sqlite_dictionary_plans(&self, profile_id: &str) -> Result<Vec<DictionaryPlan>> {
        let profile = self.profile(profile_id)?;
        let workspace = self.dictionary_workspace()?;
        let db = self.connect()?;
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
        for plan in &mut plans {
            plan.requires_review = !plan.reviewed(&workspace, &profile);
        }
        Ok(plans)
    }

    pub fn save_sqlite_dictionary_plan(
        &self,
        profile_id: &str,
        previous: Option<(String, i64)>,
        mut settings: DictionaryPlanSettings,
    ) -> Result<DictionaryPlan> {
        settings.name = crate::valid_name(&settings.name)?.into();
        let directory = dictionary_directory(&settings.directory)?;
        settings.directory = path_string(&directory)?;
        let profile = self.profile(profile_id)?;
        let workspace = self.dictionary_workspace()?;
        // Validate the object and the document limits before saving a recurring job.
        self.sqlite_schema_dictionary(profile_id, settings.object.as_deref())?
            .render(settings.format, None)?;
        let next = settings.cadence.first(unix_now()?)?;
        let encoded = serde_json::to_string(&settings)
            .map_err(|_| "데이터 사전 설정을 저장할 수 없습니다.")?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let current = active_sqlite_profile(&tx, profile_id)?;
        if current.path != profile.path || current.environment != profile.environment {
            return Err(NEEDS_REVIEW.into());
        }
        let id = if let Some((id, revision)) = previous {
            if tx.execute("UPDATE dictionary_plans SET revision=revision+1, workspace_path=?1, source_path=?2, environment=?3,
                    settings=?4, next_at=?5 WHERE id=?6 AND profile_id=?7 AND revision=?8",
                params![workspace, profile.path, profile.environment, encoded, next, id, profile_id, revision]).map_err(db_error)? != 1 {
                return Err(STALE.into());
            }
            id
        } else {
            let id = Uuid::new_v4().to_string();
            tx.execute("INSERT INTO dictionary_plans (id,profile_id,revision,workspace_path,source_path,environment,settings,next_at)
                VALUES (?1,?2,1,?3,?4,?5,?6,?7)", params![id, profile_id, workspace, profile.path, profile.environment, encoded, next]).map_err(db_error)?;
            id
        };
        audit(
            &tx,
            &profile,
            &id,
            "SQLite 데이터 사전 예약 저장",
            "succeeded",
            None,
        )?;
        let plan = read_plan(&tx, &id)?;
        tx.commit().map_err(db_error)?;
        Ok(plan)
    }

    pub fn pause_sqlite_dictionary_plan(&self, id: &str, revision: i64) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let plan = read_plan(&tx, id)?;
        if tx.execute("UPDATE dictionary_plans SET revision=revision+1, next_at=NULL WHERE id=?1 AND revision=?2",
            params![id, revision]).map_err(db_error)? != 1 { return Err(STALE.into()); }
        let profile = get_sqlite_profile(&tx, &plan.profile_id)?;
        audit(
            &tx,
            &profile,
            id,
            "SQLite 데이터 사전 예약 중지",
            "succeeded",
            None,
        )?;
        tx.commit().map_err(db_error)
    }

    pub fn sqlite_dictionary_runs(&self, id: &str) -> Result<Vec<DictionaryRun>> {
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

    pub fn cancel_sqlite_dictionary_run(&self, id: &str) -> Result<bool> {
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
        self.execute_dictionary(None, pdf)
    }

    pub fn run_sqlite_dictionary_plan(
        &self,
        id: &str,
        revision: i64,
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<DictionaryRun> {
        self.execute_dictionary(Some((id, revision)), pdf)?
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
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<Option<DictionaryRun>> {
        let workspace = self.dictionary_workspace()?;
        let mut db = self.connect()?;
        let now = unix_now()?;
        if manual.is_none() && !db.query_row("SELECT EXISTS(
            SELECT 1 FROM dictionary_plans p JOIN profiles s ON s.id=p.profile_id
            WHERE p.workspace_path=?1 AND p.next_at<=?2 AND p.source_path=s.path AND p.environment=s.environment
            AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=s.project_id)
            UNION ALL SELECT 1 FROM dictionary_runs WHERE workspace_path=?1 AND status='running')",
            params![workspace, now], |r| r.get::<_, bool>(0)).map_err(db_error)? { return Ok(None); }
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
            let candidate: Option<String> = tx.query_row("SELECT p.id FROM dictionary_plans p JOIN profiles s ON s.id=p.profile_id
                WHERE p.workspace_path=?1 AND p.next_at<=?2 AND p.source_path=s.path AND p.environment=s.environment
                AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=s.project_id)
                ORDER BY p.next_at, p.id LIMIT 1", params![workspace, now], |r| r.get(0)).optional().map_err(db_error)?;
            let Some(id) = candidate else {
                tx.commit().map_err(db_error)?;
                return Ok(None);
            };
            read_plan(&tx, &id)?
        };
        let profile = active_sqlite_profile(&tx, &plan.profile_id)?;
        if !plan.reviewed(&workspace, &profile) {
            return Err(NEEDS_REVIEW.into());
        }
        let scheduled_at = if manual.is_none() { plan.next_at } else { None };
        let skipped = if let Some(due) = scheduled_at {
            let (next, skipped) = plan.settings.cadence.advance(due, now)?;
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
        audit(&tx, &profile, &id, OPERATION, "started", None)?;
        tx.commit().map_err(db_error)?;

        let result = if skipped {
            Ok(None)
        } else {
            self.stage_dictionary(&plan, &destination, pdf).map(Some)
        };
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let still_current = active_profile(&tx, &profile.id, PlanEngine::Sqlite)?
            && read_plan(&tx, &plan.id).is_ok_and(|current| current.revision == plan.revision)
            && get_sqlite_profile(&tx, &profile.id)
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
                    match confirm_directory(&plan.settings.directory).and_then(|()| file.publish())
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
            "cancelled" => ("sqlite.dictionary.schedule.cancel", "failed"),
            "skipped" => ("SQLite 데이터 사전 예약 건너뜀", "succeeded"),
            _ => (OPERATION, status),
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
        pdf: impl FnOnce(String) -> Result<Vec<u8>>,
    ) -> Result<(NewFile, usize, usize)> {
        confirm_directory(&plan.settings.directory)?;
        let dictionary =
            self.sqlite_schema_dictionary(&plan.profile_id, plan.settings.object.as_deref())?;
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

fn get_sqlite_profile(db: &Connection, id: &str) -> Result<Profile> {
    db.query_row(
        "SELECT id,project_id,name,path,environment FROM profiles WHERE id=?1",
        [id],
        profile_from_row,
    )
    .map_err(db_error)
}

fn active_sqlite_profile(db: &Connection, id: &str) -> Result<Profile> {
    if !active_profile(db, id, PlanEngine::Sqlite)? {
        return Err("활성 프로젝트의 SQLite 연결을 선택하세요.".into());
    }
    get_sqlite_profile(db, id)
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
    Ok(DictionaryPlan {
        id: row.get(0)?,
        profile_id: row.get(1)?,
        revision: row.get(2)?,
        settings,
        next_at: row.get(4)?,
        workspace: row.get(5)?,
        source_path: row.get(6)?,
        environment: row.get(7)?,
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
    profile: &Profile,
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

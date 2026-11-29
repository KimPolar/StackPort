mod sqlite;

use crate::{
    backup_artifact, insert_audit, local_file::NewFile, postgres, restore, AuditRecord, Result,
    Store,
};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    fs::{File, OpenOptions},
    io::{Seek, SeekFrom},
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use uuid::Uuid;

const CANCELLED: &str = "백업 SQL 변환을 취소했습니다.";
const TIMED_OUT: &str = "백업 SQL 변환이 30분 제한을 초과했습니다.";
const STATE_UNAVAILABLE: &str = "백업 SQL 변환 상태를 확인할 수 없습니다.";
const TIME_LIMIT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BackupSqlContents {
    All,
    Schema,
    Data,
}

#[derive(Clone, Copy)]
enum Engine {
    Postgres,
    Sqlite,
}

impl Engine {
    fn name(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::Sqlite => "SQLite",
        }
    }

    fn operation(self, result: &Result<BackupSqlReport>) -> &'static str {
        match (self, result.as_ref().err().map(String::as_str)) {
            (Self::Postgres, Some(CANCELLED)) => "postgres.backup.sql.cancel",
            (Self::Postgres, Some(TIMED_OUT)) => "postgres.backup.sql.timeout",
            (Self::Postgres, _) => "postgres.backup.sql",
            (Self::Sqlite, Some(CANCELLED)) => "sqlite.backup.sql.cancel",
            (Self::Sqlite, Some(TIMED_OUT)) => "sqlite.backup.sql.timeout",
            (Self::Sqlite, _) => "sqlite.backup.sql",
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Source {
    File { path: String },
    Run { id: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupSqlInput {
    source: Source,
    contents: BackupSqlContents,
    destination: String,
}

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum BackupSqlProgress {
    Checking,
    Converting { bytes_written: String },
    Hashing,
    Saving,
}

#[derive(Serialize)]
pub struct BackupSqlReport {
    path: String,
    size_bytes: String,
    source_sha256: String,
    sha256: String,
    tool_version: String,
    audit_warning: bool,
}

#[derive(PartialEq, Eq)]
enum Phase {
    Running,
    Cancelled,
    Saving,
}

#[derive(Default)]
pub struct BackupSqlJobs(Arc<Mutex<Option<(Uuid, Phase)>>>);

struct Job<'a> {
    state: &'a BackupSqlJobs,
    deadline: Instant,
}

impl BackupSqlJobs {
    pub fn convert(
        &self,
        store: &Store,
        request: &str,
        input: BackupSqlInput,
        progress: impl Fn(BackupSqlProgress),
    ) -> Result<BackupSqlReport> {
        self.run(Engine::Postgres, store, request, input, progress)
    }

    pub fn convert_sqlite(
        &self,
        store: &Store,
        request: &str,
        input: BackupSqlInput,
        progress: impl Fn(BackupSqlProgress),
    ) -> Result<BackupSqlReport> {
        self.run(Engine::Sqlite, store, request, input, progress)
    }

    fn run(
        &self,
        engine: Engine,
        store: &Store,
        request: &str,
        input: BackupSqlInput,
        progress: impl Fn(BackupSqlProgress),
    ) -> Result<BackupSqlReport> {
        let id = Uuid::parse_str(request).map_err(|_| "유효한 변환 요청 ID를 확인하세요.")?;
        {
            let mut active = self.0.lock().map_err(|_| STATE_UNAVAILABLE)?;
            if active.is_some() {
                return Err("이미 백업을 SQL로 변환하고 있습니다.".into());
            }
            *active = Some((id, Phase::Running));
        }
        let job = Job {
            state: self,
            deadline: Instant::now() + TIME_LIMIT,
        };
        let result = convert(engine, store, input, &job, progress);
        let operation = engine.operation(&result);
        let outcome = if result.is_ok() {
            "succeeded"
        } else {
            "failed"
        };
        let audit_warning = store
            .connect()
            .and_then(|db| {
                insert_audit(
                    &db,
                    AuditRecord {
                        correlation_id: request,
                        operation,
                        project_id: None,
                        profile_id: None,
                        environment: None,
                        object_name: None,
                        outcome,
                        affected_count: result.as_ref().ok().map(|_| 1),
                    },
                )
            })
            .is_err();
        result.map(|mut report| {
            report.audit_warning = audit_warning;
            report
        })
    }

    pub fn cancel(&self, request: &str) -> Result<bool> {
        let id = Uuid::parse_str(request).map_err(|_| "유효한 변환 요청 ID를 확인하세요.")?;
        let mut active = self.0.lock().map_err(|_| STATE_UNAVAILABLE)?;
        match active.as_mut() {
            Some((active_id, phase)) if *active_id == id && *phase == Phase::Running => {
                *phase = Phase::Cancelled;
                Ok(true)
            }
            _ => Ok(false),
        }
    }
}

impl Job<'_> {
    fn interruption(&self) -> impl Fn() -> bool + Send + 'static {
        let state = Arc::clone(&self.state.0);
        let deadline = self.deadline;
        move || {
            Instant::now() >= deadline
                || state.lock().map_or(true, |active| {
                    matches!(active.as_ref(), Some((_, Phase::Cancelled)))
                })
        }
    }

    fn check(&self) -> Result<()> {
        let active = self.state.0.lock().map_err(|_| STATE_UNAVAILABLE)?;
        if matches!(active.as_ref(), Some((_, Phase::Cancelled))) {
            return Err(CANCELLED.into());
        }
        if Instant::now() >= self.deadline {
            return Err(TIMED_OUT.into());
        }
        Ok(())
    }

    fn start_saving(&self) -> Result<()> {
        self.check()?;
        let mut active = self.state.0.lock().map_err(|_| STATE_UNAVAILABLE)?;
        let (_, phase) = active.as_mut().ok_or(STATE_UNAVAILABLE)?;
        if *phase == Phase::Cancelled {
            return Err(CANCELLED.into());
        }
        *phase = Phase::Saving;
        Ok(())
    }
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        if let Ok(mut active) = self.state.0.lock() {
            *active = None;
        }
    }
}

fn convert(
    engine: Engine,
    store: &Store,
    input: BackupSqlInput,
    job: &Job<'_>,
    progress: impl Fn(BackupSqlProgress),
) -> Result<BackupSqlReport> {
    progress(BackupSqlProgress::Checking);
    job.check()?;
    let (source_path, expected) = match input.source {
        Source::File { path } => (path, None),
        Source::Run { id } => {
            let run = store.automation_backup_status(&id)?;
            let (path, hash) = run.sql_archive(engine.name())?;
            (path.to_owned(), Some(hash.to_owned()))
        }
    };
    let source_path = Path::new(&source_path);
    let mut archive = open_archive(source_path)?;
    match engine {
        Engine::Postgres => postgres::check_sql_archive_header(&mut archive)?,
        Engine::Sqlite => {
            restore::require_no_sidecars(source_path)?;
            restore::read_standalone_header(&mut archive)?;
            if same_file::is_same_file(source_path, &store.path)
                .map_err(|_| "백업 파일의 위치를 확인할 수 없습니다.")?
            {
                return Err("작업 공간 메타데이터는 백업 SQL로 변환할 수 없습니다.".into());
            }
        }
    }
    let output = NewFile::stage(&input.destination, Some("sql"), ".stackport-archive-sql-")?;
    let source_sha256 = backup_artifact::measure(&archive, || job.check())?.sha256;
    if expected.as_ref().is_some_and(|hash| hash != &source_sha256) {
        return Err("원본 백업 파일의 지문이 실행 기록과 다릅니다.".into());
    }
    archive
        .seek(SeekFrom::Start(0))
        .map_err(|_| "백업 파일의 시작 위치로 이동할 수 없습니다.")?;
    let last_update = Cell::new(Instant::now());
    let staged = output.writer()?;
    let check = || {
        job.check()?;
        if last_update.get().elapsed() >= Duration::from_millis(250) {
            let bytes = staged
                .metadata()
                .map_err(|_| "변환 파일의 크기를 확인할 수 없습니다.")?
                .len();
            progress(BackupSqlProgress::Converting {
                bytes_written: bytes.to_string(),
            });
            last_update.set(Instant::now());
        }
        Ok(())
    };
    progress(BackupSqlProgress::Converting {
        bytes_written: "0".into(),
    });
    let tool_version = match engine {
        Engine::Postgres => {
            postgres::generate_backup_sql(&archive, output.writer()?, input.contents, &check)?
        }
        Engine::Sqlite => sqlite::generate(
            source_path,
            &archive,
            output.writer()?,
            input.contents,
            job.interruption(),
            &check,
        )?,
    };

    progress(BackupSqlProgress::Hashing);
    let size_bytes = staged
        .metadata()
        .map_err(|_| "변환 파일의 크기를 확인할 수 없습니다.")?
        .len();
    if size_bytes == 0 {
        return Err("변환 도구가 SQL을 출력하지 않았습니다.".into());
    }
    let sha256 = backup_artifact::measure(&staged, || job.check())?.sha256;
    drop(staged);
    job.start_saving()?;
    progress(BackupSqlProgress::Saving);
    output.publish()?;
    Ok(BackupSqlReport {
        path: input.destination,
        size_bytes: size_bytes.to_string(),
        source_sha256,
        sha256,
        tool_version,
        audit_warning: false,
    })
}

fn open_archive(path: &Path) -> Result<File> {
    if !path.is_absolute() || !path.is_file() {
        return Err("백업 파일의 절대 경로를 선택하세요.".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        options.share_mode(FILE_SHARE_READ);
    }
    options.open(path).map_err(|_| {
        "백업 파일을 읽기 전용으로 열 수 없습니다. 사용 중인 쓰기 작업이 있는지 확인하세요.".into()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_active_request_clears_job_and_leaves_no_output() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().join("workspace.sqlite")).unwrap();
        let jobs = BackupSqlJobs::default();
        let id = Uuid::new_v4().to_string();
        let destination = root.path().join("converted.sql");
        let result = jobs.convert(
            &store,
            &id,
            BackupSqlInput {
                source: Source::File {
                    path: root
                        .path()
                        .join("missing.backup")
                        .to_string_lossy()
                        .into_owned(),
                },
                contents: BackupSqlContents::All,
                destination: destination.to_string_lossy().into_owned(),
            },
            |update| {
                assert!(matches!(update, BackupSqlProgress::Checking));
                assert!(!jobs.cancel(&Uuid::new_v4().to_string()).unwrap());
                assert!(jobs.cancel(&id).unwrap());
            },
        );
        assert_eq!(result.err().as_deref(), Some(CANCELLED));
        assert!(!destination.exists());
        assert!(!jobs.cancel(&id).unwrap());
        let database = store.connect().unwrap();
        let operation: String = database
            .query_row(
                "SELECT operation FROM audit_events WHERE correlation_id=?1",
                [&id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(operation, "postgres.backup.sql.cancel");
    }
}

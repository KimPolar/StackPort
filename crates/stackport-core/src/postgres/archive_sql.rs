use super::{backup, restore, PostgresBackupContents};
use crate::{backup_artifact, insert_audit, local_file::NewFile, AuditRecord, Result, Store};
use serde::{Deserialize, Serialize};
use std::{
    cell::Cell,
    fs::{File, OpenOptions},
    io::{Seek, SeekFrom},
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const CANCELLED: &str = "PostgreSQL 백업 SQL 변환을 취소했습니다.";
const TIMED_OUT: &str = "PostgreSQL 백업 SQL 변환이 30분 제한을 초과했습니다.";
const STATE_UNAVAILABLE: &str = "PostgreSQL 백업 SQL 변환 상태를 확인할 수 없습니다.";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Source {
    File { path: String },
    Run { id: String },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostgresArchiveSqlInput {
    source: Source,
    contents: PostgresBackupContents,
    destination: String,
}

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum PostgresArchiveSqlProgress {
    Checking,
    Converting { bytes_written: String },
    Hashing,
    Saving,
}

#[derive(Serialize)]
pub struct PostgresArchiveSqlReport {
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
pub struct PostgresArchiveSqlJobs(Mutex<Option<(Uuid, Phase)>>);

struct Job<'a> {
    state: &'a PostgresArchiveSqlJobs,
    deadline: Instant,
}

impl PostgresArchiveSqlJobs {
    pub fn convert(
        &self,
        store: &Store,
        request: &str,
        input: PostgresArchiveSqlInput,
        progress: impl Fn(PostgresArchiveSqlProgress),
    ) -> Result<PostgresArchiveSqlReport> {
        let id = Uuid::parse_str(request).map_err(|_| "유효한 변환 요청 ID를 확인하세요.")?;
        {
            let mut active = self.0.lock().map_err(|_| STATE_UNAVAILABLE)?;
            if active.is_some() {
                return Err("이미 PostgreSQL 백업을 SQL로 변환하고 있습니다.".into());
            }
            *active = Some((id, Phase::Running));
        }
        let job = Job {
            state: self,
            deadline: Instant::now() + backup::TIME_LIMIT,
        };
        let result = convert(store, input, &job, progress);
        let (operation, outcome) = match &result {
            Ok(_) => ("postgres.backup.sql", "succeeded"),
            Err(error) if error == CANCELLED => ("postgres.backup.sql.cancel", "failed"),
            Err(error) if error == TIMED_OUT => ("postgres.backup.sql.timeout", "failed"),
            Err(_) => ("postgres.backup.sql", "failed"),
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
    store: &Store,
    input: PostgresArchiveSqlInput,
    job: &Job<'_>,
    progress: impl Fn(PostgresArchiveSqlProgress),
) -> Result<PostgresArchiveSqlReport> {
    progress(PostgresArchiveSqlProgress::Checking);
    job.check()?;
    let (source_path, expected) = match input.source {
        Source::File { path } => (path, None),
        Source::Run { id } => {
            let run = store.automation_backup_status(&id)?;
            let (path, hash) = run.postgres_archive()?;
            (path.to_owned(), Some(hash.to_owned()))
        }
    };
    let mut archive = open_archive(&source_path)?;
    let output = NewFile::stage(&input.destination, Some("sql"), ".stackport-archive-sql-")?;
    let source_sha256 = backup_artifact::measure(&archive, || job.check())?.sha256;
    if expected.as_ref().is_some_and(|hash| hash != &source_sha256) {
        return Err("원본 백업 파일의 지문이 실행 기록과 다릅니다.".into());
    }
    archive
        .seek(SeekFrom::Start(0))
        .map_err(|_| "백업 파일의 시작 위치로 이동할 수 없습니다.")?;
    let tools = backup::script_tools(&|| job.check())?;
    let mut tool = backup::command(&tools.directory, "pg_restore.exe");
    tool.args(["--format=custom", "--file=-"])
        .stdin(Stdio::from(
            archive
                .try_clone()
                .map_err(|_| "원본 백업을 변환 도구에서 열 수 없습니다.")?,
        ))
        .stdout(Stdio::from(output.writer()?));
    match input.contents {
        PostgresBackupContents::All => {}
        PostgresBackupContents::Schema => {
            tool.arg("--schema-only");
        }
        PostgresBackupContents::Data => {
            tool.arg("--data-only");
        }
    }
    let last_update = Cell::new(Instant::now());
    let staged = output.writer()?;
    let check = || {
        job.check()?;
        if last_update.get().elapsed() >= Duration::from_millis(250) {
            let bytes = staged
                .metadata()
                .map_err(|_| "변환 파일의 크기를 확인할 수 없습니다.")?
                .len();
            progress(PostgresArchiveSqlProgress::Converting {
                bytes_written: bytes.to_string(),
            });
            last_update.set(Instant::now());
        }
        Ok(())
    };
    progress(PostgresArchiveSqlProgress::Converting {
        bytes_written: "0".into(),
    });
    let child = backup::spawn(&mut tool, &check);
    drop(tool);
    backup::finish(
        child?,
        &check,
        "pg_restore가 아카이브를 SQL로 변환하지 못했습니다. 파일과 덤프 도구 버전을 확인하세요.",
    )?;

    progress(PostgresArchiveSqlProgress::Hashing);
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
    progress(PostgresArchiveSqlProgress::Saving);
    output.publish()?;
    Ok(PostgresArchiveSqlReport {
        path: input.destination,
        size_bytes: size_bytes.to_string(),
        source_sha256,
        sha256,
        tool_version: tools.version,
        audit_warning: false,
    })
}

fn open_archive(source: &str) -> Result<File> {
    let path = Path::new(source);
    if !path.is_absolute() || !path.is_file() {
        return Err("PostgreSQL 백업 파일의 절대 경로를 선택하세요.".into());
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;
        options.share_mode(FILE_SHARE_READ);
    }
    let mut file = options.open(path).map_err(|_| {
        "백업 파일을 읽기 전용으로 열 수 없습니다. 사용 중인 쓰기 작업이 있는지 확인하세요."
    })?;
    restore::check_archive_header(&mut file)?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelling_active_request_clears_job_and_leaves_no_output() {
        let root = tempfile::tempdir().unwrap();
        let store = Store::open(root.path().join("workspace.sqlite")).unwrap();
        let jobs = PostgresArchiveSqlJobs::default();
        let id = Uuid::new_v4().to_string();
        let destination = root.path().join("converted.sql");
        let result = jobs.convert(
            &store,
            &id,
            PostgresArchiveSqlInput {
                source: Source::File {
                    path: root
                        .path()
                        .join("missing.backup")
                        .to_string_lossy()
                        .into_owned(),
                },
                contents: PostgresBackupContents::All,
                destination: destination.to_string_lossy().into_owned(),
            },
            |update| {
                assert!(matches!(update, PostgresArchiveSqlProgress::Checking));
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

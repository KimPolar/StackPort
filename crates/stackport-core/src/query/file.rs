use super::{configure_query, QueryControl, QueryFailure};
use crate::{
    db_error, insert_audit, sql_statement::file_statement, AuditRecord, Profile, Result, Store,
};
use rusqlite::{
    config::DbConfig,
    hooks::{AuthAction, AuthContext, Authorization},
    Batch, Connection, ErrorCode, OpenFlags,
};
use same_file::Handle;
use serde::{Deserialize, Serialize};
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader},
    path::Path,
    sync::Arc,
    time::{Duration, Instant},
};

const READ_WINDOW: usize = 64 * 1024;
pub(crate) const MAX_STATEMENT: usize = 32 * 1024 * 1024;
const RUN_LIMIT: Duration = Duration::from_secs(30 * 60);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SqliteSqlFileInput {
    profile: Profile,
    path: String,
    confirmed: bool,
    confirmation: String,
}

#[derive(Serialize)]
pub struct SqliteSqlFileProgress {
    phase: &'static str,
    bytes_read: String,
    total_bytes: String,
    statements: u64,
    line: u64,
}

#[derive(Serialize)]
pub struct SqliteSqlFileReport {
    status: &'static str,
    transaction: &'static str,
    statements: u64,
    error: Option<Failure>,
    audit_warning: bool,
}

#[derive(Serialize)]
struct Failure {
    #[serde(skip)]
    reason: &'static str,
    line: Option<u64>,
    message: String,
}

impl Failure {
    fn new(message: impl Into<String>) -> Self {
        Self {
            reason: "failed",
            line: None,
            message: message.into(),
        }
    }

    fn query(error: QueryFailure, line: Option<u64>) -> Self {
        let (reason, message) = match error {
            QueryFailure::Cancelled => ("cancelled", "SQL 파일 실행을 중단했습니다.".into()),
            QueryFailure::TimedOut => (
                "timed_out",
                "SQL 파일 실행이 30분 제한을 초과했습니다.".into(),
            ),
            QueryFailure::ParametersRequired(..) => {
                ("failed", "매개변수가 없는 SQL 파일을 선택하세요.".into())
            }
            QueryFailure::Error(message) => ("failed", message),
        };
        Self {
            reason,
            line,
            message,
        }
    }

    fn at(mut self, line: u64) -> Self {
        self.line = Some(line);
        self
    }
}

impl SqliteSqlFileReport {
    fn new(transaction: &'static str, statements: u64, error: Option<Failure>) -> Self {
        let status = error.as_ref().map_or("succeeded", |value| value.reason);
        Self {
            status,
            transaction,
            statements,
            error,
            audit_warning: false,
        }
    }
}

impl Store {
    pub fn execute_sqlite_sql_file(
        &self,
        token: &str,
        input: SqliteSqlFileInput,
        progress: impl Fn(SqliteSqlFileProgress),
    ) -> Result<SqliteSqlFileReport> {
        let guard = self.queries.claim(token)?;
        if !input.confirmed {
            return Err("SQLite 대상 파일과 SQL 파일 출처를 확인하세요.".into());
        }
        let profile = self.current_sqlite_target(&input.profile)?;
        if profile.environment == "PROD" && input.confirmation != "PROD" {
            return Err("운영 SQLite SQL 파일을 실행하려면 PROD를 입력하세요.".into());
        }
        let mut report = execute(
            self,
            &profile,
            Path::new(&input.path),
            &guard.control,
            progress,
        );
        let operation = match report.status {
            "cancelled" => "sqlite.sql.file.cancel",
            "timed_out" => "sqlite.sql.file.timeout",
            _ => "sqlite.sql.file",
        };
        report.audit_warning = self
            .connect()
            .and_then(|db| {
                insert_audit(
                    &db,
                    AuditRecord {
                        correlation_id: token,
                        operation,
                        project_id: Some(&profile.project_id),
                        profile_id: Some(&profile.id),
                        environment: Some(&profile.environment),
                        object_name: None,
                        outcome: if report.status == "succeeded" {
                            "succeeded"
                        } else {
                            "failed"
                        },
                        affected_count: None,
                    },
                )
            })
            .is_err();
        Ok(report)
    }

    fn current_sqlite_target(&self, expected: &Profile) -> Result<Profile> {
        let current = self.profile(&expected.id)?;
        if &current != expected {
            return Err("SQLite 연결이 변경되었습니다. 대상을 다시 확인하세요.".into());
        }
        let db = self.connect()?;
        crate::sql_templates::require_active_project(&db, &current.project_id)?;
        Ok(current)
    }
}

fn execute(
    store: &Store,
    profile: &Profile,
    source: &Path,
    control: &Arc<QueryControl>,
    progress: impl Fn(SqliteSqlFileProgress),
) -> SqliteSqlFileReport {
    let deadline = Instant::now() + RUN_LIMIT;
    let no_transaction = |failure| SqliteSqlFileReport::new("not_started", 0, Some(failure));
    if let Err(error) = control.check_deadline(deadline) {
        return no_transaction(Failure::query(error, None));
    }
    let target = Path::new(&profile.path);
    let (db, identity, mut reader) = match prepare_files(store, source, target) {
        Ok(files) => files,
        Err(error) => return no_transaction(Failure::new(error)),
    };
    send_progress(&reader, 0, "running", &progress);
    if let Err(error) = configure_query(&db, control, deadline) {
        return no_transaction(Failure::query(error, None));
    }
    let first = match reader.next(control, deadline) {
        Ok(Some(statement)) => statement,
        Ok(None) => return no_transaction(Failure::new("실행할 SQL 문장이 없습니다.")),
        Err(error) => return no_transaction(error),
    };
    let dump = matches!(
        directive(&first.0).as_str(),
        "PRAGMA FOREIGN_KEYS=OFF" | "PRAGMA FOREIGN_KEYS = OFF"
    );
    if dump {
        if let Err(error) = db.pragma_update(None, "foreign_keys", false) {
            return no_transaction(Failure::query(control.sqlite_error(error), None));
        }
    }
    if let Err(error) = db.execute_batch("BEGIN IMMEDIATE") {
        return no_transaction(Failure::query(control.sqlite_error(error), None));
    }
    let mut applied = 0;
    let planned = (|| {
        db.pragma_update(None, "defer_foreign_keys", true)
            .map_err(|error| Failure::query(control.sqlite_error(error), None))?;
        ensure_identity(&identity, target).map_err(Failure::new)?;
        db.authorizer(Some(authorize_script));
        apply_file(
            &db,
            &mut reader,
            first,
            &mut applied,
            control,
            deadline,
            &progress,
        )?;
        db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
        if dump {
            let query_error = |error| Failure::query(control.sqlite_error(error), None);
            let mut check = db
                .prepare("PRAGMA main.foreign_key_check")
                .map_err(query_error)?;
            if check
                .query([])
                .map_err(query_error)?
                .next()
                .map_err(query_error)?
                .is_some()
            {
                return Err(Failure::new("SQLite 덤프의 외래 키 검증에 실패했습니다."));
            }
        }
        store.current_sqlite_target(profile).map_err(Failure::new)?;
        ensure_identity(&identity, target).map_err(Failure::new)?;
        control
            .check_deadline(deadline)
            .and_then(|_| control.publishing())
            .map_err(|error| Failure::query(error, None))
    })();
    db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    db.progress_handler(0, None::<fn() -> bool>);
    // A repeated cancel must not interrupt cleanup after the script has stopped.
    if let Ok(mut interrupt) = control.interrupt.lock() {
        interrupt.take();
    }

    let (error, commit_attempted) = match planned {
        Ok(()) => {
            send_progress(&reader, applied, "committing", &progress);
            match db.execute_batch("COMMIT") {
                Ok(()) => return SqliteSqlFileReport::new("committed", applied, None),
                Err(error) => (Failure::new(db_error(error)), true),
            }
        }
        Err(error) => (error, false),
    };
    send_progress(&reader, applied, "rolling_back", &progress);
    let rolled_back = if db.is_autocommit() {
        // INTERRUPT and ON CONFLICT ROLLBACK can end a transaction themselves.
        !commit_attempted
    } else {
        db.execute_batch("ROLLBACK").is_ok() && db.is_autocommit()
    };
    SqliteSqlFileReport::new(
        if rolled_back {
            "rolled_back"
        } else {
            "unknown"
        },
        applied,
        Some(error),
    )
}

fn prepare_files(
    store: &Store,
    source: &Path,
    target: &Path,
) -> Result<(Connection, Handle, Reader)> {
    let identity = Handle::from_file(open_read(target, true)?)
        .map_err(|_| "SQLite 대상 파일을 확인할 수 없습니다.")?;
    if identity
        == Handle::from_path(&store.path).map_err(|_| "작업 공간 파일을 확인할 수 없습니다.")?
    {
        return Err("작업 공간 메타데이터는 SQL 파일 실행 대상으로 사용할 수 없습니다.".into());
    }
    let reader = Reader::open(source)?;
    let db = Connection::open_with_flags(
        target,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
    db.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)
        .map_err(db_error)?;
    db.pragma_update(None, "foreign_keys", true)
        .map_err(db_error)?;
    db.pragma_update(None, "trusted_schema", false)
        .map_err(db_error)?;
    Ok((db, identity, reader))
}

fn ensure_identity(identity: &Handle, target: &Path) -> Result<()> {
    if Handle::from_path(target).is_ok_and(|current| &current == identity) {
        return Ok(());
    }
    Err("대상 SQLite 파일이 바뀌었습니다. 대상 연결을 다시 확인하세요.".into())
}

fn open_read(path: &Path, allow_writes: bool) -> Result<File> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{FILE_SHARE_READ, FILE_SHARE_WRITE};
        options.share_mode(if allow_writes {
            FILE_SHARE_READ | FILE_SHARE_WRITE
        } else {
            FILE_SHARE_READ
        });
    }
    #[cfg(not(windows))]
    let _ = allow_writes;
    options.open(path).map_err(|_| "대상 SQLite 파일 또는 SQL 원본 파일을 열 수 없습니다. 다른 프로그램에서 쓰고 있는지 확인하세요.".into())
}

fn authorize_script(context: AuthContext<'_>) -> Authorization {
    let main = context.database_name == Some("main");
    let allowed = match context.action {
        AuthAction::CreateIndex { .. }
        | AuthAction::CreateTable { .. }
        | AuthAction::CreateTrigger { .. }
        | AuthAction::CreateView { .. }
        | AuthAction::DropIndex { .. }
        | AuthAction::DropTable { .. }
        | AuthAction::DropTrigger { .. }
        | AuthAction::DropView { .. }
        | AuthAction::Insert { .. }
        | AuthAction::Update { .. }
        | AuthAction::Delete { .. }
        | AuthAction::Read { .. }
        | AuthAction::Analyze { .. }
        | AuthAction::Reindex { .. } => main,
        AuthAction::AlterTable { database_name, .. } => database_name == "main",
        AuthAction::Function { function_name } => {
            !function_name.eq_ignore_ascii_case("load_extension")
        }
        AuthAction::Select | AuthAction::Recursive => true,
        AuthAction::Pragma {
            pragma_name,
            pragma_value,
        } => {
            context.database_name.is_none_or(|name| name == "main")
                && ((pragma_name.eq_ignore_ascii_case("encoding") && pragma_value.is_none())
                    || ["user_version", "application_id"]
                        .iter()
                        .any(|name| pragma_name.eq_ignore_ascii_case(name)))
        }
        _ => false,
    };
    if allowed {
        Authorization::Allow
    } else {
        Authorization::Deny
    }
}

fn apply_file(
    db: &Connection,
    reader: &mut Reader,
    first: (String, u64),
    applied: &mut u64,
    control: &QueryControl,
    deadline: Instant,
    progress: &impl Fn(SqliteSqlFileProgress),
) -> std::result::Result<(), Failure> {
    let mut wrapper = Wrapper::Initial;
    let mut last_update = Instant::now();
    let mut initial = Some(first);
    loop {
        let next = match initial.take() {
            Some(statement) => Some(statement),
            None => reader.next(control, deadline)?,
        };
        let Some((text, line)) = next else {
            break;
        };
        if wrapper.consume(&text).map_err(|error| error.at(line))? {
            continue;
        }
        let query_error = |error: rusqlite::Error| {
            let code = match &error {
                rusqlite::Error::SqlInputError { error, .. } => Some(error.code),
                _ => error.sqlite_error_code(),
            };
            if code == Some(ErrorCode::AuthorizationForStatementDenied) {
                return Failure::new("SQLite SQL 파일에서는 대상 DB의 트랜잭션 안에서 허용한 문장만 실행할 수 있습니다.").at(line);
            }
            Failure::query(control.sqlite_error(error), Some(line))
        };
        if text
            .trim_end_matches(';')
            .eq_ignore_ascii_case("PRAGMA encoding='UTF-8'")
        {
            let encoding: String = db
                .pragma_query_value(None, "encoding", |row| row.get(0))
                .map_err(query_error)?;
            if encoding != "UTF-8" {
                return Err(Failure::new(
                    "이 SQL 파일을 실행하려면 UTF-8 SQLite 대상 파일을 선택하세요.",
                )
                .at(line));
            }
            continue;
        }
        // Ask SQLite to confirm that the chunk contains exactly one statement before stepping it.
        let mut prepared = Batch::new(db, &text);
        let Some(mut statement) = prepared.next().map_err(query_error)? else {
            continue;
        };
        if prepared.next().map_err(query_error)?.is_some() {
            return Err(Failure::new("SQL 파일의 문장 경계를 확인할 수 없습니다.").at(line));
        }
        if statement.parameter_count() != 0 {
            return Err(
                Failure::new("SQL 파일의 매개변수는 실행 전에 리터럴 값으로 지정하세요.").at(line),
            );
        }
        let mut rows = statement.query([]).map_err(query_error)?;
        while rows.next().map_err(query_error)?.is_some() {
            control
                .check_deadline(deadline)
                .map_err(|error| Failure::query(error, Some(line)))?;
        }
        if db.is_autocommit() {
            return Err(Failure::new("SQLite가 실행 중 트랜잭션을 종료했습니다.").at(line));
        }
        *applied += 1;
        if last_update.elapsed() >= Duration::from_millis(200) {
            send_progress(reader, *applied, "running", progress);
            last_update = Instant::now();
        }
    }
    if matches!(wrapper, Wrapper::ExpectBegin | Wrapper::Open) {
        return Err(Failure::new(
            "SQLite 덤프의 BEGIN 및 COMMIT 경계를 확인하세요.",
        ));
    }
    if *applied == 0 && !matches!(wrapper, Wrapper::Closed) {
        return Err(Failure::new("실행할 SQL 문장이 없습니다."));
    }
    if reader.bytes != reader.total {
        return Err(Failure::new("SQL 파일의 크기가 실행 중 변경되었습니다."));
    }
    Ok(())
}

enum Wrapper {
    Initial,
    ExpectBegin,
    Bare,
    Open,
    Closed,
}

impl Wrapper {
    // Normal SQLite shell dumps bracket the statements with these directives.
    // They are interpreted as file boundaries; the database transaction remains owned here.
    fn consume(&mut self, sql: &str) -> std::result::Result<bool, Failure> {
        match (&*self, directive(sql).as_str()) {
            (Self::Initial, "PRAGMA FOREIGN_KEYS=OFF" | "PRAGMA FOREIGN_KEYS = OFF") => {
                *self = Self::ExpectBegin
            }
            (Self::Initial | Self::ExpectBegin, "BEGIN" | "BEGIN TRANSACTION") => {
                *self = Self::Open
            }
            (Self::Open, "COMMIT" | "COMMIT TRANSACTION" | "END" | "END TRANSACTION") => {
                *self = Self::Closed
            }
            (Self::ExpectBegin | Self::Closed, _) => {
                return Err(Failure::new(
                    "SQLite 덤프의 BEGIN 및 COMMIT 경계를 확인하세요.",
                ))
            }
            (Self::Initial, _) => {
                *self = Self::Bare;
                return Ok(false);
            }
            _ => return Ok(false),
        }
        Ok(true)
    }
}

fn directive(sql: &str) -> String {
    if sql.len() > 96 {
        return String::new();
    }
    sql.trim()
        .trim_end_matches(';')
        .split_ascii_whitespace()
        .map(str::to_ascii_uppercase)
        .collect::<Vec<_>>()
        .join(" ")
}

struct Reader {
    input: BufReader<File>,
    buffer: Vec<u8>,
    offset: usize,
    eof: bool,
    bytes: u64,
    total: u64,
    line: u64,
}

impl Reader {
    fn open(path: &Path) -> Result<Self> {
        if !path.is_absolute()
            || !path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("sql"))
        {
            return Err(".sql 파일의 절대 경로를 지정하세요.".into());
        }
        let file = open_read(path, false)?;
        let meta = file
            .metadata()
            .map_err(|_| "SQL 파일 크기를 확인할 수 없습니다.")?;
        if !meta.is_file() || meta.len() == 0 {
            return Err("내용이 있는 일반 SQL 파일을 선택하세요.".into());
        }
        Ok(Self {
            input: BufReader::with_capacity(READ_WINDOW, file),
            buffer: Vec::new(),
            offset: 0,
            eof: false,
            bytes: 0,
            total: meta.len(),
            line: 1,
        })
    }

    fn next(
        &mut self,
        control: &QueryControl,
        deadline: Instant,
    ) -> std::result::Result<Option<(String, u64)>, Failure> {
        if self.available().len() < 4 {
            self.fill(READ_WINDOW, control, deadline)?;
        }
        loop {
            control
                .check_deadline(deadline)
                .map_err(|error| Failure::query(error, Some(self.line)))?;
            let input = self.available();
            let text = match std::str::from_utf8(input) {
                Ok(text) => text,
                Err(error) if !self.eof && error.error_len().is_none() => {
                    std::str::from_utf8(&input[..error.valid_up_to()])
                        .map_err(|_| Failure::new("UTF-8 SQL 파일을 선택하세요.").at(self.line))?
                }
                Err(_) => return Err(Failure::new("UTF-8 SQL 파일을 선택하세요.").at(self.line)),
            };
            if let Some(span) = file_statement(text, self.eof) {
                let line = self.line + count_lines(&input[..span.start]);
                let end = span.end;
                let text = text[span].to_owned();
                if text.contains('\0') {
                    return Err(Failure::new("SQL 문장에 NUL 문자가 있습니다.").at(line));
                }
                self.consume(end);
                return Ok(Some((text, line)));
            }
            if self.eof {
                self.consume(input.len());
                return Ok(None);
            }
            if input.len() >= MAX_STATEMENT {
                return Err(Failure::new(
                    "SQL 문장과 앞선 주석은 합쳐서 32 MiB까지 읽을 수 있습니다.",
                )
                .at(self.line));
            }
            self.fill(
                (input.len() * 2).clamp(READ_WINDOW, MAX_STATEMENT),
                control,
                deadline,
            )?;
        }
    }

    fn fill(
        &mut self,
        target: usize,
        control: &QueryControl,
        deadline: Instant,
    ) -> std::result::Result<(), Failure> {
        if self.eof || self.available().len() >= target {
            return Ok(());
        }
        if self.offset > 0 {
            self.buffer.drain(..self.offset);
            self.offset = 0;
        }
        while self.buffer.len() < target {
            control
                .check_deadline(deadline)
                .map_err(|error| Failure::query(error, Some(self.line)))?;
            let bytes = self
                .input
                .fill_buf()
                .map_err(|_| Failure::new("SQL 파일을 읽을 수 없습니다.").at(self.line))?;
            if bytes.is_empty() {
                self.eof = true;
                break;
            }
            let count = bytes.len().min(target - self.buffer.len());
            self.buffer.extend_from_slice(&bytes[..count]);
            self.input.consume(count);
        }
        Ok(())
    }

    fn consume(&mut self, bytes: usize) {
        self.line += count_lines(&self.available()[..bytes]);
        self.bytes += bytes as u64;
        self.offset += bytes;
    }

    fn available(&self) -> &[u8] {
        &self.buffer[self.offset..]
    }
}

fn count_lines(bytes: &[u8]) -> u64 {
    bytes.iter().filter(|&&byte| byte == b'\n').count() as u64
}

fn send_progress(
    reader: &Reader,
    statements: u64,
    phase: &'static str,
    progress: &impl Fn(SqliteSqlFileProgress),
) {
    progress(SqliteSqlFileProgress {
        phase,
        bytes_read: reader.bytes.to_string(),
        total_bytes: reader.total.to_string(),
        statements,
        line: reader.line,
    });
}

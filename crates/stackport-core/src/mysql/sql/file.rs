use super::{
    execution::{kill_query, ScriptError, Status, Transaction, CLEANUP_TIMEOUT, STOP_GRACE},
    open_request_connection, require_identifier, Conn, MysqlManager, OptsBuilder, Queryable, Request,
    Session, SqlMode,
};
use crate::{insert_audit, AuditRecord, Result};
use serde::{Deserialize, Serialize};
use std::{future::Future, path::Path, time::{Duration, Instant}};
use tokio::{sync::oneshot, task::spawn_blocking, time::{sleep, timeout}};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

mod reader;

const RUN_LIMIT: Duration = Duration::from_secs(30 * 60);
const PROGRESS_INTERVAL: Duration = Duration::from_millis(120);
const SESSION_SETTINGS: &str = "SELECT @@SESSION.sql_mode, @@SESSION.character_set_client";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MysqlSqlFileInput {
    path: String,
    database: Option<String>,
    confirmed: bool,
    confirmation: String,
}

#[derive(Serialize)]
pub struct MysqlSqlFileProgress {
    phase: &'static str,
    bytes_read: String,
    total_bytes: String,
    statements: u64,
    line: u64,
}

#[derive(Serialize)]
pub struct MysqlSqlFileReport {
    status: Status,
    transaction: Transaction,
    statements: u64,
    bytes_read: String,
    error: Option<ScriptError>,
    server_interrupted: Option<bool>,
    audit_warning: bool,
}

impl MysqlSqlFileReport {
    fn before_start(status: Status, error: impl Into<String>) -> Self {
        Self {
            status,
            transaction: Transaction::NotStarted,
            statements: 0,
            bytes_read: "0".into(),
            error: Some(ScriptError::input(None, error)),
            server_interrupted: None,
            audit_warning: false,
        }
    }
}

#[derive(Default)]
struct Execution {
    attempted: Option<u64>,
    completed: u64,
}

impl MysqlManager {
    pub async fn execute_sql_file(
        &self,
        id: &str,
        request_id: &str,
        input: MysqlSqlFileInput,
        progress: impl Fn(MysqlSqlFileProgress),
    ) -> Result<MysqlSqlFileReport> {
        let session = self.session(id)?;
        if !input.confirmed {
            return Err("대상 데이터베이스와 SQL 파일을 확인하세요.".into());
        }
        if session.environment == "PROD" && input.confirmation != "PROD" {
            return Err("운영 환경에서 SQL 파일을 실행하려면 PROD를 입력하세요.".into());
        }
        if let Some(database) = input.database.as_deref() {
            require_identifier(database)?;
        }
        let (request, stopped) = Request::claim(&session, request_id, None)?;
        self.session(id)?;
        let mut report = run(&session, &request, input, stopped, progress).await;
        drop(request);
        let store = self.store.clone();
        let request_id = request_id.to_owned();
        let status = report.status;
        let completed = report.statements;
        report.audit_warning = !spawn_blocking(move || {
            let db = store.connect()?;
            insert_audit(&db, AuditRecord {
                correlation_id: &request_id,
                operation: match status {
                    Status::Succeeded | Status::Failed => "mysql.sql.file",
                    Status::Cancelled => "mysql.sql.file.cancel",
                    Status::TimedOut => "mysql.sql.file.timeout",
                },
                project_id: Some(&session.project_id),
                profile_id: Some(&session.profile_id),
                environment: Some(&session.environment),
                object_name: None,
                outcome: if matches!(status, Status::Succeeded) { "succeeded" } else { "failed" },
                affected_count: i64::try_from(completed).ok(),
            })
        })
        .await
        .is_ok_and(|result| result.is_ok());
        Ok(report)
    }
}

async fn run(
    session: &Session,
    active: &Request<'_>,
    input: MysqlSqlFileInput,
    mut stopped: oneshot::Receiver<()>,
    progress: impl Fn(MysqlSqlFileProgress),
) -> MysqlSqlFileReport {
    let deadline = sleep(RUN_LIMIT);
    tokio::pin!(deadline);
    let cancelled = "SQL 파일 실행을 중단했습니다.";
    let timed_out = "SQL 파일 실행이 30분 제한을 초과했습니다.";
    let mut reader = tokio::select! {
        biased;
        _ = &mut stopped => return MysqlSqlFileReport::before_start(Status::Cancelled, cancelled),
        _ = &mut deadline => return MysqlSqlFileReport::before_start(Status::TimedOut, timed_out),
        opened = reader::Reader::open(Path::new(&input.path)) => match opened {
            Ok(reader) => reader,
            Err(error) => return MysqlSqlFileReport::before_start(Status::Failed, error),
        }
    };
    send_progress(&reader, 0, "running", &progress);
    let options = OptsBuilder::from_opts(session.options.clone())
        .db_name(input.database)
        .stmt_cache_size(0)
        .init(vec![super::super::UTF8_SESSION, "SET SESSION autocommit = 1"]);
    let mut connection = tokio::select! {
        biased;
        _ = &mut stopped => return MysqlSqlFileReport::before_start(Status::Cancelled, cancelled),
        _ = &mut deadline => return MysqlSqlFileReport::before_start(Status::TimedOut, timed_out),
        opened = open_request_connection(session, options) => match opened {
            Ok(connection) => connection,
            Err(error) => return MysqlSqlFileReport::before_start(Status::Failed, error),
        }
    };
    let server_id = connection.id();
    let marker = format!("/* StackPort {} */", Uuid::new_v4());
    let stop = CancellationToken::new();
    let mut state = Execution::default();
    let (status, mut error, server_interrupted, ready_for_cleanup) = {
        let execute = execute(&mut connection, &mut reader, &mut state, &marker, &stop, &progress);
        tokio::pin!(execute);
        let interrupted = tokio::select! {
            biased;
            result = &mut execute => match result {
                Ok(()) => None,
                Err(error) => {
                    let status = error.status();
                    let server_interrupted = matches!(error.code, Some(1317 | 1969 | 3024)).then_some(true);
                    Some((status, Some(error), server_interrupted, true))
                }
            },
            _ = &mut stopped => Some(stop_execution(Status::Cancelled, session, server_id, &marker, &stop, &mut execute, cancelled).await),
            _ = &mut deadline => Some(stop_execution(Status::TimedOut, session, server_id, &marker, &stop, &mut execute, timed_out).await),
        };
        interrupted.unwrap_or((Status::Succeeded, None, None, true))
    };
    let mut status = status;
    if !active.begin_publication().unwrap_or(false) && matches!(status, Status::Succeeded) {
        status = Status::Cancelled;
        error = Some(ScriptError::input(None, cancelled));
    }
    let transaction = if state.attempted.is_none() {
        Transaction::NotStarted
    } else {
        send_progress(&reader, state.completed, "rolling_back", &progress);
        if ready_for_cleanup && timeout(CLEANUP_TIMEOUT, connection.query_drop("ROLLBACK AND NO CHAIN NO RELEASE"))
            .await.is_ok_and(|result| result.is_ok())
        {
            Transaction::CleanupConfirmed
        } else {
            if matches!(status, Status::Succeeded) {
                status = Status::Failed;
                error = Some(ScriptError::input(None, "열린 트랜잭션의 롤백을 확인하지 못했습니다."));
            }
            Transaction::Unknown
        }
    };
    if ready_for_cleanup {
        let _ = timeout(CLEANUP_TIMEOUT, connection.disconnect()).await;
    }
    MysqlSqlFileReport {
        status,
        transaction,
        statements: state.completed,
        bytes_read: reader.bytes.to_string(),
        error,
        server_interrupted,
        audit_warning: false,
    }
}

async fn stop_execution(
    status: Status,
    session: &Session,
    server_id: u32,
    marker: &str,
    stop: &CancellationToken,
    execute: impl Future<Output = std::result::Result<(), ScriptError>>,
    message: &str,
) -> (Status, Option<ScriptError>, Option<bool>, bool) {
    stop.cancel();
    let (_, result) = tokio::join!(
        timeout(STOP_GRACE, kill_query(session, server_id, marker)),
        timeout(STOP_GRACE, execute)
    );
    let stopped = matches!(&result, Ok(Err(error)) if error.code == Some(1317));
    let cleanup = result.is_ok();
    let error = result.ok().and_then(std::result::Result::err)
        .unwrap_or_else(|| ScriptError::input(None, message));
    (status, Some(error), Some(stopped), cleanup)
}

async fn execute(
    connection: &mut Conn,
    reader: &mut reader::Reader,
    state: &mut Execution,
    marker: &str,
    stop: &CancellationToken,
    progress: &impl Fn(MysqlSqlFileProgress),
) -> std::result::Result<(), ScriptError> {
    let mut mode = session_mode(connection, marker, None).await?;
    let mut last_update = Instant::now();
    while !stop.is_cancelled() {
        let statement = reader.next(mode).await
            .map_err(|error| ScriptError::input(Some(reader.line), error))?;
        let Some(statement) = statement else {
            if state.completed == 0 {
                return Err(ScriptError::input(None, "실행할 SQL 문장이 없습니다."));
            }
            return Ok(());
        };
        if stop.is_cancelled() {
            break;
        }
        if state.completed == 0 || last_update.elapsed() >= PROGRESS_INTERVAL {
            send_progress(reader, state.completed, "running", progress);
            last_update = Instant::now();
        }
        state.attempted = Some(statement.line);
        connection.query_drop(format!("{marker}\n{}", statement.text)).await
            .map_err(|error| ScriptError::native(Some(statement.line), error))?;
        state.completed += 1;
        if statement.inspect_session && !stop.is_cancelled() {
            mode = session_mode(connection, marker, Some(statement.line)).await?;
        }
    }
    Ok(())
}

async fn session_mode(
    connection: &mut Conn,
    marker: &str,
    line: Option<u64>,
) -> std::result::Result<SqlMode, ScriptError> {
    let settings = connection.query_first::<(String, String), _>(format!("{marker}\n{SESSION_SETTINGS}")).await
        .map_err(|error| ScriptError::native(line, error))?;
    let (mode, charset) = settings.ok_or_else(|| ScriptError::input(line, "MySQL 계열 세션의 SQL 모드와 문자셋을 확인할 수 없습니다."))?;
    if !matches!(charset.as_str(), "utf8mb4" | "utf8mb3" | "utf8") {
        return Err(ScriptError::input(line, "연결의 입력 문자셋이 UTF-8에서 변경되었습니다. SQL 파일의 문자셋 명령을 확인하세요."));
    }
    Ok(SqlMode::parse(&mode))
}

fn send_progress(reader: &reader::Reader, statements: u64, phase: &'static str, publish: &impl Fn(MysqlSqlFileProgress)) {
    publish(MysqlSqlFileProgress {
        phase,
        bytes_read: reader.bytes.to_string(),
        total_bytes: reader.total.to_string(),
        statements,
        line: reader.line,
    });
}

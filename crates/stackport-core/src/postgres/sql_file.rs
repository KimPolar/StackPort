mod reader;

use super::{sql::RunningSqlGuard, sql_range};
use crate::Result;
use bytes::Bytes;
use futures_util::{SinkExt, TryStreamExt};
use native_tls::TlsConnector;
use postgres_native_tls::MakeTlsConnector;
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    time::{Duration, Instant},
};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};
use tokio_postgres::{Client, Error, Transaction};

const RUN_LIMIT: Duration = Duration::from_secs(30 * 60);
const CLEANUP: Duration = Duration::from_secs(6);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PostgresSqlFileInput {
    pub(super) path: String,
    pub(super) confirmed: bool,
    pub(super) confirmation: String,
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub struct PostgresSqlFileProgress {
    phase: &'static str,
    bytes_read: String,
    total_bytes: String,
    statements: u64,
    line: u64,
}

#[derive(Serialize)]
pub struct PostgresSqlFileReport {
    pub(super) status: &'static str,
    transaction: &'static str,
    statements: u64,
    bytes_read: String,
    error: Option<FileError>,
    pub(super) audit_warning: bool,
}

#[derive(Serialize)]
struct FileError {
    line: Option<u64>,
    sql_state: Option<String>,
    message: String,
}

struct Failure {
    status: &'static str,
    error: FileError,
}

impl Failure {
    fn message(status: &'static str, line: Option<u64>, message: impl Into<String>) -> Self {
        Self {
            status,
            error: FileError {
                line,
                sql_state: None,
                message: message.into(),
            },
        }
    }

    fn database(line: Option<u64>, error: Error) -> Self {
        let Some(database) = error.as_db_error() else {
            return Self::message("failed", line, "PostgreSQL 응답을 확인할 수 없습니다.");
        };
        Self {
            status: "failed",
            error: FileError {
                line,
                sql_state: Some(database.code().code().into()),
                message: database.message().chars().take(300).collect(),
            },
        }
    }
}

impl PostgresSqlFileReport {
    pub(super) fn before_start(status: &'static str, message: &'static str) -> Self {
        Self::new(
            "not_started",
            0,
            0,
            Some(Failure::message(status, None, message)),
        )
    }

    fn new(
        transaction: &'static str,
        bytes_read: u64,
        statements: u64,
        reason: Option<Failure>,
    ) -> Self {
        let (status, error) =
            reason.map_or(("succeeded", None), |why| (why.status, Some(why.error)));
        Self {
            status,
            transaction,
            statements,
            bytes_read: bytes_read.to_string(),
            error,
            audit_warning: false,
        }
    }
}

pub(super) async fn run(
    client: &mut Client,
    path: &Path,
    mut stop: watch::Receiver<bool>,
    mut owner_ended: watch::Receiver<bool>,
    tls: TlsConnector,
    active: &RunningSqlGuard<'_>,
    progress: impl Fn(PostgresSqlFileProgress),
) -> PostgresSqlFileReport {
    let deadline = sleep(RUN_LIMIT);
    tokio::pin!(deadline);
    let interrupted = |status, message| Failure::message(status, None, message);
    let cancelled = || interrupted("cancelled", "SQL 파일 실행을 중단했습니다.");
    let timed_out = || interrupted("timed_out", "SQL 파일 실행이 30분 제한을 초과했습니다.");
    let disconnected = || interrupted("failed", "PostgreSQL 작업 공간 연결이 닫혔습니다.");
    let no_transaction = |reason| PostgresSqlFileReport::new("not_started", 0, 0, Some(reason));

    let opened = tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => return no_transaction(cancelled()),
        _ = owner_ended.wait_for(|value| *value) => return no_transaction(disconnected()),
        _ = &mut deadline => return no_transaction(timed_out()),
        opened = reader::Reader::open(path) => opened,
    };
    let mut input = match opened {
        Ok(input) => input,
        Err(error) => return no_transaction(Failure::message("failed", None, error)),
    };
    send_progress(&input, 0, "running", &progress);
    let cancel_query = client.cancel_token();
    let transaction = tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => return no_transaction(cancelled()),
        _ = owner_ended.wait_for(|value| *value) => return no_transaction(disconnected()),
        _ = &mut deadline => return no_transaction(timed_out()),
        transaction = client.build_transaction().read_only(false).start() => transaction,
    };
    let tx = match transaction {
        Ok(tx) => tx,
        Err(error) => return no_transaction(Failure::database(None, error)),
    };
    let mut statements = 0;
    let result = tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => Err((cancelled(), true)),
        _ = owner_ended.wait_for(|value| *value) => Err((disconnected(), true)),
        _ = &mut deadline => Err((timed_out(), true)),
        result = execute(&tx, &mut input, &mut statements, &progress) => result.map_err(|error| (error, false)),
    };
    let outcome =
        |state, reason| PostgresSqlFileReport::new(state, input.bytes, statements, reason);
    match result {
        Ok(()) if !*owner_ended.borrow() && active.begin_publication() => {
            send_progress(&input, statements, "committing", &progress);
            match timeout(CLEANUP, tx.commit()).await {
                Ok(Ok(())) => outcome("committed", None),
                Ok(Err(error)) => outcome("unknown", Some(Failure::database(None, error))),
                Err(_) => outcome(
                    "unknown",
                    Some(Failure::message(
                        "failed",
                        None,
                        "COMMIT 응답 시간이 초과되었습니다.",
                    )),
                ),
            }
        }
        other => {
            send_progress(&input, statements, "rolling_back", &progress);
            let (reason, interrupt_query) = other.err().unwrap_or_else(|| {
                (
                    if *owner_ended.borrow() {
                        disconnected()
                    } else {
                        cancelled()
                    },
                    false,
                )
            });
            if interrupt_query {
                let _ = timeout(
                    CLEANUP,
                    cancel_query.cancel_query(MakeTlsConnector::new(tls)),
                )
                .await;
            }
            let state = if matches!(timeout(CLEANUP, tx.rollback()).await, Ok(Ok(()))) {
                "rolled_back"
            } else {
                "unknown"
            };
            outcome(state, Some(reason))
        }
    }
}

async fn execute(
    tx: &Transaction<'_>,
    input: &mut reader::Reader,
    statements: &mut u64,
    progress: &impl Fn(PostgresSqlFileProgress),
) -> std::result::Result<(), Failure> {
    let mut last_update = Instant::now();
    let settings = tx.prepare(
        "SELECT pg_catalog.current_setting('client_encoding') = 'UTF8' AND pg_catalog.current_setting('standard_conforming_strings') = 'on'",
    ).await.map_err(|error| Failure::database(None, error))?;
    loop {
        let statement = input
            .next()
            .await
            .map_err(|error| Failure::message("failed", Some(input.line), error))?;
        let Some(statement) = statement else {
            break;
        };
        let line = Some(statement.line);
        let is_copy = copy_statement(&statement.text)
            .map_err(|error| Failure::message("failed", line, error))?;
        let valid_settings: bool = tx
            .query_one(&settings, &[])
            .await
            .map_err(|error| Failure::database(line, error))?
            .get(0);
        if !valid_settings {
            return Err(Failure::message(
                "failed",
                line,
                "SQL 파일을 계속 실행하려면 UTF-8과 표준 문자열 설정이 필요합니다.",
            ));
        }
        if is_copy {
            input
                .begin_copy()
                .await
                .map_err(|error| Failure::message("failed", line, error))?;
            let stream = tx
                .copy_in::<_, Bytes>(&statement.text)
                .await
                .map_err(|error| Failure::database(line, error))?;
            tokio::pin!(stream);
            while let Some(bytes) = input
                .copy_chunk()
                .await
                .map_err(|error| Failure::message("failed", Some(input.line), error))?
            {
                stream
                    .as_mut()
                    .send(bytes)
                    .await
                    .map_err(|error| Failure::database(line, error))?;
                update(input, *statements, &mut last_update, progress);
            }
            stream
                .as_mut()
                .finish()
                .await
                .map_err(|error| Failure::database(line, error))?;
        } else {
            // Extended protocol parses exactly one statement before executing it.
            let rows = tx
                .query_raw(
                    &statement.text,
                    std::iter::empty::<&(dyn tokio_postgres::types::ToSql + Sync)>(),
                )
                .await
                .map_err(|error| Failure::database(line, error))?;
            tokio::pin!(rows);
            while rows
                .as_mut()
                .try_next()
                .await
                .map_err(|error| Failure::database(line, error))?
                .is_some()
            {}
        }
        *statements += 1;
        update(input, *statements, &mut last_update, progress);
    }
    if *statements == 0 {
        return Err(Failure::message(
            "failed",
            None,
            "실행할 SQL 문장이 없습니다.",
        ));
    }
    if input.bytes != input.total {
        return Err(Failure::message(
            "failed",
            None,
            "SQL 파일 크기가 실행 중에 변경되었습니다.",
        ));
    }
    Ok(())
}

fn copy_statement(text: &str) -> Result<bool> {
    let mut head = sql_range::head_words(text);
    let first = head.next().unwrap_or_default();
    if [
        b"BEGIN".as_slice(),
        b"START",
        b"COMMIT",
        b"END",
        b"ROLLBACK",
        b"ABORT",
        b"SAVEPOINT",
        b"RELEASE",
    ]
    .iter()
    .any(|word| first.eq_ignore_ascii_case(word))
        || (first.eq_ignore_ascii_case(b"PREPARE")
            && head
                .next()
                .is_some_and(|word| word.eq_ignore_ascii_case(b"TRANSACTION")))
    {
        return Err("SQL 파일에서 트랜잭션을 직접 제어하는 문장은 사용할 수 없습니다.".into());
    }
    if !first.eq_ignore_ascii_case(b"COPY") {
        return Ok(false);
    }
    let mut tail = text.split_ascii_whitespace().rev();
    if tail
        .next()
        .is_some_and(|word| word.eq_ignore_ascii_case("STDIN"))
        && tail
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("FROM"))
    {
        return Ok(true);
    }
    Err("SQL 파일에서는 덤프 형식의 텍스트 COPY FROM STDIN을 지원합니다.".into())
}

fn update(
    input: &reader::Reader,
    statements: u64,
    last_update: &mut Instant,
    progress: &impl Fn(PostgresSqlFileProgress),
) {
    if last_update.elapsed() >= Duration::from_millis(200) {
        send_progress(input, statements, "running", progress);
        *last_update = Instant::now();
    }
}

fn send_progress(
    input: &reader::Reader,
    statements: u64,
    phase: &'static str,
    progress: &impl Fn(PostgresSqlFileProgress),
) {
    progress(PostgresSqlFileProgress {
        phase,
        bytes_read: input.bytes.to_string(),
        total_bytes: input.total.to_string(),
        statements,
        line: input.line,
    });
}

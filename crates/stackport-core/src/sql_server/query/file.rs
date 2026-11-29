use super::{
    connect, finish_transaction, query_id, sql_error, Attention, Error, Manager, QueryError,
    Registration, Session, SqlClient, Status, Transaction, CANCEL_TIMEOUT, TIMEOUT,
};
use crate::{insert_audit, AuditRecord, Result, SqlFileEncoding};
use futures_util::TryStreamExt;
use serde::{Deserialize, Serialize};
use std::{path::Path, time::Duration};
use tokio::{
    task::spawn_blocking,
    time::{sleep_until, timeout, Instant},
};
use tokio_util::sync::CancellationToken;

mod reader;

const RUN_LIMIT: Duration = Duration::from_secs(30 * 60);
const CLEANUP_LIMIT: Duration = Duration::from_secs(2);
const UPDATE_INTERVAL: Duration = Duration::from_millis(120);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileInput {
    path: String,
    encoding: Option<SqlFileEncoding>,
    confirmed: bool,
    confirmation: String,
}

#[derive(Serialize)]
pub struct FileProgress {
    phase: &'static str,
    bytes_read: String,
    total_bytes: String,
    statements: u64,
    line: u64,
}

#[derive(Serialize)]
pub struct FileReport {
    status: Status,
    transaction: Transaction,
    statements: u64,
    bytes_read: String,
    error: Option<QueryError>,
    attention: Option<Attention>,
    audit_warning: bool,
}

impl FileReport {
    fn new() -> Self {
        Self {
            status: Status::Succeeded,
            transaction: Transaction::NotStarted,
            statements: 0,
            bytes_read: "0".into(),
            error: None,
            attention: None,
            audit_warning: false,
        }
    }

    fn fail(&mut self, line: Option<u64>, message: impl Into<String>) {
        self.status = Status::Failed;
        self.error = Some(QueryError {
            message: message.into(),
            code: None,
            line,
            procedure: None,
        });
    }

    fn interrupt(&mut self, status: Status, attention: Attention) {
        self.status = status;
        self.attention = Some(attention);
    }
}

impl Manager {
    pub async fn execute_file(
        &self,
        id: &str,
        request_id: &str,
        input: FileInput,
        progress: impl Fn(FileProgress),
    ) -> Result<FileReport> {
        let request_id = query_id(request_id)?;
        let session = self.session(id)?;
        if !input.confirmed {
            return Err("대상 데이터베이스와 SQL 파일을 확인하세요.".into());
        }
        if session.profile.settings.environment == "PROD" && input.confirmation != "PROD" {
            return Err("운영 환경에서 SQL 파일을 실행하려면 PROD를 입력하세요.".into());
        }
        let (registration, stop) = Registration::claim(&session, request_id)?;
        let mut outcome = run(&session, &registration, &stop, input, progress).await?;
        drop(registration);
        let store = self.store.clone();
        let profile = session.profile.clone();
        let status = outcome.status;
        let completed = outcome.statements;
        outcome.audit_warning = !spawn_blocking(move || {
            let db = store.connect()?;
            insert_audit(
                &db,
                AuditRecord {
                    correlation_id: &request_id.to_string(),
                    operation: match status {
                        Status::Succeeded | Status::Failed => "sql_server.sql.file",
                        Status::Cancelled => "sql_server.sql.file.cancel",
                        Status::TimedOut => "sql_server.sql.file.timeout",
                    },
                    project_id: Some(&profile.project_id),
                    profile_id: Some(&profile.id),
                    environment: Some(&profile.settings.environment),
                    object_name: None,
                    outcome: if matches!(status, Status::Succeeded) {
                        "succeeded"
                    } else {
                        "failed"
                    },
                    affected_count: i64::try_from(completed).ok(),
                },
            )
        })
        .await
        .is_ok_and(|result| result.is_ok());
        Ok(outcome)
    }
}

async fn run(
    session: &Session,
    registration: &Registration<'_>,
    stop: &CancellationToken,
    input: FileInput,
    progress: impl Fn(FileProgress),
) -> Result<FileReport> {
    let deadline = Instant::now() + RUN_LIMIT;
    let mut outcome = FileReport::new();
    let mut reader = tokio::select! {
        biased;
        _ = stop.cancelled() => {
            outcome.interrupt(Status::Cancelled, Attention::NotSent);
            return Ok(outcome);
        }
        _ = sleep_until(deadline) => {
            outcome.interrupt(Status::TimedOut, Attention::NotSent);
            return Ok(outcome);
        }
        opened = reader::Reader::open(Path::new(&input.path), input.encoding) => match opened {
            Ok(reader) => reader,
            Err(error) => { outcome.fail(None, error); return Ok(outcome); }
        },
    };
    publish(&reader, 0, "running", &progress);
    let Some(auth) = session.operation_auth()? else {
        outcome.interrupt(Status::Cancelled, Attention::NotSent);
        return Ok(outcome);
    };
    let mut client = tokio::select! {
        biased;
        _ = stop.cancelled() => {
            outcome.interrupt(Status::Cancelled, Attention::NotSent);
            return Ok(outcome);
        }
        _ = sleep_until(deadline) => {
            outcome.interrupt(Status::TimedOut, Attention::NotSent);
            return Ok(outcome);
        }
        opened = timeout(TIMEOUT, connect(&session.profile.settings, auth)) => match opened {
            Ok(Ok(client)) => client,
            Ok(Err(error)) => { outcome.fail(None, error); return Ok(outcome); }
            Err(_) => { outcome.interrupt(Status::TimedOut, Attention::NotSent); return Ok(outcome); }
        },
    };
    let mut can_cleanup = true;
    let mut last_update = Instant::now();
    'file: loop {
        let next = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(Status::Cancelled),
            _ = sleep_until(deadline) => Err(Status::TimedOut),
            batch = reader.next() => Ok(batch),
        };
        let batch = match next {
            Ok(Ok(Some(batch))) => batch,
            Ok(Ok(None)) => {
                if outcome.statements == 0 {
                    outcome.fail(None, "실행할 SQL Server 배치가 없습니다.");
                }
                break;
            }
            Ok(Err(error)) => {
                outcome.fail(Some(reader.line), error);
                break;
            }
            Err(status) => {
                outcome.interrupt(status, Attention::NotSent);
                break;
            }
        };
        for _ in 0..batch.repeat {
            if outcome.statements == 0 || last_update.elapsed() >= UPDATE_INTERVAL {
                publish(&reader, outcome.statements, "running", &progress);
                last_update = Instant::now();
            }
            let mut dispatched = false;
            let run = async {
                dispatched = true;
                drain_batch(&mut client, &batch.sql).await
            };
            let result = tokio::select! {
                biased;
                _ = stop.cancelled() => Err(Status::Cancelled),
                _ = sleep_until(deadline) => Err(Status::TimedOut),
                result = run => Ok(result),
            };
            if dispatched {
                outcome.transaction = Transaction::Unknown;
            }
            match result {
                Ok(Ok(())) => outcome.statements += 1,
                Ok(Err(error)) => {
                    can_cleanup = matches!(&error, Error::Server(_));
                    outcome.status = Status::Failed;
                    outcome.error = Some(sql_error(error, batch.first_line, false));
                    break 'file;
                }
                Err(status) => {
                    let attention = if !dispatched {
                        Attention::NotSent
                    } else if matches!(
                        timeout(CANCEL_TIMEOUT, client.cancel_query()).await,
                        Ok(Ok(()))
                    ) {
                        Attention::Confirmed
                    } else {
                        can_cleanup = false;
                        Attention::Unconfirmed
                    };
                    outcome.interrupt(status, attention);
                    break 'file;
                }
            }
        }
    }
    if registration.stop_accepting_cancel() && matches!(outcome.status, Status::Succeeded) {
        outcome.interrupt(Status::Cancelled, Attention::NotSent);
    }
    if matches!(outcome.transaction, Transaction::Unknown) {
        publish(&reader, outcome.statements, "rolling_back", &progress);
        if can_cleanup {
            outcome.transaction = timeout(CLEANUP_LIMIT, finish_transaction(&mut client))
                .await
                .ok()
                .and_then(std::result::Result::ok)
                .unwrap_or(Transaction::Unknown);
        }
        if matches!(outcome.transaction, Transaction::Unknown)
            && matches!(outcome.status, Status::Succeeded)
        {
            outcome.fail(
                None,
                "파일 실행 후 열린 트랜잭션의 상태를 확인하지 못했습니다.",
            );
        }
    }
    outcome.bytes_read = reader.bytes.to_string();
    Ok(outcome)
}

async fn drain_batch(client: &mut SqlClient, sql: &str) -> tiberius::Result<()> {
    let mut stream = client.simple_query(sql).await?;
    while stream.try_next().await?.is_some() {}
    Ok(())
}

fn publish(
    reader: &reader::Reader,
    statements: u64,
    phase: &'static str,
    callback: &impl Fn(FileProgress),
) {
    callback(FileProgress {
        phase,
        bytes_read: reader.bytes.to_string(),
        total_bytes: reader.total.to_string(),
        statements,
        line: reader.line,
    });
}

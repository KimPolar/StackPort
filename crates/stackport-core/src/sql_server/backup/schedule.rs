use super::{
    backup_destination, can_verify, capabilities, check_destination, execute, new_active, BackupPreview, Failure, Phase, Plan, Work,
    ATTENTION_TIME, CAPABILITIES, DESTINATION, VERIFY_INCOMPLETE, VERIFY_PERMISSION,
};
use crate::{
    backup_schedule::{BackupRunFailure, RunControl, ServerArtifact, Stop},
    db_profiles, insert_audit, sql_server::{authentication, connect, query_error, Authentication, Password, Profile, ProfileSettings, SqlClient, TIMEOUT},
    AuditRecord, Result, Store,
};
use std::sync::atomic::Ordering;
use tokio::time::{timeout, Instant};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) struct VerifiedServerBackup {
    pub(crate) artifact: ServerArtifact,
    pub(crate) bytes: Option<u64>,
    pub(crate) warning: Option<String>,
}

pub(crate) fn confirm_plan(profile: &Profile, confirmation: &str) -> Result<()> {
    if profile.settings.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
    }
    if profile.settings.database.is_empty() {
        return Err("SQL Server 연결 설정에 백업할 데이터베이스를 지정하세요.".into());
    }
    Ok(())
}

fn runtime() -> Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_current_thread().enable_all().build()
        .map_err(|_| "SQL Server 백업 실행을 준비할 수 없습니다.".into())
}

async fn connect_plan(store: &Store, profile: &Profile) -> Result<SqlClient> {
    let password = if matches!(profile.settings.authentication, Authentication::Windows) {
        Zeroizing::new(String::new())
    } else {
        store.saved_native_db_password(profile, "SQL Server")?
            .ok_or("현재 SQL Server 연결 설정에 저장한 암호가 없습니다.")?
    };
    let auth = authentication(&profile.settings, &Password(password))?;
    timeout(TIMEOUT, connect(&profile.settings, auth)).await
        .map_err(|_| "SQL Server 백업 연결 시간이 초과되었습니다.")?
}

pub(crate) fn inspect_plan_source(store: &Store, profile: &Profile, directory: &str, compression: bool) -> Result<u64> {
    let path = backup_destination(directory, &format!("stackport-{}.bak", Uuid::new_v4().simple()))?;
    runtime()?.block_on(async {
        let mut client = connect_plan(store, profile).await?;
        timeout(TIMEOUT, async {
            let row = client.simple_query(CAPABILITIES).await.map_err(query_error)?
                .into_row().await.map_err(query_error)?.ok_or("SQL Server 백업 정보를 읽을 수 없습니다.")?;
            let capability = capabilities(&row)?;
            if profile.settings.database != capability.database || !capability.disk_supported || !capability.can_backup {
                return Err("서버의 온라인 사용자 DB와 BACKUP DATABASE 권한을 확인하세요.".into());
            }
            if compression && !capability.compression_supported {
                return Err("현재 SQL Server 에디션에서 압축 백업을 만들 수 없습니다.".into());
            }
            if !can_verify(&mut client).await.map_err(|error| error.backup_message(true))? {
                return Err(VERIFY_PERMISSION.into());
            }
            let row = client.query(DESTINATION, &[&path]).await.map_err(query_error)?
                .into_row().await.map_err(query_error)?.ok_or("SQL Server 백업 폴더를 확인할 수 없습니다.")?;
            check_destination(&row).map_err(|error| error.backup_message(false))?;
            capability.estimated_bytes.ok_or_else(|| "SQL Server 원본 데이터베이스 할당량을 확인할 수 없습니다.".into())
        }).await.map_err(|_| "SQL Server 백업 계획 확인 시간이 초과되었습니다.")?
    })
}

impl Store {
    pub(crate) fn execute_sql_server_backup(
        &self, profile_id: &str, revision: i64, destination: &str, compression: bool, id: Uuid, control: &RunControl,
    ) -> std::result::Result<VerifiedServerBackup, BackupRunFailure> {
        let setup_error = |message| BackupRunFailure { status: "failed", message, safe_to_retry: true };
        let db = self.connect().map_err(setup_error)?;
        let profile = db_profiles::current::<ProfileSettings>(&db, profile_id, revision).map_err(setup_error)?;
        let database = &profile.settings.database;
        let request = id.to_string();
        let audit = |operation, outcome| insert_audit(&db, AuditRecord {
            correlation_id: &request, operation, project_id: Some(&profile.project_id), profile_id: Some(profile_id),
            environment: Some(&profile.settings.environment), object_name: None, outcome, affected_count: None,
        });
        audit("sql_server.backup.schedule", "started").map_err(setup_error)?;
        let active = new_active(id);
        let result = runtime().map_err(setup_error)?.block_on(async {
            let mut client = tokio::select! {
                biased;
                stop = control.wait_stopped() => return Err(stopped(stop, false, false)),
                client = connect_plan(self, &profile) => client.map_err(setup_error)?,
            };
            let name = format!("stackport-{}", id.simple());
            let work = Work::Backup(Plan {
                preview: BackupPreview { token: String::new(), database: database.clone(), path: destination.into(),
                    compression, verify_after_write: true, estimated_bytes: None, expires_seconds: 0 },
                backup_name: name.clone(), expires: Instant::now(),
            });
            tokio::select! {
                biased;
                stop = control.wait_stopped() => {
                    let phase = active.phase.load(Ordering::Acquire);
                    let confirmed = matches!(timeout(ATTENTION_TIME, client.cancel_query()).await, Ok(Ok(())));
                    Err(stopped(stop, phase != Phase::Preparing as u8, confirmed && phase == Phase::Writing as u8))
                }
                result = execute(&mut client, &active, &work) => match result {
                    Ok(Some(set)) => Ok(VerifiedServerBackup {
                        artifact: ServerArtifact { set_id: set.id, set_name: name, engine_version: set.source_version },
                        bytes: set.written_bytes, warning: None,
                    }),
                    Ok(None) => Err(BackupRunFailure { status: "interrupted", message: VERIFY_INCOMPLETE.into(), safe_to_retry: false }),
                    Err(error) => {
                        let phase = active.phase.load(Ordering::Acquire);
                        let safe = phase == Phase::Preparing as u8;
                        let writing = phase == Phase::Writing as u8;
                        let needs_review = !safe && (!writing || !matches!(&error, Failure::Server(tiberius::error::Error::Server(_))));
                        let message = match (needs_review, writing) {
                            (true, true) => "SQL Server의 백업 쓰기 결과를 확인할 수 없습니다. 서버 파일과 작업 상태를 확인하세요.".into(),
                            (true, false) => format!("{VERIFY_INCOMPLETE} {}", error.backup_message(true)),
                            (false, _) => error.backup_message(false).into(),
                        };
                        Err(BackupRunFailure {
                            status: if needs_review { "interrupted" } else { "failed" },
                            message, safe_to_retry: safe,
                        })
                    }
                },
            }
        });
        let _ = control.finish();
        let operation = match &result {
            Err(error) if error.status == "interrupted" => "sql_server.backup.schedule.unconfirmed",
            Err(error) if error.status == "cancelled" => "sql_server.backup.schedule.cancel",
            Err(error) if error.status == "timed_out" => "sql_server.backup.schedule.timeout",
            _ => "sql_server.backup.schedule",
        };
        let warning = audit(operation, if result.is_ok() { "succeeded" } else { "failed" }).err()
            .map(|_| "SQL Server 백업 작업 기록을 저장할 수 없습니다.".into());
        result.map(|mut report| { report.warning = warning; report })
    }
}

fn stopped(stop: Stop, write_started: bool, confirmed_abort: bool) -> BackupRunFailure {
    let status = if write_started && !confirmed_abort {
        "interrupted"
    } else if stop == Stop::Cancelled {
        "cancelled"
    } else {
        "timed_out"
    };
    let message = if write_started {
        "백업 작업이 중단되었습니다. SQL Server에서 .bak 파일과 작업 결과를 확인하세요.".into()
    } else {
        stop.message().into()
    };
    BackupRunFailure { status, message, safe_to_retry: !write_started }
}

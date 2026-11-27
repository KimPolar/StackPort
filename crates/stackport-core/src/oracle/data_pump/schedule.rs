use super::{
    audit, connect, export_scope, query_error, run_export, validate_filename, verification, Connection,
    Directory, Job, PumpContent, PumpPreview, Status,
};
use crate::{
    backup_schedule::{BackupRunFailure, RunControl, ServerArtifact, Stop, VerifiedServerBackup},
    oracle::{connection_config, Password, Profile},
    Result, Store,
};
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, AtomicI32};
use tempfile::TempDir;
use uuid::Uuid;

#[derive(Clone, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BackupScope {
    pub(crate) schema: String,
    pub(crate) name: String,
    pub(crate) path: String,
}

impl BackupScope {
    pub(crate) fn destination(&self, filename: &str) -> Result<String> {
        validate_filename(filename)?;
        let separator = if self.path.ends_with(['/', '\\']) {
            ""
        } else if self.path.starts_with('/') {
            "/"
        } else {
            "\\"
        };
        Ok(format!("{}{separator}{filename}", self.path))
    }
}

#[derive(Serialize)]
pub struct BackupSource {
    pub(crate) scope: BackupScope,
    pub(crate) estimated_bytes: u64,
}

pub(crate) fn confirm_backup_plan(profile: &Profile, confirmation: &str) -> Result<()> {
    if profile.settings.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

fn connect_saved(store: &Store, profile: &Profile) -> Result<(Connection, Option<TempDir>)> {
    let password = store.saved_native_db_password(profile, "Oracle")?
        .ok_or("현재 Oracle 연결 설정에 저장한 암호가 없습니다.")?;
    let config = connection_config(&profile.settings, &Password(password))?;
    connect(&profile.settings, config)
}

fn checked_scope(connection: &Connection, name: &str) -> Result<(BackupScope, Directory)> {
    let (schema, directory) = export_scope(connection, name)?;
    verification::check_scope(connection, &directory)?;
    let scope = BackupScope { schema, name: directory.name.clone(), path: directory.path.clone() };
    Ok((scope, directory))
}

pub(crate) fn inspect_backup_source(store: &Store, profile: &Profile, name: &str) -> Result<BackupSource> {
    let (connection, _wallet) = connect_saved(store, profile)?;
    let (scope, _) = checked_scope(&connection, name)?;
    let row = connection.query_row("SELECT NVL(SUM(bytes),0) FROM user_segments", &[]).map_err(query_error)?;
    let size = row.get::<i64>(0).map_err(query_error)?;
    let estimated_bytes = u64::try_from(size).map_err(|_| "Oracle 원본 스키마의 할당량을 확인할 수 없습니다.")?;
    Ok(BackupSource { scope, estimated_bytes })
}

impl Store {
    pub(crate) fn execute_oracle_backup(
        &self, profile_id: &str, revision: i64, scope: &BackupScope, filename: String, id: Uuid, control: &RunControl,
    ) -> std::result::Result<VerifiedServerBackup, BackupRunFailure> {
        let prepare_failed = |message| {
            let status = match control.stopped() {
                Some(Stop::TimedOut) => "timed_out",
                Some(Stop::Cancelled) => "cancelled",
                None => "failed",
            };
            BackupRunFailure { status, message, safe_to_retry: true }
        };
        control.check().map_err(prepare_failed)?;
        validate_filename(&filename).map_err(prepare_failed)?;
        let profile = self.oracle_profile(profile_id, revision).map_err(prepare_failed)?;
        let request = id.to_string();
        audit(self, &profile, &request, "oracle.backup.schedule", "started").map_err(prepare_failed)?;
        let result = (|| {
            let (connection, _wallet) = connect_saved(self, &profile).map_err(prepare_failed)?;
            let (actual, directory) = checked_scope(&connection, &scope.name).map_err(prepare_failed)?;
            if &actual != scope {
                return Err(prepare_failed("Oracle 스키마 또는 디렉터리 경로가 변경되었습니다. 백업 계획을 다시 검토하세요.".into()));
            }
            control.check().map_err(prepare_failed)?;
            let engine_version = connection.version().map_err(query_error).map_err(prepare_failed)?.to_string();
            let name = format!("SP_EXP_{}", &id.simple().to_string()[..22]).to_ascii_uppercase();
            let preview = PumpPreview { token: String::new(), schema: actual.schema, directory, filename,
                job: name.clone(), content: PumpContent::All, verify_checksum: true, expires_seconds: 0 };
            let job = Job { id, stop: AtomicBool::new(false), started: AtomicBool::new(false),
                verifying: AtomicBool::new(false), percent: AtomicI32::new(-1),
                deadline: None, control: Some(control.clone()) };
            let outcome = run_export(&connection, preview, &job);
            if let Some(header) = outcome.verified_dump {
                let set_id = Uuid::parse_str(&header.guid).map_err(|_| unconfirmed("Oracle 덤프 세트 ID를 확인할 수 없습니다."))?;
                let bytes = header.size_bytes.parse::<u64>().map_err(|_| unconfirmed("Oracle 덤프 크기를 확인할 수 없습니다."))?;
                return Ok(VerifiedServerBackup { artifact: ServerArtifact { set_id, set_name: name, engine_version },
                    bytes: Some(bytes), warning: None });
            }
            if matches!(outcome.status, Status::Unconfirmed | Status::Succeeded) {
                return Err(unconfirmed(outcome.message.unwrap_or("Oracle 덤프 파일의 체크섬 검증 결과를 확인할 수 없습니다.")));
            }
            let (status, message) = match outcome.status {
                Status::Cancelled => ("cancelled", "Oracle 서버에서 백업을 중단했습니다."),
                Status::TimedOut => ("timed_out", "제한 시간이 초과되어 Oracle 서버에서 백업을 중단했습니다."),
                Status::CompletedWithErrors => ("failed", "Oracle 내보내기에 오류가 발생했습니다. 서버 파일과 작업 상태를 확인하세요."),
                _ => ("failed", "Oracle 서버에서 백업을 완료할 수 없습니다."),
            };
            Err(BackupRunFailure { status, message: outcome.message.unwrap_or(message).into(), safe_to_retry: false })
        })();
        let _ = control.finish();
        let operation = match result.as_ref().err().map(|error| error.status) {
            Some("interrupted") => "oracle.backup.schedule.unconfirmed",
            Some("cancelled") => "oracle.backup.schedule.cancel",
            Some("timed_out") => "oracle.backup.schedule.timeout",
            _ => "oracle.backup.schedule",
        };
        let warning = audit(self, &profile, &request, operation, if result.is_ok() { "succeeded" } else { "failed" })
            .err().map(|_| "Oracle 백업 작업 기록을 저장할 수 없습니다.".into());
        result.map(|mut report| { report.warning = warning; report })
    }
}

fn unconfirmed(message: &'static str) -> BackupRunFailure {
    BackupRunFailure { status: "interrupted", message: message.into(), safe_to_retry: false }
}

use super::SftpTransferOutcome;
use crate::{insert_audit, AuditRecord, Result, SshProfile, Store};
use serde::Serialize;

#[derive(Serialize)]
pub struct SftpTransferReport {
    #[serde(flatten)]
    outcome: SftpTransferOutcome,
    audit_warning: Option<&'static str>,
}

#[derive(Clone, Copy)]
pub(super) enum FileOperation {
    Download,
    Upload,
    Overwrite,
    CreateFolder,
    Rename,
    Chmod,
    Chown,
    Move,
    Copy,
    ArchiveCreate,
    ArchiveExtract,
    Delete,
    DeleteBatch,
    Edit,
    EditedCopy,
    Synchronize,
    SynchronizeDelete,
}

impl FileOperation {
    fn name(self, cancelled: bool) -> &'static str {
        match (self, cancelled) {
            (Self::Download, false) => "sftp.download",
            (Self::Download, true) => "sftp.download.cancel",
            (Self::Upload, false) => "sftp.upload",
            (Self::Upload, true) => "sftp.upload.cancel",
            (Self::Overwrite, false) => "sftp.overwrite",
            (Self::Overwrite, true) => "sftp.overwrite.cancel",
            (Self::CreateFolder, _) => "sftp.mkdir",
            (Self::Rename, _) => "sftp.rename",
            (Self::Chmod, _) => "sftp.chmod",
            (Self::Chown, _) => "sftp.chown",
            (Self::Move, _) => "sftp.move",
            (Self::Copy, false) => "sftp.copy",
            (Self::Copy, true) => "sftp.copy.cancel",
            (Self::ArchiveCreate, false) => "sftp.archive.create",
            (Self::ArchiveCreate, true) => "sftp.archive.create.cancel",
            (Self::ArchiveExtract, false) => "sftp.archive.extract",
            (Self::ArchiveExtract, true) => "sftp.archive.extract.cancel",
            (Self::Delete, _) => "sftp.delete",
            (Self::DeleteBatch, _) => "sftp.delete.batch",
            (Self::Edit, false) => "sftp.edit",
            (Self::Edit, true) => "sftp.edit.cancel",
            (Self::EditedCopy, false) => "sftp.edit.copy",
            (Self::EditedCopy, true) => "sftp.edit.copy.cancel",
            (Self::Synchronize, false) => "sftp.sync",
            (Self::Synchronize, true) => "sftp.sync.cancel",
            (Self::SynchronizeDelete, false) => "sftp.sync.delete",
            (Self::SynchronizeDelete, true) => "sftp.sync.delete.cancel",
        }
    }
}

pub(super) struct FileAudit {
    store: Store,
    profile: Option<SshProfile>,
    correlation_id: String,
    operation: FileOperation,
}

impl FileAudit {
    pub(super) async fn start(
        store: &Store,
        profile: Option<&SshProfile>,
        correlation_id: &str,
        operation: FileOperation,
    ) -> Result<Self> {
        let audit = Self {
            store: store.clone(),
            profile: profile.cloned(),
            correlation_id: correlation_id.to_owned(),
            operation,
        };
        const ERROR: &str = "작업 시작 기록을 저장할 수 없습니다. 작업 공간을 확인하세요.";
        tokio::task::spawn_blocking(move || {
            audit.record("started", false, None).map_err(|_| ERROR)?;
            Ok::<_, &str>(audit)
        })
        .await
        .map_err(|_| ERROR)?
        .map_err(String::from)
    }

    pub(super) async fn finish_transfer(
        self,
        result: Result<SftpTransferOutcome>,
    ) -> Result<SftpTransferReport> {
        let cancelled = matches!(&result, Ok(SftpTransferOutcome::Cancelled { .. }));
        let succeeded =
            result.is_ok() && !matches!(&result, Ok(SftpTransferOutcome::ResumeReady { .. }));
        let count = match &result {
            Ok(SftpTransferOutcome::Saved { .. }) => Some(1),
            Ok(SftpTransferOutcome::Skipped { .. }) => Some(0),
            _ => None,
        };
        let (outcome, audit_warning) = self
            .finish_with_count(result, cancelled, count, succeeded)
            .await?;
        Ok(SftpTransferReport {
            outcome,
            audit_warning,
        })
    }

    pub(super) async fn finish<T>(
        self,
        result: Result<T>,
        cancelled: bool,
    ) -> Result<(T, Option<&'static str>)> {
        let succeeded = result.is_ok();
        let count = (succeeded && !cancelled).then_some(1);
        self.finish_with_count(result, cancelled, count, succeeded)
            .await
    }

    async fn finish_with_count<T>(
        self,
        result: Result<T>,
        cancelled: bool,
        count: Option<i64>,
        succeeded: bool,
    ) -> Result<(T, Option<&'static str>)> {
        let status = if succeeded { "succeeded" } else { "failed" };
        let written = matches!(
            tokio::task::spawn_blocking(move || self.record(status, cancelled, count)).await,
            Ok(Ok(()))
        );
        let warning = "작업 결과의 기록을 저장하지 못했습니다.";
        match result {
            Ok(outcome) => Ok((outcome, (!written).then_some(warning))),
            Err(error) if !written => Err(format!("{error} {warning}")),
            Err(error) => Err(error),
        }
    }

    pub(super) async fn finish_batch(
        self,
        success: bool,
        applied: usize,
        stopped: bool,
    ) -> Option<&'static str> {
        let outcome = if success { "succeeded" } else { "failed" };
        let written = matches!(
            tokio::task::spawn_blocking(move || self.record(
                outcome,
                stopped,
                Some(applied as i64)
            ))
            .await,
            Ok(Ok(()))
        );
        (!written).then_some("작업 결과의 기록을 저장하지 못했습니다.")
    }

    fn record(&self, outcome: &'static str, cancelled: bool, count: Option<i64>) -> Result<()> {
        insert_audit(
            &self.store.connect()?,
            AuditRecord {
                correlation_id: &self.correlation_id,
                operation: self.operation.name(cancelled),
                project_id: self
                    .profile
                    .as_ref()
                    .map(|profile| profile.project_id.as_str()),
                profile_id: self.profile.as_ref().map(|profile| profile.id.as_str()),
                environment: self
                    .profile
                    .as_ref()
                    .map(|profile| profile.environment.as_str()),
                object_name: None,
                outcome,
                affected_count: count,
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_audit_blocks_start_but_preserves_a_published_outcome() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        runtime.block_on(async {
            let folder = tempfile::tempdir().unwrap();
            let store = Store::open(folder.path().join("workspace.sqlite")).unwrap();
            let profile = SshProfile {
                id: "profile-fixture".into(),
                project_id: "project-fixture".into(),
                name: "fixture".into(),
                host: "fixture.example".into(),
                port: 22,
                username: "user".into(),
                environment: "DEV".into(),
                revision: 1,
            };
            let audit = FileAudit::start(&store, Some(&profile), "first", FileOperation::Upload)
                .await
                .unwrap();
            let db = store.connect().unwrap();
            db.execute_batch(
                "CREATE TRIGGER reject_log BEFORE INSERT ON audit_events
                 BEGIN SELECT RAISE(ABORT, 'fixture audit failure'); END;",
            )
            .unwrap();
            let written = audit
                .finish_transfer(Ok(SftpTransferOutcome::Saved {
                    bytes: "3".into(),
                    sha256: "fixture".into(),
                    warning: None,
                    saved_as: None,
                    resumed_from: None,
                }))
                .await
                .unwrap();
            assert!(matches!(written.outcome, SftpTransferOutcome::Saved { .. }));
            assert!(written.audit_warning.is_some());
            assert!(
                FileAudit::start(&store, Some(&profile), "second", FileOperation::Download)
                    .await
                    .is_err()
            );
            let page = store.list_audit_events(None).unwrap();
            assert_eq!(page.events.len(), 1);
            assert_eq!(page.events[0].correlation_id, "first");
            assert_eq!(page.events[0].outcome, "started");
        });
    }
}

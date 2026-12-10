use super::{
    audit::{FileAudit, FileOperation},
    file_error,
    mutation::{direct_child_name, ensure_current_directory},
    transfer::request,
    FilesSession, RemotePath, SftpEntrySource, SftpError, SftpManager, SftpMutationReport,
    BROWSE_TIMEOUT,
};
use crate::Result;
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, SftpString, StatusCode},
};
use serde::Serialize;
use std::{
    collections::HashSet,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use uuid::Uuid;

const PREVIEW_LIFETIME: Duration = Duration::from_secs(120);
const PREVIEW_EXPIRED: &str =
    "삭제 확인이 만료되었거나 이미 사용되었습니다. 목록에서 다시 선택하세요.";
const PROFILE_CHANGED: &str =
    "SSH 연결 설정이 변경되었습니다. 다시 연결한 뒤 삭제 대상을 확인하세요.";
const MAX_BATCH_ITEMS: usize = 64;

#[derive(Serialize)]
pub struct SftpDeletePreview {
    token: String,
    path: String,
    directory: bool,
    bytes: Option<String>,
    production: bool,
    expires_seconds: u64,
}

pub(super) struct PendingDelete {
    token: String,
    parent: SftpString,
    items: Vec<DeleteItem>,
    scope: DeleteScope,
    expires: Instant,
}

#[derive(PartialEq, Eq)]
enum DeleteScope {
    Single,
    Batch,
}

struct DeleteItem {
    path: SftpString,
    snapshot: FileAttributes,
}

#[derive(Serialize)]
pub struct SftpBatchDeletePreview {
    token: Option<String>,
    parent: String,
    items: Vec<DeleteCandidate>,
    production: bool,
    expires_seconds: u64,
}

#[derive(Serialize)]
struct DeleteCandidate {
    path: String,
    #[serde(flatten)]
    status: CandidateStatus,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum CandidateStatus {
    Ready {
        directory: bool,
        bytes: Option<String>,
    },
    Blocked {
        reason: String,
    },
}

#[derive(Serialize)]
pub struct SftpBatchDeleteReport {
    items: Vec<DeleteResult>,
    audit_warning: Option<&'static str>,
}

#[derive(Serialize)]
struct DeleteResult {
    path: String,
    #[serde(flatten)]
    outcome: DeleteOutcome,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum DeleteOutcome {
    Deleted,
    Failed { reason: String },
    Unknown { reason: String },
    Skipped,
}

impl SftpManager {
    pub async fn preview_delete(
        &self,
        id: &str,
        parent: String,
        source: SftpEntrySource,
    ) -> Result<SftpDeletePreview> {
        let parent = RemotePath::Token(parent).into_path()?;
        let path = RemotePath::Token(source.location.clone()).into_path()?;
        direct_child_name(&parent, &path)?;
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        session
            .pending_delete
            .lock()
            .map_err(|_| PREVIEW_EXPIRED)?
            .take();
        let files = &session.files;
        ensure_current_directory(files, &parent).await?;
        let item = prepare_delete_item(files, path, &source).await?;
        let path = item.display_path();
        let directory = item.snapshot.is_dir();
        let bytes = item.bytes();
        let token = store_preview(&session, parent, vec![item], DeleteScope::Single)?;
        Ok(SftpDeletePreview {
            token,
            path,
            directory,
            bytes,
            production: session.is_production(),
            expires_seconds: PREVIEW_LIFETIME.as_secs(),
        })
    }

    pub async fn preview_batch_delete(
        &self,
        id: &str,
        parent: String,
        sources: Vec<SftpEntrySource>,
    ) -> Result<SftpBatchDeletePreview> {
        if sources.is_empty() || sources.len() > MAX_BATCH_ITEMS {
            return Err(format!(
                "한 번에 1~{MAX_BATCH_ITEMS}개까지 삭제할 수 있습니다."
            ));
        }
        let parent = RemotePath::Token(parent).into_path()?;
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        session
            .pending_delete
            .lock()
            .map_err(|_| PREVIEW_EXPIRED)?
            .take();
        session.verify_profile(&self.store, PROFILE_CHANGED).await?;
        let files = &session.files;
        ensure_current_directory(files, &parent).await?;

        let mut seen = HashSet::new();
        let mut candidates = Vec::with_capacity(sources.len());
        for source in sources {
            let path = RemotePath::Token(source.location.clone()).into_path()?;
            direct_child_name(&parent, &path)?;
            let name = std::str::from_utf8(path.as_bytes())
                .map_err(|_| "삭제할 경로를 정확히 표시할 수 없습니다.")?
                .to_owned();
            if !seen.insert(name.clone()) {
                return Err("삭제 목록에 중복된 경로가 있습니다.".into());
            }
            candidates.push((path, name, source));
        }

        let mut items = Vec::with_capacity(candidates.len());
        let mut confirmed = Vec::with_capacity(candidates.len());
        for (path, name, source) in candidates {
            let status = match prepare_delete_item(files, path, &source).await {
                Ok(item) => {
                    let status = CandidateStatus::Ready {
                        directory: item.snapshot.is_dir(),
                        bytes: item.bytes(),
                    };
                    confirmed.push(item);
                    status
                }
                Err(reason) => CandidateStatus::Blocked { reason },
            };
            items.push(DeleteCandidate { path: name, status });
        }
        let parent_path = parent.to_string_lossy().into_owned();
        let token = if confirmed.len() == items.len() {
            Some(store_preview(
                &session,
                parent,
                confirmed,
                DeleteScope::Batch,
            )?)
        } else {
            None
        };
        Ok(SftpBatchDeletePreview {
            token,
            parent: parent_path,
            items,
            production: session.is_production(),
            expires_seconds: PREVIEW_LIFETIME.as_secs(),
        })
    }

    pub fn discard_delete_preview(&self, id: &str, token: &str) {
        if let Ok(session) = self.session(id) {
            if let Ok(mut pending) = session.pending_delete.lock() {
                if pending.as_ref().is_some_and(|value| value.token == token) {
                    pending.take();
                }
            }
        }
    }

    pub async fn delete_entry(
        &self,
        id: &str,
        token: String,
        confirmation: String,
    ) -> Result<SftpMutationReport> {
        self.run_mutation(id, FileOperation::Delete, |session| async move {
            let mut pending = take_preview(&session, &token, &confirmation, DeleteScope::Single)?;
            session.verify_profile(&self.store, PROFILE_CHANGED).await?;
            let item = pending.items.pop().ok_or(PREVIEW_EXPIRED)?;
            verify_delete_item(&session.files, &pending.parent, &item).await?;
            remove_remote_item(&session.files, &item.path, item.snapshot.is_dir()).await
        })
        .await
    }

    pub async fn delete_batch(
        &self,
        id: &str,
        token: String,
        confirmation: String,
    ) -> Result<SftpBatchDeleteReport> {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        let operation_id = Uuid::new_v4().to_string();
        let audit = FileAudit::start(
            &self.store,
            session.profile.as_ref(),
            &operation_id,
            FileOperation::DeleteBatch,
        )
        .await?;
        let result: Result<Vec<DeleteResult>> = async {
            let pending = take_preview(&session, &token, &confirmation, DeleteScope::Batch)?;
            session.verify_profile(&self.store, PROFILE_CHANGED).await?;
            Ok(delete_reviewed_batch(&session.files, pending).await)
        }
        .await;
        let deleted = result.as_ref().map_or(0, |items| {
            items
                .iter()
                .filter(|item| matches!(item.outcome, DeleteOutcome::Deleted))
                .count()
        });
        let success = result.as_ref().is_ok_and(|items| deleted == items.len());
        let audit_warning = audit.finish_batch(success, deleted, false).await;
        let items = result.map_err(|error| match audit_warning {
            Some(warning) => format!("{error} {warning}"),
            None => error,
        })?;
        Ok(SftpBatchDeleteReport {
            items,
            audit_warning,
        })
    }
}

impl DeleteItem {
    fn display_path(&self) -> String {
        self.path.to_string_lossy().into_owned()
    }

    fn bytes(&self) -> Option<String> {
        self.snapshot
            .size
            .filter(|_| !self.snapshot.is_dir())
            .map(|size| size.to_string())
    }
}

fn store_preview(
    session: &FilesSession,
    parent: SftpString,
    items: Vec<DeleteItem>,
    scope: DeleteScope,
) -> Result<String> {
    let token = Uuid::new_v4().to_string();
    *session.pending_delete.lock().map_err(|_| PREVIEW_EXPIRED)? = Some(PendingDelete {
        token: token.clone(),
        parent,
        items,
        scope,
        expires: Instant::now() + PREVIEW_LIFETIME,
    });
    Ok(token)
}

fn take_preview(
    session: &FilesSession,
    token: &str,
    confirmation: &str,
    scope: DeleteScope,
) -> Result<PendingDelete> {
    if session.is_production() && confirmation != "PROD" {
        return Err("운영 환경에서 삭제하려면 PROD를 입력하세요.".into());
    }
    let mut slot = session.pending_delete.lock().map_err(|_| PREVIEW_EXPIRED)?;
    if slot.as_ref().is_none_or(|value| {
        value.token != token || value.scope != scope || value.expires <= Instant::now()
    }) {
        return Err(PREVIEW_EXPIRED.into());
    }
    slot.take().ok_or_else(|| PREVIEW_EXPIRED.into())
}

async fn prepare_delete_item(
    files: &RawSftpSession,
    path: SftpString,
    source: &SftpEntrySource,
) -> Result<DeleteItem> {
    let snapshot = request(files.lstat(path.clone()))
        .await
        .map_err(file_error)?
        .attrs;
    source.check_snapshot(&snapshot)?;
    if snapshot.is_dir() {
        ensure_empty_directory(files, &path).await?;
    }
    Ok(DeleteItem { path, snapshot })
}

async fn verify_delete_item(
    files: &RawSftpSession,
    parent: &SftpString,
    item: &DeleteItem,
) -> Result<()> {
    ensure_current_directory(files, parent).await?;
    let current = request(files.lstat(item.path.clone()))
        .await
        .map_err(file_error)?
        .attrs;
    let before = &item.snapshot;
    if current.permissions != before.permissions
        || current.size != before.size
        || current.mtime != before.mtime
        || current.uid != before.uid
        || current.gid != before.gid
    {
        return Err(
            "삭제 확인 이후 원격 항목이 변경되었습니다. 목록을 새로고침하고 다시 선택하세요."
                .into(),
        );
    }
    Ok(())
}

async fn delete_reviewed_batch(
    files: &RawSftpSession,
    pending: PendingDelete,
) -> Vec<DeleteResult> {
    for (failed, item) in pending.items.iter().enumerate() {
        let checked = async {
            verify_delete_item(files, &pending.parent, item).await?;
            if item.snapshot.is_dir() {
                ensure_empty_directory(files, &item.path).await?;
            }
            Ok(())
        }
        .await;
        if let Err(reason) = checked {
            let mut results: Vec<_> = pending
                .items
                .iter()
                .map(|item| DeleteResult {
                    path: item.display_path(),
                    outcome: DeleteOutcome::Skipped,
                })
                .collect();
            results[failed].outcome = DeleteOutcome::Failed { reason };
            return results;
        }
    }

    let mut stopped = false;
    let mut results = Vec::with_capacity(pending.items.len());
    for item in pending.items {
        let outcome = if stopped {
            DeleteOutcome::Skipped
        } else {
            delete_batch_item(files, &pending.parent, &item).await
        };
        stopped |= !matches!(outcome, DeleteOutcome::Deleted);
        results.push(DeleteResult {
            path: item.display_path(),
            outcome,
        });
    }
    results
}

async fn delete_batch_item(
    files: &RawSftpSession,
    parent: &SftpString,
    item: &DeleteItem,
) -> DeleteOutcome {
    if let Err(reason) = verify_delete_item(files, parent, item).await {
        return DeleteOutcome::Failed { reason };
    }
    if let Err(error) = remove_request(files, &item.path, item.snapshot.is_dir()).await {
        return match error {
            SftpError::Status(status)
                if item.snapshot.is_dir() && status.status_code == StatusCode::Failure =>
            {
                let reason = ensure_empty_directory(files, &item.path)
                    .await
                    .err()
                    .unwrap_or_else(|| file_error(SftpError::Status(status)));
                DeleteOutcome::Failed { reason }
            }
            SftpError::Status(_) => DeleteOutcome::Failed {
                reason: file_error(error),
            },
            _ => DeleteOutcome::Unknown {
                reason: DELETE_RESPONSE_LOST.into(),
            },
        };
    }
    match request(files.lstat(item.path.clone())).await {
        Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile => {
            DeleteOutcome::Deleted
        }
        _ => DeleteOutcome::Unknown {
            reason:
                "삭제 응답을 받았지만 경로가 비었는지 확인하지 못했습니다. 원격 목록을 확인하세요."
                    .into(),
        },
    }
}

const DELETE_RESPONSE_LOST: &str =
    "삭제 응답을 받지 못했습니다. 원격 목록을 새로고침해 결과를 확인하세요.";

async fn remove_request(
    files: &RawSftpSession,
    path: &SftpString,
    directory: bool,
) -> std::result::Result<(), SftpError> {
    if directory {
        request(files.rmdir(path.clone())).await
    } else {
        request(files.remove(path.clone())).await
    }
    .map(|_| ())
}

pub(super) async fn remove_remote_item(
    files: &RawSftpSession,
    path: &SftpString,
    directory: bool,
) -> Result<()> {
    match remove_request(files, path, directory).await {
        Ok(()) => Ok(()),
        Err(SftpError::Status(status)) => {
            if directory && status.status_code == StatusCode::Failure {
                ensure_empty_directory(files, path).await?;
            }
            Err(file_error(SftpError::Status(status)))
        }
        Err(_) => Err(DELETE_RESPONSE_LOST.into()),
    }
}

pub(super) async fn ensure_empty_directory(
    files: &RawSftpSession,
    path: &SftpString,
) -> Result<()> {
    let handle = request(files.opendir(path.clone()))
        .await
        .map_err(file_error)?
        .handle;
    let checked = timeout(BROWSE_TIMEOUT, async {
        loop {
            match request(files.readdir(handle.clone())).await {
                Ok(page) if page.files.is_empty() => return Ok(()),
                Ok(page)
                    if page
                        .files
                        .iter()
                        .any(|entry| !matches!(entry.filename.as_bytes(), b"." | b"..")) =>
                {
                    return Err("원격 폴더에 항목이 있습니다. 빈 폴더만 삭제할 수 있습니다.".into());
                }
                Ok(_) => {}
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    return Ok(())
                }
                Err(error) => return Err(file_error(error)),
            }
        }
    })
    .await;
    let closed = request(files.close(handle)).await.map_err(file_error);
    checked.map_err(|_| "원격 폴더 안의 항목을 확인하는 시간이 초과되었습니다.")??;
    closed?;
    Ok(())
}

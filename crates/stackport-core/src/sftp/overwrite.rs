//! Review one existing file and bind the approval to the compared versions and session.

use super::{
    audit::FileOperation,
    collision::local_snapshot,
    compare::{digest_remote_contents, local_sha256},
    download::{destination_path, download_file},
    file_error,
    mutation::{ensure_current_directory, new_child_path},
    remote_stage::can_preserve_permissions,
    sync::{CopySnapshot, SyncCopy},
    sync_replace::{Replacement, ReplacementInput},
    transfer::{remote_file_size, request},
    upload::upload_file,
    RemotePath, SftpError, SftpManager, SftpTransferProgress, SftpTransferReport,
};
use crate::Result;
use russh_sftp::protocol::{SftpString, StatusCode};
use serde::{Deserialize, Serialize};
use std::{
    fs, io,
    time::{Duration, Instant},
};
use uuid::Uuid;

const REVIEW_LIFETIME: Duration = Duration::from_secs(120);
const REVIEW_EXPIRED: &str = "덮어쓰기 확인이 만료되었거나 이미 사용되었습니다. 다시 비교하세요.";
const PROFILE_CHANGED: &str =
    "SSH 연결 설정이 변경되었습니다. 다시 연결한 뒤 덮어쓰기를 검토하세요.";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SftpOverwriteInput {
    Upload {
        source: String,
        directory: RemotePath,
        filename: String,
    },
    Download {
        source: RemotePath,
        destination: String,
    },
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SftpOverwritePreview {
    Vacant,
    Identical,
    Review {
        token: String,
        source: FileVersion,
        destination: FileVersion,
        production: bool,
    },
}

#[derive(Serialize)]
pub struct FileVersion {
    path: String,
    size: u64,
    modified: Option<u64>,
    sha256: String,
}

enum ReviewedTransfer {
    Upload {
        local: String,
        remote: SftpString,
        directory: SftpString,
    },
    Download {
        remote: SftpString,
        local: String,
    },
}

pub(super) struct PendingOverwrite {
    token: String,
    transfer: ReviewedTransfer,
    copy: SyncCopy,
    expires: Instant,
}

impl SftpManager {
    pub async fn preview_overwrite(
        &self,
        id: &str,
        input: SftpOverwriteInput,
    ) -> Result<SftpOverwritePreview> {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        session
            .pending_overwrite
            .lock()
            .map_err(|_| REVIEW_EXPIRED)?
            .take();
        session.verify_profile(&self.store, PROFILE_CHANGED).await?;
        let files = &session.files;
        let (transfer, listed) = match input {
            SftpOverwriteInput::Upload {
                source,
                directory,
                filename,
            } => {
                let directory = directory.into_path()?;
                ensure_current_directory(files, &directory).await?;
                let remote = new_child_path(&directory, &filename)?;
                let listed = match request(files.lstat(remote.clone())).await {
                    Ok(listed) => listed.attrs,
                    Err(SftpError::Status(status))
                        if status.status_code == StatusCode::NoSuchFile =>
                    {
                        return Ok(SftpOverwritePreview::Vacant);
                    }
                    Err(error) => return Err(file_error(error)),
                };
                if !session.posix_rename_supported || !can_preserve_permissions(&listed) {
                    return Err(
                        "원격 파일을 원자적으로 교체하고 기존 소유자와 권한을 보존할 수 없습니다."
                            .into(),
                    );
                }
                let local = tokio::task::spawn_blocking(move || {
                    destination_path(&source, false)
                        .ok()
                        .and_then(|path| path.into_os_string().into_string().ok())
                        .ok_or("로컬 원본의 절대 경로를 확인하세요.")
                })
                .await
                .map_err(|_| "로컬 원본 경로를 확인할 수 없습니다.")??;
                (
                    ReviewedTransfer::Upload {
                        local,
                        remote,
                        directory,
                    },
                    listed,
                )
            }
            SftpOverwriteInput::Download {
                source,
                destination,
            } => {
                let remote = source.into_path()?;
                let target = tokio::task::spawn_blocking(move || local_destination(&destination))
                    .await
                    .map_err(|_| "로컬 저장 경로를 확인할 수 없습니다.")??;
                let Some(local) = target else {
                    return Ok(SftpOverwritePreview::Vacant);
                };
                let listed = request(files.lstat(remote.clone()))
                    .await
                    .map_err(file_error)?
                    .attrs;
                (ReviewedTransfer::Download { remote, local }, listed)
            }
        };
        let (local, remote) = match &transfer {
            ReviewedTransfer::Upload { local, remote, .. }
            | ReviewedTransfer::Download { local, remote } => (local.clone(), remote),
        };
        let size = remote_file_size(&listed)?;
        let local = tokio::task::spawn_blocking(move || local_version(local));
        let (local, remote_digest) =
            tokio::join!(local, digest_remote_contents(files, remote, &listed));
        let local = local.map_err(|_| "로컬 파일의 비교를 마치지 못했습니다.")??;
        let remote = FileVersion {
            path: remote.to_string_lossy().into_owned(),
            size,
            modified: listed.mtime.map(u64::from),
            sha256: remote_digest?.sha256,
        };
        let upload = matches!(&transfer, ReviewedTransfer::Upload { .. });
        let (source, destination) = if upload {
            (local, remote)
        } else {
            (remote, local)
        };
        if source.sha256 == destination.sha256 {
            return Ok(SftpOverwritePreview::Identical);
        }
        let (target_mode, target_uid, target_gid) = if upload {
            (
                listed.permissions.map(|mode| mode & 0o7777),
                listed.uid,
                listed.gid,
            )
        } else {
            (None, None, None)
        };
        let replacement = Replacement::try_from(ReplacementInput {
            source_sha256: source.sha256.clone(),
            target_sha256: destination.sha256.clone(),
            target_size: destination.size.to_string(),
            target_modified: destination.modified,
            target_mode,
            target_uid,
            target_gid,
        })?;
        let token = Uuid::new_v4().to_string();
        let copy = SyncCopy {
            source: CopySnapshot {
                size: source.size,
                modified: source.modified,
            },
            replacement: Some(replacement),
        };
        *session
            .pending_overwrite
            .lock()
            .map_err(|_| REVIEW_EXPIRED)? = Some(PendingOverwrite {
            token: token.clone(),
            transfer,
            copy,
            expires: Instant::now() + REVIEW_LIFETIME,
        });
        Ok(SftpOverwritePreview::Review {
            token,
            source,
            destination,
            production: session.is_production(),
        })
    }

    pub fn discard_overwrite(&self, id: &str, token: &str) {
        if let Ok(session) = self.session(id) {
            if let Ok(mut pending) = session.pending_overwrite.lock() {
                if pending.as_ref().is_some_and(|review| review.token == token) {
                    pending.take();
                }
            }
        }
    }

    pub async fn overwrite(
        &self,
        id: &str,
        token: String,
        confirmation: String,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        self.run_transfer(id, FileOperation::Overwrite, |session, active| async move {
            if session.is_production() && confirmation != "PROD" {
                return Err("운영 연결에서 파일을 덮어쓰려면 PROD를 입력하세요.".into());
            }
            let pending = {
                let mut slot = session
                    .pending_overwrite
                    .lock()
                    .map_err(|_| REVIEW_EXPIRED)?;
                if slot
                    .as_ref()
                    .is_none_or(|review| review.token != token || review.expires <= Instant::now())
                {
                    return Err(REVIEW_EXPIRED.into());
                }
                slot.take().ok_or(REVIEW_EXPIRED)?
            };
            session.verify_profile(&self.store, PROFILE_CHANGED).await?;
            match pending.transfer {
                ReviewedTransfer::Upload {
                    local,
                    remote,
                    directory,
                } => {
                    upload_file(
                        &session,
                        local,
                        directory,
                        remote,
                        &active,
                        progress,
                        Some(pending.copy),
                    )
                    .await
                }
                ReviewedTransfer::Download { remote, local } => {
                    let update = |received, total| progress(active.report(received, total, false));
                    update(0, None);
                    download_file(
                        &session.files,
                        remote,
                        local,
                        &active,
                        update,
                        Some(pending.copy),
                    )
                    .await
                }
            }
        })
        .await
    }
}

fn local_destination(destination: &str) -> Result<Option<String>> {
    let path = destination_path(destination, false)?;
    match fs::symlink_metadata(&path) {
        Ok(_) => path
            .to_str()
            .map(|value| Some(value.to_owned()))
            .ok_or_else(|| "로컬 저장 경로를 읽을 수 없습니다.".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(_) => Err("로컬 저장 경로에 접근할 수 없습니다.".into()),
    }
}

fn local_version(path: String) -> Result<FileVersion> {
    let before = local_snapshot(&path)?;
    let sha256 = local_sha256(&path, before.size, before.seconds())?;
    if local_snapshot(&path)? != before {
        return Err("비교 중 로컬 파일의 크기 또는 수정 시각이 바뀌었습니다.".into());
    }
    Ok(FileVersion {
        path,
        size: before.size,
        modified: before.seconds(),
        sha256,
    })
}

//! Bind a queue to the authenticated endpoint and detect transport loss after failed transfers.

use super::{mutation::ensure_current_directory, FilesSession, RemotePath, SftpError, SftpManager};
use crate::Result;
use russh_sftp::protocol::StatusCode;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::time::Duration;
use tokio::time::timeout;

#[derive(Serialize)]
pub struct SftpQueueHealth {
    connected: bool,
    publication_state_available: bool,
    unconfirmed_path: Option<String>,
}

impl FilesSession {
    pub(super) fn recovery_identity(&self) -> String {
        let mut hash = Sha256::new();
        let mut add = |part: &str| {
            hash.update((part.len() as u64).to_be_bytes());
            hash.update(part.as_bytes());
        };
        add(&self.ssh.target);
        add(&self.ssh.public_key);
        if let Some(profile) = &self.profile {
            add(&profile.project_id);
            add(&profile.id);
            add(&profile.revision.to_string());
        } else {
            add("");
        }
        for (target, key, revision) in &self.ssh.hop_identities {
            add(target);
            add(key);
            add(&revision.to_string());
        }
        format!("{:x}", hash.finalize())
    }
}

impl SftpManager {
    pub async fn queue_health(&self, id: &str, location: String) -> Result<SftpQueueHealth> {
        let path = RemotePath::Token(location).into_path()?;
        let Ok(session) = self.session(id) else {
            return Ok(SftpQueueHealth {
                connected: false,
                publication_state_available: false,
                unconfirmed_path: None,
            });
        };
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        let unconfirmed_path = session.take_unconfirmed_publication();
        let connected = if session.ssh.is_closed() {
            false
        } else {
            match timeout(Duration::from_secs(4), session.files.lstat(path)).await {
                Ok(Ok(_)) => true,
                Ok(Err(SftpError::Status(status))) => !matches!(
                    status.status_code,
                    StatusCode::NoConnection | StatusCode::ConnectionLost
                ),
                _ => false,
            }
        };
        Ok(SftpQueueHealth {
            connected,
            publication_state_available: true,
            unconfirmed_path,
        })
    }

    pub async fn verify_queue_reconnection(
        &self,
        id: &str,
        identity: String,
        location: String,
    ) -> Result<()> {
        let path = RemotePath::Token(location).into_path()?;
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        if session.recovery_identity() != identity {
            return Err("원래 연결의 호스트 키, 연결 설정 또는 경유 순서가 달라 대기열을 이어갈 수 없습니다.".into());
        }
        session
            .verify_profile(
                &self.store,
                "SSH 연결 설정이 변경되었습니다. 원래 대기열을 다시 확인하세요.",
            )
            .await?;
        ensure_current_directory(&session.files, &path).await
    }
}

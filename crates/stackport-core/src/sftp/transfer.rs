use super::{
    audit::{FileAudit, FileOperation},
    file_error, FilesSession, SftpManager, SftpTransferReport,
};
use crate::Result;
use russh_sftp::{
    client::{error::Error as SftpError, RawSftpSession},
    protocol::{FileAttributes, SftpHandle, StatusCode},
};
use serde::Serialize;
use std::{
    future::Future,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::time::timeout;
use uuid::Uuid;

pub(super) const CHUNK_SIZE: u32 = 32 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(12);
const RUNNING: u8 = 0;
const CANCELLED: u8 = 1;
const PUBLISHING: u8 = 2;

#[derive(Serialize)]
pub struct SftpTransferProgress {
    transfer_id: String,
    transferred: String,
    total: Option<String>,
    elapsed_ms: u64,
    verifying: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    resumed_from: Option<String>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SftpTransferOutcome {
    Saved {
        bytes: String,
        sha256: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        warning: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        saved_as: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        resumed_from: Option<String>,
    },
    Skipped {
        reason: &'static str,
    },
    Cancelled {
        cleanup_warning: Option<String>,
    },
    ResumeReady {
        error: String,
        received: String,
    },
}

impl SftpTransferOutcome {
    pub(super) fn with_name(mut self, name: Option<String>) -> Self {
        if let Self::Saved { saved_as, .. } = &mut self {
            *saved_as = name;
        }
        self
    }
}

pub(crate) struct Transfer {
    pub(crate) id: String,
    phase: AtomicU8,
    started: Instant,
    unconfirmed_publication: Mutex<Option<String>>,
}

impl Transfer {
    pub(crate) fn new() -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            phase: AtomicU8::new(RUNNING),
            started: Instant::now(),
            unconfirmed_publication: Mutex::new(None),
        }
    }

    pub fn report(
        &self,
        transferred: u64,
        total: Option<u64>,
        verifying: bool,
    ) -> SftpTransferProgress {
        self.report_resumed(transferred, total, verifying, 0)
    }

    pub(crate) fn report_resumed(
        &self,
        transferred: u64,
        total: Option<u64>,
        verifying: bool,
        resumed_from: u64,
    ) -> SftpTransferProgress {
        SftpTransferProgress {
            transfer_id: self.id.clone(),
            transferred: transferred.to_string(),
            total: total.map(|value| value.to_string()),
            elapsed_ms: self.started.elapsed().as_millis() as u64,
            verifying,
            resumed_from: (resumed_from != 0).then(|| resumed_from.to_string()),
        }
    }

    pub(crate) fn cancel(&self) -> bool {
        self.phase
            .compare_exchange(RUNNING, CANCELLED, Ordering::AcqRel, Ordering::Acquire)
            .is_ok()
    }

    pub fn cancelled(&self) -> bool {
        self.phase.load(Ordering::Acquire) == CANCELLED
    }

    pub fn check(&self) -> Result<()> {
        if self.cancelled() {
            Err("SFTP 전송을 중단했습니다.".into())
        } else {
            Ok(())
        }
    }

    pub fn begin_publication(&self) -> Result<()> {
        self.phase
            .compare_exchange(RUNNING, PUBLISHING, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| "SFTP 전송을 중단했습니다.".into())
    }

    pub(super) fn publication_unconfirmed(&self, path: &russh_sftp::protocol::SftpString) {
        if let Ok(mut unconfirmed) = self.unconfirmed_publication.lock() {
            *unconfirmed = Some(path.to_string_lossy().into_owned());
        }
    }
}

#[derive(Default)]
pub(super) struct TransferState {
    closing: bool,
    active: Option<Arc<Transfer>>,
    unconfirmed_publication: Option<String>,
}

impl TransferState {
    fn close(&mut self) {
        self.closing = true;
        if let Some(active) = &self.active {
            active.cancel();
        }
    }
}

pub(super) struct Registration<'a> {
    state: &'a Mutex<TransferState>,
    pub transfer: Arc<Transfer>,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        self.state
            .lock()
            .unwrap_or_else(|lock| lock.into_inner())
            .active
            .take();
    }
}

impl<'a> Registration<'a> {
    fn acquire(
        transfers: &'a Mutex<TransferState>,
        destination: Option<&Arc<Transfer>>,
    ) -> Result<Self> {
        let mut state = transfers
            .lock()
            .map_err(|_| "SFTP 전송 상태를 열 수 없습니다.")?;
        if state.closing {
            return Err("SFTP 연결이 닫혔습니다. 다시 연결하세요.".into());
        }
        if state.active.is_some() {
            return Err("이 SFTP 연결에서 다른 작업이 진행 중입니다.".into());
        }
        let transfer = match destination {
            Some(active) => Arc::clone(active),
            None => {
                state.unconfirmed_publication = None;
                Arc::new(Transfer::new())
            }
        };
        state.active = Some(Arc::clone(&transfer));
        Ok(Registration {
            state: transfers,
            transfer,
        })
    }
}

impl FilesSession {
    pub(super) fn register_transfer(&self) -> Result<Registration<'_>> {
        Registration::acquire(&self.transfers, None)
    }

    pub(super) fn cancel_transfer_on_close(&self) {
        if let Ok(mut state) = self.transfers.lock() {
            state.close();
        }
    }

    pub(super) fn take_unconfirmed_publication(&self) -> Option<String> {
        self.transfers.lock().ok()?.unconfirmed_publication.take()
    }
}

impl SftpManager {
    pub(super) async fn run_transfer<F>(
        &self,
        id: &str,
        operation: FileOperation,
        run: impl FnOnce(Arc<FilesSession>, Arc<Transfer>) -> F,
    ) -> Result<SftpTransferReport>
    where
        F: Future<Output = Result<SftpTransferOutcome>>,
    {
        self.run_transfer_from(id, operation, None, run).await
    }

    pub(super) async fn run_transfer_from<F>(
        &self,
        id: &str,
        operation: FileOperation,
        source: Option<(&FilesSession, FileOperation)>,
        run: impl FnOnce(Arc<FilesSession>, Arc<Transfer>) -> F,
    ) -> Result<SftpTransferReport>
    where
        F: Future<Output = Result<SftpTransferOutcome>>,
    {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        // Neither lock waits, including when a reverse copy starts concurrently.
        let _source_operation = source
            .map(|(reader, _)| reader.operation.try_lock())
            .transpose()
            .map_err(|_| "원본 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        let active = session.register_transfer()?;
        let _source_active = source
            .map(|(reader, _)| Registration::acquire(&reader.transfers, Some(&active.transfer)))
            .transpose()?;
        let audit = match source {
            Some((reader, send)) => {
                FileAudit::start_events(
                    &self.store,
                    &active.transfer.id,
                    &[
                        (send, reader.profile.as_ref()),
                        (operation, session.profile.as_ref()),
                    ],
                )
                .await?
            }
            None => {
                FileAudit::start(
                    &self.store,
                    session.profile.as_ref(),
                    &active.transfer.id,
                    operation,
                )
                .await?
            }
        };
        let result = run(Arc::clone(&session), Arc::clone(&active.transfer)).await;
        if let Ok(mut publication) = active.transfer.unconfirmed_publication.lock() {
            if let Some(path) = publication.take() {
                if let Ok(mut state) = session.transfers.lock() {
                    state.unconfirmed_publication = Some(path);
                }
            }
        }
        let result = match result {
            Err(_) if active.transfer.cancelled() => Ok(SftpTransferOutcome::Cancelled {
                cleanup_warning: None,
            }),
            result => result,
        };
        audit.finish_transfer(result).await
    }

    pub fn cancel_transfer(&self, id: &str, transfer_id: &str) -> bool {
        let Ok(session) = self.session(id) else {
            return false;
        };
        session.transfers.lock().ok().is_some_and(|state| {
            state
                .active
                .as_ref()
                .is_some_and(|transfer| transfer.id == transfer_id && transfer.cancel())
        })
    }
}

pub(super) fn remote_file_size(attrs: &FileAttributes) -> Result<u64> {
    if !attrs.is_regular() {
        return Err("원격 경로가 일반 파일인지 확인할 수 없습니다.".into());
    }
    attrs
        .size
        .ok_or_else(|| "서버가 원격 파일 크기를 반환하지 않았습니다.".into())
}

pub(super) fn check_remote_snapshot(
    before: &FileAttributes,
    current: &FileAttributes,
    size: u64,
) -> Result<()> {
    if remote_file_size(current)? != size || current.mtime != before.mtime {
        return Err(
            "원격 파일의 크기 또는 수정 시간이 전송 중 변경되었습니다. 다시 시도하세요.".into(),
        );
    }
    Ok(())
}

pub(super) async fn request<T>(
    future: impl Future<Output = std::result::Result<T, SftpError>>,
) -> std::result::Result<T, SftpError> {
    timeout(REQUEST_TIMEOUT, future)
        .await
        .map_err(|_| SftpError::Timeout)?
}

pub(super) async fn read_chunk(
    files: &RawSftpSession,
    handle: &SftpHandle,
    offset: u64,
    wanted: u32,
) -> Result<Vec<u8>> {
    read_file_chunk(files, handle, offset, wanted)
        .await
        .map_err(ReadFailure::message)
}

pub(super) enum ReadFailure {
    File(&'static str),
    Request(SftpError),
}

impl ReadFailure {
    pub(super) fn message(self) -> String {
        match self {
            Self::File(error) => error.into(),
            Self::Request(error) => file_error(error),
        }
    }

    pub(super) fn interrupted(&self) -> bool {
        match self {
            Self::Request(
                SftpError::IO(_) | SftpError::Timeout | SftpError::UnexpectedBehavior(_),
            ) => true,
            Self::Request(SftpError::Status(status)) => matches!(
                status.status_code,
                StatusCode::NoConnection | StatusCode::ConnectionLost
            ),
            _ => false,
        }
    }
}

pub(super) async fn read_file_chunk(
    files: &RawSftpSession,
    handle: &SftpHandle,
    offset: u64,
    wanted: u32,
) -> std::result::Result<Vec<u8>, ReadFailure> {
    match request(files.read(handle.clone(), offset, wanted)).await {
        Ok(packet) if !packet.data.is_empty() && packet.data.len() <= wanted as usize => {
            Ok(packet.data)
        }
        Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => Err(
            ReadFailure::File("원격 파일이 예상 크기보다 먼저 끝났습니다."),
        ),
        Ok(_) => Err(ReadFailure::File(
            "서버가 잘못된 파일 데이터 길이를 반환했습니다.",
        )),
        Err(error) => Err(ReadFailure::Request(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_cannot_override_publication_or_be_sent_twice() {
        let cancelled = Transfer::new();
        assert!(cancelled.cancel());
        assert!(!cancelled.cancel());
        assert!(cancelled.check().is_err());
        assert!(cancelled.begin_publication().is_err());
        let publishing = Transfer::new();
        publishing.begin_publication().unwrap();
        assert!(!publishing.cancel());
    }

    #[test]
    fn closing_either_endpoint_cancels_and_releases_the_shared_copy() {
        for close_source in [false, true] {
            let source = Mutex::new(TransferState::default());
            let destination = Mutex::new(TransferState::default());
            let closed = if close_source { &source } else { &destination };
            {
                let writer = Registration::acquire(&destination, None).unwrap();
                let reader = Registration::acquire(&source, Some(&writer.transfer)).unwrap();
                assert!(Arc::ptr_eq(&reader.transfer, &writer.transfer));
                assert!(Registration::acquire(&source, None).is_err());
                closed.lock().unwrap().close();
                assert!(writer.transfer.begin_publication().is_err());
                assert!(reader.transfer.cancelled());
            }
            assert!(source.lock().unwrap().active.is_none());
            assert!(destination.lock().unwrap().active.is_none());
            assert!(Registration::acquire(closed, None).is_err());
        }
    }
}

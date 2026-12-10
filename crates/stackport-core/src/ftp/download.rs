//! FTP downloads with temporary-file publication and a queue-scoped restart checkpoint.

use super::{
    ftp_error,
    proxy::Proxy,
    request,
    transfer::{check, TransferStats, BUFFER_SIZE},
    validate_path, Client, FtpConnectInput, FtpEncoding, FtpManager, FtpSecurity,
    FtpTransferReport, DATA_TIMEOUT, REQUEST_TIMEOUT,
};
use crate::{local_file::NewFile, sftp::Transfer, Result, SftpTransferProgress};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    future::Future,
    io::SeekFrom,
    net::SocketAddr,
    sync::{Arc, Mutex},
};
use suppaftp::{FtpError, FtpResult, Status};
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    sync::Mutex as AsyncMutex,
    time::timeout,
};
use uuid::Uuid;

const OVERLAP: usize = 64 * 1024;
const MAX_QUEUES: usize = 8;

#[derive(Deserialize)]
pub struct FtpDownload {
    source: String,
    destination: String,
    queue_id: Option<String>,
}

type Queue = AsyncMutex<Option<Checkpoint>>;

#[derive(Default)]
pub(super) struct DownloadQueues(Mutex<HashMap<String, Arc<Queue>>>);

#[derive(Clone, PartialEq, Eq)]
pub(super) struct DownloadOrigin {
    host: String,
    peer: SocketAddr,
    username: String,
    security: FtpSecurity,
    encoding: FtpEncoding,
    ca_file: Option<String>,
    proxy: Option<(String, u16, Option<String>)>,
}

impl DownloadOrigin {
    pub(super) fn new(
        input: &FtpConnectInput,
        host: &str,
        peer: SocketAddr,
        proxy: Option<&Proxy>,
    ) -> Self {
        Self {
            host: host.into(),
            peer,
            username: input.username.clone(),
            security: input.security,
            encoding: input.encoding,
            ca_file: input.ca_file.clone(),
            proxy: proxy.map(Proxy::identity),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct FileVersion {
    size: u64,
    modified: String,
}

struct Checkpoint {
    origin: DownloadOrigin,
    source: String,
    destination: String,
    version: FileVersion,
    staging: NewFile,
    received: u64,
    sha256: [u8; 32],
}

impl Checkpoint {
    fn for_file(&self, input: &FtpDownload) -> bool {
        self.source == input.source && self.destination == input.destination
    }

    fn resume_ready(&self, error: String) -> FtpTransferReport {
        FtpTransferReport::ResumeReady {
            error,
            received: self.received.to_string(),
        }
    }
}

impl FtpManager {
    pub fn begin_download_queue(&self) -> Result<String> {
        let mut queues = self
            .downloads
            .0
            .lock()
            .map_err(|_| "FTP 다운로드 대기열을 읽을 수 없습니다.")?;
        if queues.len() >= MAX_QUEUES {
            return Err("열려 있는 FTP 다운로드 대기열을 닫은 뒤 다시 시도하세요.".into());
        }
        let id = Uuid::new_v4().to_string();
        queues.insert(id.clone(), Arc::new(AsyncMutex::new(None)));
        Ok(id)
    }

    pub fn close_download_queue(&self, id: &str) {
        let entry = self
            .downloads
            .0
            .lock()
            .ok()
            .and_then(|mut queues| queues.remove(id));
        drop(entry);
    }

    pub fn close_download_queues(&self) {
        let entries = self
            .downloads
            .0
            .lock()
            .ok()
            .map(|mut queues| std::mem::take(&mut *queues));
        drop(entries);
    }

    pub async fn download(
        &self,
        id: &str,
        input: FtpDownload,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<FtpTransferReport> {
        validate_path(&input.source)?;
        if !input.source.starts_with('/') {
            return Err("FTP 파일의 절대 경로를 지정하세요.".into());
        }
        let queue = input
            .queue_id
            .as_deref()
            .map(|id| {
                self.downloads
                    .0
                    .lock()
                    .map_err(|_| "FTP 다운로드 대기열을 읽을 수 없습니다.")?
                    .get(id)
                    .cloned()
                    .ok_or("FTP 다운로드 대기열이 닫혔습니다.")
            })
            .transpose()?;
        let mut retained = queue
            .as_ref()
            .map(|queue| {
                queue
                    .try_lock()
                    .map_err(|_| "대기열에서 다른 FTP 다운로드가 진행 중입니다.")
            })
            .transpose()?;
        let session = self.session(id)?;
        let mut slot = session
            .client
            .try_lock()
            .map_err(|_| "같은 FTP 연결에서 파일 작업이 진행 중입니다.")?;
        let client = slot
            .as_mut()
            .ok_or("FTP 연결이 닫혔습니다. 다시 연결하세요.")?;
        let transfer = session.register_transfer()?;
        let result = client
            .download(
                &input,
                &transfer.control,
                &progress,
                retained.as_deref_mut(),
            )
            .await;
        match result {
            Ok(report) => Ok(report),
            Err(_) if transfer.control.cancelled() => {
                if let Some(retained) = &mut retained {
                    if retained.as_ref().is_some_and(|file| file.for_file(&input)) {
                        retained.take();
                    }
                }
                Ok(FtpTransferReport::Cancelled {
                    cleanup_warning: None,
                })
            }
            Err(error) => {
                if let Some(file) = retained
                    .as_deref()
                    .and_then(Option::as_ref)
                    .filter(|file| file.for_file(&input))
                {
                    return Ok(file.resume_ready(error));
                }
                Err(error)
            }
        }
    }
}

struct DownloadFile {
    staging: NewFile,
    output: File,
    stats: TransferStats,
    overlap: Vec<u8>,
}

impl DownloadFile {
    async fn fresh(destination: &str) -> Result<Self> {
        let destination = destination.to_owned();
        tokio::task::spawn_blocking(move || {
            let staging = NewFile::stage(&destination, None, ".stackport-ftp-")?;
            let output = File::from_std(staging.writer()?);
            Ok(Self {
                staging,
                output,
                stats: TransferStats::default(),
                overlap: Vec::new(),
            })
        })
        .await
        .map_err(|_| "FTP 다운로드 경로를 준비할 수 없습니다.")?
    }

    async fn resume(checkpoint: Checkpoint, transfer: &Transfer) -> Result<Self> {
        let mut output = File::from_std(checkpoint.staging.writer()?);
        let received = checkpoint.received;
        let invalid = "로컬 임시 파일의 받은 부분을 확인할 수 없습니다.";
        if output.metadata().await.map_err(|_| invalid)?.len() != received {
            return Err(invalid.into());
        }
        output.seek(SeekFrom::Start(0)).await.map_err(|_| invalid)?;
        let mut digest = Sha256::new();
        let mut bytes = vec![0; BUFFER_SIZE];
        let mut remaining = received;
        while remaining > 0 {
            check(transfer)?;
            let count = remaining.min(BUFFER_SIZE as u64) as usize;
            output
                .read_exact(&mut bytes[..count])
                .await
                .map_err(|_| invalid)?;
            digest.update(&bytes[..count]);
            remaining -= count as u64;
        }
        if checkpoint.sha256 != <[u8; 32]>::from(digest.clone().finalize()) {
            return Err(invalid.into());
        }
        let mut overlap = vec![0; OVERLAP];
        output
            .seek(SeekFrom::Start(received - OVERLAP as u64))
            .await
            .map_err(|_| invalid)?;
        output.read_exact(&mut overlap).await.map_err(|_| invalid)?;
        Ok(Self {
            staging: checkpoint.staging,
            output,
            stats: TransferStats::resumed(received, digest),
            overlap,
        })
    }

    async fn checkpoint(
        self,
        origin: &DownloadOrigin,
        input: &FtpDownload,
        version: Option<FileVersion>,
    ) -> Option<Checkpoint> {
        let Self {
            staging,
            mut output,
            stats,
            ..
        } = self;
        let version = version?;
        if stats.input <= OVERLAP as u64
            || stats.input > version.size
            || output.flush().await.is_err()
        {
            return None;
        }
        drop(output);
        Some(Checkpoint {
            origin: origin.clone(),
            source: input.source.clone(),
            destination: input.destination.clone(),
            version,
            staging,
            received: stats.input,
            sha256: stats.digest.finalize().into(),
        })
    }

    async fn publish(
        self,
        transfer: &Transfer,
        warning: Option<String>,
    ) -> Result<FtpTransferReport> {
        let Self {
            staging,
            mut output,
            stats,
            ..
        } = self;
        transfer
            .begin_publication()
            .map_err(|_| "FTP 전송을 중단했습니다.")?;
        output
            .flush()
            .await
            .map_err(|_| "다운로드 파일을 기록할 수 없습니다.")?;
        drop(output);
        tokio::task::spawn_blocking(move || staging.publish())
            .await
            .map_err(|_| "다운로드 파일을 저장할 수 없습니다.")??;
        Ok(stats.saved(None, warning))
    }
}

impl Client {
    async fn download(
        &mut self,
        input: &FtpDownload,
        transfer: &Transfer,
        progress: &impl Fn(SftpTransferProgress),
        mut retained: Option<&mut Option<Checkpoint>>,
    ) -> Result<FtpTransferReport> {
        progress(transfer.report(0, None, false));
        let same_checkpoint = retained
            .as_deref()
            .and_then(Option::as_ref)
            .filter(|file| file.for_file(input));
        if let Some(file) = same_checkpoint {
            file.staging.verify_destination(&input.destination)?;
        }
        let has_checkpoint = same_checkpoint.is_some();
        let may_keep = retained
            .as_deref()
            .is_some_and(|value| value.is_none() || has_checkpoint);
        let (total, version) = self.download_version(&input.source, may_keep).await?;
        check(transfer)?;

        let mut warning = None;
        let mut candidate = None;
        if let Some(previous) = retained
            .as_deref_mut()
            .filter(|_| has_checkpoint)
            .and_then(Option::take)
        {
            if previous.origin == self.download_origin
                && version.as_ref() == Some(&previous.version)
            {
                progress(transfer.report_resumed(
                    previous.received,
                    total,
                    true,
                    previous.received,
                ));
                match DownloadFile::resume(previous, transfer).await {
                    Ok(file) => candidate = Some(file),
                    Err(error) => warning = Some(format!("{error} 파일을 처음부터 받았습니다.")),
                }
            } else {
                warning = Some("서버 주소 또는 파일 정보가 바뀌어 처음부터 받았습니다.".into());
            }
        }
        check(transfer)?;
        let mut file = match candidate {
            Some(file) => file,
            None => DownloadFile::fresh(&input.destination).await?,
        };
        let mut result = self
            .receive_download(&input.source, total, &mut file, transfer, progress)
            .await;
        if let Err(ReceiveError::Restart(cause)) = result {
            drop(file);
            warning = Some(cause);
            file = DownloadFile::fresh(&input.destination).await?;
            result = self
                .receive_download(&input.source, total, &mut file, transfer, progress)
                .await;
        }
        match result {
            Ok(()) => {}
            Err(ReceiveError::Interrupted(error)) => {
                if may_keep && !transfer.cancelled() {
                    if let Some(checkpoint) =
                        file.checkpoint(&self.download_origin, input, version).await
                    {
                        let report = checkpoint.resume_ready(error);
                        if let Some(slot) = retained {
                            *slot = Some(checkpoint);
                        }
                        return Ok(report);
                    }
                }
                return Err(error);
            }
            Err(ReceiveError::Invalid(error) | ReceiveError::Restart(error)) => return Err(error),
        }
        if let Some(expected) = version {
            let (_, current) = self.download_version(&input.source, true).await?;
            if current != Some(expected) {
                return Err(
                    "전송 중 FTP 파일의 크기나 수정 시각이 바뀌었습니다. 다시 다운로드하세요."
                        .into(),
                );
            }
        }
        file.publish(transfer, warning).await
    }

    async fn download_version(
        &mut self,
        source: &str,
        with_time: bool,
    ) -> Result<(Option<u64>, Option<FileVersion>)> {
        if self.ascii {
            return Ok((None, None));
        }
        let size = optional_metadata("FTP 파일 크기 확인", self.stream.size(source))
            .await?
            .map(|size| size as u64);
        let version = if let Some(size) = size.filter(|_| with_time) {
            optional_metadata("FTP 파일 수정 시각 확인", self.stream.mdtm(source))
                .await?
                .map(|modified| FileVersion {
                    size,
                    modified: modified.to_string(),
                })
        } else {
            None
        };
        Ok((size, version))
    }

    async fn receive_download(
        &mut self,
        source: &str,
        total: Option<u64>,
        file: &mut DownloadFile,
        transfer: &Transfer,
        progress: &impl Fn(SftpTransferProgress),
    ) -> std::result::Result<(), ReceiveError> {
        check(transfer).map_err(ReceiveError::invalid)?;
        let base = file.stats.resumed_from;
        if base != 0 {
            let offset = usize::try_from(base - OVERLAP as u64)
                .map_err(|_| ReceiveError::invalid("FTP 재개 위치가 너무 큽니다."))?;
            request("FTP 재개 위치 설정", self.stream.resume_transfer(offset))
                .await
                .map_err(ReceiveError::Interrupted)?;
        }
        let mut data = match timeout(REQUEST_TIMEOUT, self.stream.retr_as_stream(source)).await {
            Ok(Ok(data)) => data,
            Ok(Err(FtpError::UnexpectedResponse(reply)))
                if base != 0 && (500..=504).contains(&(reply.status as u32)) =>
            {
                return Err(ReceiveError::Restart(
                    "서버가 FTP 재개를 지원하지 않아 파일을 처음부터 받았습니다.".into(),
                ));
            }
            Ok(Err(error)) => {
                return Err(ReceiveError::Interrupted(ftp_error(
                    "FTP 다운로드 시작",
                    error,
                )))
            }
            Err(_) => {
                return Err(ReceiveError::Interrupted(
                    "FTP 다운로드 시작 응답 시간이 초과되었습니다.".into(),
                ))
            }
        };
        let mut bytes = vec![0; BUFFER_SIZE];
        if base != 0 {
            timeout(DATA_TIMEOUT, data.read_exact(&mut bytes[..OVERLAP]))
                .await
                .map_err(|_| {
                    ReceiveError::Interrupted("FTP 이어받기 대조 시간이 초과되었습니다.".into())
                })?
                .map_err(|_| {
                    ReceiveError::Interrupted(
                        "FTP 이어받기 대조 데이터를 끝까지 읽지 못했습니다.".into(),
                    )
                })?;
            if bytes[..OVERLAP] != file.overlap {
                abort_discarded_download(self.stream.abort(data)).await?;
                return Err(ReceiveError::Restart(
                    "서버의 이어받기 위치에서 데이터가 달라 처음부터 받았습니다.".into(),
                ));
            }
        }
        progress(transfer.report_resumed(file.stats.input, total, false, base));
        loop {
            check(transfer).map_err(ReceiveError::invalid)?;
            let count = timeout(DATA_TIMEOUT, data.read(&mut bytes))
                .await
                .map_err(|_| {
                    ReceiveError::Interrupted(
                        "서버에서 FTP 데이터를 기다리는 시간이 초과되었습니다.".into(),
                    )
                })?
                .map_err(|_| {
                    ReceiveError::Interrupted("FTP 다운로드 데이터를 읽을 수 없습니다.".into())
                })?;
            if count == 0 {
                break;
            }
            if total.is_some_and(|size| file.stats.input + count as u64 > size) {
                if base != 0 {
                    abort_discarded_download(self.stream.abort(data)).await?;
                    return Err(ReceiveError::Restart(
                        "서버가 요청한 FTP 재개 위치보다 앞에서 전송해 처음부터 받았습니다.".into(),
                    ));
                }
                return Err(ReceiveError::invalid(
                    "FTP 파일의 크기가 전송 중 바뀌었습니다. 다시 다운로드하세요.",
                ));
            }
            file.output
                .write_all(&bytes[..count])
                .await
                .map_err(|_| ReceiveError::invalid("다운로드 파일을 기록할 수 없습니다."))?;
            file.stats
                .record(&bytes[..count], count, total, transfer, progress);
        }
        request("FTP 다운로드 완료 확인", data.finish())
            .await
            .map_err(ReceiveError::Interrupted)?;
        if total.is_some_and(|size| file.stats.input != size) {
            return Err(ReceiveError::Interrupted(
                "다운로드한 FTP 파일의 크기가 서버와 일치하지 않습니다.".into(),
            ));
        }
        Ok(())
    }
}

enum ReceiveError {
    Interrupted(String),
    Invalid(String),
    Restart(String),
}

impl ReceiveError {
    fn invalid(message: &str) -> Self {
        Self::Invalid(message.into())
    }
}

async fn abort_discarded_download(
    action: impl Future<Output = FtpResult<()>>,
) -> std::result::Result<(), ReceiveError> {
    // A server may accept ABOR after it has already closed the data channel.
    match timeout(REQUEST_TIMEOUT, action).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(FtpError::UnexpectedResponse(reply)))
            if reply.status == Status::DataConnectionOpen =>
        {
            Ok(())
        }
        Ok(Err(error)) => Err(ReceiveError::Invalid(ftp_error(
            "FTP 재개 상태 확인",
            error,
        ))),
        Err(_) => Err(ReceiveError::Invalid(
            "FTP 재개 상태 확인 시간이 초과되었습니다.".into(),
        )),
    }
}

async fn optional_metadata<T>(
    operation: &str,
    action: impl Future<Output = FtpResult<T>>,
) -> Result<Option<T>> {
    match timeout(REQUEST_TIMEOUT, action).await {
        Ok(Ok(value)) => Ok(Some(value)),
        Ok(Err(FtpError::UnexpectedResponse(reply))) if reply.status as u32 != 421 => Ok(None),
        Ok(Err(error)) => Err(ftp_error(operation, error)),
        Err(_) => Err(format!("{operation} 시간이 초과되었습니다.")),
    }
}

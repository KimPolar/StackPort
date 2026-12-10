//! Bounded FTP streaming with local no-clobber publication and server-unique uploads.

use super::{
    file_path, request, unsupported, validate_path, Client, FtpManager, Session, DATA_TIMEOUT,
};
use crate::{
    local_file::NewFile,
    sftp::{open_local_file, Transfer},
    Result, SftpTransferProgress,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use suppaftp::{Encoding, FtpError, Status};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    time::timeout,
};

const BUFFER_SIZE: usize = 64 * 1024;

#[derive(Deserialize)]
pub struct FtpDownload {
    source: String,
    destination: String,
}

#[derive(Deserialize)]
pub struct FtpUpload {
    source: String,
    directory: String,
    filename: String,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum FtpTransferReport {
    Saved {
        bytes: String,
        sha256: String,
        saved_as: Option<String>,
        warning: Option<String>,
    },
    Cancelled {
        cleanup_warning: Option<String>,
    },
    Unconfirmed {
        error: String,
    },
}

impl FtpManager {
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
        let session = self.session(id)?;
        let mut slot = session
            .client
            .try_lock()
            .map_err(|_| "같은 FTP 연결에서 파일 작업이 진행 중입니다.")?;
        let client = slot
            .as_mut()
            .ok_or("FTP 연결이 닫혔습니다. 다시 연결하세요.")?;
        let transfer = session.register_transfer()?;
        let result = client.download(input, &transfer.control, progress).await;
        match result {
            Ok(report) => Ok(report),
            Err(_) if transfer.control.cancelled() => Ok(FtpTransferReport::Cancelled {
                cleanup_warning: None,
            }),
            Err(error) => Err(error),
        }
    }

    pub async fn upload(
        &self,
        id: &str,
        input: FtpUpload,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<FtpTransferReport> {
        let destination = file_path(&input.directory, &input.filename)?;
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
            .upload(input, destination, &transfer.control, progress)
            .await;
        match result {
            Ok(report) => Ok(report),
            Err(UploadError {
                message,
                remote_warning: Some(warning),
            }) => Ok(FtpTransferReport::Unconfirmed {
                error: format!("{message} {warning}"),
            }),
            Err(_) if transfer.control.cancelled() => Ok(FtpTransferReport::Cancelled {
                cleanup_warning: None,
            }),
            Err(error) => Err(error.message),
        }
    }

    pub fn cancel_transfer(&self, id: &str, transfer_id: &str) -> bool {
        self.session(id).ok().is_some_and(|session| {
            session.state.lock().ok().is_some_and(|state| {
                state
                    .active
                    .as_ref()
                    .filter(|transfer| transfer.id == transfer_id)
                    .is_some_and(|transfer| transfer.cancel())
            })
        })
    }

    pub async fn queue_connected(&self, id: &str) -> Result<bool> {
        let Ok(session) = self.session(id) else {
            return Ok(false);
        };
        let mut slot = session
            .client
            .try_lock()
            .map_err(|_| "같은 FTP 연결에서 파일 작업이 진행 중입니다.")?;
        let Some(client) = slot.as_mut() else {
            return Ok(false);
        };
        let healthy = matches!(
            timeout(Duration::from_secs(4), client.stream.noop()).await,
            Ok(Ok(()))
        );
        if !healthy {
            slot.take();
        }
        Ok(healthy)
    }
}

struct Registration<'a> {
    session: &'a Session,
    control: Arc<Transfer>,
}

impl Session {
    fn register_transfer(&self) -> Result<Registration<'_>> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| "FTP 전송 상태를 확인할 수 없습니다.")?;
        if state.closed {
            return Err("FTP 연결이 닫혔습니다. 다시 연결하세요.".into());
        }
        let control = Arc::new(Transfer::new());
        state.active = Some(Arc::clone(&control));
        Ok(Registration {
            session: self,
            control,
        })
    }
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        Mutex::lock(&self.session.state)
            .unwrap_or_else(|error| error.into_inner())
            .active
            .take();
    }
}

impl Client {
    async fn download(
        &mut self,
        input: FtpDownload,
        transfer: &Transfer,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<FtpTransferReport> {
        progress(transfer.report(0, None, false));
        let (staging, output) = tokio::task::spawn_blocking(move || {
            let staging = NewFile::stage(&input.destination, None, ".stackport-ftp-")?;
            let output = tokio::fs::File::from_std(staging.writer()?);
            Ok::<_, String>((staging, output))
        })
        .await
        .map_err(|_| "FTP 다운로드 경로를 준비할 수 없습니다.")??;
        check(transfer)?;
        let expected = if self.ascii {
            None
        } else {
            match timeout(super::REQUEST_TIMEOUT, self.stream.size(&input.source)).await {
                Ok(Ok(bytes)) => Some(bytes as u64),
                Ok(Err(FtpError::UnexpectedResponse(_))) => None,
                Ok(Err(error)) => return Err(super::ftp_error("FTP 파일 크기 확인", error)),
                Err(_) => return Err("FTP 파일 크기 확인 시간이 초과되었습니다.".into()),
            }
        };
        let mut data = request(
            "FTP 다운로드 시작",
            self.stream.retr_as_stream(&input.source),
        )
        .await?;
        let mut output = output;
        let mut buffer = vec![0; BUFFER_SIZE];
        let mut stats = TransferStats::default();
        loop {
            check(transfer)?;
            let count = timeout(DATA_TIMEOUT, data.read(&mut buffer))
                .await
                .map_err(|_| "서버에서 FTP 데이터를 기다리는 시간이 초과되었습니다.")?
                .map_err(|_| "FTP 다운로드 데이터를 읽을 수 없습니다.")?;
            if count == 0 {
                break;
            }
            let bytes = &buffer[..count];
            output
                .write_all(bytes)
                .await
                .map_err(|_| "다운로드 파일을 기록할 수 없습니다.")?;
            stats.record(bytes, bytes.len(), expected, transfer, &progress);
            if expected.is_some_and(|size| stats.input > size) {
                return Err("FTP 파일의 크기가 전송 중 바뀌었습니다. 다시 다운로드하세요.".into());
            }
        }
        request("FTP 다운로드 완료 확인", data.finish()).await?;
        if expected.is_some_and(|size| stats.input != size) {
            return Err("다운로드한 FTP 파일의 크기가 서버와 일치하지 않습니다.".into());
        }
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
        Ok(stats.saved(None, None))
    }

    async fn upload(
        &mut self,
        input: FtpUpload,
        destination: String,
        transfer: &Transfer,
        progress: impl Fn(SftpTransferProgress),
    ) -> std::result::Result<FtpTransferReport, UploadError> {
        progress(transfer.report(0, None, false));
        let (source, expected) = tokio::task::spawn_blocking(move || {
            let file = open_local_file(&input.source)?;
            let size = file
                .metadata()
                .map_err(|_| "로컬 파일의 크기를 확인할 수 없습니다.")?
                .len();
            Ok::<_, String>((tokio::fs::File::from_std(file), size))
        })
        .await
        .map_err(|_| "업로드할 로컬 파일을 준비할 수 없습니다.")??;
        check(transfer)?;

        // The server allocates the final name atomically. FTP rename and STOR can replace files.
        let command = format!("STOU {destination}");
        self.encoding
            .encode(&command)
            .map_err(|_| "원격 경로를 선택한 문자 인코딩으로 보낼 수 없습니다.")?;
        let (response, mut data) = match timeout(
            super::REQUEST_TIMEOUT,
            self.stream
                .custom_data_command(command, &[Status::AboutToSend, Status::AlreadyOpen]),
        )
        .await
        {
            Ok(Ok(transfer)) => transfer,
            Ok(Err(error)) if unsupported(&error) => {
                return Err("서버가 고유 이름 FTP 업로드(STOU)를 지원하지 않습니다.".into())
            }
            Ok(Err(error))
                if matches!(&error, FtpError::UnexpectedResponse(reply)
                if matches!(reply.status as u32, 500..=504 | 530 | 550 | 553)) =>
            {
                return Err(super::ftp_error("FTP 업로드 시작", error).into())
            }
            Ok(Err(error)) => {
                return Err(UploadError::after_start(
                    super::ftp_error("FTP 업로드 시작", error),
                    None,
                ))
            }
            Err(_) => {
                return Err(UploadError::after_start(
                    "FTP 업로드 시작 시간이 초과되었습니다.",
                    None,
                ))
            }
        };
        let reply = self.encoding.decode(&response.body);
        let remote_name = upload_name(&reply, &input.directory);
        let result = async {
            let mut input = source;
            let mut buffer = vec![0; BUFFER_SIZE];
            let mut converted = Vec::with_capacity(BUFFER_SIZE * 2);
            let mut preceding_cr = false;
            let mut stats = TransferStats::default();
            loop {
                check(transfer)?;
                let count = input
                    .read(&mut buffer)
                    .await
                    .map_err(|_| "로컬 업로드 파일을 읽을 수 없습니다.")?;
                if count == 0 {
                    break;
                }
                if stats.input + count as u64 > expected {
                    return Err("로컬 파일의 크기가 바뀌었습니다.");
                }
                let bytes = if self.ascii {
                    encode_ascii(&buffer[..count], &mut preceding_cr, &mut converted);
                    &converted
                } else {
                    &buffer[..count]
                };
                timeout(DATA_TIMEOUT, data.write_all(bytes))
                    .await
                    .map_err(|_| "서버에 FTP 데이터를 보내는 시간이 초과되었습니다.")?
                    .map_err(|_| "FTP 업로드 데이터를 보낼 수 없습니다.")?;
                stats.record(bytes, count, Some(expected), transfer, &progress);
            }
            if stats.input != expected {
                return Err("로컬 파일의 크기가 바뀌었습니다.");
            }
            transfer
                .begin_publication()
                .map_err(|_| "FTP 전송을 중단했습니다.")?;
            timeout(DATA_TIMEOUT, data.shutdown())
                .await
                .map_err(|_| "FTP 업로드 데이터 연결을 닫는 시간이 초과되었습니다.")?
                .map_err(|_| "FTP 업로드 데이터 연결의 종료를 확인할 수 없습니다.")?;
            Ok(stats)
        }
        .await
        .map_err(|error| UploadError::after_start(error, remote_name.as_deref()))?;
        request("FTP 업로드 완료 확인", data.finish())
            .await
            .map_err(|error| UploadError::after_start(error, remote_name.as_deref()))?;
        let warning = remote_name.is_none().then(|| {
            "서버가 저장한 이름을 반환하지 않았습니다. 원격 폴더를 새로고침해 확인하세요.".into()
        });
        Ok(result.saved(remote_name, warning))
    }
}

#[derive(Default)]
struct TransferStats {
    input: u64,
    wire: u64,
    digest: Sha256,
    last_report: Option<Instant>,
}

impl TransferStats {
    fn record(
        &mut self,
        bytes: &[u8],
        input: usize,
        total: Option<u64>,
        transfer: &Transfer,
        update: impl Fn(SftpTransferProgress),
    ) {
        self.input += input as u64;
        self.wire += bytes.len() as u64;
        self.digest.update(bytes);
        let now = Instant::now();
        if self
            .last_report
            .is_none_or(|last| now.duration_since(last) >= Duration::from_millis(120))
            || total == Some(self.input)
        {
            update(transfer.report(self.input, total, false));
            self.last_report = Some(now);
        }
    }

    fn saved(self, saved_as: Option<String>, warning: Option<String>) -> FtpTransferReport {
        FtpTransferReport::Saved {
            bytes: self.wire.to_string(),
            sha256: format!("{:x}", self.digest.finalize()),
            saved_as,
            warning,
        }
    }
}

fn check(transfer: &Transfer) -> std::result::Result<(), &'static str> {
    if transfer.cancelled() {
        Err("FTP 전송을 중단했습니다.")
    } else {
        Ok(())
    }
}

fn encode_ascii(input: &[u8], preceding_cr: &mut bool, output: &mut Vec<u8>) {
    output.clear();
    for &byte in input {
        if byte == b'\n' && !*preceding_cr {
            output.push(b'\r');
        }
        output.push(byte);
        *preceding_cr = byte == b'\r';
    }
}

fn upload_name(reply: &str, folder: &str) -> Option<String> {
    let name = reply
        .trim_end_matches(['\r', '\n'])
        .get(4..)?
        .strip_prefix("FILE: ")?;
    let name = if name.starts_with('/') {
        let (parent, name) = name.rsplit_once('/')?;
        if parent != folder.trim_end_matches('/') {
            return None;
        }
        name
    } else {
        name
    };
    if name.contains('\u{fffd}') || file_path(folder, name).is_err() {
        return None;
    }
    Some(name.to_owned())
}

struct UploadError {
    message: String,
    remote_warning: Option<String>,
}

impl UploadError {
    fn after_start(message: impl Into<String>, name: Option<&str>) -> Self {
        let path = name.map_or_else(
            || "고유 이름의 파일".into(),
            |name| format!("‘{name}’ 파일"),
        );
        Self {
            message: message.into(),
            remote_warning: Some(format!(
                "전송을 완료하지 못한 {path}이 서버에 남아 있을 수 있습니다."
            )),
        }
    }
}

impl From<String> for UploadError {
    fn from(message: String) -> Self {
        Self {
            message,
            remote_warning: None,
        }
    }
}

impl From<&str> for UploadError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

//! Stream verified SFTP reads into a local file, then publish without replacing a destination.

use super::{
    audit::FileOperation,
    collision::{alternative_names, resolve_existing, NO_FREE_NAME},
    sync::{ensure_local_parent, SyncCopy},
    transfer::{
        check_remote_snapshot, read_file_chunk, remote_file_size, request, ReadFailure, Transfer,
        CHUNK_SIZE,
    },
    RemotePath, SftpCollisionPolicy, SftpManager, SftpTransferOutcome, SftpTransferProgress,
    SftpTransferReport,
};
use crate::{local_file::valid_filename, Result};
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, OpenFlags, SftpHandle, SftpString},
};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tempfile::{NamedTempFile, TempPath};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

const OVERLAP: u64 = 64 * 1024;

struct DownloadStage {
    local: tokio::fs::File,
    temporary: TempPath,
    received: u64,
    checksum: Sha256,
}

pub(super) struct Checkpoint {
    origin: String,
    source: SftpString,
    destination: PathBuf,
    size: u64,
    modified: u32,
    stage: DownloadStage,
}

impl Checkpoint {
    fn report(&self, error: String) -> SftpTransferOutcome {
        SftpTransferOutcome::ResumeReady {
            error,
            received: self.stage.received.to_string(),
        }
    }
}

struct Recovery<'a> {
    origin: String,
    slot: &'a mut Option<Checkpoint>,
}

enum Destination {
    Available(String, Option<String>),
    Existing(String),
}

impl SftpManager {
    pub fn begin_download_queue(&self) -> Result<String> {
        self.downloads.begin()
    }

    pub fn close_download_queue(&self, id: &str) {
        self.downloads.close(id);
    }

    pub fn close_download_queues(&self) {
        self.downloads.clear();
    }

    pub async fn download(
        &self,
        id: &str,
        source: RemotePath,
        destination: String,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        self.download_with_collision(
            id,
            source,
            destination,
            SftpCollisionPolicy::Error,
            progress,
        )
        .await
    }

    pub async fn download_with_collision(
        &self,
        id: &str,
        source: RemotePath,
        destination: String,
        collision: SftpCollisionPolicy,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        self.download_with_queue(id, source, destination, collision, None, progress)
            .await
    }

    pub async fn download_with_queue(
        &self,
        id: &str,
        source: RemotePath,
        destination: String,
        collision: SftpCollisionPolicy,
        queue_id: Option<String>,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        let source = source.into_path()?;
        let queue = queue_id
            .as_deref()
            .map(|id| self.downloads.get(id))
            .transpose()?;
        let mut slot = queue
            .as_ref()
            .map(|queue| {
                queue
                    .try_lock()
                    .map_err(|_| "대기열에서 다른 SFTP 다운로드가 진행 중입니다.")
            })
            .transpose()?;
        self.run_transfer(
            id,
            FileOperation::Download,
            |session, transfer| async move {
                progress(transfer.report(0, None, false));
                let origin = slot.as_ref().map(|_| session.recovery_identity());
                if let Some(retained) = slot.as_deref().and_then(Option::as_ref) {
                    if retained.source != source || origin.as_ref() != Some(&retained.origin) {
                        return Err(
                            "받다가 중단된 파일을 원래 SFTP 연결에서 먼저 이어받으세요.".into()
                        );
                    }
                }
                let selected = if collision == SftpCollisionPolicy::Error {
                    Ok(Destination::Available(destination, None))
                } else {
                    tokio::task::spawn_blocking(move || choose_destination(&destination, collision))
                        .await
                        .unwrap_or_else(|_| Err("다운로드 경로를 확인할 수 없습니다.".into()))
                };
                let selected =
                    match selected.and_then(|selected| transfer.check().map(|()| selected)) {
                        Ok(selected) => selected,
                        Err(error) => {
                            if let Some(slot) = &mut slot {
                                slot.take();
                            }
                            return Err(error);
                        }
                    };
                let (destination, saved_as) = match selected {
                    Destination::Available(path, name) => (path, name),
                    Destination::Existing(path) => {
                        if let Some(slot) = &mut slot {
                            slot.take();
                        }
                        return resolve_existing(
                            collision,
                            &session.files,
                            path,
                            &source,
                            &transfer,
                            &progress,
                        )
                        .await;
                    }
                };
                let recovery = slot
                    .as_deref_mut()
                    .zip(origin)
                    .map(|(slot, origin)| Recovery { origin, slot });
                let result = download_file_inner(
                    &session.files,
                    source,
                    destination,
                    &transfer,
                    |received, total, verifying, base| {
                        progress(transfer.report_resumed(received, total, verifying, base));
                    },
                    None,
                    recovery,
                )
                .await;
                match result {
                    Ok(outcome) => Ok(outcome.with_name(saved_as)),
                    Err(error) if transfer.cancelled() => {
                        if let Some(slot) = &mut slot {
                            slot.take();
                        }
                        Err(error)
                    }
                    Err(error) => match slot.as_deref().and_then(Option::as_ref) {
                        Some(retained) => Ok(retained.report(error)),
                        None => Err(error),
                    },
                }
            },
        )
        .await
    }
}

pub(super) async fn download_file(
    files: &RawSftpSession,
    source: SftpString,
    destination: String,
    transfer: &Transfer,
    progress: impl Fn(u64, Option<u64>),
    copy: Option<SyncCopy>,
) -> Result<SftpTransferOutcome> {
    download_file_inner(
        files,
        source,
        destination,
        transfer,
        |received, total, _, _| progress(received, total),
        copy,
        None,
    )
    .await
}

async fn download_file_inner(
    files: &RawSftpSession,
    source: SftpString,
    destination: String,
    transfer: &Transfer,
    progress: impl Fn(u64, Option<u64>, bool, u64),
    copy: Option<SyncCopy>,
    mut recovery: Option<Recovery<'_>>,
) -> Result<SftpTransferOutcome> {
    transfer.check()?;
    let replacement = copy.and_then(|copy| copy.replacement);
    let destination = tokio::task::spawn_blocking(move || {
        if let Some(replacement) = replacement {
            replacement.verify_local(Path::new(&destination))?;
        }
        validate_destination(&destination, copy.is_some(), replacement.is_some())
    })
    .await
    .map_err(|_| "다운로드 경로를 준비할 수 없습니다.")?;
    let destination = match destination {
        Ok(destination) => destination,
        Err(error) => {
            if let Some(recovery) = recovery {
                recovery.slot.take();
            }
            return Err(error);
        }
    };
    transfer.check()?;
    let listed = match request(files.lstat(source.clone())).await {
        Ok(response) => response.attrs,
        Err(error) => {
            let failure = ReadFailure::Request(error);
            if let Some(recovery) = recovery.filter(|_| !failure.interrupted()) {
                recovery.slot.take();
            }
            return Err(failure.message());
        }
    };
    let previous = recovery.as_mut().and_then(|context| context.slot.take());
    let expected = remote_file_size(&listed)?;
    if let Some(copy) = copy {
        copy.source.check(expected, listed.mtime.map(u64::from))?;
    }
    let mut warning = None;
    let mut stage = match previous {
        Some(previous)
            if previous.destination == destination
                && previous.size == expected
                && Some(previous.modified) == listed.mtime =>
        {
            previous.stage
        }
        previous => {
            if previous.is_some() {
                warning =
                    Some("원격 파일 정보 또는 저장 경로가 바뀌어 처음부터 받았습니다.".into());
            }
            drop(previous);
            DownloadStage::fresh(destination.clone()).await?
        }
    };
    transfer.check()?;
    let received = receive(
        files,
        &source,
        &mut stage,
        &listed,
        expected,
        transfer,
        progress,
        recovery.is_some() || copy.is_some(),
    )
    .await;
    let resumed_from = match received {
        Ok((offset, reset_warning)) => {
            warning = reset_warning.or(warning);
            offset
        }
        Err(failure) => {
            let interrupted = failure.interrupted();
            let error = failure.message();
            if let Some((context, modified)) = recovery
                .zip(listed.mtime)
                .filter(|_| interrupted && stage.received > OVERLAP && !transfer.cancelled())
            {
                stage
                    .local
                    .flush()
                    .await
                    .map_err(|_| "다운로드 파일을 기록할 수 없습니다.")?;
                let checkpoint = Checkpoint {
                    origin: context.origin,
                    source,
                    destination,
                    size: expected,
                    modified,
                    stage,
                };
                let report = checkpoint.report(error);
                *context.slot = Some(checkpoint);
                return Ok(report);
            }
            return Err(error);
        }
    };
    let DownloadStage {
        local,
        temporary,
        checksum,
        ..
    } = stage;
    let digest = format!("{:x}", checksum.finalize());
    if let Some(replacement) = replacement {
        replacement.check_source(&digest)?;
    }
    transfer.check()?;
    local
        .sync_all()
        .await
        .map_err(|_| "다운로드 파일을 디스크에 기록할 수 없습니다.")?;
    drop(local);
    transfer.begin_publication()?;
    let publish_warning = tokio::task::spawn_blocking(move || {
        if let Some(replacement) = replacement {
            return replacement.publish_local(temporary, &destination);
        }
        if copy.is_some() {
            ensure_local_parent(&destination)?;
        }
        publish(temporary, destination).map(|()| None)
    })
    .await
    .map_err(|_| "다운로드 파일을 저장할 수 없습니다.")??;
    Ok(SftpTransferOutcome::Saved {
        bytes: expected.to_string(),
        sha256: digest,
        warning: publish_warning.or(warning),
        saved_as: None,
        resumed_from: (resumed_from != 0).then(|| resumed_from.to_string()),
    })
}

enum DownloadFailure {
    File(String),
    Read(ReadFailure),
}

impl From<String> for DownloadFailure {
    fn from(message: String) -> Self {
        Self::File(message)
    }
}

impl From<ReadFailure> for DownloadFailure {
    fn from(failure: ReadFailure) -> Self {
        Self::Read(failure)
    }
}

impl DownloadFailure {
    fn interrupted(&self) -> bool {
        matches!(self, Self::Read(failure) if failure.interrupted())
    }

    fn message(self) -> String {
        match self {
            Self::File(error) => error,
            Self::Read(error) => error.message(),
        }
    }
}

async fn receive(
    files: &RawSftpSession,
    source: &SftpString,
    stage: &mut DownloadStage,
    listed: &FileAttributes,
    expected: u64,
    transfer: &Transfer,
    progress: impl Fn(u64, Option<u64>, bool, u64),
    verify_path: bool,
) -> std::result::Result<(u64, Option<String>), DownloadFailure> {
    let handle = request(files.open(source.clone(), OpenFlags::READ, FileAttributes::empty()))
        .await
        .map_err(ReadFailure::Request)?
        .handle;
    let result = copy_contents(files, &handle, stage, listed, expected, transfer, progress).await;
    let closed = request(files.close(handle))
        .await
        .map_err(ReadFailure::Request);
    let receipt = result?;
    closed?;
    if verify_path {
        let current = request(files.lstat(source.clone()))
            .await
            .map_err(ReadFailure::Request)?
            .attrs;
        check_remote_snapshot(listed, &current, expected)?;
    }
    Ok(receipt)
}

async fn copy_contents(
    files: &RawSftpSession,
    handle: &SftpHandle,
    stage: &mut DownloadStage,
    listed: &FileAttributes,
    expected: u64,
    transfer: &Transfer,
    progress: impl Fn(u64, Option<u64>, bool, u64),
) -> std::result::Result<(u64, Option<String>), DownloadFailure> {
    let opened = request(files.fstat(handle.clone()))
        .await
        .map_err(ReadFailure::Request)?
        .attrs;
    check_remote_snapshot(listed, &opened, expected)?;
    let mut warning = None;
    if stage.received > 0 {
        progress(stage.received, Some(expected), true, stage.received);
        if !stage.verify_local(transfer).await? {
            warning = Some("보관한 파일이 바뀌어 처음부터 받았습니다.".into());
        } else if !stage.verify_overlap(files, handle, transfer).await? {
            warning = Some("서버의 이어받기 위치에서 데이터가 달라 처음부터 받았습니다.".into());
        }
        if warning.is_some() {
            stage.clear().await?;
        }
    }
    let resumed_from = stage.received;
    progress(stage.received, Some(expected), false, resumed_from);
    let mut last_update = Instant::now();
    while stage.received < expected {
        transfer.check()?;
        let wanted = (expected - stage.received).min(u64::from(CHUNK_SIZE)) as u32;
        let data = read_file_chunk(files, handle, stage.received, wanted).await?;
        transfer.check()?;
        stage
            .local
            .write_all(&data)
            .await
            .map_err(|_| "다운로드 파일에 쓸 수 없습니다.".to_owned())?;
        stage.checksum.update(&data);
        stage.received += data.len() as u64;
        if stage.received == expected || last_update.elapsed() >= Duration::from_millis(200) {
            progress(stage.received, Some(expected), false, resumed_from);
            last_update = Instant::now();
        }
    }
    transfer.check()?;
    let finished = request(files.fstat(handle.clone()))
        .await
        .map_err(ReadFailure::Request)?
        .attrs;
    check_remote_snapshot(&opened, &finished, expected)?;
    Ok((resumed_from, warning))
}

impl DownloadStage {
    async fn fresh(destination: PathBuf) -> Result<Self> {
        let temporary = tokio::task::spawn_blocking(move || create_temporary(&destination))
            .await
            .map_err(|_| "다운로드 임시 파일을 만들 수 없습니다.")??;
        let (local, temporary) = temporary.into_parts();
        Ok(Self {
            local: tokio::fs::File::from_std(local),
            temporary,
            received: 0,
            checksum: Sha256::new(),
        })
    }

    async fn clear(&mut self) -> Result<()> {
        const ERROR: &str = "다운로드 임시 파일을 비울 수 없습니다.";
        self.local.set_len(0).await.map_err(|_| ERROR)?;
        self.local.rewind().await.map_err(|_| ERROR)?;
        self.received = 0;
        self.checksum = Sha256::new();
        Ok(())
    }

    async fn verify_local(&mut self, transfer: &Transfer) -> Result<bool> {
        if !self
            .local
            .metadata()
            .await
            .is_ok_and(|meta| meta.len() == self.received)
            || self.local.rewind().await.is_err()
        {
            return Ok(false);
        }
        let mut bytes = vec![0; CHUNK_SIZE as usize];
        let mut remaining = self.received;
        let mut checksum = Sha256::new();
        while remaining > 0 {
            transfer.check()?;
            let size = remaining.min(bytes.len() as u64) as usize;
            if self.local.read_exact(&mut bytes[..size]).await.is_err() {
                return Ok(false);
            }
            checksum.update(&bytes[..size]);
            remaining -= size as u64;
        }
        Ok(checksum.finalize() == self.checksum.clone().finalize())
    }

    async fn verify_overlap(
        &mut self,
        files: &RawSftpSession,
        handle: &SftpHandle,
        transfer: &Transfer,
    ) -> std::result::Result<bool, DownloadFailure> {
        let mut offset = self.received - OVERLAP;
        if self.local.seek(io::SeekFrom::Start(offset)).await.is_err() {
            return Ok(false);
        }
        let mut local = vec![0; CHUNK_SIZE as usize];
        while offset < self.received {
            transfer.check()?;
            let wanted = (self.received - offset).min(u64::from(CHUNK_SIZE)) as u32;
            let remote = read_file_chunk(files, handle, offset, wanted).await?;
            let chunk = &mut local[..remote.len()];
            if self.local.read_exact(chunk).await.is_err() || chunk != remote.as_slice() {
                return Ok(false);
            }
            offset += remote.len() as u64;
        }
        Ok(true)
    }
}

fn validate_destination(
    destination: &str,
    strict_parent: bool,
    replacing: bool,
) -> Result<PathBuf> {
    let destination = destination_path(destination, strict_parent)?;
    match fs::symlink_metadata(&destination) {
        Ok(metadata) if replacing && metadata.is_file() && !super::local_link(&metadata) => {}
        Ok(_) => return Err("같은 이름의 파일이 있습니다. 새 파일 이름을 입력하세요.".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound && replacing => {
            return Err("갱신 대상 파일이 사라졌습니다. 다시 비교하세요.".into())
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("다운로드 경로에 접근할 수 없습니다.".into()),
    }
    Ok(destination)
}

fn create_temporary(destination: &Path) -> Result<NamedTempFile> {
    tempfile::Builder::new()
        .prefix(".stackport-download-")
        .tempfile_in(destination.parent().ok_or("다운로드 폴더를 지정하세요.")?)
        .map_err(|_| "다운로드 임시 파일을 만들 수 없습니다.".into())
}

pub(super) fn destination_path(destination: &str, strict_parent: bool) -> Result<PathBuf> {
    let path = Path::new(destination);
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or("저장할 파일 이름을 입력하세요.")?;
    if !path.is_absolute()
        || !valid_filename(name)
        || (cfg!(windows) && destination.starts_with("\\\\.\\"))
    {
        return Err("새 다운로드 파일의 유효한 절대 경로를 입력하세요.".into());
    }
    let parent = path.parent().ok_or("다운로드 폴더를 지정하세요.")?;
    let parent = if strict_parent {
        ensure_local_parent(path)?;
        parent.to_path_buf()
    } else {
        parent
            .canonicalize()
            .map_err(|_| "다운로드 폴더를 열 수 없습니다.")?
    };
    Ok(parent.join(name))
}

fn choose_destination(destination: &str, collision: SftpCollisionPolicy) -> Result<Destination> {
    fn path_exists(path: &Path) -> Result<bool> {
        match fs::symlink_metadata(path) {
            Ok(_) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(_) => Err("다운로드 경로에 접근할 수 없습니다.".into()),
        }
    }

    let destination = destination_path(destination, false)?;
    let text = |path: &Path| {
        path.to_str()
            .map(str::to_owned)
            .ok_or("로컬 경로를 읽을 수 없습니다.")
    };
    if !path_exists(&destination)? {
        return Ok(Destination::Available(text(&destination)?, None));
    }
    if collision != SftpCollisionPolicy::Rename {
        return Ok(Destination::Existing(text(&destination)?));
    }
    let name = destination
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or("저장할 파일 이름을 입력하세요.")?;
    for name in alternative_names(name) {
        let candidate = destination.with_file_name(&name);
        if !path_exists(&candidate)? {
            return Ok(Destination::Available(text(&candidate)?, Some(name)));
        }
    }
    Err(NO_FREE_NAME.into())
}

fn publish(temporary: TempPath, destination: PathBuf) -> Result<()> {
    temporary.persist_noclobber(destination).map_err(|error| {
        if error.error.kind() == io::ErrorKind::AlreadyExists {
            "다운로드 중 같은 이름의 파일이 생겼습니다. 새 경로를 선택하세요.".into()
        } else {
            "다운로드 파일을 저장할 수 없습니다.".into()
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn local_destination_is_not_replaced_when_a_file_appears_during_download() {
        let folder = tempfile::tempdir().unwrap();
        let target = folder.path().join("새 파일.txt");
        let destination = validate_destination(target.to_str().unwrap(), false, false).unwrap();
        let mut temporary = create_temporary(&destination).unwrap();
        temporary.write_all(b"download").unwrap();
        fs::write(&target, b"keep").unwrap();
        assert!(publish(temporary.into_temp_path(), destination).is_err());
        assert!(validate_destination(target.to_str().unwrap(), false, false).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    #[test]
    #[cfg(windows)]
    fn special_windows_names_and_streams_are_refused() {
        for name in [
            "NUL.txt",
            "Com1.log",
            "LPT²",
            "conout$",
            "file.txt:alternate",
            "file.",
            "file ",
            "a?b",
            "nested\\file",
        ] {
            assert!(!valid_filename(name), "{name}");
        }
        assert!(valid_filename("동작 확인.txt"));
    }
}

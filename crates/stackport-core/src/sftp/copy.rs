//! Copy a remote regular file through bounded SFTP reads and writes.

use super::{
    audit::FileOperation,
    collision::{available_remote_name, resolve_remote_copy},
    compare::SessionFile,
    file_error,
    mutation::{direct_child_name, ensure_current_directory, existing_attributes, new_child_path},
    remote_stage::{stage_new_file, StagingTarget},
    transfer::{
        check_remote_snapshot, read_chunk, remote_file_size, request, Transfer, CHUNK_SIZE,
    },
    FilesSession, RemotePath, SftpCollisionPolicy, SftpEntrySource, SftpManager,
    SftpTransferOutcome, SftpTransferProgress, SftpTransferReport, MAX_REMOTE_PATH,
};
use crate::Result;
use russh_sftp::protocol::{FileAttributes, OpenFlags, SftpString};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};

impl SftpManager {
    pub async fn copy_file(
        &self,
        id: &str,
        parent: String,
        source: SftpEntrySource,
        directory: String,
        name: Option<String>,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        let plan = CopyPlan::new(parent, source, directory, name)?;
        if plan.destination == plan.source_path {
            return Err("다른 대상 폴더나 새 파일 이름을 선택하세요.".into());
        }
        self.run_transfer(id, FileOperation::Copy, |session, transfer| async move {
            plan.copy(
                &session,
                &session,
                &transfer,
                SftpCollisionPolicy::Error,
                progress,
            )
            .await
        })
        .await
    }

    pub async fn copy_between_sessions(
        &self,
        source_id: &str,
        destination_id: &str,
        parent: String,
        source: SftpEntrySource,
        directory: String,
        name: Option<String>,
        confirmation: String,
        collision: SftpCollisionPolicy,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        if source_id == destination_id {
            return Err("서로 다른 SFTP 연결을 선택하세요.".into());
        }
        let plan = CopyPlan::new(parent, source, directory, name)?;
        let reader = self.session(source_id)?;
        let reader = reader.as_ref();
        self.run_transfer_from(
            destination_id,
            FileOperation::CopyReceive,
            Some((reader, FileOperation::CopySend)),
            |writer, transfer| async move {
                check_confirmation(writer.is_production(), &confirmation)?;
                for session in [reader, writer.as_ref()] {
                    session
                        .verify_profile(
                            &self.store,
                            "SSH 연결 설정이 변경되었습니다. 다시 연결하세요.",
                        )
                        .await?;
                }
                plan.copy(reader, &writer, &transfer, collision, progress)
                    .await
            },
        )
        .await
    }
}

fn check_confirmation(production: bool, confirmation: &str) -> Result<()> {
    if production && confirmation != "PROD" {
        return Err("운영 연결에 파일을 복사하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

struct CopyPlan {
    parent: SftpString,
    source: SftpEntrySource,
    source_path: SftpString,
    directory: SftpString,
    destination: SftpString,
}

impl CopyPlan {
    fn new(
        parent: String,
        source: SftpEntrySource,
        directory: String,
        name: Option<String>,
    ) -> Result<Self> {
        let parent = RemotePath::Token(parent).into_path()?;
        let source_path = RemotePath::Token(source.location.clone()).into_path()?;
        let leaf = direct_child_name(&parent, &source_path)?;
        let directory = RemotePath::Token(directory).into_path()?;
        let destination = match name {
            Some(name) => new_child_path(&directory, &name)?,
            None => directory.join(leaf),
        };
        if destination.len() > MAX_REMOTE_PATH {
            return Err("새 원격 경로가 너무 깁니다.".into());
        }
        Ok(Self {
            parent,
            source,
            source_path,
            directory,
            destination,
        })
    }

    async fn copy(
        self,
        reader: &FilesSession,
        writer: &FilesSession,
        transfer: &Transfer,
        collision: SftpCollisionPolicy,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferOutcome> {
        let Self {
            parent,
            source,
            source_path,
            directory,
            mut destination,
        } = self;
        let update = |bytes, total, verifying| progress(transfer.report(bytes, total, verifying));
        update(0, None, false);
        transfer.check()?;
        let files = &reader.files;
        ensure_current_directory(files, &parent).await?;
        if !std::ptr::eq(reader, writer) || directory != parent {
            ensure_current_directory(&writer.files, &directory).await?;
        }
        let listed = request(files.lstat(source_path.clone()))
            .await
            .map_err(file_error)?
            .attrs;
        source.check_snapshot(&listed)?;
        let expected = remote_file_size(&listed)?;
        let mut saved_as = None;
        if collision != SftpCollisionPolicy::Error {
            transfer.check()?;
            if let Some(existing) = existing_attributes(&writer.files, &destination).await? {
                if collision != SftpCollisionPolicy::Rename {
                    return resolve_remote_copy(
                        collision,
                        SessionFile {
                            files,
                            parent,
                            path: source_path,
                            listed,
                        },
                        SessionFile {
                            files: &writer.files,
                            parent: directory,
                            path: destination,
                            listed: existing,
                        },
                        transfer,
                        &progress,
                    )
                    .await;
                }
                let leaf = direct_child_name(&directory, &destination)?;
                let filename = std::str::from_utf8(leaf)
                    .map_err(|_| "파일 이름을 정확히 읽을 수 없습니다. 새 이름을 입력하세요.")?;
                let (candidate, name) =
                    available_remote_name(&writer.files, &directory, filename, transfer).await?;
                // A long search for an unused name can outlive either original directory.
                transfer.check()?;
                ensure_current_directory(files, &parent).await?;
                ensure_current_directory(&writer.files, &directory).await?;
                destination = candidate;
                saved_as = Some(name);
            }
        }
        let target = StagingTarget {
            directory: &directory,
            path: &destination,
            size: expected,
            fsync_supported: writer.fsync_supported,
        };
        let update = &update;
        stage_new_file(
            &writer.files,
            target,
            transfer,
            update,
            true,
            |destination_handle| async move {
                transfer.check()?;
                let handle = request(files.open(
                    source_path.clone(),
                    OpenFlags::READ,
                    FileAttributes::empty(),
                ))
                .await
                .map_err(file_error)?
                .handle;
                let copied = async {
                    let opened = request(files.fstat(handle.clone()))
                        .await
                        .map_err(file_error)?
                        .attrs;
                    check_remote_snapshot(&listed, &opened, expected)?;
                    update(0, Some(expected), false);
                    let mut offset = 0;
                    let mut checksum = Sha256::new();
                    let mut last_update = Instant::now();
                    while offset < expected {
                        transfer.check()?;
                        let wanted = (expected - offset).min(u64::from(CHUNK_SIZE)) as u32;
                        let data = read_chunk(files, &handle, offset, wanted).await?;
                        transfer.check()?;
                        let length = data.len() as u64;
                        checksum.update(&data);
                        request(writer.files.write(destination_handle.clone(), offset, data))
                            .await
                            .map_err(file_error)?;
                        offset += length;
                        if offset == expected || last_update.elapsed() >= Duration::from_millis(200)
                        {
                            update(offset, Some(expected), false);
                            last_update = Instant::now();
                        }
                    }
                    let current = request(files.fstat(handle.clone()))
                        .await
                        .map_err(file_error)?
                        .attrs;
                    check_remote_snapshot(&opened, &current, expected)?;
                    transfer.check()?;
                    ensure_current_directory(files, &parent).await?;
                    let final_entry = request(files.lstat(source_path))
                        .await
                        .map_err(file_error)?
                        .attrs;
                    check_remote_snapshot(&opened, &final_entry, expected)?;
                    Ok::<_, String>(checksum.finalize().into())
                }
                .await;
                let closed = request(files.close(handle)).await.map_err(file_error);
                let digest = copied?;
                closed?;
                Ok(digest)
            },
        )
        .await
        .map(|outcome| outcome.with_name(saved_as))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

    fn source() -> SftpEntrySource {
        serde_json::from_value(serde_json::json!({
            "location": URL_SAFE_NO_PAD.encode(b"/in/\xff.bin"),
            "kind": "file",
            "size": "8",
            "modified": 123,
        }))
        .unwrap()
    }

    #[test]
    fn cross_session_paths_can_match_but_cannot_escape_the_selected_folders() {
        let parent = URL_SAFE_NO_PAD.encode(b"/in");
        let other = URL_SAFE_NO_PAD.encode(b"/other");
        let plan = CopyPlan::new(parent.clone(), source(), parent.clone(), None).unwrap();
        assert_eq!(plan.destination.as_bytes(), b"/in/\xff.bin");
        assert!(CopyPlan::new(other.clone(), source(), parent.clone(), None).is_err());
        assert!(CopyPlan::new(
            parent.clone(),
            source(),
            other.clone(),
            Some("../out".into())
        )
        .is_err());
        let renamed = CopyPlan::new(parent, source(), other, Some("out.bin".into())).unwrap();
        assert_eq!(renamed.destination.as_bytes(), b"/other/out.bin");
    }

    #[test]
    fn production_destination_requires_an_exact_confirmation() {
        for invalid in ["", "prod", " PROD", "PROD\n"] {
            assert!(check_confirmation(true, invalid).is_err());
        }
        assert!(check_confirmation(true, "PROD").is_ok());
        assert!(check_confirmation(false, "").is_ok());
    }
}

//! Review and publish archive operations over the authenticated SFTP connection.

use super::{
    archive_package::{self, ArchiveEntry, Format, MAX_ARCHIVE_BYTES, MAX_ARCHIVE_ITEMS},
    audit::FileOperation,
    delete::remove_remote_item,
    file_error,
    mutation::{
        direct_child_name, ensure_current_directory, ensure_vacant, new_child_path,
        rename_to_vacant,
    },
    parent_remote,
    remote_stage::{stage_and_publish, stage_new_file, StagingTarget},
    transfer::{
        check_remote_snapshot, read_chunk, remote_file_size, request, Transfer, CHUNK_SIZE,
    },
    RemotePath, SftpEntrySource, SftpError, SftpManager, SftpTransferOutcome, SftpTransferProgress,
    SftpTransferReport, MAX_REMOTE_PATH,
};
use crate::Result;
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, OpenFlags, SftpHandle, SftpString, StatusCode},
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};
use uuid::Uuid;

const LIFETIME: Duration = Duration::from_secs(180);
const EXPIRED: &str = "보관 작업 검토가 만료되었거나 이미 사용되었습니다.";
const PROFILE_CHANGED: &str = "SSH 연결 설정이 바뀌었습니다. 다시 연결하고 보관 작업을 검토하세요.";

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SftpArchiveInput {
    Create {
        parent: String,
        sources: Vec<SftpEntrySource>,
    },
    Extract {
        parent: String,
        source: SftpEntrySource,
    },
}

#[derive(Serialize)]
pub struct SftpArchivePreview {
    token: String,
    directory: String,
    production: bool,
    items: Vec<ArchivePreviewItem>,
}

#[derive(Serialize)]
struct ArchivePreviewItem {
    path: String,
    size: Option<String>,
}

struct ArchiveSource {
    path: SftpString,
    attributes: FileAttributes,
}

enum ArchivePlan {
    Create(BTreeMap<String, ArchiveSource>),
    Extract {
        source: ArchiveSource,
        digest: [u8; 32],
        contents: Vec<ArchiveEntry>,
    },
}

pub(super) struct PendingArchive {
    token: String,
    expires: Instant,
    parent: SftpString,
    plan: ArchivePlan,
}

impl SftpManager {
    pub async fn preview_archive(
        &self,
        id: &str,
        input: SftpArchiveInput,
    ) -> Result<SftpArchivePreview> {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        session.pending_archive.lock().map_err(|_| EXPIRED)?.take();
        session.verify_profile(&self.store, PROFILE_CHANGED).await?;
        let (location, sources, extract) = match input {
            SftpArchiveInput::Create { parent, sources } => (parent, sources, false),
            SftpArchiveInput::Extract { parent, source } => (parent, vec![source], true),
        };
        let parent = RemotePath::Token(location).into_path()?;
        ensure_current_directory(&session.files, &parent).await?;
        if sources.is_empty() || sources.len() > MAX_ARCHIVE_ITEMS {
            return Err("보관 작업에 넣을 항목 수를 확인하세요.".into());
        }
        let mut items = BTreeMap::new();
        for source in sources {
            let path = RemotePath::Token(source.location.clone()).into_path()?;
            let leaf = direct_child_name(&parent, &path)?;
            let name = String::from_utf8(leaf.to_vec())
                .map_err(|_| "보관 파일에 넣을 파일 이름을 읽을 수 없습니다.")?;
            let attributes = stat(&session.files, &path).await?;
            source.check_snapshot(&attributes)?;
            if !extract && attributes.is_dir() {
                let tree = self.read_tree(id, source.location, &session).await?;
                for folder in tree.folders {
                    if folder.issue.is_some() {
                        return Err(
                            "하위 폴더를 모두 읽을 수 없습니다. 보관 파일에 넣을 폴더를 다시 선택하세요."
                                .into(),
                        );
                    }
                    let prefix = if folder.relative_path.is_empty() {
                        name.clone()
                    } else {
                        format!("{name}/{}", folder.relative_path)
                    };
                    for entry in folder.entries {
                        if entry.name_is_lossy || !matches!(entry.kind, "file" | "directory") {
                            return Err("심볼릭 링크, 특수 파일 또는 이름을 확인할 수 없는 항목이 있습니다.".into());
                        }
                        let relative = format!("{prefix}/{}", entry.name);
                        archive_package::checked_name(&relative)?;
                        let source = RemotePath::Token(
                            entry
                                .location
                                .ok_or("보관 파일 원본 경로를 확인할 수 없습니다.")?,
                        )
                        .into_path()?;
                        let attrs = stat(&session.files, &source).await?;
                        if attrs.is_dir() != (entry.kind == "directory")
                            || (!attrs.is_dir() && !attrs.is_regular())
                            || entry.modified != attrs.mtime.map(u64::from)
                            || entry.size != attrs.size.map(|size| size.to_string())
                        {
                            return Err("보관 파일 원본 항목이 목록 조회 후 변경되었습니다.".into());
                        }
                        insert_source(
                            &mut items,
                            relative,
                            ArchiveSource {
                                path: source,
                                attributes: attrs,
                            },
                        )?;
                    }
                }
            }
            insert_source(&mut items, name, ArchiveSource { path, attributes })?;
        }

        let (plan, preview) = if extract {
            let (name, source) = items.into_iter().next().ok_or(EXPIRED)?;
            let format = Format::from_name(&name)?;
            let data = read_source(&session.files, &source, None).await?;
            let digest = Sha256::digest(&data).into();
            let contents =
                tokio::task::spawn_blocking(move || archive_package::decode(format, data))
                    .await
                    .map_err(|_| "보관 파일 목록을 읽지 못했습니다.")??;
            let preview = contents
                .iter()
                .map(|item| ArchivePreviewItem {
                    path: item.path.clone(),
                    size: item.bytes.as_ref().map(|bytes| bytes.len().to_string()),
                })
                .collect();
            (
                ArchivePlan::Extract {
                    source,
                    digest,
                    contents,
                },
                preview,
            )
        } else {
            let mut total = 0u64;
            let mut preview = Vec::with_capacity(items.len());
            for (name, item) in &items {
                let size = if item.attributes.is_dir() {
                    None
                } else {
                    Some(remote_file_size(&item.attributes)?)
                };
                total = total.saturating_add(size.unwrap_or(0));
                if total > MAX_ARCHIVE_BYTES {
                    return Err("보관할 파일의 합계가 64 MiB를 초과했습니다.".into());
                }
                preview.push(ArchivePreviewItem {
                    path: name.clone(),
                    size: size.map(|bytes| bytes.to_string()),
                });
            }
            (ArchivePlan::Create(items), preview)
        };
        let token = Uuid::new_v4().to_string();
        let directory = parent.to_string_lossy().into_owned();
        *session.pending_archive.lock().map_err(|_| EXPIRED)? = Some(PendingArchive {
            token: token.clone(),
            expires: Instant::now() + LIFETIME,
            parent,
            plan,
        });
        Ok(SftpArchivePreview {
            token,
            directory,
            production: session.is_production(),
            items: preview,
        })
    }

    pub fn discard_archive(&self, id: &str, token: &str) {
        if let Ok(session) = self.session(id) {
            if let Ok(mut slot) = session.pending_archive.lock() {
                if slot.as_ref().is_some_and(|pending| pending.token == token) {
                    slot.take();
                }
            }
        }
    }

    pub async fn apply_archive(
        &self,
        id: &str,
        token: String,
        name: String,
        confirmation: String,
        extract: bool,
        progress: impl Fn(SftpTransferProgress),
    ) -> Result<SftpTransferReport> {
        let operation = if extract {
            FileOperation::ArchiveExtract
        } else {
            FileOperation::ArchiveCreate
        };
        self.run_transfer(id, operation, |session, transfer| async move {
            if session.is_production() && confirmation != "PROD" {
                return Err("운영 환경에서 보관 작업을 실행하려면 PROD를 입력하세요.".into());
            }
            if name.contains('/') {
                return Err("새 파일 또는 폴더 이름에 경로를 넣을 수 없습니다.".into());
            }
            archive_package::checked_name(&name)?;
            let pending = {
                let mut slot = session.pending_archive.lock().map_err(|_| EXPIRED)?;
                if slot.as_ref().is_none_or(|plan| {
                    plan.token != token
                        || plan.expires <= Instant::now()
                        || matches!(plan.plan, ArchivePlan::Extract { .. }) != extract
                }) {
                    return Err(EXPIRED.into());
                }
                slot.take().ok_or(EXPIRED)?
            };
            session.verify_profile(&self.store, PROFILE_CHANGED).await?;
            let files = &session.files;
            let parent = &pending.parent;
            ensure_current_directory(files, parent).await?;
            let destination = new_child_path(parent, &name)?;
            ensure_vacant(files, &destination).await?;
            let update =
                |bytes, total, verifying| progress(transfer.report(bytes, total, verifying));
            update(0, None, true);
            match pending.plan {
                ArchivePlan::Create(items) => {
                    let format = Format::from_name(&name)?;
                    let mut entries = Vec::with_capacity(items.len());
                    for (path, source) in items {
                        transfer.check()?;
                        let bytes = if source.attributes.is_dir() {
                            ensure_current_directory(files, &source.path).await?;
                            None
                        } else {
                            Some(read_source(files, &source, Some(&transfer)).await?)
                        };
                        entries.push(ArchiveEntry { path, bytes });
                    }
                    let bytes = tokio::task::spawn_blocking(move || {
                        archive_package::encode(format, entries)
                    })
                    .await
                    .map_err(|_| "보관 파일 생성 작업을 마치지 못했습니다.")??;
                    let target = StagingTarget {
                        directory: parent,
                        path: &destination,
                        size: bytes.len() as u64,
                        fsync_supported: session.fsync_supported,
                    };
                    stage_new_file(files, target, &transfer, &update, true, |handle| {
                        write_bytes(files, handle, bytes, &transfer, &update)
                    })
                    .await
                }
                ArchivePlan::Extract {
                    source,
                    digest,
                    contents,
                } => {
                    let actual =
                        Sha256::digest(read_source(files, &source, Some(&transfer)).await?);
                    if actual[..] != digest {
                        return Err("검토한 뒤 원격 보관 파일의 내용이 변경되었습니다.".into());
                    }
                    extract_archive(
                        files,
                        parent,
                        &destination,
                        contents,
                        digest,
                        &transfer,
                        &update,
                        session.fsync_supported,
                    )
                    .await
                }
            }
        })
        .await
    }
}

fn insert_source(
    items: &mut BTreeMap<String, ArchiveSource>,
    name: String,
    source: ArchiveSource,
) -> Result<()> {
    archive_package::checked_name(&name)?;
    if items.len() >= MAX_ARCHIVE_ITEMS || items.contains_key(&name) {
        return Err("보관 파일에 중복 경로가 있거나 512개 항목 한도를 초과했습니다.".into());
    }
    items.insert(name, source);
    Ok(())
}

async fn stat(files: &RawSftpSession, path: &SftpString) -> Result<FileAttributes> {
    Ok(request(files.lstat(path.clone()))
        .await
        .map_err(file_error)?
        .attrs)
}

async fn read_source(
    files: &RawSftpSession,
    source: &ArchiveSource,
    transfer: Option<&Transfer>,
) -> Result<Vec<u8>> {
    let deadline = Instant::now() + Duration::from_secs(30);
    let check = || match transfer {
        Some(transfer) => transfer.check(),
        None if Instant::now() >= deadline => {
            Err("원격 보관 파일 미리보기 시간이 초과되었습니다.".into())
        }
        None => Ok(()),
    };
    check()?;
    let path = &source.path;
    ensure_current_directory(files, &parent_path(path)?).await?;
    let size = remote_file_size(&source.attributes)?;
    if size > MAX_ARCHIVE_BYTES {
        return Err("64 MiB 이하의 원격 파일만 보관 작업에서 읽을 수 있습니다.".into());
    }
    check_remote_snapshot(&source.attributes, &stat(files, path).await?, size)?;
    let handle = request(files.open(path.clone(), OpenFlags::READ, FileAttributes::empty()))
        .await
        .map_err(file_error)?
        .handle;
    let read = async {
        let opened = request(files.fstat(handle.clone()))
            .await
            .map_err(file_error)?
            .attrs;
        check_remote_snapshot(&source.attributes, &opened, size)?;
        let mut content = Vec::with_capacity(size as usize);
        while (content.len() as u64) < size {
            check()?;
            let offset = content.len() as u64;
            let amount = (size - offset).min(u64::from(CHUNK_SIZE)) as u32;
            content.extend(read_chunk(files, &handle, offset, amount).await?);
        }
        check_remote_snapshot(&source.attributes, &stat(files, path).await?, size)?;
        Ok::<_, String>(content)
    }
    .await;
    let closed = request(files.close(handle)).await.map_err(file_error);
    let content = read?;
    closed?;
    Ok(content)
}

fn parent_path(path: &SftpString) -> Result<SftpString> {
    parent_remote(path.as_bytes())
        .map(SftpString::from)
        .ok_or_else(|| "원격 상위 경로를 찾을 수 없습니다.".into())
}

async fn write_bytes(
    files: &RawSftpSession,
    handle: SftpHandle,
    bytes: Vec<u8>,
    transfer: &Transfer,
    progress: &impl Fn(u64, Option<u64>, bool),
) -> Result<[u8; 32]> {
    let mut offset = 0;
    for chunk in bytes.chunks(CHUNK_SIZE as usize) {
        transfer.check()?;
        request(files.write(handle.clone(), offset, chunk.to_vec()))
            .await
            .map_err(file_error)?;
        offset += chunk.len() as u64;
        progress(offset, Some(bytes.len() as u64), false);
    }
    Ok(Sha256::digest(&bytes).into())
}

async fn extract_archive(
    files: &RawSftpSession,
    parent: &SftpString,
    destination: &SftpString,
    contents: Vec<ArchiveEntry>,
    digest: [u8; 32],
    transfer: &Transfer,
    progress: &impl Fn(u64, Option<u64>, bool),
    fsync_supported: bool,
) -> Result<SftpTransferOutcome> {
    let stage = new_child_path(
        parent,
        &format!(".stackport-archive-{}.part", Uuid::new_v4()),
    )?;
    transfer.check()?;
    request(files.mkdir(
        stage.clone(),
        FileAttributes {
            permissions: Some(0o700),
            ..FileAttributes::empty()
        },
    ))
    .await
    .map_err(file_error)?;
    let mut created = vec![(stage.clone(), true)];
    let result = async {
        let mut total = 0u64;
        for ArchiveEntry { path, bytes } in contents {
            transfer.check()?;
            let child = stage.join(path.as_bytes());
            if child.len() > MAX_REMOTE_PATH {
                return Err("압축을 풀 원격 경로가 너무 깁니다.".into());
            }
            let directory = parent_path(&child)?;
            ensure_current_directory(files, &directory).await?;
            if let Some(bytes) = bytes {
                let size = bytes.len() as u64;
                let target = StagingTarget {
                    directory: &directory,
                    path: &child,
                    size,
                    fsync_supported,
                };
                let final_path = &child;
                let directory = &directory;
                let saved = stage_and_publish(
                    files,
                    target,
                    transfer,
                    progress,
                    |handle| write_bytes(files, handle, bytes, transfer, progress),
                    |temporary| async move {
                        ensure_current_directory(files, directory).await?;
                        transfer.check()?;
                        rename_to_vacant(files, &temporary, final_path, || {
                            "압축 항목의 저장 응답을 확인하지 못했습니다.".into()
                        })
                        .await
                    },
                )
                .await?;
                if let SftpTransferOutcome::Cancelled { cleanup_warning } = saved {
                    return Ok(SftpTransferOutcome::Cancelled { cleanup_warning });
                }
                created.push((child, false));
                total += size;
            } else {
                request(files.mkdir(
                    child.clone(),
                    FileAttributes {
                        permissions: Some(0o700),
                        ..FileAttributes::empty()
                    },
                ))
                .await
                .map_err(file_error)?;
                created.push((child, true));
            }
        }
        ensure_current_directory(files, parent).await?;
        ensure_current_directory(files, &stage).await?;
        ensure_vacant(files, destination).await?;
        transfer.begin_publication()?;
        rename_to_vacant(files, &stage, destination, || {
            transfer.publication_unconfirmed(destination);
            format!(
                "압축 해제 폴더 게시 응답을 확인하지 못했습니다. {}",
                destination.to_string_lossy()
            )
        })
        .await?;
        let sha256 = digest.iter().map(|byte| format!("{byte:02x}")).collect();
        Ok::<_, String>(SftpTransferOutcome::Saved {
            bytes: total.to_string(),
            sha256,
            warning: None,
            saved_as: None,
            resumed_from: None,
        })
    }
    .await;
    if matches!(result, Ok(SftpTransferOutcome::Saved { .. })) {
        return result;
    }
    let cleanup = async {
        let mut failed = false;
        for (path, directory) in created.into_iter().rev() {
            if matches!(request(files.lstat(path.clone())).await, Err(SftpError::Status(status)) if status.status_code == StatusCode::NoSuchFile)
            {
                continue;
            }
            let verified = match parent_path(&path) {
                Ok(parent) => ensure_current_directory(files, &parent).await.is_ok(),
                Err(_) => false,
            };
            if !verified || remove_remote_item(files, &path, directory).await.is_err() {
                failed = true;
            }
        }
        failed
    };
    let cleanup_failed = tokio::time::timeout(Duration::from_secs(12), cleanup)
        .await
        .unwrap_or(true);
    let warning = cleanup_failed.then(|| {
        format!(
            "원격 임시 폴더 정리를 확인하지 못했습니다. {}",
            stage.to_string_lossy()
        )
    });
    match result {
        Ok(SftpTransferOutcome::Cancelled { cleanup_warning }) => {
            Ok(SftpTransferOutcome::Cancelled {
                cleanup_warning: warning.or(cleanup_warning),
            })
        }
        Err(_) if transfer.cancelled() => Ok(SftpTransferOutcome::Cancelled {
            cleanup_warning: warning,
        }),
        Err(error) if warning.is_some() => Err(format!("{error} {}", warning.unwrap_or_default())),
        result => result,
    }
}

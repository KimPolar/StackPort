//! Inspect a remote directory without following links or changing files.

use super::{
    compare::{digest_remote_contents_checked, MAX_COMPARE_BYTES},
    file_error,
    folder_tree::FolderTree,
    mutation::ensure_current_directory,
    parent_remote,
    transfer::{remote_file_size, request},
    RemotePath, SftpManager,
};
use crate::Result;
use russh_sftp::{client::RawSftpSession, protocol::SftpString};
use serde::Serialize;
use std::{collections::BTreeMap, time::Duration};
use tokio::time::Instant;

const MAX_HASH_BYTES: u64 = 64 * 1024 * 1024;
const MAX_HASH_FILES: usize = 128;
const HASH_TIME: Duration = Duration::from_secs(16);
const HASH_TIME_LIMIT: &str = "파일 내용 확인 시간이 초과되었습니다.";
const DISCONNECTED: &str = "SFTP 연결이 종료되었습니다. 다시 연결하세요.";

#[derive(Serialize)]
pub struct SftpFolderInspection {
    path: String,
    duplicates: Vec<DuplicateGroup>,
    empty_folders: Vec<String>,
    links: Vec<String>,
    unchecked: Vec<Unchecked>,
}

#[derive(Serialize)]
struct DuplicateGroup {
    size: u64,
    sha256: String,
    paths: Vec<String>,
}

#[derive(Serialize)]
struct Unchecked {
    path: String,
    reason: String,
}

struct Candidate {
    path: String,
    location: String,
    modified: Option<u64>,
}

impl SftpFolderInspection {
    fn skip(&mut self, path: String, reason: impl Into<String>) {
        self.unchecked.push(Unchecked {
            path,
            reason: reason.into(),
        });
    }

    fn from_tree(tree: FolderTree) -> (Self, BTreeMap<u64, Vec<Candidate>>) {
        let mut report = Self {
            path: tree.path,
            duplicates: Vec::new(),
            empty_folders: Vec::new(),
            links: Vec::new(),
            unchecked: Vec::new(),
        };
        let mut by_size = BTreeMap::<u64, Vec<Candidate>>::new();
        for folder in tree.folders {
            let folder_path = if folder.relative_path.is_empty() {
                ".".into()
            } else {
                folder.relative_path
            };
            if let Some(issue) = folder.issue {
                report.skip(folder_path.clone(), issue);
            } else if folder.entries.is_empty() {
                report.empty_folders.push(folder_path.clone());
            }
            let mut name_counts = BTreeMap::new();
            for entry in &folder.entries {
                *name_counts.entry(entry.name.as_str()).or_insert(0usize) += 1;
            }
            for entry in &folder.entries {
                let path = if folder_path == "." {
                    entry.name.clone()
                } else {
                    format!("{folder_path}/{}", entry.name)
                };
                if entry.kind == "directory" {
                    continue;
                }
                if entry.name_is_lossy || name_counts[entry.name.as_str()] > 1 {
                    report.skip(path, "목록에서 항목 이름을 정확히 구분할 수 없습니다.");
                    continue;
                }
                match entry.kind {
                    "symlink" => report.links.push(path),
                    "file" => {
                        let size = entry.size.as_deref().and_then(|size| size.parse().ok());
                        if let (Some(location), Some(size)) = (&entry.location, size) {
                            by_size.entry(size).or_default().push(Candidate {
                                path,
                                location: location.clone(),
                                modified: entry.modified,
                            });
                        } else {
                            report.skip(path, "파일 경로 또는 크기를 확인할 수 없습니다.");
                        }
                    }
                    _ => report.skip(
                        path,
                        "일반 파일, 폴더 또는 심볼릭 링크로 확인할 수 없습니다.",
                    ),
                }
            }
        }
        report.empty_folders.sort();
        report.links.sort();
        (report, by_size)
    }
}

impl SftpManager {
    pub async fn inspect_folder(&self, id: &str, location: String) -> Result<SftpFolderInspection> {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        let tree = self.read_tree(id, location, &session).await?;
        let (mut report, by_size) = SftpFolderInspection::from_tree(tree);
        let deadline = Instant::now() + HASH_TIME;
        let mut remaining_files = MAX_HASH_FILES;
        let mut remaining_bytes = MAX_HASH_BYTES;
        let mut connected = self.session(id).is_ok();
        for (size, candidates) in by_size.into_iter().filter(|(_, files)| files.len() >= 2) {
            let mut by_hash = BTreeMap::<String, Vec<String>>::new();
            for file in candidates {
                connected &= !session.ssh.is_closed();
                let result = if !connected {
                    Err(DISCONNECTED.into())
                } else if size > MAX_COMPARE_BYTES {
                    Err("파일당 SHA-256 검사 한도인 16 MiB를 초과했습니다.".into())
                } else if remaining_files == 0 || size > remaining_bytes {
                    Err("한 번에 검사할 파일 수 또는 데이터 용량 한도에 도달했습니다.".into())
                } else if Instant::now() >= deadline {
                    Err(HASH_TIME_LIMIT.into())
                } else {
                    remaining_files -= 1;
                    remaining_bytes -= size;
                    hash_candidate(&session.files, &file, size, deadline).await
                };
                match result {
                    Ok(sha256) => by_hash.entry(sha256).or_default().push(file.path),
                    Err(reason) => report.skip(file.path, reason),
                }
            }
            report
                .duplicates
                .extend(by_hash.into_iter().filter_map(|(sha256, mut paths)| {
                    if paths.len() < 2 {
                        return None;
                    }
                    paths.sort();
                    Some(DuplicateGroup {
                        size,
                        sha256,
                        paths,
                    })
                }));
        }
        report.unchecked.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(report)
    }
}

async fn hash_candidate(
    files: &RawSftpSession,
    file: &Candidate,
    size: u64,
    deadline: Instant,
) -> Result<String> {
    let path = RemotePath::Token(file.location.clone()).into_path()?;
    let parent = parent_remote(path.as_bytes()).ok_or("파일의 상위 경로를 확인할 수 없습니다.")?;
    ensure_current_directory(files, &SftpString::from(parent)).await?;
    let attrs = request(files.lstat(path.clone()))
        .await
        .map_err(file_error)?
        .attrs;
    if remote_file_size(&attrs)? != size || file.modified != attrs.mtime.map(u64::from) {
        return Err("목록을 읽은 뒤 원격 파일이 변경되었습니다.".into());
    }
    let digest = digest_remote_contents_checked(files, &path, &attrs, || {
        if Instant::now() >= deadline {
            return Err(HASH_TIME_LIMIT.into());
        }
        Ok(())
    })
    .await?;
    Ok(digest.sha256)
}

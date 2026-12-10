use super::{
    file_path, ftp_error, unsupported, validate_path, BrowseDirectory, Client, FtpManager,
    REQUEST_TIMEOUT,
};
use crate::{sftp::BrowseEntry, Result};
use serde::Deserialize;
use suppaftp::{FtpError, Status};
use tokio::time::timeout;

#[derive(Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum EntryKind {
    File,
    Directory,
}

impl EntryKind {
    fn matches(&self, entry: &BrowseEntry) -> bool {
        matches!(
            (self, entry.kind),
            (Self::File, "file") | (Self::Directory, "directory")
        )
    }
}

#[derive(Deserialize)]
pub struct FtpListedEntry {
    location: String,
    kind: EntryKind,
    size: Option<String>,
    modified: Option<u64>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FtpMutation {
    Create {
        parent: String,
        name: String,
    },
    Rename {
        parent: String,
        source: FtpListedEntry,
        name: String,
    },
    Move {
        parent: String,
        source: FtpListedEntry,
        destination: String,
    },
    Delete {
        parent: String,
        source: FtpListedEntry,
    },
}

impl FtpManager {
    pub async fn mutation_folder(&self, id: &str, path: &str) -> Result<BrowseDirectory> {
        self.with_mutation_client(id, async |client| client.inspect_folder(path).await)
            .await
    }

    pub async fn mutate(&self, id: &str, input: FtpMutation) -> Result<String> {
        self.with_mutation_client(id, async |client| client.mutate_entry(input).await)
            .await
    }

    async fn with_mutation_client<T>(
        &self,
        id: &str,
        run: impl AsyncFnOnce(&mut Client) -> Result<T>,
    ) -> Result<T> {
        let session = self.session(id)?;
        let mut slot = session
            .client
            .try_lock()
            .map_err(|_| "같은 FTP 연결에서 파일 작업이 진행 중입니다.")?;
        let client = slot
            .as_mut()
            .ok_or("FTP 연결이 닫혔습니다. 다시 연결하세요.")?;
        match timeout(REQUEST_TIMEOUT, run(client)).await {
            Ok(result) => result,
            Err(_) => {
                slot.take();
                Err("FTP 작업 시간이 초과되어 연결을 닫았습니다. 다시 연결해 서버에서 작업 결과를 확인하세요.".into())
            }
        }
    }
}

impl Client {
    async fn inspect_folder(&mut self, path: &str) -> Result<BrowseDirectory> {
        validate_path(path)?;
        if !path.starts_with('/') {
            return Err("원격 폴더의 절대 경로를 입력하세요.".into());
        }
        let previous = self.current_folder().await?;
        if path == previous {
            return self.list(None).await;
        }
        let result = self.list(Some(path)).await;
        self.stream
            .cwd(&previous)
            .await
            .map_err(|error| ftp_error("FTP 기존 폴더 복원", error))?;
        self.folder = previous;
        result
    }

    async fn listed_folder(&mut self, path: &str) -> Result<BrowseDirectory> {
        let folder = self.inspect_folder(path).await?;
        if folder.location != path {
            return Err("원격 폴더 경로가 바뀌었습니다. 폴더를 다시 열어 확인하세요.".into());
        }
        if folder.truncated {
            return Err("폴더 목록이 잘려 원격 항목을 모두 확인할 수 없습니다.".into());
        }
        Ok(folder)
    }

    async fn mutate_entry(&mut self, input: FtpMutation) -> Result<String> {
        match input {
            FtpMutation::Create { parent, name } => {
                let folder = self.listed_folder(&parent).await?;
                let target = self.vacant_path(&folder, &name, None).await?;
                self.stream
                    .mkdir(&target)
                    .await
                    .map_err(|error| ftp_error("FTP 폴더 만들기", error))?;
                Ok(target)
            }
            FtpMutation::Rename {
                parent,
                source,
                name,
            } => {
                let folder = self.listed_folder(&parent).await?;
                current_entry(&folder, &source)?;
                let target = self
                    .vacant_path(&folder, &name, Some(&source.location))
                    .await?;
                self.rename_entry(&source.location, target).await
            }
            FtpMutation::Move {
                parent,
                source,
                destination,
            } => {
                let source_folder = self.listed_folder(&parent).await?;
                let name = &current_entry(&source_folder, &source)?.name;
                let source_path = source.location.to_lowercase();
                let destination_path = destination.to_lowercase();
                if source.kind == EntryKind::Directory
                    && (destination_path == source_path
                        || destination_path
                            .strip_prefix(&source_path)
                            .is_some_and(|suffix| suffix.starts_with('/')))
                {
                    return Err("폴더를 자기 자신이나 하위 폴더로 이동할 수 없습니다.".into());
                }
                let target_folder = self.listed_folder(&destination).await?;
                let target = self
                    .vacant_path(&target_folder, name, Some(&source.location))
                    .await?;
                self.rename_entry(&source.location, target).await
            }
            FtpMutation::Delete { parent, source } => {
                let folder = self.listed_folder(&parent).await?;
                current_entry(&folder, &source)?;
                if source.kind == EntryKind::Directory {
                    let contents = self.listed_folder(&source.location).await?;
                    if !contents.entries.is_empty() {
                        return Err("빈 폴더만 삭제할 수 있습니다.".into());
                    }
                    self.stream.rmdir(&source.location).await
                } else {
                    self.stream.rm(&source.location).await
                }
                .map_err(|error| ftp_error("FTP 원격 삭제", error))?;
                Ok(source.location)
            }
        }
    }

    async fn rename_entry(&mut self, source: &str, target: String) -> Result<String> {
        self.stream
            .rename(source, target.as_str())
            .await
            .map_err(|error| ftp_error("FTP 이름 또는 위치 변경", error))?;
        Ok(target)
    }

    async fn vacant_path(
        &mut self,
        folder: &BrowseDirectory,
        name: &str,
        source: Option<&str>,
    ) -> Result<String> {
        let path = file_path(&folder.location, name)?;
        if source == Some(path.as_str()) {
            return Err("원래 경로와 같은 경로입니다.".into());
        }
        const COLLISION: &str = "대상 폴더에 같은 이름의 항목이 있습니다.";
        let folded = name.to_lowercase();
        if folder.entries.iter().any(|entry| {
            (source.is_none() || entry.location.as_deref() != source)
                && entry.name.to_lowercase() == folded
        }) {
            return Err(COLLISION.into());
        }
        match self.stream.mlst(Some(&path)).await {
            Ok(_) => Err(COLLISION.into()),
            Err(error) if unsupported(&error) => Ok(path),
            Err(FtpError::UnexpectedResponse(reply)) if reply.status == Status::FileUnavailable => {
                Ok(path)
            }
            Err(error) => Err(ftp_error("FTP 대상 이름 확인", error)),
        }
    }
}

fn current_entry<'a>(
    folder: &'a BrowseDirectory,
    source: &FtpListedEntry,
) -> Result<&'a BrowseEntry> {
    let mut matches = folder.entries.iter().filter(|entry| {
        file_path(&folder.location, &entry.name).is_ok_and(|path| path == source.location)
    });
    let entry = matches.next().filter(|entry| {
        entry.location.as_deref() == Some(source.location.as_str())
            && source.kind.matches(entry)
            && source.size == entry.size
            && source.modified == entry.modified
    });
    match (entry, matches.next()) {
        (Some(entry), None) => Ok(entry),
        _ => Err("선택한 원격 항목이 바뀌었습니다. 목록을 새로고침하고 다시 선택하세요.".into()),
    }
}

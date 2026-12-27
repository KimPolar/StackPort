use super::{
    compare::{digest_remote_contents_checked, local_sha256, SessionFile},
    file_error, local_link,
    mutation::{new_child_path, path_exists},
    open_local_file,
    transfer::{check_remote_snapshot, remote_file_size, request, Transfer},
    SftpTransferOutcome, SftpTransferProgress,
};
use crate::Result;
use russh_sftp::{
    client::RawSftpSession,
    protocol::{FileAttributes, SftpString},
};
use serde::Deserialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SftpCollisionPolicy {
    #[default]
    Error,
    Skip,
    Rename,
    MatchMetadata,
    MatchSha256,
}

pub(super) const NO_FREE_NAME: &str = "사용할 수 있는 새 파일 이름을 찾지 못했습니다.";

pub(super) async fn available_remote_name(
    files: &RawSftpSession,
    directory: &SftpString,
    filename: &str,
    transfer: &Transfer,
) -> Result<(SftpString, String)> {
    for name in alternative_names(filename) {
        transfer.check()?;
        let candidate = new_child_path(directory, &name)?;
        if !path_exists(files, &candidate).await? {
            return Ok((candidate, name));
        }
    }
    Err(NO_FREE_NAME.into())
}

fn check_remote_pair(
    source: &FileAttributes,
    target: &FileAttributes,
    compare_time: bool,
) -> Result<()> {
    if remote_file_size(source)? != remote_file_size(target)? {
        return Err("이름이 같은 파일의 크기가 다릅니다.".into());
    }
    if compare_time {
        let (Some(source_time), Some(target_time)) = (source.mtime, target.mtime) else {
            return Err("서버가 원격 파일의 수정 시각을 반환하지 않았습니다.".into());
        };
        if source_time != target_time {
            return Err("이름이 같은 파일의 수정 시각이 다릅니다.".into());
        }
    }
    Ok(())
}

pub(super) async fn resolve_remote_copy(
    policy: SftpCollisionPolicy,
    source: SessionFile<'_>,
    target: SessionFile<'_>,
    transfer: &Transfer,
    progress: &impl Fn(SftpTransferProgress),
) -> Result<SftpTransferOutcome> {
    transfer.check()?;
    let hash = match policy {
        SftpCollisionPolicy::Skip => {
            return Ok(SftpTransferOutcome::Skipped {
                reason: "같은 이름의 대상이 있습니다.",
            })
        }
        SftpCollisionPolicy::MatchMetadata => false,
        SftpCollisionPolicy::MatchSha256 => true,
        _ => return Err("충돌 정책을 다시 확인하세요.".into()),
    };
    check_remote_pair(&source.listed, &target.listed, !hash)?;
    let matches = if hash {
        progress(transfer.report(0, None, true));
        // Let both readers close their handles even if one side fails.
        let (left, right) = tokio::join!(
            source.digest(|| transfer.check()),
            target.digest(|| transfer.check()),
        );
        left?.sha256 == right?.sha256
    } else {
        true
    };
    transfer.check()?;
    let (left, right) = tokio::join!(source.recheck(), target.recheck());
    left?;
    right?;
    transfer.check()?;
    if !matches {
        return Err("이름이 같은 파일의 SHA-256이 다릅니다.".into());
    }
    Ok(SftpTransferOutcome::Skipped {
        reason: if hash {
            "SHA-256이 같습니다."
        } else {
            "파일 크기와 수정 시각이 같습니다."
        },
    })
}

pub(super) async fn resolve_existing(
    policy: SftpCollisionPolicy,
    files: &RawSftpSession,
    local: String,
    remote: &SftpString,
    transfer: &Transfer,
    progress: &impl Fn(SftpTransferProgress),
) -> Result<SftpTransferOutcome> {
    transfer.check()?;
    match policy {
        SftpCollisionPolicy::Skip => {
            return Ok(SftpTransferOutcome::Skipped {
                reason: "같은 이름의 대상이 있습니다.",
            });
        }
        SftpCollisionPolicy::MatchMetadata | SftpCollisionPolicy::MatchSha256 => {}
        SftpCollisionPolicy::Error | SftpCollisionPolicy::Rename => {
            return Err("충돌 정책을 다시 확인하세요.".into());
        }
    }

    let listed = request(files.lstat(remote.clone()))
        .await
        .map_err(file_error)?
        .attrs;
    let size = remote_file_size(&listed)?;
    let hash = policy == SftpCollisionPolicy::MatchSha256;
    if hash {
        progress(transfer.report(0, None, true));
    }
    let local_path = local.clone();
    let (snapshot, local_hash) = tokio::task::spawn_blocking(move || {
        let snapshot = local_snapshot(&local_path)?;
        if snapshot.size != size {
            return Err("이름이 같은 파일의 크기가 다릅니다.".into());
        }
        let digest = hash
            .then(|| local_sha256(&local_path, size, snapshot.seconds()))
            .transpose()?;
        Ok::<_, String>((snapshot, digest))
    })
    .await
    .map_err(|_| "로컬 파일을 비교할 수 없습니다.")??;
    transfer.check()?;
    let reason = if let Some(digest) = local_hash {
        let remote_digest =
            digest_remote_contents_checked(files, remote, &listed, || transfer.check()).await?;
        if digest != remote_digest.sha256 {
            return Err("이름이 같은 파일의 SHA-256이 다릅니다.".into());
        }
        "SHA-256이 같습니다."
    } else {
        let local_time = snapshot
            .seconds()
            .ok_or("로컬 파일의 수정 시각을 비교할 수 없습니다.")?;
        let remote_time = listed
            .mtime
            .ok_or("서버가 원격 파일의 수정 시각을 반환하지 않았습니다.")?;
        if local_time != u64::from(remote_time) {
            return Err("이름이 같은 파일의 수정 시각이 다릅니다.".into());
        }
        let current = request(files.lstat(remote.clone()))
            .await
            .map_err(file_error)?
            .attrs;
        check_remote_snapshot(&listed, &current, size)?;
        "파일 크기와 수정 시각이 같습니다."
    };
    transfer.check()?;
    let verified = tokio::task::spawn_blocking(move || local_snapshot(&local))
        .await
        .map_err(|_| "로컬 파일을 다시 확인할 수 없습니다.")??;
    if snapshot != verified {
        return Err("비교 중 로컬 파일의 크기 또는 수정 시각이 바뀌었습니다.".into());
    }
    transfer.check()?;
    Ok(SftpTransferOutcome::Skipped { reason })
}

#[derive(PartialEq, Eq)]
pub(super) struct LocalSnapshot {
    pub(super) size: u64,
    modified: Option<SystemTime>,
}

impl LocalSnapshot {
    pub(super) fn seconds(&self) -> Option<u64> {
        self.modified
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .map(|time| time.as_secs())
    }
}

pub(super) fn local_snapshot(path: &str) -> Result<LocalSnapshot> {
    let metadata = open_local_file(path)?
        .metadata()
        .map_err(|_| "로컬 파일 속성을 읽을 수 없습니다.")?;
    if local_link(&metadata) {
        return Err("로컬 일반 파일만 비교할 수 있습니다.".into());
    }
    Ok(LocalSnapshot {
        size: metadata.len(),
        modified: metadata.modified().ok(),
    })
}

pub(super) fn alternative_names(name: &str) -> impl Iterator<Item = String> + '_ {
    let (stem, extension) = name
        .rfind('.')
        .filter(|&dot| dot != 0 && (2..=246).contains(&(name.len() - dot)))
        .map_or((name, ""), |dot| name.split_at(dot));
    (2..=101).map(move |number| {
        let suffix = format!(" ({number})");
        let mut end = stem.len().min(255 - suffix.len() - extension.len());
        while !stem.is_char_boundary(end) {
            end -= 1;
        }
        format!("{}{suffix}{extension}", &stem[..end])
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn regular_file() -> FileAttributes {
        FileAttributes {
            permissions: Some(0o100600),
            size: Some(8),
            mtime: Some(123),
            ..FileAttributes::empty()
        }
    }

    #[test]
    fn matching_remote_metadata_requires_both_times_but_hashing_does_not() {
        let mut source = regular_file();
        let mut target = regular_file();
        assert!(check_remote_pair(&source, &target, true).is_ok());
        target.mtime = Some(124);
        assert!(check_remote_pair(&source, &target, true).is_err());
        assert!(check_remote_pair(&source, &target, false).is_ok());
        target.mtime = None;
        assert!(check_remote_pair(&source, &target, true).is_err());
        source.mtime = None;
        assert!(check_remote_pair(&source, &target, true).is_err());
        assert!(check_remote_pair(&source, &target, false).is_ok());
    }

    #[test]
    fn remote_matches_require_equal_known_sizes_and_two_regular_files() {
        let source = regular_file();
        let mut target = regular_file();
        for compare_time in [false, true] {
            target.size = Some(9);
            assert!(check_remote_pair(&source, &target, compare_time).is_err());
            target.size = None;
            assert!(check_remote_pair(&source, &target, compare_time).is_err());
            target.size = source.size;
            for mode in [0o120777, 0o040755, 0o600] {
                target.permissions = Some(mode);
                assert!(check_remote_pair(&source, &target, compare_time).is_err());
                assert!(check_remote_pair(&target, &source, compare_time).is_err());
            }
            target.permissions = source.permissions;
        }
    }

    #[test]
    fn alternatives_preserve_extensions_dotfiles_and_utf8_boundaries() {
        assert_eq!(
            alternative_names("보고서.tar.gz")
                .take(2)
                .collect::<Vec<_>>(),
            ["보고서.tar (2).gz", "보고서.tar (3).gz"]
        );
        assert_eq!(
            alternative_names(".env").next().as_deref(),
            Some(".env (2)")
        );
        let long = format!("{}.txt", "한".repeat(83));
        assert!(alternative_names(&long).all(|name| name.len() <= 255 && name.ends_with(".txt")));
    }
}

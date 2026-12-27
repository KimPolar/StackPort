use super::{
    canonical_remote_path, file_error, mutation::direct_child_name, remote_entry,
    transfer::request, BrowseEntry, RemotePath, SftpError, SftpManager, BROWSE_TIMEOUT,
    MAX_REMOTE_PATH,
};
use crate::Result;
use russh_sftp::protocol::{FileAttributes, Name, SftpString};
use serde::Serialize;
use tokio::time::timeout;

#[derive(Serialize)]
pub struct SftpEntryProperties {
    pub entry: BrowseEntry,
    pub path: String,
    pub path_is_lossy: bool,
    pub accessed: Option<u64>,
    pub link_target: Option<String>,
    pub link_error: Option<String>,
}

impl SftpManager {
    pub async fn entry_properties(
        &self,
        id: &str,
        parent: String,
        location: String,
    ) -> Result<SftpEntryProperties> {
        let parent = RemotePath::Token(parent).into_path()?;
        let path = RemotePath::Token(location.clone()).into_path()?;
        let leaf = direct_child_name(&parent, &path)?;
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        let files = &session.files;
        let result = timeout(BROWSE_TIMEOUT, async {
            // Resolve the parent only. REALPATH or STAT on the leaf would follow a link.
            if canonical_remote_path(files, parent.clone()).await? != parent {
                return Err(
                    "원격 폴더 경로가 바뀌었습니다. 목록을 새로고침하고 다시 선택하세요.".into(),
                );
            }
            let attrs = request(files.lstat(path.clone()))
                .await
                .map_err(|error| format!("속성 확인 (LSTAT) 실패. {}", file_error(error)))?
                .attrs;
            let mut properties = from_attributes(&path, leaf, location, attrs);
            if properties.entry.kind == "symlink" {
                match link_target(request(files.readlink(path.clone())).await) {
                    Ok(target) => properties.link_target = Some(target),
                    Err(error) => properties.link_error = Some(error),
                }
            }
            Ok(properties)
        })
        .await;
        match result {
            Ok(result) if !session.ssh.is_closed() => result,
            Ok(_) => {
                self.close(id).await?;
                Err("SFTP 연결이 종료되었습니다. 다시 연결하세요.".into())
            }
            Err(_) => {
                self.close(id).await?;
                Err("SFTP 속성 조회 시간이 초과되어 연결을 닫았습니다.".into())
            }
        }
    }
}

fn from_attributes(
    path: &SftpString,
    leaf: &[u8],
    location: String,
    attrs: FileAttributes,
) -> SftpEntryProperties {
    let accessed = attrs.atime.map(u64::from);
    SftpEntryProperties {
        entry: remote_entry(&SftpString::from(leaf), attrs, Some(location)),
        path: path.to_string_lossy().into_owned(),
        path_is_lossy: path.to_str().is_err(),
        accessed,
        link_target: None,
        link_error: None,
    }
}

fn link_target(response: std::result::Result<Name, SftpError>) -> Result<String> {
    let response = response
        .map_err(|error| format!("링크 대상 확인 (READLINK) 실패. {}", file_error(error)))?;
    let [item] = response.files.as_slice() else {
        return Err(
            "링크 대상 확인 (READLINK) 실패. 서버가 반환한 경로 개수가 올바르지 않습니다.".into(),
        );
    };
    let target = &item.filename;
    if target.is_empty() || target.len() > MAX_REMOTE_PATH || target.contains(&0) {
        return Err(
            "링크 대상 확인 (READLINK) 실패. 서버가 올바른 링크 대상 경로를 반환하지 않았습니다."
                .into(),
        );
    }
    target
        .to_str()
        .map(str::to_owned)
        .map_err(|_| "링크 대상 확인 (READLINK) 실패. 경로를 UTF-8로 표시할 수 없습니다.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sftp::token;
    use russh_sftp::protocol::{File, Status, StatusCode};

    #[test]
    fn properties_preserve_raw_paths_and_use_only_the_new_metadata() {
        let parent = SftpString::from(b"/home/\xff");
        let path = parent.join("보고서.txt");
        let location = token(path.as_bytes());
        let leaf = direct_child_name(&parent, &path).unwrap();
        let attrs = FileAttributes {
            permissions: Some(0o100640),
            size: Some(u64::MAX),
            atime: Some(0),
            mtime: Some(123),
            ..FileAttributes::empty()
        };
        let result = from_attributes(&path, leaf, location.clone(), attrs);
        assert!(result.path_is_lossy);
        assert!(!result.entry.name_is_lossy);
        assert_eq!(result.entry.location, Some(location.clone()));
        assert_eq!(result.entry.name, "보고서.txt");
        assert_eq!(result.entry.kind, "file");
        assert_eq!(result.entry.size, Some(u64::MAX.to_string()));
        assert_eq!(result.entry.mode, Some(0o640));
        assert_eq!(result.entry.modified, Some(123));
        assert_eq!(result.accessed, Some(0));

        let unknown = from_attributes(&path, leaf, location, FileAttributes::empty());
        assert_eq!(unknown.entry.kind, "other");
        assert!(unknown.entry.type_unknown);
        assert!(unknown.entry.size.is_none());
        assert!(unknown.accessed.is_none());
    }

    #[test]
    fn only_one_bounded_utf8_link_target_is_displayed_without_resolving_it() {
        let reply = |paths: &[&[u8]]| Name {
            id: 1,
            files: paths.iter().map(|path| File::dummy(*path)).collect(),
        };
        let relative = "../공유/자료";
        assert_eq!(
            link_target(Ok(reply(&[relative.as_bytes()]))).unwrap(),
            relative
        );
        let invalid: [&[&[u8]]; 5] = [&[], &[b"a", b"b"], &[b""], &[b"a\0b"], &[b"\xff"]];
        for paths in invalid {
            assert!(link_target(Ok(reply(paths)))
                .unwrap_err()
                .contains("READLINK"));
        }
        let long = vec![b'x'; MAX_REMOTE_PATH + 1];
        assert!(link_target(Ok(reply(&[&long]))).is_err());
    }

    #[test]
    fn link_error_does_not_echo_server_text() {
        let error = SftpError::Status(Status {
            id: 1,
            status_code: StatusCode::OpUnsupported,
            error_message: "/private/link".into(),
            language_tag: String::new(),
        });
        let message = link_target(Err(error)).unwrap_err();
        assert!(message.contains("READLINK"));
        assert!(message.contains("지원하지 않습니다"));
        assert!(!message.contains("private"));
    }
}

//! Read and write bounded archive contents without extracting to local filesystem paths.

use super::zip_package;
use crate::{local_file::valid_windows_filename, Result};
use flate2::{read::MultiGzDecoder, write::GzEncoder, Compression};
use std::{
    collections::BTreeMap,
    io::{Cursor, Read, Write},
};
use tar::{Archive, Builder, EntryType, Header};

pub(super) const MAX_ARCHIVE_BYTES: u64 = 64 * 1024 * 1024;
pub(super) const MAX_ARCHIVE_ITEMS: usize = 512;
const MAX_TAR_BYTES: u64 = MAX_ARCHIVE_BYTES + (MAX_ARCHIVE_ITEMS as u64 + 20) * 1024;
const MAX_COMPONENTS: usize = 16;

#[derive(Clone, Copy)]
pub(super) enum Format {
    Zip,
    Tar,
    TarGz,
}

impl Format {
    pub(super) fn from_name(name: &str) -> Result<Self> {
        let name = name.to_ascii_lowercase();
        if name.ends_with(".zip") {
            Ok(Self::Zip)
        } else if name.ends_with(".tar") {
            Ok(Self::Tar)
        } else if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
            Ok(Self::TarGz)
        } else {
            Err("확장자가 .zip, .tar, .tar.gz 또는 .tgz인 보관 파일 이름을 사용하세요.".into())
        }
    }
}

#[derive(Debug)]
pub(super) struct ArchiveEntry {
    pub path: String,
    pub bytes: Option<Vec<u8>>,
}

pub(super) fn checked_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 3_000
        || name.split('/').count() > MAX_COMPONENTS
        || !name
            .split('/')
            .all(|part| !part.is_empty() && part.len() <= 255 && valid_windows_filename(part))
    {
        return Err("보관 파일에 상대 경로로 처리할 수 없는 항목 이름이 있습니다.".into());
    }
    Ok(())
}

pub(super) fn complete_paths(
    mut entries: BTreeMap<String, Option<Vec<u8>>>,
) -> Result<Vec<ArchiveEntry>> {
    let names: Vec<_> = entries.keys().cloned().collect();
    for path in names {
        for (slash, _) in path.match_indices('/') {
            if entries
                .entry(path[..slash].to_owned())
                .or_insert(None)
                .is_some()
            {
                return Err("보관 파일의 상위 경로에 같은 이름의 파일이 있습니다.".into());
            }
        }
        if entries.len() > MAX_ARCHIVE_ITEMS {
            return Err("풀어낼 파일과 폴더가 512개 한도를 초과했습니다.".into());
        }
    }
    Ok(entries
        .into_iter()
        .map(|(path, bytes)| ArchiveEntry { path, bytes })
        .collect())
}

pub(super) fn encode(format: Format, items: Vec<ArchiveEntry>) -> Result<Vec<u8>> {
    let content = match format {
        Format::Zip => zip_package::encode(items)?,
        Format::Tar => encode_tar(items)?,
        Format::TarGz => {
            let mut compressed = GzEncoder::new(Vec::new(), Compression::default());
            compressed
                .write_all(&encode_tar(items)?)
                .map_err(tar_error)?;
            compressed.finish().map_err(tar_error)?
        }
    };
    if content.len() as u64 > MAX_ARCHIVE_BYTES {
        return Err("생성한 보관 파일이 64 MiB 한도를 초과했습니다.".into());
    }
    Ok(content)
}

pub(super) fn decode(format: Format, content: Vec<u8>) -> Result<Vec<ArchiveEntry>> {
    match format {
        Format::Zip => zip_package::decode(content),
        Format::Tar => decode_tar(content),
        Format::TarGz => {
            let mut tar = Vec::new();
            MultiGzDecoder::new(content.as_slice())
                .take(MAX_TAR_BYTES + 1)
                .read_to_end(&mut tar)
                .map_err(tar_error)?;
            if tar.len() as u64 > MAX_TAR_BYTES {
                return Err("gzip으로 압축한 TAR가 해제 크기 한도를 초과했습니다.".into());
            }
            decode_tar(tar)
        }
    }
}

fn encode_tar(items: Vec<ArchiveEntry>) -> Result<Vec<u8>> {
    let mut archive = Builder::new(Vec::new());
    for ArchiveEntry { path, bytes } in items {
        checked_name(&path)?;
        let mut header = Header::new_ustar();
        let directory = bytes.is_none();
        let contents = bytes.as_deref().unwrap_or_default();
        header
            .set_path(path)
            .map_err(|_| "이 경로는 USTAR 이름 길이 한도에 맞지 않습니다.")?;
        header.set_entry_type(if directory {
            EntryType::Directory
        } else {
            EntryType::Regular
        });
        header.set_mode(if directory { 0o700 } else { 0o600 });
        header.set_size(contents.len() as u64);
        header.set_cksum();
        archive.append(&header, contents).map_err(tar_error)?;
    }
    archive.into_inner().map_err(tar_error)
}

fn decode_tar(content: Vec<u8>) -> Result<Vec<ArchiveEntry>> {
    let mut archive = Archive::new(Cursor::new(content));
    let mut total = 0u64;
    let mut contents = BTreeMap::new();
    let entries = archive.entries().map_err(tar_error)?;
    for (index, entry) in entries.enumerate() {
        if index > MAX_ARCHIVE_ITEMS {
            return Err("TAR의 파일·폴더 수 한도를 초과했습니다.".into());
        }
        let mut entry = entry.map_err(tar_error)?;
        let kind = entry.header().entry_type();
        let directory = kind.is_dir();
        if !kind.is_file() && !directory {
            return Err("TAR에서 일반 파일과 폴더만 풀 수 있습니다.".into());
        }
        let path = entry.path_bytes();
        let path = std::str::from_utf8(path.as_ref())
            .map_err(|_| "TAR 항목 이름을 UTF-8로 읽을 수 없습니다.")?;
        if path.starts_with('/') {
            return Err("TAR 안에 절대 경로가 있습니다.".into());
        }
        let path = path.trim_start_matches("./");
        let path = if directory {
            path.strip_suffix('/').unwrap_or(path)
        } else {
            path
        };
        let size = entry.size();
        if directory && size == 0 && matches!(path, "" | ".") {
            continue;
        }
        checked_name(path)?;
        let path = path.to_owned();
        total = total.saturating_add(size);
        if total > MAX_ARCHIVE_BYTES || (directory && size != 0) {
            return Err("TAR의 해제 크기를 확인할 수 없거나 64 MiB 한도를 초과했습니다.".into());
        }
        if contents.len() >= MAX_ARCHIVE_ITEMS || contents.contains_key(&path) {
            return Err("TAR에 이름이 같은 항목이 있거나 512개 한도를 초과했습니다.".into());
        }
        let data = if directory {
            None
        } else {
            let mut bytes = Vec::new();
            (&mut entry)
                .take(size + 1)
                .read_to_end(&mut bytes)
                .map_err(tar_error)?;
            if bytes.len() as u64 != size {
                return Err("TAR의 파일 내용과 크기 정보가 일치하지 않습니다.".into());
            }
            Some(bytes)
        };
        contents.insert(path, data);
    }
    if contents.is_empty() {
        return Err("TAR에 풀어낼 항목이 없습니다.".into());
    }
    complete_paths(contents)
}

fn tar_error(_: impl std::fmt::Display) -> String {
    "TAR 형식 또는 보관 파일 무결성을 확인할 수 없습니다.".into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_tar_and_gzip_without_adopting_the_entry_permissions() {
        for format in [Format::Tar, Format::TarGz] {
            let data = encode(
                format,
                vec![
                    ArchiveEntry {
                        path: "폴더/빈 폴더".into(),
                        bytes: None,
                    },
                    ArchiveEntry {
                        path: "폴더/한글.txt".into(),
                        bytes: Some("한글".as_bytes().to_vec()),
                    },
                ],
            )
            .unwrap();
            let decoded = decode(format, data).unwrap();
            assert_eq!(
                decoded
                    .iter()
                    .map(|entry| entry.path.as_str())
                    .collect::<Vec<_>>(),
                ["폴더", "폴더/빈 폴더", "폴더/한글.txt"]
            );
            assert_eq!(decoded[2].bytes.as_deref(), Some("한글".as_bytes()));
        }
    }

    #[test]
    fn does_not_restore_tar_symbolic_links() {
        let mut writer = Builder::new(Vec::new());
        let mut header = Header::new_ustar();
        header.set_entry_type(EntryType::Symlink);
        header.set_size(0);
        writer
            .append_link(&mut header, "shortcut", "document.txt")
            .unwrap();
        let encoded = writer.into_inner().unwrap();
        assert!(decode(Format::Tar, encoded)
            .unwrap_err()
            .contains("일반 파일과 폴더"));
    }
}

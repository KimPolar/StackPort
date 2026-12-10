//! Decode reviewed ZIP contents without applying filesystem paths or archive permissions.

use super::archive_package::{
    checked_name, complete_paths, ArchiveEntry, MAX_ARCHIVE_BYTES, MAX_ARCHIVE_ITEMS,
};
use crate::Result;
use std::{
    collections::BTreeMap,
    io::{Cursor, Read, Write},
};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

pub(super) fn encode(items: Vec<ArchiveEntry>) -> Result<Vec<u8>> {
    let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
    for ArchiveEntry { path, bytes } in items {
        checked_name(&path)?;
        match bytes {
            Some(bytes) => {
                let options = SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Deflated)
                    .unix_permissions(0o600);
                writer.start_file(path, options).map_err(zip_error)?;
                writer.write_all(&bytes).map_err(zip_error)?;
            }
            None => {
                let options = SimpleFileOptions::default().unix_permissions(0o700);
                writer
                    .add_directory(format!("{path}/"), options)
                    .map_err(zip_error)?;
            }
        }
    }
    Ok(writer.finish().map_err(zip_error)?.into_inner())
}

pub(super) fn decode(content: Vec<u8>) -> Result<Vec<ArchiveEntry>> {
    let (count, offset) = directory_footer(&content)?;
    let mut archive = ZipArchive::new(Cursor::new(content)).map_err(zip_error)?;
    if archive.len() != count || archive.central_directory_start() != offset {
        return Err("ZIP 중앙 목록에 중복 이름이 있거나 항목 정보가 일치하지 않습니다.".into());
    }
    let mut entries = BTreeMap::new();
    let mut total = 0u64;
    for index in 0..archive.len() {
        let mut item = archive.by_index(index).map_err(zip_error)?;
        let directory = item.is_dir();
        let mode = item.unix_mode().unwrap_or_default() & 0o170000;
        if item.encrypted()
            || item.is_symlink()
            || (mode != 0 && mode != if directory { 0o040000 } else { 0o100000 })
        {
            return Err("ZIP에는 암호화되지 않은 일반 파일과 폴더만 포함할 수 있습니다.".into());
        }
        let name = item.name();
        let name = if directory {
            name.strip_suffix('/').unwrap_or(name)
        } else {
            name
        };
        checked_name(name)?;
        let name = name.to_owned();
        if entries.contains_key(&name) {
            return Err("ZIP에 이름이 같은 항목이 있습니다.".into());
        }
        let size = item.size();
        total = total.saturating_add(size);
        if total > MAX_ARCHIVE_BYTES || (directory && size != 0) {
            return Err(
                "ZIP의 압축 해제 크기를 확인할 수 없거나 64 MiB 한도를 초과했습니다.".into(),
            );
        }
        let bytes = if directory {
            None
        } else {
            let mut contents = Vec::new();
            (&mut item)
                .take(size + 1)
                .read_to_end(&mut contents)
                .map_err(zip_error)?;
            if contents.len() as u64 != size {
                return Err("ZIP의 파일 내용과 크기 정보가 일치하지 않습니다.".into());
            }
            Some(contents)
        };
        entries.insert(name, bytes);
    }
    complete_paths(entries)
}

fn zip_error(_: impl std::fmt::Display) -> String {
    "ZIP 형식 또는 파일 무결성을 확인할 수 없습니다.".into()
}

fn directory_footer(bytes: &[u8]) -> Result<(usize, u64)> {
    const FOOTER: usize = 22;
    const MAX_COMMENT: usize = u16::MAX as usize;
    let end = bytes
        .len()
        .checked_sub(FOOTER)
        .ok_or("ZIP 중앙 목록을 찾을 수 없습니다.")?;
    for offset in (end.saturating_sub(MAX_COMMENT)..=end).rev() {
        let footer = &bytes[offset..offset + FOOTER];
        let field16 = |i| u16::from_le_bytes([footer[i], footer[i + 1]]) as usize;
        let field32 = |i| {
            u32::from_le_bytes([footer[i], footer[i + 1], footer[i + 2], footer[i + 3]]) as usize
        };
        if footer[..4] != *b"PK\x05\x06" || field16(20) != end - offset {
            continue;
        }
        let count = field16(10);
        let directory = field32(16);
        if footer[4..8] != [0; 4]
            || count != field16(8)
            || directory.checked_add(field32(12)) != Some(offset)
            || !(1..=MAX_ARCHIVE_ITEMS).contains(&count)
        {
            return Err("단일 ZIP32 파일의 중앙 목록과 512개 항목 한도를 확인하세요.".into());
        }
        return Ok((count, directory as u64));
    }
    Err("ZIP 중앙 목록을 찾을 수 없습니다.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_unicode_and_empty_directories() {
        let encoded = encode(vec![
            ArchiveEntry {
                path: "문서/빈 폴더".into(),
                bytes: None,
            },
            ArchiveEntry {
                path: "문서/메모.txt".into(),
                bytes: Some(b"hello".to_vec()),
            },
        ])
        .unwrap();
        let result = decode(encoded).unwrap();
        assert_eq!(
            result
                .iter()
                .map(|entry| entry.path.as_str())
                .collect::<Vec<_>>(),
            ["문서", "문서/메모.txt", "문서/빈 폴더"]
        );
        assert_eq!(result[1].bytes.as_deref(), Some(&b"hello"[..]));
    }

    #[test]
    fn validates_paths_before_writing_or_unpacking() {
        for path in [
            "../외부",
            "a/../b",
            "/root",
            "C:/file",
            "a\\b",
            "a//b",
            "a/./b",
            "NUL.txt",
        ] {
            assert!(checked_name(path).is_err(), "{path}");
        }
        let encoded = encode(vec![
            ArchiveEntry {
                path: "same".into(),
                bytes: Some(Vec::new()),
            },
            ArchiveEntry {
                path: "same/child".into(),
                bytes: Some(Vec::new()),
            },
        ])
        .unwrap();
        assert!(decode(encoded).unwrap_err().contains("상위 경로"));
    }
}

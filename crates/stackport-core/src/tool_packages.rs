//! App-local command-line tools. Never run a candidate to inspect it and never
//! add a package directory to the app or machine's environment.
mod catalog;
mod signature;

use crate::Result;
pub use catalog::{Catalog, Dependency, Release};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};
use uuid::Uuid;

const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_INDEX_BYTES: u64 = 16 * 1024 * 1024;
const BAD_INDEX: &str =
    "도구 목록이 손상되었거나 지원하지 않는 형식입니다. 기존 파일을 보존했습니다.";
const BAD_PATH: &str =
    "로컬 드라이브의 일반 파일과 폴더만 사용할 수 있습니다. 연결 경로와 파일 권한을 확인하세요.";
const CHANGED: &str = "실행 파일이 변경되었습니다. SHA-256과 파일 크기를 확인하세요.";
const SAVE_ERROR: &str = "도구 목록을 저장할 수 없습니다. 저장 공간과 권한을 확인하세요.";

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Candidate {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    pub suggested_version: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Install {
    pub revision: String,
    pub id: String,
    pub version: String,
    pub dependencies: Vec<Dependency>,
    pub sha256: String,
    pub expected_sha256: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Selection {
    pub revision: String,
    pub ids: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub revision: String,
    pub catalog: Catalog,
    pub cleanup_pending: usize,
    pub directory: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Index {
    schema: u8,
    catalog: Catalog,
    // Removing a Windows executable can fail while it is running. The new
    // catalog is always published before trying to retire that exact file.
    retired: Vec<Release>,
}

impl Index {
    fn validate(&self) -> Result<()> {
        if self.schema != 1 {
            return Err(BAD_INDEX.into());
        }
        self.catalog.validate().map_err(|_| BAD_INDEX)?;
        let mut folders: HashSet<_> = self
            .catalog
            .active
            .iter()
            .chain(&self.catalog.previous)
            .map(|entry| &entry.folder)
            .collect();
        for release in &self.retired {
            if !folders.insert(&release.folder) {
                return Err(BAD_INDEX.into());
            }
            let mut standalone = release.clone();
            standalone.dependencies.clear();
            Catalog {
                active: vec![standalone],
                previous: vec![],
            }
            .validate()
            .map_err(|_| BAD_INDEX)?;
        }
        Ok(())
    }

    fn revision(&self) -> Result<String> {
        let bytes = serde_json::to_vec(self).map_err(|_| BAD_INDEX)?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
}

fn local(path: &Path) -> Result<()> {
    #[cfg(windows)]
    if signature::local_name(path).is_none() {
        return Err(BAD_PATH.into());
    }
    #[cfg(not(windows))]
    if !path.is_absolute() {
        return Err(BAD_PATH.into());
    }
    Ok(())
}

fn ordinary(path: &Path, directory: bool) -> Result<bool> {
    let meta = match path.symlink_metadata() {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(_) => return Err(BAD_PATH.into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(BAD_PATH.into());
        }
    }
    if directory && meta.is_dir() || !directory && meta.is_file() {
        Ok(true)
    } else {
        Err(BAD_PATH.into())
    }
}

fn conventional(path: &Path) -> Result<String> {
    let value = path.to_str().ok_or(BAD_PATH)?;
    #[cfg(windows)]
    let value = value.strip_prefix(r"\\?\").unwrap_or(value);
    if value.contains(';') || value.chars().any(char::is_control) {
        return Err(BAD_PATH.into());
    }
    Ok(value.to_owned())
}

fn checked_file(path: &Path, remove: bool) -> Result<File> {
    if !ordinary(path, false)? {
        return Err("도구 실행 파일을 찾을 수 없습니다.".into());
    }
    #[cfg(windows)]
    {
        crate::backup_artifact::windows::open(path, remove)
            .map_err(|_| "도구 실행 파일이 사용 중이거나 경로가 바뀌었습니다.".into())
    }
    #[cfg(not(windows))]
    {
        let _ = remove;
        File::open(path).map_err(|_| BAD_PATH.into())
    }
}

fn fingerprint(mut file: &File) -> Result<(u64, String)> {
    let size = file.metadata().map_err(|_| BAD_PATH)?.len();
    if size == 0 || size > MAX_BYTES {
        return Err("512 MiB 이하의 실행 파일을 선택하세요.".into());
    }
    let mut sha = Sha256::new();
    let bytes = io::copy(&mut (&mut file).take(MAX_BYTES + 1), &mut sha).map_err(|_| BAD_PATH)?;
    if bytes != size {
        return Err(CHANGED.into());
    }
    Ok((size, format!("{:x}", sha.finalize())))
}

pub fn inspect(path: &Path) -> Result<Candidate> {
    local(path)?;
    if !ordinary(path, false)?
        || !path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("exe"))
    {
        return Err("단독으로 실행 가능한 Windows EXE 파일을 선택하세요.".into());
    }
    let path = path.canonicalize().map_err(|_| BAD_PATH)?;
    local(&path)?;
    let file = checked_file(&path, false)?;
    let (bytes, sha256) = fingerprint(&file)?;
    signature::verify(&path)?;
    Ok(Candidate {
        path: conventional(&path)?,
        sha256,
        bytes,
        suggested_version: signature::file_version(&path),
    })
}

struct Locked {
    _lock: File,
    root: PathBuf,
    index: Index,
}

impl Locked {
    fn load(data: &Path, expected: Option<&str>) -> Result<Self> {
        local(data)?;
        let root = data
            .canonicalize()
            .map_err(|_| BAD_PATH)?
            .join("terminal-tools");
        local(&root)?;
        conventional(&root)?;
        if !ordinary(&root, true)? {
            match fs::create_dir(&root) {
                Ok(()) => {}
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists && ordinary(&root, true)? => {}
                Err(_) => return Err(BAD_PATH.into()),
            }
        }
        let lock_path = root.join("catalog.lock");
        ordinary(&lock_path, false)?;
        let lock = crate::backup_schedule::backup_lock(&lock_path, false)
            .map_err(|_| "도구 목록을 잠글 수 없습니다.")?
            .ok_or("다른 창에서 도구를 확인하거나 변경하고 있습니다. 잠시 후 다시 시도하세요.")?;
        let path = root.join("catalog.json");
        let index: Index = if ordinary(&path, false)? {
            let mut bytes = Vec::new();
            checked_file(&path, false)?
                .take(MAX_INDEX_BYTES + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| BAD_INDEX)?;
            if bytes.len() as u64 > MAX_INDEX_BYTES {
                return Err(BAD_INDEX.into());
            }
            serde_json::from_slice(&bytes).map_err(|_| BAD_INDEX)?
        } else {
            Index {
                schema: 1,
                catalog: Catalog::default(),
                retired: vec![],
            }
        };
        index.validate()?;
        if let Some(revision) = expected {
            if index.revision()? != revision {
                return Err(
                    "다른 창에서 도구 목록이 변경되었습니다. 새로 고침 후 다시 확인하세요.".into(),
                );
            }
        }
        Ok(Self {
            root,
            _lock: lock,
            index,
        })
    }

    fn save(&self) -> Result<()> {
        self.index.validate()?;
        let bytes = serde_json::to_vec_pretty(&self.index).map_err(|_| SAVE_ERROR)?;
        if bytes.len() as u64 > MAX_INDEX_BYTES {
            return Err(SAVE_ERROR.into());
        }
        let mut file = tempfile::NamedTempFile::new_in(&self.root).map_err(|_| SAVE_ERROR)?;
        file.write_all(&bytes)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|_| SAVE_ERROR)?;
        let path = self.root.join("catalog.json");
        if ordinary(&path, false)? {
            file.persist(path).map_err(|_| SAVE_ERROR)?;
        } else {
            file.persist_noclobber(path).map_err(|_| SAVE_ERROR)?;
        }
        Ok(())
    }

    fn snapshot(self) -> Result<Snapshot> {
        Ok(Snapshot {
            revision: self.index.revision()?,
            directory: conventional(&self.root)?,
            cleanup_pending: self.index.retired.len(),
            catalog: self.index.catalog,
        })
    }

    fn cleanup(mut self) -> Result<Snapshot> {
        // The catalog has already been committed. A failed second save must
        // not report a failed installation or a stale revision to the caller.
        let published = self.index.retired.clone();
        self.index
            .retired
            .retain(|entry| retire(&self.root, entry).is_err());
        if published.len() != self.index.retired.len() && self.save().is_err() {
            self.index.retired = published;
        }
        self.snapshot()
    }

    fn verify(&self, ids: &[String]) -> Result<Vec<String>> {
        self.index
            .catalog
            .resolve(ids)?
            .iter()
            .map(|release| {
                verify_release(&self.root, release)
                    .map_err(|error| format!("{} · {error}", release.id))
            })
            .collect()
    }
}

fn exe_name(entry: &Release) -> String {
    format!("{}.exe", entry.id)
}

fn verify_release(root: &Path, entry: &Release) -> Result<String> {
    let folder = root.join(&entry.folder);
    if !ordinary(&folder, true)? {
        return Err(BAD_PATH.into());
    }
    // Never expose another executable, DLL or script via an approved directory.
    let name = exe_name(entry);
    for item in folder.read_dir().map_err(|_| BAD_PATH)? {
        if item.map_err(|_| BAD_PATH)?.file_name() != name.as_str() {
            return Err("설치 폴더에 다른 파일이 있습니다. PATH에 추가하지 않았습니다.".into());
        }
    }
    let path = folder.join(name);
    let file = checked_file(&path, false)?;
    let (bytes, sha) = fingerprint(&file)?;
    if bytes != entry.bytes || sha != entry.sha256 {
        return Err(CHANGED.into());
    }
    signature::verify(&path)?;
    conventional(&folder)
}

fn retire(root: &Path, entry: &Release) -> Result<()> {
    let folder = root.join(&entry.folder);
    if !ordinary(&folder, true)? {
        return Ok(());
    }
    let path = folder.join(exe_name(entry));
    if ordinary(&path, false)? {
        let file = checked_file(&path, true)?;
        let (bytes, sha) = fingerprint(&file)?;
        if bytes != entry.bytes || sha != entry.sha256 {
            return Err(CHANGED.into());
        }
        #[cfg(windows)]
        crate::backup_artifact::windows::remove(file)?;
        #[cfg(not(windows))]
        fs::remove_file(path).map_err(|_| BAD_PATH)?;
    }
    // Leave foreign files alone, including in a damaged installation.
    fs::remove_dir(folder).map_err(|_| BAD_PATH.into())
}

pub fn list(data: &Path) -> Result<Snapshot> {
    Locked::load(data, None)?.snapshot()
}

pub fn install(data: &Path, candidate: &Candidate, request: Install) -> Result<Snapshot> {
    if request.sha256 != candidate.sha256
        || request
            .expected_sha256
            .as_ref()
            .is_some_and(|digest| !digest.eq_ignore_ascii_case(&candidate.sha256))
    {
        return Err("선택한 파일이 확인한 SHA-256 값과 일치하지 않습니다.".into());
    }
    let mut state = Locked::load(data, Some(&request.revision))?;
    let release = Release {
        id: request.id,
        version: request.version,
        sha256: request.sha256,
        bytes: candidate.bytes,
        dependencies: request.dependencies,
        folder: Uuid::new_v4().simple().to_string(),
    };
    let retired = state.index.catalog.install(release.clone())?;
    if let Some(old) = retired {
        state.index.retired.push(old);
    }
    let source = Path::new(&candidate.path);
    local(source)?;
    let source = source.canonicalize().map_err(|_| BAD_PATH)?;
    local(&source)?;
    let file = checked_file(&source, false)?;
    if file.metadata().map_err(|_| BAD_PATH)?.len() != release.bytes || release.bytes > MAX_BYTES {
        return Err(CHANGED.into());
    }
    let folder = state.root.join(&release.folder);
    fs::create_dir(&folder).map_err(|_| SAVE_ERROR)?;
    let path = folder.join(exe_name(&release));
    let mut copy = File::create_new(&path).map_err(|_| {
        let _ = fs::remove_dir(&folder);
        SAVE_ERROR
    })?;
    #[cfg(windows)]
    let created = crate::backup_artifact::file_identity(&copy);
    #[cfg(not(windows))]
    let created = copy.try_clone().and_then(same_file::Handle::from_file).ok();
    let result = (|| -> Result<()> {
        io::copy(&mut file.take(MAX_BYTES + 1), &mut copy).map_err(|_| SAVE_ERROR)?;
        copy.sync_all().map_err(|_| SAVE_ERROR)?;
        drop(copy);
        state.verify(&[release.id])?;
        state.save()
    })();
    if let Err(error) = result {
        // Delete only the staged file we created. A replaced path must not
        // cause us to delete an unrelated file if validation failed.
        if let (Some(created), Ok(file)) = (created, checked_file(&path, true)) {
            #[cfg(windows)]
            if crate::backup_artifact::file_identity(&file) == Some(created) {
                let _ = crate::backup_artifact::windows::remove(file);
            }
            #[cfg(not(windows))]
            if same_file::Handle::from_file(file).ok() == Some(created) {
                let _ = fs::remove_file(path);
            }
        }
        let _ = fs::remove_dir(folder);
        return Err(error);
    }
    state.cleanup()
}

pub fn rollback(data: &Path, revision: &str, id: &str) -> Result<Snapshot> {
    let mut state = Locked::load(data, Some(revision))?;
    state.index.catalog.rollback(id)?;
    state.verify(&[id.to_owned()])?;
    state.save()?;
    state.snapshot()
}

pub fn remove(data: &Path, revision: &str, id: &str) -> Result<Snapshot> {
    let mut state = Locked::load(data, Some(revision))?;
    state.index.retired.extend(state.index.catalog.remove(id)?);
    state.save()?;
    state.cleanup()
}

pub fn cleanup(data: &Path, revision: &str) -> Result<Snapshot> {
    Locked::load(data, Some(revision))?.cleanup()
}

/// Hold the catalog lock while starting the selected local shell. Paths are
/// derived from the reviewed revision and never accepted from a saved tab.
pub fn with_verified_paths<T>(
    data: &Path,
    selection: &Selection,
    open: impl FnOnce(&[String]) -> Result<T>,
) -> Result<T> {
    let state = Locked::load(data, Some(&selection.revision))?;
    let paths = state.verify(&selection.ids)?;
    open(&paths)
}

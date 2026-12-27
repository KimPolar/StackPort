//! Session-local diagnostic history. The only input to retention is a typed
//! summary of a completed probe. Raw client responses stay out of the journal.
use crate::{local_file::NewFile, DiagnosticSample, Result};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashSet, VecDeque},
    io::Write,
    path::Path,
    sync::{Mutex, MutexGuard},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

const CAPACITY: usize = 100;
const PREVIEW_TTL: Duration = Duration::from_secs(300);
const EXPIRED: &str = "진단 미리보기가 만료됐습니다. 저장할 내용을 다시 확인하세요.";
const LOCAL_ONLY: &str = "이 PC의 로컬 폴더에 저장할 새 JSON 파일의 절대 경로를 입력하세요.";

#[derive(Default, Debug, PartialEq, Eq, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DiagnosticLevel {
    Off,
    #[default]
    Errors,
    All,
}

#[derive(Clone, Serialize)]
struct Entry {
    id: Uuid,
    recorded_at_ms: u64,
    elapsed_ms: u64,
    #[serde(flatten)]
    sample: DiagnosticSample,
}

#[derive(Serialize)]
pub struct DiagnosticSnapshot {
    level: DiagnosticLevel,
    entries: Vec<Entry>,
    capacity: usize,
    dropped: u64,
}

// Response-only fields are deliberately separate from the export type.
// The host, diagnostic details and server replies never enter Entry.
#[derive(Serialize)]
pub struct DiagnosticResponse<T> {
    #[serde(flatten)]
    result: T,
    diagnostic: Receipt,
}

#[derive(Serialize)]
struct Receipt {
    recorded: bool,
    #[serde(flatten)]
    entry: Entry,
}

#[derive(Serialize)]
struct Report<'a> {
    format: &'static str,
    app_version: &'static str,
    os: &'static str,
    arch: &'static str,
    entries: Vec<&'a Entry>,
}

#[derive(Serialize, Clone)]
pub struct DiagnosticPreview {
    token: Uuid,
    json: String,
}

struct Prepared {
    at: Instant,
    report: DiagnosticPreview,
}

#[derive(Default)]
struct State {
    level: DiagnosticLevel,
    entries: VecDeque<Entry>,
    dropped: u64,
    generation: u64,
    prepared: Option<Prepared>,
}

impl State {
    fn invalidate(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.prepared = None;
    }

    fn snapshot(&self) -> DiagnosticSnapshot {
        DiagnosticSnapshot {
            level: self.level,
            capacity: CAPACITY,
            dropped: self.dropped,
            entries: self.entries.iter().cloned().collect(),
        }
    }

    fn push(&mut self, entry: &Entry) -> bool {
        let failed = entry.sample.steps.iter().any(|step| step.failure.is_some());
        if self.level == DiagnosticLevel::Off || (self.level == DiagnosticLevel::Errors && !failed)
        {
            return false;
        }
        if self.entries.len() == CAPACITY {
            self.entries.pop_back();
            self.dropped = self.dropped.saturating_add(1);
        }
        self.entries.push_front(entry.clone());
        true
    }
}

pub struct DiagnosticJournal {
    version: &'static str,
    state: Mutex<State>,
}

pub struct Probe<'a> {
    journal: &'a DiagnosticJournal,
    started: Instant,
    generation: Option<u64>,
}

fn millis(duration: Duration) -> u64 {
    duration.as_millis().try_into().unwrap_or(u64::MAX)
}

impl Probe<'_> {
    // A journal error must never turn a valid diagnostic result into a failed login.
    pub fn finish<T>(
        self,
        result: T,
        summarize: impl FnOnce(&T) -> DiagnosticSample,
    ) -> DiagnosticResponse<T> {
        let entry = Entry {
            id: Uuid::new_v4(),
            recorded_at_ms: millis(
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap_or_default(),
            ),
            elapsed_ms: millis(self.started.elapsed()),
            sample: summarize(&result),
        };
        let recorded = self
            .journal
            .lock()
            .is_ok_and(|mut state| Some(state.generation) == self.generation && state.push(&entry));
        DiagnosticResponse {
            result,
            diagnostic: Receipt { recorded, entry },
        }
    }
}

impl DiagnosticJournal {
    pub fn new(version: &'static str) -> Self {
        Self {
            version,
            state: Mutex::default(),
        }
    }

    fn lock(&self) -> Result<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| "진단 기록을 열 수 없습니다.".to_owned())
    }

    pub fn start(&self) -> Probe<'_> {
        Probe {
            journal: self,
            started: Instant::now(),
            generation: self.lock().ok().map(|state| state.generation),
        }
    }

    pub fn snapshot(&self) -> Result<DiagnosticSnapshot> {
        Ok(self.lock()?.snapshot())
    }

    pub fn set_level(&self, level: DiagnosticLevel) -> Result<DiagnosticSnapshot> {
        let mut state = self.lock()?;
        if state.level != level {
            state.level = level;
            state.invalidate();
        }
        Ok(state.snapshot())
    }

    pub fn clear(&self) -> Result<DiagnosticSnapshot> {
        let mut state = self.lock()?;
        state.invalidate();
        state.entries.clear();
        state.dropped = 0;
        Ok(state.snapshot())
    }

    pub fn preview(&self, ids: Vec<Uuid>) -> Result<DiagnosticPreview> {
        let mut state = self.lock()?;
        state.prepared = None;
        if ids.is_empty() || ids.len() > CAPACITY {
            return Err("저장할 진단 기록을 선택하세요.".into());
        }
        let requested: HashSet<_> = ids.iter().copied().collect();
        let entries: Vec<_> = state
            .entries
            .iter()
            .filter(|entry| requested.contains(&entry.id))
            .collect();
        if entries.len() != ids.len() {
            return Err("선택한 진단 기록이 변경됐습니다. 목록을 새로 고치세요.".into());
        }
        let package = Report {
            format: "stackport.diagnostics.v1",
            app_version: self.version,
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            entries,
        };
        let report = DiagnosticPreview {
            token: Uuid::new_v4(),
            json: serde_json::to_string_pretty(&package)
                .map_err(|_| "진단 기록을 변환할 수 없습니다.")?,
        };
        state.prepared = Some(Prepared {
            at: Instant::now(),
            report: report.clone(),
        });
        Ok(report)
    }

    // Only the reviewed bytes can be saved. Ignore newly arriving events,
    // but honor a clear or a level change even while staging the file.
    pub fn save(&self, token: Uuid, destination: &str) -> Result<()> {
        let (prepared, generation) = {
            let mut state = self.lock()?;
            if state
                .prepared
                .as_ref()
                .is_none_or(|item| item.report.token != token)
            {
                return Err(EXPIRED.into());
            }
            let prepared = state.prepared.take().ok_or(EXPIRED)?;
            (prepared, state.generation)
        };
        if prepared.at.elapsed() >= PREVIEW_TTL {
            return Err(EXPIRED.into());
        }
        let destination = destination.trim();
        check_local(Path::new(destination))?;
        let file = NewFile::stage(destination, Some("json"), ".stackport-diagnostic-")?;
        let bytes = prepared.report.json.as_bytes();
        file.writer()?
            .write_all(bytes)
            .map_err(|_| "진단 기록을 저장할 수 없습니다.")?;
        if std::fs::read(file.staging_path()).as_deref().ok() != Some(bytes) {
            return Err("저장한 내용이 미리보기와 일치하는지 확인할 수 없습니다.".into());
        }
        let state = self.lock()?;
        if state.generation != generation || prepared.at.elapsed() >= PREVIEW_TTL {
            return Err(EXPIRED.into());
        }
        file.publish()
    }
}

fn check_local(path: &Path) -> Result<()> {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return Err(LOCAL_ONLY.into());
    }
    #[cfg(windows)]
    {
        use std::{
            os::windows::fs::MetadataExt,
            path::{Component, Prefix},
        };
        use windows_sys::Win32::Storage::FileSystem::{
            GetDriveTypeW, FILE_ATTRIBUTE_REPARSE_POINT,
        };
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(LOCAL_ONLY.into());
        };
        let Prefix::Disk(letter) = prefix.kind() else {
            return Err(LOCAL_ONLY.into());
        };
        let drive = [u16::from(letter), b':' as u16, b'\\' as u16, 0];
        // Removable, fixed or RAM disk. Exclude mapped network drives and
        // check parents from the root so a link cannot silently change scope.
        if !matches!(unsafe { GetDriveTypeW(drive.as_ptr()) }, 2 | 3 | 6) {
            return Err(LOCAL_ONLY.into());
        }
        let parent = path.parent().ok_or(LOCAL_ONLY)?;
        for dir in parent.ancestors().collect::<Vec<_>>().into_iter().rev() {
            let meta = dir
                .symlink_metadata()
                .map_err(|_| "저장할 폴더를 열 수 없습니다.")?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
                return Err(LOCAL_ONLY.into());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{DiagnosticFailure, DiagnosticStage};

    fn sample(failed: bool) -> DiagnosticSample {
        DiagnosticSample {
            component: "SQLite",
            steps: vec![DiagnosticStage {
                phase: "스키마 읽기",
                elapsed_ms: Some(4),
                failure: failed.then_some(DiagnosticFailure {
                    code: "DB_READ_FAILED",
                    retry: "점검 후 재시도",
                    action: "파일을 점검하세요.",
                }),
            }],
        }
    }

    fn record(journal: &DiagnosticJournal, failed: bool) -> Receipt {
        journal.start().finish((), |_| sample(failed)).diagnostic
    }

    #[test]
    fn default_only_retains_failures_and_never_copies_raw_response() {
        let journal = DiagnosticJournal::new("1.2.3");
        let response = journal.start().finish(
            serde_json::json!({"outcome":{"detail":"dbsecret"}, "host":"do-not-save.example"}),
            |_| sample(true),
        );
        let live = serde_json::to_value(response).unwrap();
        assert_eq!(live["outcome"]["detail"], "dbsecret");
        assert_eq!(live["diagnostic"]["recorded"], true);
        assert!(!record(&journal, false).recorded);
        let snapshot = journal.snapshot().unwrap();
        assert_eq!(snapshot.entries.len(), 1);
        let id = snapshot.entries[0].id;
        assert_eq!(live["diagnostic"]["id"], id.to_string());
        let json = journal.preview(vec![id]).unwrap().json;
        let saved: serde_json::Value = serde_json::from_str(&json).unwrap();
        assert_eq!(saved["app_version"], "1.2.3");
        assert_eq!(
            saved["entries"],
            serde_json::to_value(snapshot).unwrap()["entries"]
        );
        for marker in [
            "dbsecret",
            "do-not-save.example",
            "outcome",
            "host",
            "detail",
            "token",
        ] {
            assert!(!json.contains(marker));
        }
    }

    #[test]
    fn changing_level_or_clearing_rejects_outstanding_samples_and_previews() {
        let journal = DiagnosticJournal::new("test");
        let first = record(&journal, true).entry.id;
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("stale.json");
        let preview = journal.preview(vec![first]).unwrap();
        journal.set_level(DiagnosticLevel::Off).unwrap();
        assert!(!record(&journal, true).recorded);
        let off = journal.start();
        journal.set_level(DiagnosticLevel::All).unwrap();
        assert!(!off.finish((), |_| sample(true)).diagnostic.recorded);
        assert!(journal.save(preview.token, file.to_str().unwrap()).is_err());
        assert!(record(&journal, false).recorded);
        let pending = journal.start();
        let preview = journal.preview(vec![first]).unwrap();
        assert!(journal.clear().unwrap().entries.is_empty());
        assert!(!pending.finish((), |_| sample(true)).diagnostic.recorded);
        assert!(journal.save(preview.token, file.to_str().unwrap()).is_err());
        assert!(!file.exists());
        assert!(journal.snapshot().unwrap().entries.is_empty());
    }

    #[test]
    fn bounded_newest_first_history_does_not_silently_substitute_entries() {
        let journal = DiagnosticJournal::new("test");
        let oldest = record(&journal, true).entry.id;
        for _ in 1..CAPACITY {
            record(&journal, true);
        }
        let last = record(&journal, true).entry.id;
        let snapshot = journal.snapshot().unwrap();
        assert_eq!(snapshot.entries.len(), CAPACITY);
        assert_eq!(snapshot.entries[0].id, last);
        assert_eq!(snapshot.dropped, 1);
        assert!(journal.preview(vec![]).is_err());
        assert!(journal.preview(vec![oldest, last]).is_err());
        assert!(journal.preview(vec![last, last]).is_err());
        assert_eq!(journal.clear().unwrap().dropped, 0);
    }

    #[test]
    fn preview_is_one_use_stable_and_does_not_overwrite_any_file() {
        let journal = DiagnosticJournal::new("test");
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("진단 기록.json");
        let dst = path.to_str().unwrap();
        let id = record(&journal, true).entry.id;
        let make = || journal.preview(vec![id]).unwrap();
        let expired = make();
        journal.lock().unwrap().prepared.as_mut().unwrap().at -= PREVIEW_TTL;
        assert!(journal.save(expired.token, dst).is_err());
        let stale = make();
        let current = make();
        assert!(journal.save(stale.token, dst).is_err());
        assert!(!path.exists());
        let new = record(&journal, true).entry.id;
        assert!(!current.json.contains(&new.to_string()));
        journal.save(current.token, dst).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), current.json);
        let second = temp.path().join("second.json");
        assert!(journal
            .save(current.token, second.to_str().unwrap())
            .is_err());
        let overwrite = journal.preview(vec![new]).unwrap();
        assert!(journal.save(overwrite.token, dst).is_err());
        assert!(journal
            .save(overwrite.token, second.to_str().unwrap())
            .is_err());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), current.json);
        assert!(journal.save(make().token, "relative.json").is_err());
        assert!(journal
            .save(make().token, temp.path().join("test.txt").to_str().unwrap())
            .is_err());
        assert_eq!(temp.path().read_dir().unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn unc_and_device_paths_are_rejected_before_any_access() {
        for path in [
            r"\\remote\share\diagnostic.json",
            r"\\?\UNC\remote\folder\report.json",
            r"\\.\pipe\report.json",
        ] {
            assert_eq!(check_local(Path::new(path)).unwrap_err(), LOCAL_ONLY);
        }
    }
}

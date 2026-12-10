use super::{active, decode, exact_revision, ModelDefinition, ModelEngine, ModelKind};
use crate::{db_error, local_file::write_new_file, Result, Store};
use rusqlite::{params, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, path::Path};
use uuid::Uuid;

const KIND: &str = "stackport.schema_model";
const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_VERSIONS: usize = 1024;
const TOO_LARGE: &str =
    "모델 파일은 64 MiB와 저장 버전 1,024개까지 지원합니다. 내보낼 버전 하나를 선택하세요.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Archive {
    kind: String,
    format: u16,
    versions: Vec<ArchiveVersion>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    draft: Option<ArchiveDraft>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ArchiveVersion {
    revision: i64,
    saved_at: i64,
    document: ModelDefinition,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ArchiveDraft {
    base_revision: i64,
    document: ModelDefinition,
}

#[derive(Serialize)]
pub struct ModelArchivePreview {
    fingerprint: String,
    format: u16,
    versions: Vec<VersionSummary>,
    draft: Option<ModelSummary>,
}

#[derive(Serialize)]
struct VersionSummary {
    revision: i64,
    saved_at: i64,
    #[serde(flatten)]
    model: ModelSummary,
}

#[derive(Serialize)]
struct ModelSummary {
    name: String,
    kind: ModelKind,
    engine: Option<ModelEngine>,
    document_format: u8,
    entities: usize,
    relationships: usize,
}

impl From<&ModelDefinition> for ModelSummary {
    fn from(document: &ModelDefinition) -> Self {
        Self {
            name: document.name.clone(),
            kind: document.kind,
            engine: document.engine,
            document_format: document.format,
            entities: document.entities.len(),
            relationships: document.relationships.len(),
        }
    }
}

#[derive(Serialize)]
pub struct ModelArchiveReport {
    pub versions: usize,
    pub draft: bool,
    pub size_bytes: usize,
}

impl Archive {
    fn validate(&self) -> Result<()> {
        if self.kind != KIND || self.format != 1 {
            return Err("지원되는 StackPort 모델 파일 형식을 선택하세요.".into());
        }
        if self.versions.is_empty() {
            return Err("모델 파일에 저장 버전이 없습니다.".into());
        }
        if self.versions.len() > MAX_VERSIONS {
            return Err(TOO_LARGE.into());
        }
        if self
            .versions
            .windows(2)
            .any(|pair| pair[0].revision.checked_add(1) != Some(pair[1].revision))
        {
            return Err("파일의 모델 버전 순서가 올바르지 않습니다.".into());
        }
        for version in &self.versions {
            if !(1..9_007_199_254_740_991).contains(&version.revision)
                || !(0..=253_402_300_799).contains(&version.saved_at)
            {
                return Err("파일의 버전 번호 또는 저장 시각을 확인하세요.".into());
            }
            version
                .document
                .validate_for_save()
                .map_err(|error| format!("v{} · {error}", version.revision))?;
        }
        if let Some(draft) = &self.draft {
            if self.versions.last().map(|version| version.revision) != Some(draft.base_revision) {
                return Err("초안의 기준 버전이 파일의 최신 버전과 다릅니다.".into());
            }
            draft.document.encode(true)?;
        }
        Ok(())
    }
}

fn read_archive(path: &str, reviewed: Option<&str>) -> Result<(Archive, String)> {
    let path = Path::new(path.trim());
    if !path.is_absolute()
        || !path
            .extension()
            .and_then(|value| value.to_str())
            .is_some_and(|value| value.eq_ignore_ascii_case("json"))
    {
        return Err(".json 확장자를 가진 모델 파일의 절대 경로를 입력하세요.".into());
    }
    let file = File::open(path).map_err(|error| format!("모델 파일을 열 수 없습니다. {error}"))?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("모델 파일 정보를 읽을 수 없습니다. {error}"))?;
    if !metadata.is_file() {
        return Err("모델 파일을 선택하세요.".into());
    }
    if metadata.len() > MAX_BYTES as u64 {
        return Err(TOO_LARGE.into());
    }
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("모델 파일을 읽을 수 없습니다. {error}"))?;
    if bytes.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    let fingerprint = format!("{:x}", Sha256::digest(&bytes));
    if reviewed.is_some_and(|expected| expected != fingerprint) {
        return Err("미리보기 이후 모델 파일이 변경되었습니다. 파일을 다시 확인하세요.".into());
    }
    let payload = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    let archive: Archive = serde_json::from_slice(payload)
        .map_err(|error| format!("StackPort 모델 파일을 읽을 수 없습니다. {error}"))?;
    archive.validate()?;
    Ok((archive, fingerprint))
}

pub fn preview_model_archive(path: &str) -> Result<ModelArchivePreview> {
    let (archive, fingerprint) = read_archive(path, None)?;
    Ok(ModelArchivePreview {
        fingerprint,
        format: archive.format,
        versions: archive
            .versions
            .iter()
            .map(|version| VersionSummary {
                revision: version.revision,
                saved_at: version.saved_at,
                model: (&version.document).into(),
            })
            .collect(),
        draft: archive.draft.as_ref().map(|draft| (&draft.document).into()),
    })
}

impl Store {
    pub fn export_model_archive(
        &self,
        project: &str,
        id: &str,
        expected: i64,
        selected: Option<i64>,
        draft: Option<ModelDefinition>,
        destination: &str,
    ) -> Result<ModelArchiveReport> {
        let draft = draft.map(|document| ArchiveDraft {
            base_revision: expected,
            document,
        });
        if draft.is_some() && selected.is_some_and(|selected| selected != expected) {
            return Err("현재 초안을 포함하려면 최신 저장 버전이나 전체 이력을 선택하세요.".into());
        }
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        exact_revision(&tx, project, id, expected)?;
        let versions = {
            let mut query = tx
                .prepare(
                    "SELECT revision, saved_at, document FROM schema_model_versions
                 WHERE model_id=?1 AND (?2 IS NULL OR revision=?2) ORDER BY revision LIMIT ?3",
                )
                .map_err(db_error)?;
            let mut rows = query
                .query(params![id, selected, MAX_VERSIONS + 1])
                .map_err(db_error)?;
            let mut versions = Vec::new();
            let mut size = 0usize;
            while let Some(row) = rows.next().map_err(db_error)? {
                let encoded: String = row.get(2).map_err(db_error)?;
                size = size.saturating_add(encoded.len());
                if size > MAX_BYTES || versions.len() == MAX_VERSIONS {
                    return Err(TOO_LARGE.into());
                }
                versions.push(ArchiveVersion {
                    revision: row.get(0).map_err(db_error)?,
                    saved_at: row.get(1).map_err(db_error)?,
                    document: decode(&encoded)?,
                });
            }
            versions
        };
        tx.commit().map_err(db_error)?;
        let archive = Archive {
            kind: KIND.into(),
            format: 1,
            versions,
            draft,
        };
        archive.validate()?;
        let mut bytes =
            serde_json::to_vec(&archive).map_err(|_| "모델 파일을 만들 수 없습니다.")?;
        bytes.push(b'\n');
        if bytes.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        let size_bytes = write_new_file(destination, Some("json"), ".stackport-model-", &bytes)?;
        Ok(ModelArchiveReport {
            versions: archive.versions.len(),
            draft: archive.draft.is_some(),
            size_bytes,
        })
    }

    pub fn import_model_archive(
        &self,
        project: &str,
        path: &str,
        fingerprint: &str,
        include_draft: bool,
    ) -> Result<String> {
        let (archive, _) = read_archive(path, Some(fingerprint))?;
        let head = archive
            .versions
            .last()
            .ok_or("모델 파일에 저장 버전이 없습니다.")?
            .revision;
        let id = Uuid::new_v4().to_string();
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active(&tx, project)?;
        tx.execute(
            "INSERT INTO schema_models(id, project_id, revision) VALUES (?1, ?2, ?3)",
            params![id, project, head],
        )
        .map_err(db_error)?;
        for version in archive.versions {
            let encoded = version.document.encode(false)?;
            tx.execute("INSERT INTO schema_model_versions(model_id, revision, name, saved_at, document) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, version.revision, version.document.name, version.saved_at, encoded]).map_err(db_error)?;
        }
        if let Some(draft) = archive.draft.filter(|_| include_draft) {
            let encoded = draft.document.encode(true)?;
            tx.execute("INSERT INTO schema_model_drafts(model_id, base_revision, stamp, document) VALUES (?1, ?2, ?3, ?4)",
                params![id, draft.base_revision, Uuid::new_v4().to_string(), encoded]).map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(id)
    }
}

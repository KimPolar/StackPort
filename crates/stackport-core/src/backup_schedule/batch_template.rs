use super::{
    automation::list_plans,
    batch::{
        dependency_order, sequential, validate_parallelism, BackupBatchPlan, BatchPrefix, MAX_STEPS,
    },
    read_plan, unix_now, variables, BackupBatch, BackupBatchInput, BackupVariables,
};
use crate::{db_error, local_file, valid_name, Result, SshTunnelManager, Store};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::Read,
    path::Path,
};
use uuid::Uuid;

const FILE_VERSION: u32 = 1;
const MAX_FILE_BYTES: usize = 1024 * 1024;

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_batch_templates (
        id TEXT PRIMARY KEY NOT NULL,
        revision INTEGER NOT NULL CHECK(revision>0)
    );
    CREATE TABLE IF NOT EXISTS backup_batch_template_versions (
        template_id TEXT NOT NULL REFERENCES backup_batch_templates(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK(revision>0),
        recorded_at INTEGER NOT NULL,
        reviewed INTEGER NOT NULL CHECK(reviewed IN (0,1)),
        definition TEXT NOT NULL CHECK(json_valid(definition)),
        PRIMARY KEY(template_id, revision)
    );";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct BackupBatchTemplateFile {
    format_version: u32,
    name: String,
    items: Vec<TemplatePlan>,
    #[serde(default = "sequential", skip_serializing_if = "is_sequential")]
    max_parallelism: u8,
    #[serde(default, skip_serializing_if = "is_false")]
    retry_failed_steps: bool,
    #[serde(default, skip_serializing_if = "BackupVariables::is_empty")]
    variables: BackupVariables,
}

fn is_sequential(value: &u8) -> bool {
    *value == sequential()
}

fn is_false(value: &bool) -> bool { !*value }

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct TemplatePlan {
    profile_id: String,
    revision: i64,
    project_name: String,
    profile_name: String,
    engine: String,
    environment: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    depends_on: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    on_failure_of: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prefix: Option<BatchPrefix>,
}

#[derive(Serialize)]
pub struct BackupBatchTemplate {
    id: String,
    revision: i64,
    current_revision: i64,
    recorded_at: i64,
    reviewed: bool,
    pub definition: BackupBatchTemplateFile,
}

#[derive(Serialize)]
pub struct BackupBatchTemplateSummary {
    id: String,
    revision: i64,
    name: String,
    recorded_at: i64,
    item_count: usize,
    reviewed: bool,
}

impl Store {
    pub fn list_backup_batch_templates(&self) -> Result<Vec<BackupBatchTemplateSummary>> {
        let db = self.connect()?;
        let mut query = db
            .prepare(&format!(
                "SELECT {SUMMARY_COLUMNS} FROM backup_batch_templates t
             JOIN backup_batch_template_versions v ON v.template_id=t.id AND v.revision=t.revision
             ORDER BY name COLLATE NOCASE, t.id"
            ))
            .map_err(db_error)?;
        let rows = query.query_map([], summary).map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn backup_batch_template_history(
        &self,
        id: &str,
    ) -> Result<Vec<BackupBatchTemplateSummary>> {
        let db = self.connect()?;
        let mut query = db
            .prepare(&format!(
                "SELECT {SUMMARY_COLUMNS} FROM backup_batch_templates t
            JOIN backup_batch_template_versions v ON v.template_id=t.id
            WHERE t.id=?1 ORDER BY v.revision DESC"
            ))
            .map_err(db_error)?;
        let rows = query.query_map([id], summary).map_err(db_error)?;
        let history = rows
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        if history.is_empty() {
            return Err("백업 배치 템플릿을 찾을 수 없습니다.".into());
        }
        Ok(history)
    }

    pub fn read_backup_batch_template(
        &self,
        id: &str,
        revision: Option<i64>,
    ) -> Result<BackupBatchTemplate> {
        read_template(&self.connect()?, id, revision)
    }

    pub fn save_backup_batch_template(
        &self,
        previous: Option<(&str, i64)>,
        input: BackupBatchInput,
    ) -> Result<BackupBatchTemplate> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let file = review_plans(&tx, &workspace, input)?;
        let template = write_version(&tx, previous, file, true)?;
        tx.commit().map_err(db_error)?;
        Ok(template)
    }

    pub fn import_backup_batch_template_file(&self, path: &Path) -> Result<BackupBatchTemplate> {
        let input = File::open(path).map_err(|_| "백업 배치 템플릿 파일을 열 수 없습니다.")?;
        let metadata = input
            .metadata()
            .map_err(|_| "백업 배치 템플릿 파일을 확인할 수 없습니다.")?;
        if !metadata.is_file() || metadata.len() > MAX_FILE_BYTES as u64 {
            return Err("백업 배치 템플릿은 1MiB 이하의 일반 파일이어야 합니다.".into());
        }
        let mut bytes = Vec::new();
        input
            .take((MAX_FILE_BYTES + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|_| "백업 배치 템플릿을 읽을 수 없습니다.")?;
        if bytes.len() > MAX_FILE_BYTES {
            return Err("백업 배치 템플릿은 1MiB 이하여야 합니다.".into());
        }
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
        let file = serde_json::from_slice(bytes)
            .map_err(|error| format!("백업 배치 템플릿 JSON을 확인하세요. {error}"))?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let template = write_version(&tx, None, file, false)?;
        tx.commit().map_err(db_error)?;
        Ok(template)
    }

    pub fn export_backup_batch_template_file(
        &self,
        id: &str,
        revision: i64,
        path: &str,
    ) -> Result<()> {
        let file = self
            .read_backup_batch_template(id, Some(revision))?
            .definition;
        let bytes = serde_json::to_vec_pretty(&file)
            .map_err(|_| "백업 배치 템플릿을 내보낼 수 없습니다.")?;
        if bytes.len() > MAX_FILE_BYTES {
            return Err("백업 배치 템플릿은 1MiB 이하여야 합니다.".into());
        }
        local_file::write_new_file(path, Some("json"), ".stackport-batch-template-", &bytes)?;
        Ok(())
    }

    pub fn duplicate_backup_batch_template(
        &self,
        id: &str,
        revision: i64,
        name: String,
    ) -> Result<BackupBatchTemplate> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let source = read_template(&tx, id, Some(revision))?;
        let mut copy = source.definition;
        copy.name = name;
        let template = write_version(&tx, None, copy, source.reviewed)?;
        tx.commit().map_err(db_error)?;
        Ok(template)
    }

    pub fn run_backup_batch_template(
        &self,
        id: &str,
        revision: i64,
        confirmation: &str,
        tunnels: Option<&SshTunnelManager>,
        started: impl FnOnce(&str),
    ) -> Result<BackupBatch> {
        let template = self.read_backup_batch_template(id, Some(revision))?;
        if !template.reviewed {
            return Err(
                "가져온 템플릿은 현재 작업 공간의 백업 계획을 선택해 새 버전으로 저장하세요."
                    .into(),
            );
        }
        let file = template.definition;
        self.run_backup_batch(
            BackupBatchInput {
                name: file.name,
                max_parallelism: file.max_parallelism,
                retry_failed_steps: file.retry_failed_steps,
                variables: file.variables,
                items: file
                    .items
                    .into_iter()
                    .map(|plan| BackupBatchPlan {
                        profile_id: plan.profile_id,
                        revision: plan.revision,
                        depends_on: plan.depends_on,
                        on_failure_of: plan.on_failure_of,
                        prefix: plan.prefix,
                    })
                    .collect(),
            },
            confirmation,
            tunnels,
            started,
        )
    }
}

fn review_plans(
    db: &Connection,
    workspace: &str,
    input: BackupBatchInput,
) -> Result<BackupBatchTemplateFile> {
    validate_name(&input.name)?;
    validate_count(input.items.len())?;
    let resolved = input.resolve_variables(db)?;
    let mut plans = list_plans(db, workspace, None)?
        .into_iter()
        .map(|plan| (plan.profile_id.clone(), plan))
        .collect::<HashMap<_, _>>();
    let items = input
        .items
        .into_iter()
        .map(|item| {
            let plan = plans
                .remove(&item.profile_id)
                .ok_or("서로 다른 활성 백업 계획을 선택하세요.")?;
            if plan.requires_review || item.revision != plan.revision {
                return Err(format!(
                    "{}의 백업 계획을 다시 검토하세요.",
                    plan.profile_name
                ));
            }
            if let Some(prefix) = &item.prefix {
                let saved = read_plan(db, &item.profile_id)?.ok_or("백업 계획을 저장하세요.")?;
                prefix.value_for_plan(
                    &saved,
                    &plan.profile_name,
                    &item.depends_on,
                    &resolved,
                )?;
            }
            Ok(TemplatePlan {
                profile_id: plan.profile_id,
                revision: plan.revision,
                project_name: plan.project_name,
                profile_name: plan.profile_name,
                engine: plan.engine.into(),
                environment: plan.environment,
                depends_on: item.depends_on,
                on_failure_of: item.on_failure_of,
                prefix: item.prefix,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(BackupBatchTemplateFile {
        format_version: FILE_VERSION,
        name: input.name,
        items,
        max_parallelism: input.max_parallelism,
        retry_failed_steps: input.retry_failed_steps,
        variables: input.variables,
    })
}

fn validate_name(name: &str) -> Result<&str> {
    let name = valid_name(name)?;
    if name.chars().count() > 80 {
        return Err("템플릿 이름은 80자 이하로 입력하세요.".into());
    }
    Ok(name)
}

fn validate_count(count: usize) -> Result<()> {
    if !(2..=MAX_STEPS).contains(&count) {
        return Err(format!(
            "템플릿에는 서로 다른 계획 2~{MAX_STEPS}개가 필요합니다."
        ));
    }
    Ok(())
}

fn validate_file(file: &mut BackupBatchTemplateFile) -> Result<()> {
    if file.format_version != FILE_VERSION {
        return Err("지원하지 않는 백업 배치 템플릿 파일 버전입니다.".into());
    }
    file.name = validate_name(&file.name)?.to_owned();
    validate_count(file.items.len())?;
    validate_parallelism(file.max_parallelism)?;
    variables::validate(&file.variables)?;
    let mut ids = HashSet::new();
    for item in &file.items {
        if item.revision < 1
            || Uuid::parse_str(&item.profile_id)
                .ok()
                .is_none_or(|id| id.to_string() != item.profile_id)
            || !ids.insert(&item.profile_id)
            || !matches!(item.environment.as_str(), "DEV" | "STAGING" | "PROD")
        {
            return Err("템플릿에 유효하지 않거나 중복된 백업 계획이 있습니다.".into());
        }
        if let Some(prefix) = &item.prefix {
            prefix.validate_reference(&item.depends_on)?;
        }
    }
    dependency_order(file.items.iter().map(|item| {
        (
            item.profile_id.as_str(),
            item.depends_on.as_slice(),
            item.on_failure_of.as_slice(),
        )
    }))?;
    Ok(())
}

fn write_version(
    db: &Connection,
    previous: Option<(&str, i64)>,
    mut file: BackupBatchTemplateFile,
    reviewed: bool,
) -> Result<BackupBatchTemplate> {
    validate_file(&mut file)?;
    let definition = serde_json::to_string(&file).map_err(|_| "템플릿을 저장할 수 없습니다.")?;
    if definition.len() > MAX_FILE_BYTES {
        return Err("백업 배치 템플릿은 1MiB 이하여야 합니다.".into());
    }
    let (id, revision) = if let Some((id, expected)) = previous {
        let revision = expected
            .checked_add(1)
            .filter(|next| *next > 1)
            .ok_or("템플릿 버전을 확인하세요.")?;
        let updated = db
            .execute(
                "UPDATE backup_batch_templates SET revision=?3 WHERE id=?1 AND revision=?2",
                params![id, expected, revision],
            )
            .map_err(db_error)?;
        if updated != 1 {
            return Err("템플릿의 최신 버전을 다시 열고 변경 사항을 검토하세요.".into());
        }
        (id.to_owned(), revision)
    } else {
        let id = Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO backup_batch_templates(id, revision) VALUES (?1, 1)",
            [&id],
        )
        .map_err(db_error)?;
        (id, 1)
    };
    let recorded_at = unix_now()?;
    db.execute("INSERT INTO backup_batch_template_versions(template_id, revision, recorded_at, definition, reviewed) VALUES (?1,?2,?3,?4,?5)",
        params![id, revision, recorded_at, definition, reviewed]).map_err(db_error)?;
    Ok(BackupBatchTemplate {
        id,
        revision,
        current_revision: revision,
        recorded_at,
        definition: file,
        reviewed,
    })
}

fn read_template(db: &Connection, id: &str, revision: Option<i64>) -> Result<BackupBatchTemplate> {
    let (revision, current_revision, recorded_at, definition, reviewed) = db.query_row(
        "SELECT v.revision, t.revision, v.recorded_at, v.definition, v.reviewed FROM backup_batch_templates t
         JOIN backup_batch_template_versions v ON v.template_id=t.id AND v.revision=coalesce(?2,t.revision)
         WHERE t.id=?1", params![id, revision],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get::<_, String>(3)?, row.get(4)?)),
    ).optional().map_err(db_error)?.ok_or("백업 배치 템플릿 버전을 찾을 수 없습니다.")?;
    let definition = serde_json::from_str(&definition)
        .map_err(|_| "저장된 백업 배치 템플릿을 읽을 수 없습니다.")?;
    Ok(BackupBatchTemplate {
        id: id.into(),
        revision,
        current_revision,
        recorded_at,
        definition,
        reviewed,
    })
}

const SUMMARY_COLUMNS: &str = "t.id, v.revision, json_extract(v.definition, '$.name') AS name, v.recorded_at, json_array_length(v.definition, '$.items'), v.reviewed";

fn summary(row: &Row<'_>) -> rusqlite::Result<BackupBatchTemplateSummary> {
    Ok(BackupBatchTemplateSummary {
        id: row.get(0)?,
        revision: row.get(1)?,
        name: row.get(2)?,
        recorded_at: row.get(3)?,
        item_count: row.get(4)?,
        reviewed: row.get(5)?,
    })
}

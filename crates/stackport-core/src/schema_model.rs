use crate::{db_error, valid_name, workspace_resume::active_project_name, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

mod archive;
pub(crate) mod diagram_layout;
pub use archive::{preview_model_archive, ModelArchivePreview, ModelArchiveReport};

const MAX_SIZE: usize = 8 * 1024 * 1024;
pub(crate) const DEFAULT_SQL_LIMIT: usize = 4096;
pub(crate) const COLUMN_COMMENT_LIMIT: usize = 4096;
pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS schema_models (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0)
);
CREATE INDEX IF NOT EXISTS schema_models_project ON schema_models(project_id);
CREATE TABLE IF NOT EXISTS schema_model_versions (
    model_id TEXT NOT NULL REFERENCES schema_models(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    name TEXT NOT NULL,
    saved_at INTEGER NOT NULL DEFAULT (unixepoch()),
    document TEXT NOT NULL,
    PRIMARY KEY(model_id, revision)
);
CREATE TABLE IF NOT EXISTS schema_model_drafts (
    model_id TEXT PRIMARY KEY NOT NULL REFERENCES schema_models(id) ON DELETE CASCADE,
    base_revision INTEGER NOT NULL,
    stamp TEXT NOT NULL,
    document TEXT NOT NULL,
    FOREIGN KEY(model_id, base_revision) REFERENCES schema_model_versions(model_id, revision)
);";

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelKind {
    Conceptual,
    Logical,
    Physical,
    Hybrid,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelEngine {
    Sqlite,
    Postgres,
    Mysql,
    MariaDb,
    SqlServer,
    Oracle,
    Snowflake,
}

impl ModelEngine {
    pub(crate) fn mysql_family(self) -> bool {
        matches!(self, Self::Mysql | Self::MariaDb)
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            Self::Sqlite => "SQLite",
            Self::Postgres => "PostgreSQL",
            Self::Mysql => "MySQL",
            Self::MariaDb => "MariaDB",
            Self::SqlServer => "SQL Server",
            Self::Oracle => "Oracle",
            Self::Snowflake => "Snowflake",
        }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelColumn {
    pub id: Uuid,
    pub name: String,
    pub data_type: String,
    pub required: bool,
    pub primary_key: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_key_position: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_sql: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comment: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<ModelIdentity>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snowflake_identity: Option<SnowflakeIdentity>,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SnowflakeIdentity {
    pub start: String,
    pub increment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ordered: Option<bool>,
}

impl SnowflakeIdentity {
    pub(crate) fn numbers(&self) -> Option<(i64, i64)> {
        let start = self.start.parse().ok()?;
        let increment = self.increment.parse::<i64>().ok()?;
        (increment != 0).then_some((start, increment))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelIdentity {
    ByDefault,
    Always,
}

impl ModelIdentity {
    pub(crate) fn from_postgres(value: &str) -> Option<Self> {
        match value {
            "d" => Some(Self::ByDefault),
            "a" => Some(Self::Always),
            _ => None,
        }
    }
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelEntity {
    pub id: Uuid,
    pub name: String,
    pub columns: Vec<ModelColumn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub schema: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_key_name: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub constraints: Vec<ModelTableConstraint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub indexes: Vec<ModelIndex>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub snowflake_hybrid: bool,
}

fn is_false(value: &bool) -> bool { !*value }

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelIndex {
    pub id: Uuid,
    pub name: String,
    #[serde(default)]
    pub unique: bool,
    pub columns: Vec<ModelIndexColumn>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub where_sql: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include: Vec<Uuid>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelIndexColumn {
    pub column: Uuid,
    #[serde(default)]
    pub descending: bool,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModelTableConstraint {
    Unique {
        id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        columns: Vec<Uuid>,
    },
    Check {
        id: Uuid,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        expression: String,
    },
}

impl ModelTableConstraint {
    pub(crate) fn name(&self) -> Option<&str> {
        match self {
            Self::Unique { name, .. } | Self::Check { name, .. } => name.as_deref(),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelCardinality {
    OneToOne,
    OneToMany,
    ManyToMany,
    ManyToOne,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelFieldPair {
    pub source: Uuid,
    pub target: Uuid,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelRelation {
    pub id: Uuid,
    pub source: Uuid,
    pub target: Uuid,
    pub cardinality: ModelCardinality,
    pub identifying: bool,
    pub optional: bool,
    pub fields: Vec<ModelFieldPair>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_delete: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_update: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ModelDefinition {
    pub format: u8,
    pub name: String,
    pub kind: ModelKind,
    pub entities: Vec<ModelEntity>,
    pub relationships: Vec<ModelRelation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub engine: Option<ModelEngine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagram: Option<diagram_layout::ModelDiagramLayout>,
}

#[derive(Serialize)]
pub struct ModelVersion {
    pub revision: i64,
    pub name: String,
    pub saved_at: i64,
}

#[derive(Serialize)]
pub struct ModelListEntry {
    pub id: String,
    #[serde(flatten)]
    pub version: ModelVersion,
    pub has_draft: bool,
    pub draft_stamp: Option<String>,
}

#[derive(Serialize)]
pub struct ModelDraft {
    pub stamp: String,
    pub document: ModelDefinition,
}

#[derive(Serialize)]
pub struct OpenSchemaModel {
    pub revision: i64,
    pub document: ModelDefinition,
    pub draft: Option<ModelDraft>,
}

fn identifier(value: &str) -> Result<()> {
    if value.trim().is_empty() || value.chars().count() > 256 || value.chars().any(char::is_control)
    {
        return Err("엔터티와 속성 이름은 비어 있지 않은 256자 이하여야 합니다.".into());
    }
    Ok(())
}

impl ModelDefinition {
    pub fn validate_for_save(&self) -> Result<()> {
        self.encode(false).map(drop)
    }

    fn identifier_key(&self, value: &str) -> String {
        match self.engine {
            Some(ModelEngine::Postgres | ModelEngine::SqlServer | ModelEngine::Oracle | ModelEngine::Snowflake) => value.to_owned(),
            Some(ModelEngine::Sqlite) => value.to_ascii_lowercase(),
            Some(ModelEngine::Mysql | ModelEngine::MariaDb) | None => value.to_lowercase(),
        }
    }

    fn table_identifier_key(&self, value: &str) -> String {
        if self.engine.is_some_and(ModelEngine::mysql_family) {
            value.to_owned()
        } else {
            self.identifier_key(value)
        }
    }

    pub(crate) fn encode(&self, draft: bool) -> Result<String> {
        if !matches!(self.format, 1 | 2) {
            return Err("이 모델 문서 형식을 지원하지 않습니다.".into());
        }
        if self.entities.len() > 512 || self.relationships.len() > 4096 {
            return Err("모델에는 엔터티 512개와 관계 4,096개까지 보관할 수 있습니다.".into());
        }
        if let Some(layout) = &self.diagram {
            layout.validate(self.entities.iter().map(|entity| entity.id))?;
        }
        if !draft {
            self.validate()?;
        }
        let document =
            serde_json::to_string(self).map_err(|_| "모델 문서를 기록할 수 없습니다.")?;
        if document.len() > MAX_SIZE {
            return Err("모델 문서는 8 MiB 이하여야 합니다.".into());
        }
        Ok(document)
    }

    fn validate(&self) -> Result<()> {
        valid_name(&self.name)?;
        let mut entities = HashMap::new();
        let mut names = HashSet::new();
        let mut key_names = HashMap::<Uuid, HashSet<String>>::new();
        let mut constraint_ids = HashSet::new();
        let mut index_ids = HashSet::new();
        for entity in &self.entities {
            identifier(&entity.name)?;
            if let Some(schema) = &entity.schema {
                identifier(schema)?;
            }
            let key = (
                entity
                    .schema
                    .as_deref()
                    .map(|schema| self.table_identifier_key(schema)),
                self.table_identifier_key(&entity.name),
            );
            if !names.insert(key) || entities.contains_key(&entity.id) {
                return Err(format!(
                    "엔터티 이름 또는 식별자가 중복되었습니다. {}",
                    entity.name
                ));
            }
            let mut columns = HashSet::new();
            let mut column_names = HashSet::new();
            let mut primary_positions = HashSet::new();
            if entity.snowflake_hybrid && self.engine != Some(ModelEngine::Snowflake) {
                return Err("Snowflake 모델에서 하이브리드 테이블을 지정하세요.".into());
            }
            if let Some(name) = &entity.primary_key_name {
                identifier(name)?;
                if !entity.columns.iter().any(|column| column.primary_key) {
                    return Err(format!(
                        "{}의 기본 키에 속하는 열을 선택하세요.",
                        entity.name
                    ));
                }
                key_names
                    .entry(entity.id)
                    .or_default()
                    .insert(self.identifier_key(name));
            }
            for column in &entity.columns {
                identifier(&column.name)?;
                if !columns.insert(column.id)
                    || !column_names.insert(self.identifier_key(&column.name))
                {
                    return Err(format!(
                        "{}에 중복된 속성이 있습니다. {}",
                        entity.name, column.name
                    ));
                }
                let type_limit = if self.engine.is_some_and(ModelEngine::mysql_family) {
                    65_536
                } else {
                    256
                };
                if column.data_type.chars().count() > type_limit
                    || column.data_type.chars().any(char::is_control)
                {
                    return Err(format!(
                        "속성 자료형은 {type_limit}자 이하의 한 줄로 입력하세요."
                    ));
                }
                if let Some(position) = column.primary_key_position {
                    if position == 0 || !column.primary_key || !primary_positions.insert(position) {
                        return Err(format!("{}의 기본 키 순서를 확인하세요.", entity.name));
                    }
                }
                if column.default_sql.as_ref().is_some_and(|sql| {
                    sql.chars().count() > DEFAULT_SQL_LIMIT || sql.contains('\0')
                }) {
                    return Err("기본값 표현식은 4,096자 이하여야 합니다.".into());
                }
                if column.comment.as_ref().is_some_and(|comment| {
                    comment.chars().count() > COLUMN_COMMENT_LIMIT || comment.contains('\0')
                }) {
                    return Err("열 주석은 널 문자 없이 4,096자까지 입력하세요.".into());
                }
                if column.identity.is_some() && column.default_sql.is_some() {
                    return Err(format!("{}.{}에는 자동 증가와 기본값을 함께 지정할 수 없습니다.", entity.name, column.name));
                }
                if let Some(numbering) = &column.snowflake_identity {
                    if self.engine != Some(ModelEngine::Snowflake) || column.identity != Some(ModelIdentity::ByDefault)
                        || numbering.numbers().is_none()
                    {
                        return Err(format!("{}.{}의 Snowflake 자동 증가 시작값과 0이 아닌 증가값을 확인하세요.", entity.name, column.name));
                    }
                }
            }
            for constraint in &entity.constraints {
                let id = match constraint {
                    ModelTableConstraint::Unique {
                        id,
                        columns: selected,
                        ..
                    } => {
                        let mut seen = HashSet::new();
                        if selected.is_empty()
                            || !selected
                                .iter()
                                .all(|id| columns.contains(id) && seen.insert(id))
                        {
                            return Err(format!(
                                "{}의 UNIQUE 제약에 사용할 서로 다른 열을 선택하세요.",
                                entity.name
                            ));
                        }
                        id
                    }
                    ModelTableConstraint::Check { id, expression, .. } => {
                        if expression.trim().is_empty()
                            || expression.chars().count() > DEFAULT_SQL_LIMIT
                            || expression.contains('\0')
                        {
                            return Err(format!(
                                "{}의 CHECK 조건을 1~4,096자로 입력하세요.",
                                entity.name
                            ));
                        }
                        id
                    }
                };
                if !constraint_ids.insert(id) {
                    return Err("제약 조건 식별자가 중복되었습니다.".into());
                }
                if let Some(name) = constraint.name() {
                    identifier(name)?;
                    if !key_names
                        .entry(entity.id)
                        .or_default()
                        .insert(self.identifier_key(name))
                    {
                        return Err(format!("테이블에 같은 키 이름이 있습니다. {name}"));
                    }
                }
            }
            let mut index_names = HashSet::new();
            for index in &entity.indexes {
                identifier(&index.name)?;
                if !index_ids.insert(index.id) || !index_names.insert(self.identifier_key(&index.name)) {
                    return Err(format!("{}의 인덱스 이름 또는 식별자가 중복되었습니다.", entity.name));
                }
                let mut used = HashSet::new();
                if index.columns.is_empty() || !index.columns.iter().all(|part| {
                    columns.contains(&part.column) && used.insert(part.column)
                }) {
                    return Err(format!("{} 인덱스에 사용할 서로 다른 열을 선택하세요.", index.name));
                }
                if !index.include.is_empty() && (!entity.snowflake_hybrid
                    || !index.include.iter().all(|id| columns.contains(id) && used.insert(*id)))
                {
                    return Err(format!("{} 인덱스에 포함할 열을 키 열과 겹치지 않게 선택하세요.", index.name));
                }
                if index.where_sql.as_ref().is_some_and(|sql| sql.trim().is_empty() || sql.chars().count() > DEFAULT_SQL_LIMIT || sql.contains('\0')) {
                    return Err(format!("{} 인덱스의 WHERE 조건을 1~4,096자로 입력하세요.", index.name));
                }
            }
            entities.insert(entity.id, columns);
        }
        let mut relations = HashSet::new();
        for relationship in &self.relationships {
            if !relations.insert(relationship.id) {
                return Err("관계 식별자가 중복되었습니다.".into());
            }
            if let Some(name) = &relationship.name {
                identifier(name)?;
                if !key_names
                    .entry(relationship.source)
                    .or_default()
                    .insert(self.identifier_key(name))
                {
                    return Err(format!("테이블에 같은 키 이름이 있습니다. {name}"));
                }
            }
            for action in [&relationship.on_delete, &relationship.on_update]
                .into_iter()
                .flatten()
            {
                if !matches!(
                    action.as_str(),
                    "NO ACTION" | "RESTRICT" | "CASCADE" | "SET NULL" | "SET DEFAULT"
                ) {
                    return Err("외래 키의 갱신·삭제 동작을 확인하세요.".into());
                }
            }
            let source = entities
                .get(&relationship.source)
                .ok_or("관계 시작 엔터티를 찾을 수 없습니다.")?;
            let target = entities
                .get(&relationship.target)
                .ok_or("관계 대상 엔터티를 찾을 수 없습니다.")?;
            let mut source_fields = HashSet::new();
            let mut target_fields = HashSet::new();
            for pair in &relationship.fields {
                if !source.contains(&pair.source)
                    || !target.contains(&pair.target)
                    || !source_fields.insert(pair.source)
                    || !target_fields.insert(pair.target)
                {
                    return Err("관계에 지정한 두 엔터티의 속성 연결을 확인하세요.".into());
                }
            }
        }
        Ok(())
    }
}

fn decode(document: &str) -> Result<ModelDefinition> {
    let model: ModelDefinition =
        serde_json::from_str(document).map_err(|_| "모델 문서를 읽을 수 없습니다.")?;
    if !matches!(model.format, 1 | 2) {
        return Err("이 모델 문서 형식을 지원하지 않습니다.".into());
    }
    Ok(model)
}

fn active(db: &Connection, project: &str) -> Result<()> {
    if active_project_name(db, project)?.is_none() {
        return Err("활성 프로젝트를 선택하세요.".into());
    }
    Ok(())
}

fn revision(db: &Connection, project: &str, id: &str) -> Result<i64> {
    active(db, project)?;
    db.query_row(
        "SELECT revision FROM schema_models WHERE id=?1 AND project_id=?2",
        [id, project],
        |row| row.get(0),
    )
    .optional()
    .map_err(db_error)?
    .ok_or_else(|| "이 프로젝트에서 모델을 찾을 수 없습니다.".into())
}

fn exact_revision(db: &Connection, project: &str, id: &str, expected: i64) -> Result<()> {
    if revision(db, project, id)? != expected {
        return Err(
            "다른 창에서 모델의 새 버전을 저장했습니다. 변경 내용은 복사본으로 저장할 수 있습니다."
                .into(),
        );
    }
    Ok(())
}

fn exact_draft(db: &Connection, id: &str, expected: Option<&str>) -> Result<()> {
    let actual: Option<String> = db
        .query_row(
            "SELECT stamp FROM schema_model_drafts WHERE model_id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    if actual.as_deref() != expected {
        return Err(
            "다른 창에서 모델 초안을 변경했습니다. 변경 내용은 복사본으로 저장할 수 있습니다."
                .into(),
        );
    }
    Ok(())
}

fn store_version(db: &Connection, id: &str, number: i64, name: &str, encoded: &str) -> Result<()> {
    db.execute("INSERT INTO schema_model_versions (model_id, revision, name, document) VALUES (?1, ?2, ?3, ?4)",
        params![id, number, name, encoded]).map_err(db_error)?;
    Ok(())
}

impl Store {
    pub fn list_schema_models(&self, project: &str) -> Result<Vec<ModelListEntry>> {
        let db = self.connect()?;
        active(&db, project)?;
        let mut query = db.prepare(
            "SELECT m.id, v.revision, v.name, v.saved_at, d.stamp
             FROM schema_models m JOIN schema_model_versions v ON v.model_id=m.id AND v.revision=m.revision
             LEFT JOIN schema_model_drafts d ON d.model_id=m.id
             WHERE m.project_id=?1 ORDER BY v.name COLLATE NOCASE, m.id").map_err(db_error)?;
        let rows = query
            .query_map([project], |row| {
                let draft_stamp: Option<String> = row.get(4)?;
                Ok(ModelListEntry {
                    id: row.get(0)?,
                    version: ModelVersion {
                        revision: row.get(1)?,
                        name: row.get(2)?,
                        saved_at: row.get(3)?,
                    },
                    has_draft: draft_stamp.is_some(),
                    draft_stamp,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }

    pub fn create_schema_model(&self, project: &str, document: ModelDefinition) -> Result<String> {
        let encoded = document.encode(false)?;
        let id = Uuid::new_v4().to_string();
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active(&tx, project)?;
        tx.execute(
            "INSERT INTO schema_models(id, project_id, revision) VALUES (?1, ?2, 1)",
            params![id, project],
        )
        .map_err(db_error)?;
        store_version(&tx, &id, 1, &document.name, &encoded)?;
        tx.commit().map_err(db_error)?;
        Ok(id)
    }

    pub fn open_schema_model(&self, project: &str, id: &str) -> Result<OpenSchemaModel> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        let revision = revision(&tx, project, id)?;
        let document: String = tx
            .query_row(
                "SELECT document FROM schema_model_versions WHERE model_id=?1 AND revision=?2",
                params![id, revision],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        let draft: Option<(String, String)> = tx
            .query_row(
                "SELECT stamp, document FROM schema_model_drafts WHERE model_id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(db_error)?;
        let draft = draft
            .map(|(stamp, document)| {
                decode(&document).map(|document| ModelDraft { stamp, document })
            })
            .transpose()?;
        Ok(OpenSchemaModel {
            revision,
            document: decode(&document)?,
            draft,
        })
    }

    pub fn list_schema_model_versions(&self, project: &str, id: &str) -> Result<Vec<ModelVersion>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        revision(&tx, project, id)?;
        let mut query = tx
            .prepare(
                "SELECT revision, name, saved_at FROM schema_model_versions
             WHERE model_id=?1 ORDER BY revision DESC",
            )
            .map_err(db_error)?;
        let rows = query
            .query_map([id], |row| {
                Ok(ModelVersion {
                    revision: row.get(0)?,
                    name: row.get(1)?,
                    saved_at: row.get(2)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }

    pub fn read_schema_model_version(
        &self,
        project: &str,
        id: &str,
        number: i64,
    ) -> Result<ModelDefinition> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        revision(&tx, project, id)?;
        let document: String = tx
            .query_row(
                "SELECT document FROM schema_model_versions WHERE model_id=?1 AND revision=?2",
                params![id, number],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .ok_or("요청한 모델 버전이 없습니다.")?;
        decode(&document)
    }

    pub fn save_schema_model_draft(
        &self,
        project: &str,
        id: &str,
        expected: i64,
        stamp: Option<&str>,
        document: Option<ModelDefinition>,
    ) -> Result<Option<String>> {
        let encoded = document.map(|document| document.encode(true)).transpose()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        exact_revision(&tx, project, id, expected)?;
        exact_draft(&tx, id, stamp)?;
        let stamp = if let Some(encoded) = encoded {
            let next = Uuid::new_v4().to_string();
            tx.execute("INSERT OR REPLACE INTO schema_model_drafts(model_id, base_revision, stamp, document) VALUES (?1, ?2, ?3, ?4)",
                params![id, expected, next, encoded]).map_err(db_error)?;
            Some(next)
        } else {
            tx.execute("DELETE FROM schema_model_drafts WHERE model_id=?1", [id])
                .map_err(db_error)?;
            None
        };
        tx.commit().map_err(db_error)?;
        Ok(stamp)
    }

    pub fn save_schema_model(
        &self,
        project: &str,
        id: &str,
        expected: i64,
        stamp: Option<&str>,
        document: ModelDefinition,
    ) -> Result<i64> {
        let encoded = document.encode(false)?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        exact_revision(&tx, project, id, expected)?;
        exact_draft(&tx, id, stamp)?;
        let next = expected
            .checked_add(1)
            .ok_or("모델 버전 한도를 넘었습니다.")?;
        store_version(&tx, id, next, &document.name, &encoded)?;
        tx.execute(
            "UPDATE schema_models SET revision=?1 WHERE id=?2",
            params![next, id],
        )
        .map_err(db_error)?;
        tx.execute("DELETE FROM schema_model_drafts WHERE model_id=?1", [id])
            .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(next)
    }

    pub fn delete_schema_model(
        &self,
        project: &str,
        id: &str,
        expected: i64,
        stamp: Option<&str>,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        exact_revision(&tx, project, id, expected)?;
        exact_draft(&tx, id, stamp)?;
        tx.execute("DELETE FROM schema_models WHERE id=?1", [id])
            .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(())
    }
}

pub(crate) fn copy_project_models(
    db: &Connection,
    source: &str,
    destination: &str,
) -> Result<usize> {
    let mut query = db
        .prepare("SELECT id, revision FROM schema_models WHERE project_id=?1")
        .map_err(db_error)?;
    let models = query
        .query_map([source], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    for (old_id, revision) in &models {
        let id = Uuid::new_v4().to_string();
        db.execute(
            "INSERT INTO schema_models(id, project_id, revision) VALUES (?1, ?2, ?3)",
            params![id, destination, revision],
        )
        .map_err(db_error)?;
        db.execute("INSERT INTO schema_model_versions(model_id, revision, name, saved_at, document)
             SELECT ?1, revision, name, saved_at, document FROM schema_model_versions WHERE model_id=?2",
            params![id, old_id]).map_err(db_error)?;
    }
    Ok(models.len())
}

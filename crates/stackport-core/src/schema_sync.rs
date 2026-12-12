use super::{
    db_error, insert_audit, open_schema_db, open_user_db, quote_identifier, schema_compare,
    snapshot_sqlite, sql_statement::statement_ranges, AuditRecord, ColumnInfo, ModelDdlChange,
    IndexInfo, ModelDefinition, ModelEngine, Profile, Result, SchemaDefinition, Store,
};
use crate::{model_ddl::{sqlite_catalog_index, DdlIndex, SQLITE_INDEX_SQL_LIMIT}, model_ddl_export::{sqlite_model_steps, SqliteModelIndexChange}};
use rusqlite::{
    hooks::{AuthAction, AuthContext, Authorization},
    Connection, OpenFlags, OptionalExtension, TransactionBehavior,
};
use same_file::Handle;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

mod view;
pub use view::SqliteViewDraft;
use view::ViewChange;

const REVIEW_LIFETIME: Duration = Duration::from_secs(600);
const MAX_OBJECTS: usize = 32;

#[derive(Default)]
pub(crate) struct SchemaSyncManager {
    reviews: Mutex<HashMap<String, PendingSync>>,
    model_baselines: Mutex<HashMap<String, ModelBaselineReview>>,
}

#[derive(Debug, Serialize)]
pub struct SchemaSyncPreview {
    pub token: String,
    pub objects: Vec<String>,
    pub sql: String,
    pub requires_production_confirmation: bool,
}

#[derive(Debug, Serialize)]
pub struct SchemaSyncReport {
    pub objects: usize,
    pub backup_path: String,
    pub audit_warning: Option<String>,
}

struct PendingSync {
    created: Instant,
    source: SyncSource,
    target: Profile,
    target_identity: Handle,
    target_digest: [u8; 32],
    objects: Vec<(String, String)>,
    steps: Vec<Step>,
}

enum SyncSource {
    Database {
        profile: Profile,
        identity: Handle,
        digest: [u8; 32],
    },
    Model {
        additions: BTreeMap<String, ModelTableAddition>,
        created: BTreeMap<String, ModelTableCreation>,
        indexes: Vec<SqliteModelIndexChange>,
    },
    View(ViewChange),
}

struct ModelBaselineReview {
    created: Instant,
    profile: Profile,
    identity: Handle,
    digest: [u8; 32],
}

struct ModelTableAddition {
    previous: Vec<ColumnInfo>,
    added: Vec<String>,
}

#[derive(PartialEq, Eq)]
struct ModelTableCreation {
    ddl: String,
    index_definitions: Vec<SchemaDefinition>,
    indexes: Vec<IndexInfo>,
}

impl ModelTableCreation {
    fn read(db: &Connection, table: &str) -> Result<Self> {
        let actual = Store::read_object(db, table)?;
        let ddl = actual.ddl.filter(|_| actual.kind == "table").ok_or("새 테이블 정의를 확인할 수 없습니다.")?;
        let index_definitions: Vec<_> = Store::schema_definitions(db, table)?.into_iter()
            .filter(|definition| definition.kind == "index").collect();
        let indexes = if index_definitions.is_empty() { Vec::new() } else { Store::describe_object_on(db, table)?.indexes };
        Ok(Self { ddl, index_definitions, indexes })
    }
}

fn require_available_name(db: &Connection, name: &str) -> Result<()> {
    if db.query_row(
        "SELECT EXISTS(SELECT 1 FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE AND type IN ('table', 'view', 'index'))",
        [name], |row| row.get::<_, bool>(0),
    ).map_err(db_error)? {
        return Err(format!("{name} 이름을 사용하는 객체가 이미 있습니다. 다시 비교하세요."));
    }
    Ok(())
}

fn read_model_index(db: &Connection, table: &str, name: &str) -> Result<Option<DdlIndex>> {
    let definition: Option<(String, String)> = db.query_row(
        "SELECT name, substr(sql, 1, ?3) FROM main.sqlite_schema
         WHERE type = 'index' AND tbl_name = ?1 AND name = ?2 COLLATE NOCASE AND sql IS NOT NULL",
        rusqlite::params![table, name, SQLITE_INDEX_SQL_LIMIT + 1], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(db_error)?;
    Ok(definition.and_then(|(name, sql)| sqlite_catalog_index(&sql, &name, table)))
}

impl SqliteModelIndexChange {
    fn verify(&self, db: &Connection) -> Result<()> {
        let actual = read_model_index(db, &self.table, &self.name)?;
        let Some(index) = &self.create else {
            return require_available_name(db, &self.name);
        };
        let expected = sqlite_catalog_index(&index.sql, &index.name, &self.table)
            .ok_or("검토한 인덱스 정의를 읽을 수 없습니다.")?;
        let details = Store::describe_object_on(db, &self.table)?;
        let verified = details.indexes.iter().any(|current| current.name == index.name
            && current.unique == index.unique && current.partial == index.partial
            && current.columns.len() == index.columns.len()
            && current.columns.iter().zip(&index.columns).all(|(actual, (name, descending))| {
                actual.name.as_ref().is_some_and(|column| column.eq_ignore_ascii_case(name)) && actual.descending == *descending
            }));
        if actual.as_ref() != Some(&expected) || !verified {
            return Err(format!("{} 인덱스가 검토한 정의와 일치하지 않습니다.", self.name));
        }
        Ok(())
    }
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum StepKind {
    Table,
    AddColumn,
    DropView,
    View,
    Index,
    DropIndex,
    Trigger,
}

struct Step {
    kind: StepKind,
    object: String,
    sql: String,
}

impl Store {
    pub fn preview_schema_sync(
        &self,
        source: &str,
        target: &str,
        names: &[String],
    ) -> Result<SchemaSyncPreview> {
        let requested: BTreeSet<_> = names.iter().map(|name| name.to_ascii_lowercase()).collect();
        if requested.is_empty() || requested.len() > MAX_OBJECTS || requested.len() != names.len() {
            return Err(format!(
                "적용할 객체를 중복 없이 1~{MAX_OBJECTS}개 선택하세요."
            ));
        }
        let source = self.profile(source)?;
        let target = self.profile(target)?;
        let workspace = identity(&self.path)?;
        let source_identity = identity(&source.path)?;
        let target_identity = identity(&target.path)?;
        if source_identity == target_identity
            || source_identity == workspace
            || target_identity == workspace
        {
            return Err("서로 다른 사용자 데이터베이스 파일을 선택하세요.".into());
        }
        let source_db = open_schema_db(Path::new(&source.path))?;
        let target_db = open_schema_db(Path::new(&target.path))?;
        let source_names = schema_compare::catalog_names(&source_db)?;
        let target_names = schema_compare::catalog_names(&target_db)?;
        let mut steps = Vec::new();
        let mut objects = Vec::new();
        for key in requested {
            let name = source_names
                .get(&key)
                .ok_or("기준에 있는 객체를 선택하세요.")?;
            let before = target_names.get(&key);
            let change = schema_compare::object_difference(
                &source_db,
                name,
                &target_db,
                before.map(String::as_str),
            )?
            .ok_or("선택한 객체의 구조가 일치합니다. 다시 비교하세요.")?;
            let draft = change.draft_sql.filter(|_| change.can_apply).ok_or_else(|| {
                format!("{name} 변경은 직접 적용할 수 없습니다. 새 테이블·뷰 또는 출력 열이 같은 뷰를 선택하세요.")
            })?;
            for range in statement_ranges(&draft) {
                let sql = draft[range].trim_end();
                let kind = if sql == "BEGIN;" || sql == "COMMIT;" {
                    continue;
                } else if sql.starts_with("CREATE TABLE ") {
                    StepKind::Table
                } else if sql.starts_with("DROP VIEW main.") {
                    StepKind::DropView
                } else if sql.starts_with("CREATE VIEW ") {
                    StepKind::View
                } else if sql.starts_with("CREATE INDEX ")
                    || sql.starts_with("CREATE UNIQUE INDEX ")
                {
                    StepKind::Index
                } else if sql.starts_with("CREATE TRIGGER ") {
                    StepKind::Trigger
                } else {
                    return Err("적용 범위에 포함할 수 없는 정의 SQL입니다.".into());
                };
                steps.push(Step {
                    kind,
                    object: name.clone(),
                    sql: sql.into(),
                });
            }
            objects.push((name.clone(), change.source_kind.expect("source present")));
        }
        steps.sort_by(|left, right| left.kind.cmp(&right.kind));
        let source_digest = digest(&source_db)?;
        let target_digest = digest(&target_db)?;
        ensure_identity(&source_identity, &source.path)?;
        ensure_identity(&target_identity, &target.path)?;
        self.register_schema_review(PendingSync {
            created: Instant::now(),
            source: SyncSource::Database {
                profile: source,
                identity: source_identity,
                digest: source_digest,
            },
            target,
            target_identity,
            target_digest,
            objects,
            steps,
        })
    }

    pub(super) fn record_sqlite_model_baseline(
        &self,
        profile: Profile,
        file: Handle,
        db: &Connection,
    ) -> Result<String> {
        let digest = digest(db)?;
        ensure_identity(&file, &profile.path)?;
        let mut baselines = self
            .schema_sync
            .model_baselines
            .lock()
            .map_err(|_| "모델 비교 기준을 보관할 수 없습니다.")?;
        baselines.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
        if baselines.len() >= 16 {
            return Err("열려 있는 모델 비교를 닫고 다시 시도하세요.".into());
        }
        let token = Uuid::new_v4().to_string();
        baselines.insert(
            token.clone(),
            ModelBaselineReview {
                created: Instant::now(),
                profile,
                identity: file,
                digest,
            },
        );
        Ok(token)
    }

    pub fn preview_sqlite_model_sync(
        &self,
        baseline: &str,
        document: &ModelDefinition,
        changes: &[ModelDdlChange],
    ) -> Result<SchemaSyncPreview> {
        if changes.is_empty()
            || changes.len() > MAX_OBJECTS
            || changes.iter().any(|change| matches!(change, ModelDdlChange::ChangeDefault { .. }))
        {
            return Err(format!(
                "테이블 생성, 일반 열 추가 또는 인덱스 변경을 1~{MAX_OBJECTS}개 선택하세요."
            ));
        }
        let (tables, planned, mut indexes) = sqlite_model_steps(document, changes)?;
        let (target, target_identity, target_digest) = {
            let mut baselines = self
                .schema_sync
                .model_baselines
                .lock()
                .map_err(|_| "모델 비교 기준을 읽을 수 없습니다.")?;
            baselines.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
            let baseline = baselines
                .get(baseline)
                .ok_or("모델 비교 기준이 만료되었습니다. 다시 비교하세요.")?;
            let file = identity(&baseline.profile.path)?;
            if file != baseline.identity || file == identity(&self.path)? {
                return Err(
                    "대상 데이터베이스 파일이 바뀌었거나 작업 공간을 가리킵니다. 다시 비교하세요."
                        .into(),
                );
            }
            (baseline.profile.clone(), file, baseline.digest)
        };
        ensure_active_model_profile(self, &target)?;
        let db = open_schema_db(Path::new(&target.path))?;
        if digest(&db)? != target_digest {
            return Err("대상 구조가 변경되었습니다. 다시 비교하세요.".into());
        }
        ensure_identity(&target_identity, &target.path)?;
        let mut additions = BTreeMap::<String, ModelTableAddition>::new();
        let mut created = BTreeMap::new();
        let mut steps = Vec::with_capacity(changes.len());
        if !tables.is_empty() {
            let names: BTreeSet<_> = tables.iter().map(|table| table.table.to_ascii_lowercase()).collect();
            let staging = Connection::open_in_memory().map_err(db_error)?;
            for table in tables {
                require_available_name(&db, &table.table)?;
                for parent in table.references {
                    if !names.contains(&parent.to_ascii_lowercase()) && !db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name = ?1 COLLATE NOCASE)",
                        [&parent], |row| row.get::<_, bool>(0),
                    ).map_err(db_error)? {
                        return Err(format!("{}의 외래 키가 참조하는 {parent} 테이블을 함께 선택하세요.", table.table));
                    }
                }
                let step = Step { kind: StepKind::Table, object: table.table.clone(), sql: table.sql };
                execute_step(&staging, &step)?;
                steps.push(step);
                for index in table.indexes {
                    require_available_name(&db, &index.name)?;
                    let step = Step { kind: StepKind::Index, object: table.table.clone(), sql: index.sql };
                    execute_step(&staging, &step)?;
                    steps.push(step);
                }
                created.insert(table.table.clone(), ModelTableCreation::read(&staging, &table.table)?);
            }
        }
        for planned in planned {
            if planned.schema != "main" {
                return Err("SQLite 기본 스키마의 일반 테이블을 선택하세요.".into());
            }
            let table = db.query_row(
                "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND strict = 0
                  AND name = ?1 COLLATE NOCASE AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE",
                [&planned.table], |row| row.get::<_, String>(0),
            ).optional().map_err(db_error)?.ok_or_else(|| format!("{}은 대상의 일반 테이블이 아닙니다.", planned.table))?;
            let entry = match additions.entry(table.clone()) {
                std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::btree_map::Entry::Vacant(entry) => {
                    entry.insert(ModelTableAddition {
                        previous: Self::object_columns(&db, &table)?,
                        added: Vec::new(),
                    })
                }
            };
            if entry
                .previous
                .iter()
                .any(|column| column.name.eq_ignore_ascii_case(&planned.column))
                || entry
                    .added
                    .iter()
                    .any(|column| column.eq_ignore_ascii_case(&planned.column))
            {
                return Err(format!(
                    "{table}.{} 열이 이미 있습니다. 다시 비교하세요.",
                    planned.column
                ));
            }
            let sql = planned.sql(ModelEngine::Sqlite);
            entry.added.push(planned.column);
            steps.push(Step {
                kind: StepKind::AddColumn,
                object: table,
                sql,
            });
        }
        for index in &mut indexes {
            index.table = db.query_row(
                "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
                  AND name = ?1 COLLATE NOCASE AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE",
                [&index.table], |row| row.get::<_, String>(0),
            ).optional().map_err(db_error)?.ok_or_else(|| format!("{}은 대상의 일반 테이블이 아닙니다.", index.table))?;
            if let Some(sql) = index.drop_sql() {
                if read_model_index(&db, &index.table, &index.name)?.is_none() {
                    return Err(format!("{}에서 변경할 수 있는 {} 인덱스를 찾을 수 없습니다. 다시 비교하세요.", index.table, index.name));
                }
                steps.push(Step { kind: StepKind::DropIndex, object: index.table.clone(), sql });
            } else {
                require_available_name(&db, &index.name)?;
            }
            if let Some(create) = &index.create {
                let columns = Self::object_columns(&db, &index.table)?;
                for (name, _) in &create.columns {
                    if !columns.iter().any(|column| column.name.eq_ignore_ascii_case(name))
                        && !additions.get(&index.table).is_some_and(|addition| addition.added.iter().any(|column| column.eq_ignore_ascii_case(name))) {
                        return Err(format!("{} 인덱스에 필요한 {} 열을 함께 선택하세요.", index.name, name));
                    }
                }
                steps.push(Step { kind: StepKind::Index, object: index.table.clone(), sql: create.sql.clone() });
            }
        }
        let objects = created.keys().chain(additions.keys()).chain(indexes.iter().map(|index| &index.table))
            .collect::<BTreeSet<_>>().into_iter()
            .map(|name| (name.clone(), "table".into()))
            .collect();
        self.register_schema_review(PendingSync {
            created: Instant::now(),
            source: SyncSource::Model { additions, created, indexes },
            target,
            target_identity,
            target_digest,
            objects,
            steps,
        })
    }

    fn register_schema_review(&self, review: PendingSync) -> Result<SchemaSyncPreview> {
        let token = Uuid::new_v4().to_string();
        let sql = format!(
            "BEGIN IMMEDIATE;\n\n{}COMMIT;\n",
            review
                .steps
                .iter()
                .map(|step| format!("{}\n\n", step.sql))
                .collect::<String>()
        );
        if sql.len() > 4 * 1024 * 1024 {
            return Err("스키마 변경 미리보기가 4 MiB를 초과했습니다.".into());
        }
        let preview = SchemaSyncPreview {
            token: token.clone(),
            objects: review
                .objects
                .iter()
                .map(|(name, _)| name.clone())
                .collect(),
            sql,
            requires_production_confirmation: review.target.environment == "PROD",
        };
        let mut reviews = self
            .schema_sync
            .reviews
            .lock()
            .map_err(|_| "스키마 적용 작업을 열 수 없습니다.")?;
        reviews.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
        if reviews.len() >= 16 {
            return Err("열려 있는 스키마 미리보기를 닫고 다시 시도하세요.".into());
        }
        reviews.insert(token, review);
        Ok(preview)
    }

    pub fn cancel_schema_sync(&self, token: &str) -> Result<()> {
        self.schema_sync
            .reviews
            .lock()
            .map_err(|_| "스키마 적용 작업을 열 수 없습니다.")?
            .remove(token);
        self.schema_sync
            .model_baselines
            .lock()
            .map_err(|_| "모델 비교 기준을 읽을 수 없습니다.")?
            .remove(token);
        Ok(())
    }

    pub fn apply_schema_sync(
        &self,
        token: &str,
        destination: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<SchemaSyncReport> {
        if !confirmed {
            return Err("검토한 스키마 변경을 확인하세요.".into());
        }
        let review = {
            let mut reviews = self
                .schema_sync
                .reviews
                .lock()
                .map_err(|_| "스키마 적용 작업을 열 수 없습니다.")?;
            reviews.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
            let review = reviews
                .get(token)
                .ok_or("스키마 미리보기가 만료되었습니다. 다시 검토하세요.")?;
            if review.target.environment == "PROD" && production != "PROD" {
                return Err("운영 환경 변경을 확인하려면 PROD를 입력하세요.".into());
            }
            reviews.remove(token).expect("checked review")
        };
        let audit = |outcome, affected_count| AuditRecord {
            correlation_id: token,
            operation: match &review.source {
                SyncSource::Database { .. } => "sqlite.schema.sync",
                SyncSource::Model { .. } => "sqlite.model.sync",
                SyncSource::View(_) => "sqlite.view.save",
            },
            project_id: Some(&review.target.project_id),
            profile_id: Some(&review.target.id),
            environment: Some(&review.target.environment),
            object_name: matches!(review.source, SyncSource::View(_)).then(|| review.objects[0].0.as_str()),
            outcome,
            affected_count,
        };
        insert_audit(&self.connect()?, audit("started", None))?;
        let mut result = apply_review(self, &review, destination);
        let (status, count) = match &result {
            Ok(report) => ("succeeded", Some(report.objects as i64)),
            Err(_) => ("failed", None),
        };
        if self
            .connect()
            .and_then(|db| insert_audit(&db, audit(status, count)))
            .is_err()
        {
            let warning = "완료 작업 기록을 저장하지 못했습니다.";
            match &mut result {
                Ok(report) => report.audit_warning = Some(warning.into()),
                Err(error) => error.push_str(&format!(" {warning}")),
            }
        }
        result
    }
}

fn ensure_active_model_profile(store: &Store, target: &Profile) -> Result<()> {
    if crate::workspace_resume::active_project_name(&store.connect()?, &target.project_id)?
        .is_none()
        || store.profile(&target.id)? != *target
    {
        return Err("대상 연결 설정이 변경되었습니다. 다시 비교하세요.".into());
    }
    Ok(())
}

fn apply_review(
    store: &Store,
    review: &PendingSync,
    destination: &str,
) -> Result<SchemaSyncReport> {
    let source_db = match &review.source {
        SyncSource::Database {
            profile,
            identity,
            digest: expected,
        } => {
            if store.profile(&profile.id)? != *profile
                || store.profile(&review.target.id)? != review.target
            {
                return Err("연결 설정이 변경되었습니다. 다시 검토하세요.".into());
            }
            ensure_identity(identity, &profile.path)?;
            let db = open_schema_db(Path::new(&profile.path))?;
            if digest(&db)? != *expected {
                return Err("기준 구조가 변경되었습니다. 다시 검토하세요.".into());
            }
            Some(db)
        }
        SyncSource::Model { .. } | SyncSource::View(_) => {
            ensure_active_model_profile(store, &review.target)?;
            None
        }
    };
    ensure_identity(&review.target_identity, &review.target.path)?;
    let mut target = Connection::open_with_flags(
        &review.target.path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    target
        .busy_timeout(Duration::from_secs(5))
        .map_err(db_error)?;
    target
        .pragma_update(None, "foreign_keys", true)
        .map_err(db_error)?;
    target
        .pragma_update(None, "trusted_schema", false)
        .map_err(db_error)?;
    let tx = target
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    ensure_identity(&review.target_identity, &review.target.path)?;
    if digest(&tx)? != review.target_digest {
        return Err("대상 구조가 변경되었습니다. 다시 검토하세요.".into());
    }
    let backup_source = open_user_db(Path::new(&review.target.path))?;
    ensure_identity(&review.target_identity, &review.target.path)?;
    let path = Path::new(destination.trim());
    if !path.is_absolute()
        || path
            .file_name()
            .and_then(|value| value.to_str())
            .is_none_or(|name| !super::local_file::valid_filename(name))
    {
        return Err("새 백업 파일의 절대 경로를 입력하세요.".into());
    }
    let backup = snapshot_sqlite(&backup_source, path, None)?;
    drop(backup_source);

    let result = (|| {
        let started = Instant::now();
        tx.progress_handler(
            10_000,
            Some(move || started.elapsed() > Duration::from_secs(30)),
        );
        for step in &review.steps {
            execute_step(&tx, step)?;
        }
        if let SyncSource::View(view) = &review.source {
            view.verify(&tx)?;
            ensure_identity(&review.target_identity, &review.target.path)?;
            tx.commit().map_err(db_error)?;
            return Ok(SchemaSyncReport { objects: 1, backup_path: backup.path.clone(), audit_warning: None });
        }
        if let Some(source_db) = &source_db {
            for (name, _) in &review.objects {
                if schema_compare::object_difference(source_db, name, &tx, Some(name))?.is_some() {
                    return Err(format!("{name} 적용 결과가 기준 구조와 일치하지 않습니다."));
                }
            }
        }
        if let SyncSource::Model { additions, created, indexes } = &review.source {
            for (table, expected) in created {
                if ModelTableCreation::read(&tx, table)? != *expected {
                    return Err(format!("{table}의 테이블 또는 인덱스가 검토한 정의와 일치하지 않습니다."));
                }
            }
            for (table, expected) in additions {
                let actual = Store::object_columns(&tx, table)?;
                if actual.len() != expected.previous.len() + expected.added.len()
                    || actual[..expected.previous.len()] != expected.previous
                    || actual[expected.previous.len()..]
                        .iter()
                        .zip(&expected.added)
                        .any(|(actual, expected)| {
                            actual.name != *expected
                                || actual.not_null
                                || actual.primary_key_position != 0
                                || actual.default_value.is_some()
                                || actual.hidden != 0
                        })
                {
                    return Err(format!(
                        "{table}의 열 구성이 검토한 변경과 일치하지 않습니다."
                    ));
                }
            }
            for index in indexes {
                index.verify(&tx)?;
            }
        }
        for (name, kind) in &review.objects {
            if kind == "table" {
                tx.prepare(&format!(
                    "EXPLAIN INSERT INTO main.{} DEFAULT VALUES",
                    quote_identifier(name)
                ))
                .map_err(db_error)?;
            }
        }
        for name in Store::schema_object_names(&tx, true, None, 1025)? {
            if Store::read_object(&tx, &name)?.kind == "view" {
                Store::object_columns(&tx, &name)?;
            }
        }
        let mut check = tx
            .prepare("PRAGMA main.foreign_key_check")
            .map_err(db_error)?;
        if check
            .query([])
            .map_err(db_error)?
            .next()
            .map_err(db_error)?
            .is_some()
        {
            return Err("외래 키 검증에 실패했습니다.".into());
        }
        drop(check);
        ensure_identity(&review.target_identity, &review.target.path)?;
        tx.commit().map_err(db_error)?;
        Ok(SchemaSyncReport {
            objects: review.objects.len(),
            backup_path: backup.path.clone(),
            audit_warning: None,
        })
    })();
    result.map_err(|error: String| {
        format!(
            "{error} 대상 변경을 되돌렸습니다. 사전 백업: {}",
            backup.path
        )
    })
}

fn execute_step(db: &Connection, step: &Step) -> Result<()> {
    let name = step.object.clone();
    let allowed_kind = match step.kind {
        StepKind::Table => "table",
        StepKind::AddColumn => "add_column",
        StepKind::View => "view",
        StepKind::DropView => "drop_view",
        StepKind::Index => "index",
        StepKind::DropIndex => "drop_index",
        StepKind::Trigger => "trigger",
    };
    db.authorizer(Some(move |context: AuthContext<'_>| {
        let main = context.database_name == Some("main");
        let allowed = match context.action {
            AuthAction::AlterTable {
                database_name,
                table_name,
            } => {
                allowed_kind == "add_column"
                    && database_name == "main"
                    && table_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::CreateTable { table_name } => {
                main && allowed_kind == "table"
                    && (table_name.eq_ignore_ascii_case(&name) || table_name == "sqlite_sequence")
            }
            AuthAction::CreateView { view_name } => {
                main && allowed_kind == "view" && view_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::DropView { view_name } => {
                main && allowed_kind == "drop_view" && view_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::CreateIndex { table_name, .. } => {
                main && matches!(allowed_kind, "index" | "table")
                    && table_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::DropIndex { table_name, .. } => {
                main && allowed_kind == "drop_index" && table_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::CreateTrigger { table_name, .. } => {
                main && allowed_kind == "trigger" && table_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::DropTrigger { table_name, .. } => {
                main && allowed_kind == "drop_view" && table_name.eq_ignore_ascii_case(&name)
            }
            AuthAction::Insert { table_name }
            | AuthAction::Update { table_name, .. }
            | AuthAction::Delete { table_name } => {
                main && matches!(table_name, "sqlite_master" | "sqlite_schema")
                    || matches!(context.action, AuthAction::Delete { .. })
                        && main
                        && allowed_kind == "drop_view"
                        && table_name.eq_ignore_ascii_case(&name)
                    || matches!(context.action, AuthAction::Delete { .. }) && main && allowed_kind == "drop_index"
                        && matches!(table_name, "sqlite_stat1" | "sqlite_stat4")
            }
            AuthAction::Read { .. } | AuthAction::Reindex { .. } => main,
            AuthAction::Select => matches!(allowed_kind, "view" | "trigger" | "add_column"),
            AuthAction::Function { function_name } => {
                allowed_kind == "index" && !function_name.eq_ignore_ascii_case("load_extension")
                    || allowed_kind == "add_column"
                        && matches!(
                            function_name,
                            "printf"
                                | "substr"
                                | "length"
                                | "sqlite_rename_test"
                                | "sqlite_rename_quotefix"
                        )
            }
            _ => false,
        };
        if allowed {
            Authorization::Allow
        } else {
            Authorization::Deny
        }
    }));
    let result = db
        .execute(&step.sql, [])
        .map_err(|error| format!("{} 적용 실패. {}", step.object, db_error(error)));
    db.authorizer(None::<fn(AuthContext<'_>) -> Authorization>);
    result.map(|_| ())
}

pub(super) fn digest(db: &Connection) -> Result<[u8; 32]> {
    digest_in(db, "main")
}

pub(super) fn digest_in(db: &Connection, schema: &str) -> Result<[u8; 32]> {
    let version: i64 = db
        .pragma_query_value(
            Some(rusqlite::DatabaseName::Attached(schema)),
            "schema_version",
            |row| row.get(0),
        )
        .map_err(db_error)?;
    let mut hash = Sha256::new();
    hash.update(version.to_le_bytes());
    let mut statement = db.prepare(&format!("SELECT type, name, tbl_name, coalesce(sql,'') FROM {}.sqlite_schema ORDER BY type, name", quote_identifier(schema))).map_err(db_error)?;
    let mut rows = statement.query([]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        for index in 0..4 {
            let field: String = row.get(index).map_err(db_error)?;
            hash.update((field.len() as u64).to_le_bytes());
            hash.update(field.as_bytes());
        }
    }
    Ok(hash.finalize().into())
}

pub(super) fn identity(path: impl AsRef<Path>) -> Result<Handle> {
    Handle::from_path(path)
        .map_err(|error| format!("데이터베이스 파일을 확인할 수 없습니다: {error}"))
}

pub(super) fn ensure_identity(expected: &Handle, path: &str) -> Result<()> {
    if &identity(path)? != expected {
        return Err("데이터베이스 파일이 교체되었습니다. 다시 검토하세요.".into());
    }
    Ok(())
}

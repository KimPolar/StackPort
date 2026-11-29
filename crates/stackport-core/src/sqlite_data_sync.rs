mod snapshot;

use super::{
    db_error, display_value,
    edit::open_edit_db,
    insert_audit, open_schema_db, open_user_db, quote_identifier,
    schema_sync::{ensure_identity, identity},
    snapshot_sqlite, AuditRecord, Cell, ColumnInfo, Profile, Result, Store, TableQueryClauses,
};
use rusqlite::{params_from_iter, types::ValueRef, Connection, TransactionBehavior};
use same_file::Handle;
use serde::{Deserialize, Serialize};
use snapshot::{table_columns, table_names, Snapshot};
use std::{
    collections::HashMap,
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;

const REVIEW_LIFETIME: Duration = Duration::from_secs(600);
const SAMPLES_PER_KIND: usize = 12;

#[derive(Default)]
pub(super) struct Reviews {
    pending: Mutex<HashMap<String, Review>>,
}

#[derive(Deserialize)]
pub struct SqliteDataComparisonInput {
    source: Side,
    target: Side,
    keys: Vec<String>,
    columns: Vec<String>,
}

#[derive(Deserialize)]
struct Side {
    profile_id: String,
    table: String,
    #[serde(default)]
    filter: TableQueryClauses,
}

#[derive(Serialize)]
pub struct SqliteDataTable {
    pub name: String,
    pub columns: Vec<ColumnInfo>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Change {
    Insert,
    Update,
    Delete,
    OutsideScope,
}

#[derive(Debug, Default, Serialize)]
struct Counts {
    insert: usize,
    update: usize,
    delete: usize,
    outside_scope: usize,
    unchanged: usize,
}

impl Counts {
    fn for_change(&mut self, change: Change) -> &mut usize {
        match change {
            Change::Insert => &mut self.insert,
            Change::Update => &mut self.update,
            Change::Delete => &mut self.delete,
            Change::OutsideScope => &mut self.outside_scope,
        }
    }

    fn writes(&self) -> usize {
        self.insert + self.update + self.delete
    }
}

#[derive(Serialize)]
struct Sample {
    change: Change,
    source: Option<Vec<Cell>>,
    target: Option<Vec<Cell>>,
    source_in_scope: bool,
    target_in_scope: bool,
    changed_columns: Vec<usize>,
}

#[derive(Serialize)]
struct Statements {
    insert: String,
    update: Option<String>,
    delete: String,
}

impl Statements {
    fn new(table: &str, columns: &[String], key_count: usize) -> Self {
        let table = format!("main.{}", quote_identifier(table));
        let names: Vec<_> = columns.iter().map(|name| quote_identifier(name)).collect();
        let (keys, fields) = names.split_at(key_count);
        let where_keys = keys.iter().map(|name| {
            format!("({name} COLLATE BINARY IS ? AND +{name} COLLATE BINARY IS ? AND typeof({name}) = typeof(?))")
        }).collect::<Vec<_>>().join(" AND ");
        let update = (!fields.is_empty()).then(|| {
            let assignments = fields
                .iter()
                .map(|name| format!("{name} = ?"))
                .collect::<Vec<_>>()
                .join(", ");
            format!("UPDATE OR ABORT {table} SET {assignments} WHERE {where_keys}")
        });
        let placeholders = vec!["?"; names.len()].join(", ");
        Self {
            insert: format!(
                "INSERT OR ABORT INTO {table} ({}) VALUES ({placeholders})",
                names.join(", ")
            ),
            update,
            delete: format!("DELETE FROM {table} WHERE {where_keys}"),
        }
    }
}

#[derive(Serialize)]
pub struct SqliteDataComparison {
    token: Option<String>,
    columns: Vec<String>,
    key_count: usize,
    source_rows: usize,
    target_rows: usize,
    counts: Counts,
    samples: Vec<Sample>,
    sql: Statements,
    apply_unavailable: Option<String>,
    requires_production_confirmation: bool,
}

#[derive(Deserialize)]
pub struct SqliteDataSyncSelection {
    insert: bool,
    update: bool,
    delete: bool,
}

impl SqliteDataSyncSelection {
    fn includes(&self, change: Change) -> bool {
        match change {
            Change::Insert => self.insert,
            Change::Update => self.update,
            Change::Delete => self.delete,
            Change::OutsideScope => false,
        }
    }
}

#[derive(Serialize)]
pub struct SqliteDataSyncReport {
    applied: Counts,
    verified_rows: usize,
    sha256: String,
    backup_path: String,
    audit_warning: Option<String>,
}

struct Review {
    created: Instant,
    input: SqliteDataComparisonInput,
    source: Profile,
    target: Profile,
    source_identity: Handle,
    target_identity: Handle,
    source_digest: [u8; 32],
    target_digest: [u8; 32],
}

impl Store {
    fn active_data_profile(&self, id: &str) -> Result<Profile> {
        let profile = self.profile(id)?;
        let archived: bool = self
            .connect()?
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM project_archives WHERE project_id = ?1)",
                [&profile.project_id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if archived {
            return Err("보관한 프로젝트의 연결은 데이터 동기화에 사용할 수 없습니다.".into());
        }
        if identity(&profile.path)? == identity(&self.path)? {
            return Err("작업 공간 파일은 데이터 동기화에 사용할 수 없습니다.".into());
        }
        Ok(profile)
    }

    pub fn sqlite_data_tables(&self, profile_id: &str) -> Result<Vec<String>> {
        let profile = self.active_data_profile(profile_id)?;
        let db = open_schema_db(Path::new(&profile.path))?;
        table_names(&db)
    }

    pub fn sqlite_data_table(&self, profile_id: &str, table: &str) -> Result<SqliteDataTable> {
        let profile = self.active_data_profile(profile_id)?;
        let db = open_schema_db(Path::new(&profile.path))?;
        Ok(SqliteDataTable {
            name: table.into(),
            columns: table_columns(&db, table)?,
        })
    }

    pub fn compare_sqlite_data(
        &self,
        input: SqliteDataComparisonInput,
    ) -> Result<SqliteDataComparison> {
        let source = self.active_data_profile(&input.source.profile_id)?;
        let target = self.active_data_profile(&input.target.profile_id)?;
        let source_identity = identity(&source.path)?;
        let target_identity = identity(&target.path)?;
        if source_identity == target_identity {
            return Err("서로 다른 SQLite 파일을 선택하세요.".into());
        }
        let source_db = open_schema_db(Path::new(&source.path))?;
        let target_db = open_schema_db(Path::new(&target.path))?;
        ensure_identity(&source_identity, &source.path)?;
        ensure_identity(&target_identity, &target.path)?;
        let (source_data, target_data) = snapshots(&source_db, &target_db, &input)?;
        let mut counts = Counts::default();
        let mut samples = Vec::new();
        for row in source_data.differences(&target_data) {
            let Some(change) = row.change() else {
                counts.unchanged += 1;
                continue;
            };
            let count = counts.for_change(change);
            *count += 1;
            if *count <= SAMPLES_PER_KIND {
                let to_cells = |row: &snapshot::DataRow| {
                    row.values
                        .iter()
                        .map(|value| display_value(ValueRef::from(value)))
                        .collect()
                };
                let changed_columns = match (row.source, row.target) {
                    (Some(source), Some(target)) => source
                        .values
                        .iter()
                        .zip(&target.values)
                        .enumerate()
                        .filter_map(|(index, (a, b))| (a != b).then_some(index))
                        .collect(),
                    _ => Vec::new(),
                };
                samples.push(Sample {
                    change,
                    source: row.source.map(to_cells),
                    target: row.target.map(to_cells),
                    changed_columns,
                    source_in_scope: row.source.is_some_and(snapshot::DataRow::in_scope),
                    target_in_scope: row.target.is_some_and(snapshot::DataRow::in_scope),
                });
            }
        }
        let apply_unavailable = if has_target_triggers(&target_db, &input.target.table)? {
            Some("대상에 트리거가 있어 변경의 영향 범위를 확인할 수 없습니다.".into())
        } else {
            None
        };
        let key_count = input.keys.len();
        let columns = source_data.columns.clone();
        let sql = Statements::new(&input.target.table, &columns, key_count);
        let requires_production_confirmation = target.environment == "PROD";
        let token = if counts.writes() > 0 && apply_unavailable.is_none() {
            let mut pending = self
                .sqlite_data_sync
                .pending
                .lock()
                .map_err(|_| "데이터 비교 상태를 열 수 없습니다.")?;
            pending.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
            if pending.len() >= 16 {
                return Err("열린 데이터 비교를 닫고 다시 시도하세요.".into());
            }
            let token = Uuid::new_v4().to_string();
            pending.insert(
                token.clone(),
                Review {
                    created: Instant::now(),
                    input,
                    source,
                    target,
                    source_identity,
                    target_identity,
                    source_digest: source_data.digest(),
                    target_digest: target_data.digest(),
                },
            );
            Some(token)
        } else {
            None
        };
        Ok(SqliteDataComparison {
            token,
            columns,
            key_count,
            source_rows: source_data.scoped_count(),
            target_rows: target_data.scoped_count(),
            counts,
            samples,
            sql,
            apply_unavailable,
            requires_production_confirmation,
        })
    }

    pub fn discard_sqlite_data_comparison(&self, token: &str) -> Result<()> {
        self.sqlite_data_sync
            .pending
            .lock()
            .map_err(|_| "데이터 비교 상태를 열 수 없습니다.")?
            .remove(token);
        Ok(())
    }

    pub fn apply_sqlite_data_sync(
        &self,
        token: &str,
        selection: SqliteDataSyncSelection,
        backup: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<SqliteDataSyncReport> {
        if !confirmed
            || ![selection.insert, selection.update, selection.delete]
                .into_iter()
                .any(|value| value)
        {
            return Err("적용할 변경과 대상 연결을 확인하세요.".into());
        }
        let path = Path::new(backup.trim());
        if !path.is_absolute()
            || !path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(super::local_file::valid_filename)
        {
            return Err("새 백업 파일의 절대 경로를 입력하세요.".into());
        }
        let review = {
            let mut pending = self
                .sqlite_data_sync
                .pending
                .lock()
                .map_err(|_| "데이터 비교 상태를 열 수 없습니다.")?;
            pending.retain(|_, review| review.created.elapsed() < REVIEW_LIFETIME);
            let review = pending
                .get(token)
                .ok_or("데이터 비교가 만료되었습니다. 다시 비교하세요.")?;
            if review.target.environment == "PROD" && production != "PROD" {
                return Err("운영 환경 변경을 확인하려면 PROD를 입력하세요.".into());
            }
            pending.remove(token).expect("review still locked")
        };
        let audit = |outcome, affected_count| AuditRecord {
            correlation_id: token,
            operation: "sqlite.data.sync",
            project_id: Some(&review.target.project_id),
            profile_id: Some(&review.target.id),
            environment: Some(&review.target.environment),
            object_name: Some(&review.input.target.table),
            outcome,
            affected_count,
        };
        insert_audit(&self.connect()?, audit("started", None))?;
        let mut result = apply(self, &review, &selection, path);
        let (status, count) = match &result {
            Ok(report) => ("succeeded", Some(report.applied.writes() as i64)),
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

fn has_target_triggers(db: &Connection, table: &str) -> Result<bool> {
    db.query_row(
        "SELECT EXISTS (SELECT 1 FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE)",
        [table], |row| row.get(0),
    ).map_err(db_error)
}

fn snapshots(
    source: &Connection,
    target: &Connection,
    input: &SqliteDataComparisonInput,
) -> Result<(Snapshot, Snapshot)> {
    Snapshot::check_columns(&input.keys, &input.columns)?;
    Ok((
        Snapshot::read(source, &input.source, &input.keys, &input.columns)?,
        Snapshot::read(target, &input.target, &input.keys, &input.columns)?,
    ))
}

fn apply(
    store: &Store,
    review: &Review,
    selection: &SqliteDataSyncSelection,
    path: &Path,
) -> Result<SqliteDataSyncReport> {
    review.check_profiles(store)?;
    let source_db = open_schema_db(Path::new(&review.source.path))?;
    let mut target_db = open_edit_db(&review.target.path)?;
    let journal: String = target_db
        .pragma_query_value(None, "journal_mode", |row| row.get(0))
        .map_err(db_error)?;
    if journal == "off" {
        return Err("대상 SQLite의 롤백 저널을 켠 뒤 다시 비교하세요.".into());
    }
    let tx = target_db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    ensure_identity(&review.source_identity, &review.source.path)?;
    ensure_identity(&review.target_identity, &review.target.path)?;
    let started = Instant::now();
    tx.progress_handler(
        10_000,
        Some(move || started.elapsed() > Duration::from_secs(30)),
    );
    let input = &review.input;
    let (source, mut target) = snapshots(&source_db, &tx, input)?;
    if source.digest() != review.source_digest || target.digest() != review.target_digest {
        return Err(
            "비교 후 기준 또는 대상의 데이터나 스키마가 변경되었습니다. 다시 비교하세요.".into(),
        );
    }
    if has_target_triggers(&tx, &input.target.table)? {
        return Err("트리거가 있는 대상은 적용할 수 없습니다.".into());
    }
    let changes: Vec<_> = source
        .differences(&target)
        .filter_map(|row| {
            let change = row.change().filter(|change| selection.includes(*change))?;
            Some((row.key.clone(), change))
        })
        .collect();
    if changes.is_empty() {
        return Err("선택한 유형에 적용할 행이 없습니다.".into());
    }
    let backup_source = open_user_db(Path::new(&review.target.path))?;
    ensure_identity(&review.target_identity, &review.target.path)?;
    let backup = snapshot_sqlite(&backup_source, path, None)?;
    drop(backup_source);
    let started = Instant::now();
    tx.progress_handler(
        10_000,
        Some(move || started.elapsed() > Duration::from_secs(30)),
    );

    let result = (|| {
        let sql = Statements::new(&input.target.table, &target.columns, input.keys.len());
        let mut applied = Counts::default();
        // Deletions run first so a selected removal can release a unique key for an insertion.
        for kind in [Change::Delete, Change::Update, Change::Insert] {
            execute_changes(
                &tx,
                &sql,
                kind,
                &changes,
                &source,
                &mut target,
                input.keys.len(),
                &mut applied,
            )?;
        }
        let actual = Snapshot::read(&tx, &input.target, &input.keys, &input.columns)?;
        let hash = actual.digest();
        if hash != target.digest() {
            let mismatch = actual.mismatched_rows(&target);
            return Err(format!(
                "대상에 저장된 값이나 필터 범위가 예상과 다릅니다. 불일치 {mismatch}행."
            ));
        }
        review.check_profiles(store)?;
        tx.commit().map_err(db_error)?;
        Ok(SqliteDataSyncReport {
            applied,
            verified_rows: actual.scoped_count(),
            sha256: hash.iter().map(|byte| format!("{byte:02x}")).collect(),
            backup_path: backup.path.clone(),
            audit_warning: None,
        })
    })();
    result.map_err(|error: String| {
        format!(
            "{error} 동기화를 완료하지 못했습니다. 사전 백업 {path}",
            path = backup.path
        )
    })
}

impl Review {
    fn check_profiles(&self, store: &Store) -> Result<()> {
        if store.active_data_profile(&self.source.id)? != self.source
            || store.active_data_profile(&self.target.id)? != self.target
        {
            return Err("연결 설정이 변경되었습니다. 다시 비교하세요.".into());
        }
        ensure_identity(&self.source_identity, &self.source.path)?;
        ensure_identity(&self.target_identity, &self.target.path)
    }
}

fn execute_changes(
    db: &Connection,
    sql: &Statements,
    kind: Change,
    changes: &[(Vec<u8>, Change)],
    source: &Snapshot,
    target: &mut Snapshot,
    key_count: usize,
    applied: &mut Counts,
) -> Result<()> {
    let mut selected = changes
        .iter()
        .filter(|(_, change)| *change == kind)
        .peekable();
    if selected.peek().is_none() {
        return Ok(());
    }
    let statement = match kind {
        Change::Delete => &sql.delete,
        Change::Update => sql.update.as_ref().ok_or("수정할 열이 없습니다.")?,
        Change::Insert => &sql.insert,
        Change::OutsideScope => unreachable!("scoped differences only"),
    };
    let mut statement = db.prepare(statement).map_err(db_error)?;
    for (key, _) in selected {
        let before = db.total_changes();
        let source_row = source.rows.get(key);
        let target_row = target.rows.get(key);
        let bound = match kind {
            Change::Insert => source_row
                .expect("source-only row")
                .values
                .iter()
                .collect::<Vec<_>>(),
            Change::Update | Change::Delete => {
                let keys = &target_row.expect("target row").values[..key_count];
                let fields = source_row
                    .filter(|_| kind == Change::Update)
                    .into_iter()
                    .flat_map(|row| &row.values[key_count..]);
                fields
                    .chain(keys.iter().flat_map(|value| [value, value, value]))
                    .collect()
            }
            Change::OutsideScope => unreachable!(),
        };
        if statement
            .execute(params_from_iter(bound))
            .map_err(db_error)?
            != 1
            || db.total_changes() != before + 1
        {
            return Err(
                "선택한 행 이외에 연쇄 변경이 발생했거나 적용 행 수가 예상과 다릅니다.".into(),
            );
        }
        if kind == Change::Delete {
            target.rows.remove(key);
        } else {
            target
                .rows
                .insert(key.clone(), source_row.expect("source row").clone());
        }
        *applied.for_change(kind) += 1;
    }
    Ok(())
}

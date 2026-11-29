mod plan;
mod snapshot;
mod transaction;

pub use plan::{
    SqliteDataDifferencePage, SqliteDataDifferencePageInput, SqliteDataSyncPlanInput,
    SqliteDataSyncPreview, SqliteSyncSides,
};

use super::{
    db_error, display_value, open_schema_db, quote_identifier,
    schema_sync::{ensure_identity, identity},
    Cell, ColumnInfo, Profile, Result, Store, TableQueryClauses,
};
use plan::{Approval, SyncSide, PAGE_SIZE};
use rusqlite::{types::ValueRef, Connection};
use same_file::Handle;
use serde::{Deserialize, Serialize};
use snapshot::{table_columns, table_names, RowPair, Snapshot};
use std::{
    collections::HashMap,
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use uuid::Uuid;

const REVIEW_LIFETIME: Duration = Duration::from_secs(600);
const REVIEW_EXPIRED: &str = "데이터 비교가 만료되었습니다. 다시 비교하세요.";

#[derive(Default)]
pub(super) struct Reviews {
    pending: Mutex<HashMap<String, Entry>>,
}

struct Entry {
    review: Arc<Review>,
    approval: Option<Approval>,
}

impl Reviews {
    fn lock(&self) -> Result<MutexGuard<'_, HashMap<String, Entry>>> {
        let mut pending = self
            .pending
            .lock()
            .map_err(|_| "데이터 비교 상태를 열 수 없습니다.")?;
        pending.retain(|_, entry| entry.review.created.elapsed() < REVIEW_LIFETIME);
        Ok(pending)
    }

    fn context(&self, token: &str) -> Result<Arc<Review>> {
        self.lock()?
            .get(token)
            .map(|entry| Arc::clone(&entry.review))
            .ok_or_else(|| REVIEW_EXPIRED.into())
    }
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

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Change {
    Insert,
    Update,
    Delete,
    OutsideScope,
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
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
    row_id: usize,
    change: Change,
    source: Option<Vec<Cell>>,
    target: Option<Vec<Cell>>,
    source_in_scope: bool,
    target_in_scope: bool,
    changed_columns: Vec<usize>,
}

impl Sample {
    fn from_pair(row_id: usize, change: Change, row: RowPair<'_>) -> Self {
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
        Self {
            row_id,
            change,
            source: row.source.map(to_cells),
            target: row.target.map(to_cells),
            changed_columns,
            source_in_scope: row.source.is_some_and(snapshot::DataRow::in_scope),
            target_in_scope: row.target.is_some_and(snapshot::DataRow::in_scope),
        }
    }
}

#[derive(Serialize)]
struct Statements {
    insert: String,
    update: Option<String>,
    delete: String,
}

impl Statements {
    fn new_in(schema: &str, table: &str, columns: &[String], key_count: usize) -> Self {
        let table = format!("{schema}.{}", quote_identifier(table));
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
    review_token: Option<String>,
    columns: Vec<String>,
    key_count: usize,
    source_rows: usize,
    target_rows: usize,
    difference_page_size: usize,
    counts: Counts,
    samples: Vec<Sample>,
    sql: Statements,
    apply_unavailable: Option<String>,
    source_apply_unavailable: Option<String>,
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
    pub(crate) fn active_data_profile(&self, id: &str) -> Result<Profile> {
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
            return Err("보관한 프로젝트의 연결은 사용할 수 없습니다.".into());
        }
        if identity(&profile.path)? == identity(&self.path)? {
            return Err("작업 공간 파일은 사용자 데이터 원본으로 열 수 없습니다.".into());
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
        let mut row_id = 0;
        for row in source_data.differences(&target_data) {
            let Some(change) = row.change() else {
                counts.unchanged += 1;
                continue;
            };
            let count = counts.for_change(change);
            *count += 1;
            row_id += 1;
            if *count <= PAGE_SIZE {
                samples.push(Sample::from_pair(row_id, change, row));
            }
        }
        let apply_unavailable = if has_triggers(&target_db, "main", &input.target.table)? {
            Some("대상에 트리거가 있어 변경의 영향 범위를 확인할 수 없습니다.".into())
        } else {
            None
        };
        let source_apply_unavailable = has_triggers(&source_db, "main", &input.source.table)?
            .then(|| "기준에 트리거가 있어 변경을 적용할 수 없습니다.".into());
        let key_count = input.keys.len();
        let columns = source_data.columns.clone();
        let sql = Statements::new_in("main", &input.target.table, &columns, key_count);
        let requires_production_confirmation = target.environment == "PROD";
        let review_token = if row_id > 0 {
            let mut pending = self.sqlite_data_sync.lock()?;
            if pending.len() >= 16 {
                return Err("열린 데이터 비교를 닫고 다시 시도하세요.".into());
            }
            let token = Uuid::new_v4().to_string();
            pending.insert(
                token.clone(),
                Entry {
                    approval: None,
                    review: Arc::new(Review {
                        created: Instant::now(),
                        input,
                        source,
                        target,
                        source_identity,
                        target_identity,
                        source_digest: source_data.digest(),
                        target_digest: target_data.digest(),
                    }),
                },
            );
            Some(token)
        } else {
            None
        };
        let token = if counts.writes() > 0 && apply_unavailable.is_none() {
            review_token.clone()
        } else {
            None
        };
        Ok(SqliteDataComparison {
            token,
            review_token,
            columns,
            key_count,
            source_rows: source_data.scoped_count(),
            target_rows: target_data.scoped_count(),
            difference_page_size: PAGE_SIZE,
            counts,
            samples,
            sql,
            apply_unavailable,
            source_apply_unavailable,
            requires_production_confirmation,
        })
    }

    pub fn discard_sqlite_data_comparison(&self, token: &str) -> Result<()> {
        self.sqlite_data_sync.lock()?.remove(token);
        Ok(())
    }
}

fn has_triggers(db: &Connection, schema: &str, table: &str) -> Result<bool> {
    db.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM {}.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE)", quote_identifier(schema)),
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

impl Review {
    fn profile(&self, side: SyncSide) -> &Profile {
        match side {
            SyncSide::Source => &self.source,
            SyncSide::Target => &self.target,
        }
    }

    fn side(&self, side: SyncSide) -> &Side {
        match side {
            SyncSide::Source => &self.input.source,
            SyncSide::Target => &self.input.target,
        }
    }

    fn check_digests(&self, source: &Snapshot, target: &Snapshot) -> Result<()> {
        if source.digest() != self.source_digest || target.digest() != self.target_digest {
            return Err(
                "비교 후 기준 또는 대상의 데이터나 스키마가 변경되었습니다. 다시 비교하세요."
                    .into(),
            );
        }
        Ok(())
    }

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

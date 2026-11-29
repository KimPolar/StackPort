use super::{create::ColumnInput, Mapping};
use crate::{
    db_error, edit::RowBatchSource, require_changed, valid_name, Result, Store, TableQueryClauses,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS postgres_sqlite_transfer_profiles (
    id TEXT PRIMARY KEY,
    sqlite_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    sqlite_path TEXT NOT NULL,
    postgres_id TEXT NOT NULL REFERENCES postgres_profiles(id) ON DELETE CASCADE,
    target_key TEXT NOT NULL,
    schema_name TEXT NOT NULL,
    name TEXT NOT NULL COLLATE NOCASE,
    settings TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision > 0),
    UNIQUE (postgres_id, target_key, schema_name, name)
);
CREATE INDEX IF NOT EXISTS postgres_sqlite_transfer_source ON postgres_sqlite_transfer_profiles(sqlite_id);";

const STALE: &str = "전송 프로필이 변경되었거나 삭제되었습니다. 목록을 다시 여세요.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SqlitePostgresTransferScope {
    profile_id: String,
    revision: i64,
    schema: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct TransferSettings {
    profile_id: String,
    object: String,
    scope: TableQueryClauses,
    destination: Destination,
    conflict: ConflictPolicy,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ConflictPolicy {
    Abort,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
enum Destination {
    Existing {
        table: String,
        mapping: Vec<Mapping>,
    },
    Create {
        table: String,
        columns: Vec<ColumnInput>,
        copy_primary_key: bool,
    },
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SqlitePostgresTransferWrite {
    Save {
        name: String,
        settings: TransferSettings,
        existing: Option<SavedRevision>,
    },
    Delete {
        id: String,
        revision: i64,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SavedRevision {
    id: String,
    revision: i64,
}

#[derive(Serialize)]
pub struct SqlitePostgresSavedTransfer {
    id: String,
    name: String,
    revision: i64,
    source_current: bool,
    settings: TransferSettings,
}

impl SqlitePostgresTransferScope {
    fn target_key(&self, db: &Connection) -> Result<String> {
        if self.schema.is_empty() || self.schema.contains('\0') {
            return Err("PostgreSQL 스키마 이름을 확인하세요.".into());
        }
        db.query_row(
            "SELECT json_array(host, port, database_name, username) FROM postgres_profiles p
             WHERE id=?1 AND revision=?2 AND NOT EXISTS
                 (SELECT 1 FROM project_archives WHERE project_id=p.project_id)",
            params![self.profile_id, self.revision],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?
        .ok_or_else(|| "활성 PostgreSQL 연결을 다시 여세요.".into())
    }
}

impl TransferSettings {
    fn encode(&self) -> Result<String> {
        self.scope.validate_saved(true)?;
        if self.object.contains('\0') {
            return Err("SQLite 원본 이름을 확인하세요.".into());
        }
        let (table, fields): (_, Vec<_>) = match &self.destination {
            Destination::Existing { table, mapping } => (
                table,
                mapping
                    .iter()
                    .map(|field| (&field.source, &field.target))
                    .collect(),
            ),
            Destination::Create { table, columns, .. } => (
                table,
                columns
                    .iter()
                    .map(|field| (&field.source, &field.target))
                    .collect(),
            ),
        };
        RowBatchSource::File.validate(1, fields.len(), 0)?;
        let mut targets = HashSet::new();
        let mut sources = HashSet::new();
        if table.is_empty()
            || table.contains('\0')
            || fields.iter().any(|(source, target)| {
                source.contains('\0')
                    || target.is_empty()
                    || target.contains('\0')
                    || !targets.insert(*target)
                    || matches!(self.destination, Destination::Create { .. })
                        && !sources.insert(*source)
            })
        {
            return Err("PostgreSQL 테이블 이름과 열 매핑을 확인하세요.".into());
        }
        let encoded = serde_json::to_string(self)
            .map_err(|_| "전송 설정을 저장 형식으로 변환할 수 없습니다.")?;
        if encoded.len() > 512 * 1024 {
            return Err("전송 설정의 크기는 512 KiB 이하여야 합니다.".into());
        }
        Ok(encoded)
    }
}

impl Store {
    pub fn list_sqlite_postgres_transfers(
        &self,
        scope: &SqlitePostgresTransferScope,
    ) -> Result<Vec<SqlitePostgresSavedTransfer>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        let target_key = scope.target_key(&tx)?;
        let mut query = tx.prepare(
            "SELECT saved.id, saved.name, saved.revision, saved.settings,
                    p.path=saved.sqlite_path AND NOT EXISTS
                        (SELECT 1 FROM project_archives WHERE project_id=p.project_id)
             FROM postgres_sqlite_transfer_profiles saved JOIN profiles p ON p.id=saved.sqlite_id
             WHERE saved.postgres_id=?1 AND saved.target_key=?2 AND saved.schema_name=?3 ORDER BY saved.name",
        ).map_err(db_error)?;
        let mut rows = query
            .query(params![scope.profile_id, target_key, scope.schema])
            .map_err(db_error)?;
        let mut saved = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let encoded: String = row.get(3).map_err(db_error)?;
            saved.push(SqlitePostgresSavedTransfer {
                id: row.get(0).map_err(db_error)?,
                name: row.get(1).map_err(db_error)?,
                revision: row.get(2).map_err(db_error)?,
                source_current: row.get(4).map_err(db_error)?,
                settings: serde_json::from_str(&encoded)
                    .map_err(|_| "저장한 전송 설정을 읽을 수 없습니다.")?,
            });
        }
        Ok(saved)
    }

    pub fn write_sqlite_postgres_transfer(
        &self,
        scope: &SqlitePostgresTransferScope,
        write: SqlitePostgresTransferWrite,
    ) -> Result<Option<SqlitePostgresSavedTransfer>> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let target_key = scope.target_key(&tx)?;
        let result = match write {
            SqlitePostgresTransferWrite::Save {
                name,
                settings,
                existing,
            } => {
                let name = valid_name(&name)?.to_owned();
                let encoded = settings.encode()?;
                let path: String = tx
                    .query_row(
                        "SELECT path FROM profiles p WHERE id=?1 AND NOT EXISTS
                        (SELECT 1 FROM project_archives WHERE project_id=p.project_id)",
                        [&settings.profile_id],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(db_error)?
                    .ok_or("활성 SQLite 원본 연결을 찾을 수 없습니다.")?;
                let saved = if let Some(SavedRevision { id, revision }) = existing {
                    let next = revision.checked_add(1).ok_or(STALE)?;
                    require_changed(tx.execute(
                        "UPDATE postgres_sqlite_transfer_profiles
                         SET sqlite_id=?1, sqlite_path=?2, name=?3, settings=?4, revision=?5
                         WHERE id=?6 AND revision=?7 AND postgres_id=?8 AND target_key=?9 AND schema_name=?10",
                        params![settings.profile_id, path, name, encoded, next, id, revision, scope.profile_id, target_key, scope.schema],
                    ).map_err(db_error)?, STALE)?;
                    SavedRevision { id, revision: next }
                } else {
                    let id = Uuid::new_v4().to_string();
                    require_changed(tx.execute(
                        "INSERT INTO postgres_sqlite_transfer_profiles
                         (id, sqlite_id, sqlite_path, postgres_id, target_key, schema_name, name, settings, revision)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)",
                        params![id, settings.profile_id, path, scope.profile_id, target_key, scope.schema, name, encoded],
                    ).map_err(db_error)?, "전송 프로필을 저장할 수 없습니다.")?;
                    SavedRevision { id, revision: 1 }
                };
                Some(SqlitePostgresSavedTransfer {
                    id: saved.id,
                    name,
                    revision: saved.revision,
                    source_current: true,
                    settings,
                })
            }
            SqlitePostgresTransferWrite::Delete { id, revision } => {
                require_changed(tx.execute(
                    "DELETE FROM postgres_sqlite_transfer_profiles
                     WHERE id=?1 AND revision=?2 AND postgres_id=?3 AND target_key=?4 AND schema_name=?5",
                    params![id, revision, scope.profile_id, target_key, scope.schema],
                ).map_err(db_error)?, STALE)?;
                None
            }
        };
        tx.commit().map_err(db_error)?;
        Ok(result)
    }
}

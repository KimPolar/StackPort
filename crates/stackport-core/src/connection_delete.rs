use crate::{
    db_error, workspace_favorites::active_project, DatabaseFolderEngine as Engine, Result, Store,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet, HashSet};

const STALE: &str = "연결 또는 관련 설정이 변경되었습니다. 삭제 영향을 다시 확인하세요.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ConnectionDeleteTarget {
    Database { engine: Engine, id: String },
    Ssh { id: String },
}

impl ConnectionDeleteTarget {
    fn id(&self) -> &str {
        match self {
            Self::Database { id, .. } | Self::Ssh { id } => id,
        }
    }
}

#[derive(Clone, Copy, Debug, Ord, PartialOrd, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Impact {
    Favorites,
    GroupMembers,
    QueryPresets,
    BackupPlans,
    BackupRuns,
    Tunnels,
    SyncProfiles,
    TransferProfiles,
}

type References = BTreeMap<Impact, BTreeSet<(&'static str, i64)>>;

#[derive(Serialize)]
struct Snapshot<'a> {
    target: &'a ConnectionDeleteTarget,
    name: String,
    environment: String,
    revision: Option<i64>,
    references: References,
    running_backup: bool,
}

#[derive(Serialize)]
pub struct ConnectionDeletePreview {
    pub fingerprint: String,
    items: Vec<PreviewItem>,
    totals: BTreeMap<Impact, usize>,
}

#[derive(Serialize)]
struct PreviewItem {
    target: ConnectionDeleteTarget,
    name: String,
    environment: String,
    impact: BTreeMap<Impact, usize>,
    running_backup: bool,
}

#[derive(Debug, Serialize)]
pub struct ConnectionDeleteOutcome {
    pub target: ConnectionDeleteTarget,
    pub error: Option<String>,
}

fn fingerprint(project: &str, snapshots: &[Snapshot<'_>]) -> Result<String> {
    let bytes = serde_json::to_vec(&(project, snapshots))
        .map_err(|_| "삭제 미리보기를 확인할 수 없습니다.")?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

impl Store {
    pub fn preview_connection_delete(
        &self,
        project: &str,
        targets: &[ConnectionDeleteTarget],
    ) -> Result<ConnectionDeletePreview> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        let snapshots = inspect(&tx, project, targets)?;
        let fingerprint = fingerprint(project, &snapshots)?;
        let mut totals = References::new();
        let items = snapshots
            .into_iter()
            .map(|snapshot| PreviewItem {
                target: snapshot.target.clone(),
                name: snapshot.name,
                environment: snapshot.environment,
                impact: snapshot
                    .references
                    .into_iter()
                    .map(|(kind, rows)| {
                        let count = rows.len();
                        totals.entry(kind).or_default().extend(rows);
                        (kind, count)
                    })
                    .collect(),
                running_backup: snapshot.running_backup,
            })
            .collect();
        Ok(ConnectionDeletePreview {
            fingerprint,
            items,
            totals: totals
                .into_iter()
                .map(|(kind, rows)| (kind, rows.len()))
                .collect(),
        })
    }

    pub fn delete_reviewed_connections(
        &self,
        project: &str,
        targets: &[ConnectionDeleteTarget],
        expected: &str,
    ) -> Result<Vec<ConnectionDeleteOutcome>> {
        let mut db = self.connect()?;
        let mut tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let snapshots = inspect(&tx, project, targets)?;
        if fingerprint(project, &snapshots)? != expected {
            return Err(STALE.into());
        }
        let mut results = Vec::with_capacity(snapshots.len());
        for snapshot in snapshots {
            let mut item = tx.savepoint().map_err(db_error)?;
            let error = match self.delete_reviewed_connection_on(&item, &snapshot) {
                Ok(()) => None,
                Err(cause) => {
                    item.rollback().map_err(db_error)?;
                    Some(cause.to_string())
                }
            };
            item.commit().map_err(db_error)?;
            results.push(ConnectionDeleteOutcome {
                target: snapshot.target.clone(),
                error,
            });
        }
        tx.commit().map_err(db_error)?;
        Ok(results)
    }

    fn delete_reviewed_connection_on(
        &self,
        db: &Connection,
        snapshot: &Snapshot<'_>,
    ) -> Result<()> {
        if snapshot.running_backup {
            return Err("실행 중인 백업이 있습니다. 실행이 끝난 뒤 연결을 삭제하세요.".into());
        }
        let id = snapshot.target.id();
        let revision = snapshot.revision.unwrap_or_default();
        match snapshot.target {
            ConnectionDeleteTarget::Ssh { .. } => self.delete_ssh_profile_on(db, id, revision),
            ConnectionDeleteTarget::Database { engine, .. } => match engine {
                Engine::Sqlite => Self::delete_sqlite_profile_on(db, id),
                Engine::Postgres => self.delete_postgres_profile_on(db, id, revision),
                Engine::Mysql => self.delete_mysql_profile_on(db, id, revision),
                Engine::Redis => self.delete_redis_profile_on(db, id, revision),
                Engine::Mongo => {
                    self.delete_native_db_profile_on::<crate::MongoSettings>(db, id, revision)
                }
                Engine::SqlServer => self
                    .delete_native_db_profile_on::<crate::sql_server::ProfileSettings>(
                        db, id, revision,
                    ),
                Engine::Oracle => self
                    .delete_native_db_profile_on::<crate::oracle::ProfileSettings>(
                        db, id, revision,
                    ),
                Engine::Snowflake => self
                    .delete_native_db_profile_on::<crate::snowflake::ProfileSettings>(
                        db, id, revision,
                    ),
            },
        }
    }
}

fn inspect<'a>(
    db: &Connection,
    project: &str,
    targets: &'a [ConnectionDeleteTarget],
) -> Result<Vec<Snapshot<'a>>> {
    active_project(db, project)?;
    if targets.is_empty() || targets.iter().collect::<HashSet<_>>().len() != targets.len() {
        return Err("삭제할 연결 목록을 확인하세요.".into());
    }
    targets
        .iter()
        .map(|target| inspect_connection(db, project, target))
        .collect()
}

fn inspect_connection<'a>(
    db: &Connection,
    project: &str,
    target: &'a ConnectionDeleteTarget,
) -> Result<Snapshot<'a>> {
    let (table, discriminator, engine_name, reference, revision, environment) = match target {
        ConnectionDeleteTarget::Ssh { .. } => (
            "ssh_profiles",
            "NULL",
            None,
            "ssh_id",
            "revision",
            "environment",
        ),
        ConnectionDeleteTarget::Database { engine, .. } => {
            let (table, discriminator, engine_name) = engine.table();
            let (reference, revision, environment) = match engine {
                Engine::Sqlite => ("sqlite_id", "NULL", "environment"),
                Engine::Postgres => ("postgres_id", "revision", "environment"),
                Engine::Mysql => (
                    "mysql_id",
                    "revision",
                    "json_extract(settings_json, '$.environment')",
                ),
                Engine::Redis => ("redis_id", "revision", "environment"),
                _ => (
                    "native_id",
                    "revision",
                    "json_extract(settings_json, '$.environment')",
                ),
            };
            (
                table,
                discriminator,
                engine_name,
                reference,
                revision,
                environment,
            )
        }
    };
    let id = target.id();
    let (name, environment, revision) = db.query_row(
        &format!("SELECT name, {environment}, {revision} FROM {table} WHERE id=?1 AND project_id=?2 AND {discriminator} IS ?3"),
        params![id, project, engine_name], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional().map_err(db_error)?.ok_or(STALE)?;

    let predicate = format!("{reference}=?1");
    let mut references = References::new();
    let mut add = |kind, table, condition: &str| {
        collect_rows(db, &mut references, kind, table, condition, id)
    };
    add(Impact::Favorites, "workspace_favorites", &predicate)?;
    add(Impact::GroupMembers, "workspace_group_members", &predicate)?;
    if matches!(
        reference,
        "sqlite_id" | "postgres_id" | "mysql_id" | "native_id"
    ) {
        add(Impact::Favorites, "workspace_sql_scripts", &predicate)?;
        add(
            Impact::Favorites,
            "workspace_query_favorites",
            &format!("preset_id IN (SELECT id FROM table_query_presets WHERE {predicate})"),
        )?;
        add(Impact::QueryPresets, "table_query_presets", &predicate)?;
    }
    if matches!(reference, "sqlite_id" | "postgres_id") {
        add(
            Impact::TransferProfiles,
            "postgres_sqlite_transfer_profiles",
            &predicate,
        )?;
    }
    let running_backup = if reference == "ssh_id" {
        add(Impact::Tunnels, "ssh_tunnels", "ssh_profile_id=?1")?;
        add(
            Impact::SyncProfiles,
            "sftp_sync_profiles",
            "ssh_profile_id=?1",
        )?;
        false
    } else {
        add(Impact::BackupPlans, "backup_plans", "profile_id=?1")?;
        add(Impact::BackupRuns, "backup_runs", "profile_id=?1")?;
        add(Impact::Favorites, "workspace_task_favorites", "plan_id=?1")?;
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM backup_runs WHERE profile_id=?1 AND status='running')",
            [id],
            |row| row.get(0),
        )
        .map_err(db_error)?
    };
    Ok(Snapshot {
        target,
        name,
        environment,
        revision,
        references,
        running_backup,
    })
}

fn collect_rows(
    db: &Connection,
    references: &mut References,
    kind: Impact,
    table: &'static str,
    condition: &str,
    id: &str,
) -> Result<()> {
    let mut query = db
        .prepare(&format!("SELECT rowid FROM {table} WHERE {condition}"))
        .map_err(db_error)?;
    let rows = query
        .query_map([id], |row| row.get::<_, i64>(0))
        .map_err(db_error)?;
    for row in rows {
        references
            .entry(kind)
            .or_default()
            .insert((table, row.map_err(db_error)?));
    }
    Ok(())
}

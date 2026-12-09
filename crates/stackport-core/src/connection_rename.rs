use crate::{
    db_error, insert_audit, valid_name, workspace_favorites::active_project, AuditRecord,
    ConnectionProfileTarget, Result, Store,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

const STALE: &str = "연결이 변경되었습니다. 현재 이름을 다시 불러오세요.";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ConnectionName {
    pub target: ConnectionProfileTarget,
    pub name: String,
    pub environment: String,
    pub revision: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConnectionRename {
    pub current: ConnectionName,
    pub name: String,
}

impl Store {
    pub fn list_connection_names(
        &self,
        project: &str,
        targets: &[ConnectionProfileTarget],
    ) -> Result<Vec<ConnectionName>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        validate_targets(&tx, project, targets.iter())?;
        targets
            .iter()
            .map(|target| read(&tx, project, target))
            .collect()
    }

    pub fn rename_connections(
        &self,
        project: &str,
        edits: &[ConnectionRename],
    ) -> Result<Vec<ConnectionName>> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        validate_targets(&tx, project, edits.iter().map(|edit| &edit.current.target))?;
        let mut changes = Vec::new();
        for edit in edits {
            let current = read(&tx, project, &edit.current.target)?;
            if edit.current != current {
                return Err(STALE.into());
            }
            let name = valid_name(&edit.name)?;
            if current.name != name {
                changes.push((current, name));
            }
        }

        // Free the old names inside the transaction so two connections can exchange names.
        for (current, _) in &changes {
            let (table, _, _) = current.target.table();
            tx.execute(
                &format!("UPDATE {table} SET name=?2 WHERE id=?1"),
                params![current.target.id(), Uuid::new_v4().to_string()],
            )
            .map_err(db_error)?;
        }

        let correlation = Uuid::new_v4().to_string();
        let mut renamed = Vec::with_capacity(changes.len());
        for (current, name) in changes {
            write(&tx, &current, name)?;
            insert_audit(
                &tx,
                AuditRecord {
                    correlation_id: &correlation,
                    operation: "connection.rename",
                    project_id: Some(project),
                    profile_id: Some(current.target.id()),
                    environment: Some(&current.environment),
                    object_name: None,
                    outcome: "succeeded",
                    affected_count: Some(1),
                },
            )?;
            renamed.push(read(&tx, project, &current.target)?);
        }
        tx.commit().map_err(db_error)?;
        Ok(renamed)
    }
}

fn validate_targets<'a>(
    db: &Connection,
    project: &str,
    targets: impl ExactSizeIterator<Item = &'a ConnectionProfileTarget>,
) -> Result<()> {
    active_project(db, project)?;
    let count = targets.len();
    if count == 0
        || targets
            .map(ConnectionProfileTarget::id)
            .collect::<HashSet<_>>()
            .len()
            != count
    {
        return Err("수정할 연결 목록을 확인하세요.".into());
    }
    Ok(())
}

fn stores_settings_json(table: &str) -> bool {
    matches!(table, "mysql_profiles" | "native_db_profiles")
}

fn read(
    db: &Connection,
    project: &str,
    target: &ConnectionProfileTarget,
) -> Result<ConnectionName> {
    let (table, discriminator, engine_name) = target.table();
    let revision = if table == "profiles" {
        "NULL"
    } else {
        "revision"
    };
    let environment = if stores_settings_json(table) {
        "json_extract(settings_json, '$.environment')"
    } else {
        "environment"
    };
    db.query_row(
        &format!("SELECT name, {environment}, {revision} FROM {table} WHERE id=?1 AND project_id=?2 AND {discriminator} IS ?3"),
        params![target.id(), project, engine_name],
        |row| Ok(ConnectionName { target: target.clone(), name: row.get(0)?, environment: row.get(1)?, revision: row.get(2)? }),
    ).optional().map_err(db_error)?.ok_or_else(|| STALE.into())
}

fn write(db: &Connection, current: &ConnectionName, name: &str) -> Result<()> {
    let (table, _, _) = current.target.table();
    let id = current.target.id();
    let result = if let Some(revision) = current.revision {
        let revision = revision
            .checked_add(1)
            .ok_or("연결 변경 버전이 너무 큽니다.")?;
        let json = if stores_settings_json(table) {
            ", settings_json=json_set(settings_json, '$.name', ?2)"
        } else {
            ""
        };
        db.execute(
            &format!("UPDATE {table} SET name=?2, revision=?3{json} WHERE id=?1"),
            params![id, name, revision],
        )
    } else {
        db.execute(
            &format!("UPDATE {table} SET name=?2 WHERE id=?1"),
            params![id, name],
        )
    };
    match result {
        Err(rusqlite::Error::SqliteFailure(error, _))
            if error.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE =>
        {
            Err(format!(
                "‘{name}’ 이름의 연결이 이미 있습니다. 새 이름을 입력하세요."
            ))
        }
        result => result.map(|_| ()).map_err(db_error),
    }
}

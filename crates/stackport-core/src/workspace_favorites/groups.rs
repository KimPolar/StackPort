use super::{active_project, FavoriteReference, FavoriteTarget};
use crate::{db_error, require_changed, valid_name, Result, Store};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS workspace_groups (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
    UNIQUE(project_id, name)
);
CREATE TABLE IF NOT EXISTS workspace_group_members (
    group_id TEXT NOT NULL REFERENCES workspace_groups(id) ON DELETE CASCADE,
    target TEXT NOT NULL CHECK(json_valid(target)),
    sqlite_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    postgres_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
    ssh_id TEXT REFERENCES ssh_profiles(id) ON DELETE CASCADE,
    mysql_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
    redis_id TEXT REFERENCES redis_profiles(id) ON DELETE CASCADE,
    native_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
    PRIMARY KEY(group_id, target),
    CHECK ((sqlite_id IS NOT NULL) + (postgres_id IS NOT NULL) + (ssh_id IS NOT NULL)
        + (mysql_id IS NOT NULL) + (redis_id IS NOT NULL) + (native_id IS NOT NULL) = 1),
    CHECK (json_extract(target, '$.profile_id') IS COALESCE(sqlite_id, postgres_id, ssh_id, mysql_id, redis_id, native_id))
);
CREATE INDEX IF NOT EXISTS workspace_group_members_sqlite ON workspace_group_members(sqlite_id);
CREATE INDEX IF NOT EXISTS workspace_group_members_postgres ON workspace_group_members(postgres_id);
CREATE INDEX IF NOT EXISTS workspace_group_members_ssh ON workspace_group_members(ssh_id);
CREATE INDEX IF NOT EXISTS workspace_group_members_mysql ON workspace_group_members(mysql_id);
CREATE INDEX IF NOT EXISTS workspace_group_members_redis ON workspace_group_members(redis_id);
CREATE INDEX IF NOT EXISTS workspace_group_members_native ON workspace_group_members(native_id);";

#[derive(Debug, Serialize)]
pub struct WorkspaceGroup {
    pub id: String,
    pub name: String,
    pub revision: i64,
    pub members: Vec<FavoriteTarget>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum WorkspaceGroupWrite {
    Create {
        name: String,
    },
    Rename {
        id: String,
        revision: i64,
        name: String,
    },
    Delete {
        id: String,
        revision: i64,
    },
}

const CHANGED: &str = "가상 그룹이 변경되었거나 삭제되었습니다. 목록을 다시 확인하세요.";
const INVALID_TARGET: &str = "가상 그룹에 추가할 연결 또는 객체를 확인하세요.";

fn unique_name(db: &Connection, project: &str, except: &str, input: &str) -> Result<String> {
    let name = valid_name(input)?;
    let duplicate: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM workspace_groups WHERE project_id = ?1 AND name = ?2 AND id <> ?3)",
        params![project, name, except], |row| row.get(0),
    ).map_err(db_error)?;
    if duplicate {
        return Err("이 프로젝트에 같은 이름의 가상 그룹이 있습니다.".into());
    }
    Ok(name.into())
}

impl Store {
    pub fn list_workspace_groups(&self, project: &str) -> Result<Vec<WorkspaceGroup>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project)?;
        let mut groups = {
            let mut query = tx
                .prepare(
                    "SELECT id, name, revision FROM workspace_groups WHERE project_id = ?1
                ORDER BY name COLLATE NOCASE, id",
                )
                .map_err(db_error)?;
            let rows = query
                .query_map([project], |row| {
                    Ok(WorkspaceGroup {
                        id: row.get(0)?,
                        name: row.get(1)?,
                        revision: row.get(2)?,
                        members: Vec::new(),
                    })
                })
                .map_err(db_error)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(db_error)?
        };
        let positions: HashMap<_, _> = groups
            .iter()
            .enumerate()
            .map(|(index, group)| (group.id.clone(), index))
            .collect();
        let mut query = tx
            .prepare(
                "SELECT m.group_id, m.target FROM workspace_group_members m
            JOIN workspace_groups g ON g.id = m.group_id WHERE g.project_id = ?1 ORDER BY m.rowid",
            )
            .map_err(db_error)?;
        let rows = query
            .query_map([project], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        for row in rows {
            let (id, target) = row.map_err(db_error)?;
            let index = positions.get(&id).ok_or(CHANGED)?;
            let target = serde_json::from_str(&target).map_err(|_| INVALID_TARGET)?;
            groups[*index].members.push(target);
        }
        Ok(groups)
    }

    pub fn write_workspace_group(&self, project: &str, write: WorkspaceGroupWrite) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project)?;
        match write {
            WorkspaceGroupWrite::Create { name } => {
                let name = unique_name(&tx, project, "", &name)?;
                tx.execute(
                    "INSERT INTO workspace_groups(id, project_id, name) VALUES (?1, ?2, ?3)",
                    params![Uuid::new_v4().to_string(), project, name],
                )
                .map_err(db_error)?;
            }
            WorkspaceGroupWrite::Rename { id, revision, name } => {
                let name = unique_name(&tx, project, &id, &name)?;
                let changed = tx
                    .execute(
                        "UPDATE workspace_groups SET name = ?4, revision = revision + 1
                    WHERE project_id = ?1 AND id = ?2 AND revision = ?3",
                        params![project, id, revision, name],
                    )
                    .map_err(db_error)?;
                require_changed(changed, CHANGED)?;
            }
            WorkspaceGroupWrite::Delete { id, revision } => {
                let changed = tx.execute("DELETE FROM workspace_groups WHERE project_id = ?1 AND id = ?2 AND revision = ?3",
                    params![project, id, revision]).map_err(db_error)?;
                require_changed(changed, CHANGED)?;
            }
        }
        tx.commit().map_err(db_error)
    }

    pub fn change_workspace_group_memberships(
        &self,
        project: &str,
        target: &FavoriteTarget,
        add_to: &[String],
        remove_from: &[String],
    ) -> Result<()> {
        let reference = target
            .reference()
            .filter(|reference| !matches!(reference, FavoriteReference::Folder))
            .ok_or(INVALID_TARGET)?;
        let (kind, profile_id, schema, object) = target.identity();
        if [schema, object]
            .iter()
            .any(|name| name.len() > 16 * 1024 || name.contains('\0'))
            || kind.ends_with("_object")
                && (object.is_empty() || schema.is_empty() && kind != "sqlite_object")
        {
            return Err(INVALID_TARGET.into());
        }
        let encoded = serde_json::to_string(target).map_err(|_| INVALID_TARGET)?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project)?;
        for id in add_to.iter().chain(remove_from) {
            let owns_group: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM workspace_groups WHERE id = ?1 AND project_id = ?2)",
                params![id, project], |row| row.get(0)).map_err(db_error)?;
            if !owns_group {
                return Err(CHANGED.into());
            }
        }
        if !add_to.is_empty() {
            target.verify(&tx, project, reference)?;
        }
        for id in remove_from {
            tx.execute(
                "DELETE FROM workspace_group_members WHERE group_id = ?1 AND target = ?2",
                params![id, encoded],
            )
            .map_err(db_error)?;
        }
        let column = reference.column();
        for id in add_to {
            tx.execute(
                &format!(
                    "INSERT INTO workspace_group_members(group_id, target, {column})
                VALUES (?1, ?2, ?3) ON CONFLICT(group_id, target) DO NOTHING"
                ),
                params![id, encoded, profile_id],
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }
}

pub(crate) fn copy_group_names(db: &Connection, source: &str, destination: &str) -> Result<usize> {
    let mut query = db
        .prepare("SELECT name FROM workspace_groups WHERE project_id = ?1")
        .map_err(db_error)?;
    let names = query
        .query_map([source], |row| row.get::<_, String>(0))
        .map_err(db_error)?;
    let mut count = 0;
    for name in names {
        count += db
            .execute(
                "INSERT INTO workspace_groups(id, project_id, name) VALUES (?1, ?2, ?3)",
                params![
                    Uuid::new_v4().to_string(),
                    destination,
                    name.map_err(db_error)?
                ],
            )
            .map_err(db_error)?;
    }
    Ok(count)
}

pub(super) fn copy_group_members(
    db: &Connection,
    reference: FavoriteReference,
    source: &str,
    destination: &str,
    from_id: &str,
    to_id: &str,
) -> Result<usize> {
    if matches!(reference, FavoriteReference::Folder) {
        return Ok(0);
    }
    let column = reference.column();
    db.execute(
        &format!(
            "INSERT INTO workspace_group_members(group_id, target, {column})
        SELECT copied.id, json_set(m.target, '$.profile_id', ?4), ?4
        FROM workspace_group_members m JOIN workspace_groups original ON original.id = m.group_id
        JOIN workspace_groups copied ON copied.project_id = ?2 AND copied.name = original.name
        WHERE original.project_id = ?1 AND m.{column} = ?3 ORDER BY m.rowid"
        ),
        params![source, destination, from_id, to_id],
    )
    .map_err(db_error)
}

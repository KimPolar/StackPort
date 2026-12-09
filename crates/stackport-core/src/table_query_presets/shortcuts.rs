use super::TableQueryTarget;
use crate::{
    db_error,
    workspace_favorites::{active_project, FavoriteScope, FavoriteTarget, WorkspaceFavorite},
    Result, Store,
};
use rusqlite::{params, Connection, Row, TransactionBehavior};
use serde::Serialize;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS workspace_query_favorites (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK(scope IN ('personal', 'project')),
    preset_id TEXT NOT NULL REFERENCES table_query_presets(id) ON DELETE CASCADE,
    PRIMARY KEY(project_id, scope, preset_id)
);
CREATE INDEX IF NOT EXISTS workspace_query_favorite_preset ON workspace_query_favorites(preset_id);";

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct QueryPresetShortcut {
    pub id: String,
    pub name: String,
    pub profile_name: String,
    pub target: TableQueryTarget,
    pub revision: i64,
}

fn shortcut(row: &Row<'_>) -> rusqlite::Result<QueryPresetShortcut> {
    let profile_id = row.get(3)?;
    let profile_name = row.get(4)?;
    let revision = row.get(5)?;
    let schema = row.get(6)?;
    let object = row.get(7)?;
    let target = match row.get::<_, String>(8)?.as_str() {
        "sqlite" => TableQueryTarget::Sqlite { profile_id, object },
        "postgres" => TableQueryTarget::Postgres {
            profile_id,
            revision,
            schema,
            object,
        },
        "mysql" => TableQueryTarget::Mysql {
            profile_id,
            revision,
            schema,
            object,
        },
        "sql_server" => TableQueryTarget::SqlServer {
            profile_id,
            revision,
            schema,
            object,
        },
        "oracle" => TableQueryTarget::Oracle {
            profile_id,
            revision,
            schema,
            object,
        },
        "snowflake" => TableQueryTarget::Snowflake {
            profile_id,
            revision,
            schema,
            object,
        },
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    Ok(QueryPresetShortcut {
        id: row.get(0)?,
        name: row.get(1)?,
        revision: row.get(2)?,
        profile_name,
        target,
    })
}

fn shortcuts(
    db: &Connection,
    project_id: &str,
    id: Option<&str>,
    favorites: bool,
) -> Result<Vec<(QueryPresetShortcut, Option<String>)>> {
    let mut query = db.prepare(
        "SELECT q.id, q.name, q.revision, COALESCE(s.id, p.id, m.id, n.id),
                COALESCE(s.name, p.name, json_extract(m.settings_json, '$.name'), json_extract(n.settings_json, '$.name')),
                COALESCE(p.revision, m.revision, n.revision, 0), q.schema_name, q.object_name,
                CASE WHEN s.id IS NOT NULL THEN 'sqlite' WHEN p.id IS NOT NULL THEN 'postgres'
                     WHEN m.id IS NOT NULL THEN 'mysql' ELSE n.engine END,
                q.target_key, f.scope
         FROM table_query_presets q
         LEFT JOIN profiles s ON s.id = q.sqlite_id AND s.project_id = ?1
         LEFT JOIN postgres_profiles p ON p.id = q.postgres_id AND p.project_id = ?1
         LEFT JOIN mysql_profiles m ON m.id = q.mysql_id AND m.project_id = ?1
         LEFT JOIN native_db_profiles n ON n.id = q.native_id AND n.project_id = ?1
         LEFT JOIN workspace_query_favorites f ON ?3 AND f.preset_id = q.id AND f.project_id = ?1
         WHERE COALESCE(s.id, p.id, m.id, n.id) IS NOT NULL AND (?2 IS NULL OR q.id = ?2)
           AND (NOT ?3 OR f.scope IS NOT NULL)
         ORDER BY q.name COLLATE NOCASE, q.id, f.scope",
    ).map_err(db_error)?;
    let rows = query
        .query_map(params![project_id, id, favorites], |row| {
            Ok((
                shortcut(row)?,
                row.get::<_, String>(9)?,
                row.get::<_, Option<String>>(10)?,
            ))
        })
        .map_err(db_error)?;
    let mut items = Vec::new();
    for row in rows {
        let (shortcut, target_key, scope) = row.map_err(db_error)?;
        if shortcut.target.scope(db)?.target_key == target_key {
            items.push((shortcut, scope));
        }
    }
    Ok(items)
}

pub(crate) fn append_favorites(
    db: &Connection,
    project_id: &str,
    items: &mut Vec<WorkspaceFavorite>,
) -> Result<()> {
    for (shortcut, scope) in shortcuts(db, project_id, None, true)? {
        let scope = FavoriteScope::parse(
            scope
                .as_deref()
                .ok_or("조회 조건 즐겨찾기 범위가 없습니다.")?,
        )?;
        items.push(WorkspaceFavorite {
            scope,
            target: FavoriteTarget::QueryPreset {
                preset_id: shortcut.id.clone(),
            },
            detail: None,
            query_preset: Some(shortcut),
            sql_script: None,
        });
    }
    Ok(())
}

impl Store {
    pub fn list_query_preset_shortcuts(
        &self,
        project_id: &str,
    ) -> Result<Vec<QueryPresetShortcut>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project_id)?;
        Ok(shortcuts(&tx, project_id, None, false)?
            .into_iter()
            .map(|(item, _)| item)
            .collect())
    }

    pub fn resolve_query_preset_shortcut(
        &self,
        project_id: &str,
        preset_id: &str,
    ) -> Result<QueryPresetShortcut> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project_id)?;
        shortcuts(&tx, project_id, Some(preset_id), false)?
            .into_iter()
            .next()
            .map(|(item, _)| item)
            .ok_or_else(|| "이 연결에서 저장된 조회 조건을 찾을 수 없습니다.".into())
    }

    pub(crate) fn set_query_preset_favorite(
        &self,
        project_id: &str,
        preset_id: &str,
        scope: FavoriteScope,
        present: bool,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project_id)?;
        let values = params![project_id, scope.as_str(), preset_id];
        if present {
            if shortcuts(&tx, project_id, Some(preset_id), false)?.is_empty() {
                return Err("이 프로젝트에서 고정할 조회 조건을 찾을 수 없습니다.".into());
            }
            tx.execute("INSERT INTO workspace_query_favorites(project_id, scope, preset_id) VALUES (?1, ?2, ?3)
                        ON CONFLICT(project_id, scope, preset_id) DO NOTHING", values).map_err(db_error)?;
        } else {
            tx.execute("DELETE FROM workspace_query_favorites WHERE project_id = ?1 AND scope = ?2 AND preset_id = ?3",
                       values).map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }
}

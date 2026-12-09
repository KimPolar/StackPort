use super::{active_project, FavoriteScope, FavoriteTarget, WorkspaceFavorite};
use crate::{backup_schedule::PROFILE_JOINS, db_error, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS workspace_task_favorites (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK(scope IN ('personal', 'project')),
    plan_id TEXT REFERENCES backup_plans(profile_id) ON DELETE CASCADE,
    batch_id TEXT REFERENCES backup_batch_templates(id) ON DELETE CASCADE,
    CHECK ((plan_id IS NOT NULL) <> (batch_id IS NOT NULL)),
    UNIQUE(project_id, scope, plan_id),
    UNIQUE(project_id, scope, batch_id)
);
CREATE INDEX IF NOT EXISTS workspace_task_favorite_plan ON workspace_task_favorites(plan_id);
CREATE INDEX IF NOT EXISTS workspace_task_favorite_batch ON workspace_task_favorites(batch_id);";

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct TaskFavoriteDetails {
    pub name: String,
    pub engine: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
}

fn key(target: &FavoriteTarget) -> Result<(&'static str, &str)> {
    match target {
        FavoriteTarget::BackupPlan { profile_id } => Ok(("plan_id", profile_id)),
        FavoriteTarget::BackupBatchTemplate { template_id } => Ok(("batch_id", template_id)),
        _ => Err("백업 즐겨찾기 대상을 확인하세요.".into()),
    }
}

fn details(
    db: &Connection,
    project_id: &str,
    scope: FavoriteScope,
    target: &FavoriteTarget,
) -> Result<Option<TaskFavoriteDetails>> {
    match target {
        FavoriteTarget::BackupPlan { profile_id } => db.query_row(
            &format!("SELECT COALESCE(s.name, pg.name, my.name, rd.name, mo.name, ss.name, ora.name),
                CASE WHEN p.oracle_profile_id IS NOT NULL THEN 'oracle' WHEN p.sql_server_profile_id IS NOT NULL THEN 'sql_server'
                    WHEN p.mongo_profile_id IS NOT NULL THEN 'mongodb' WHEN p.redis_profile_id IS NOT NULL THEN 'redis'
                    WHEN p.mysql_profile_id IS NOT NULL THEN 'mysql' WHEN p.postgres_profile_id IS NOT NULL THEN 'postgres' ELSE 'sqlite' END
                FROM backup_plans p {PROFILE_JOINS} WHERE p.profile_id = ?1 AND project.id = ?2 AND archive.project_id IS NULL"),
            params![profile_id, project_id], |row| Ok(TaskFavoriteDetails { name: row.get(0)?, engine: row.get(1)?, revision: None }),
        ).optional().map_err(db_error),
        FavoriteTarget::BackupBatchTemplate { template_id } => db.query_row(
            &format!("SELECT json_extract(v.definition, '$.name'), v.revision FROM backup_batch_templates t
                JOIN backup_batch_template_versions v ON v.template_id = t.id AND v.revision = t.revision
                WHERE t.id = ?1 AND (?3 OR (json_array_length(v.definition, '$.items') > 0 AND NOT EXISTS (
                    SELECT 1 FROM json_each(v.definition, '$.items') item WHERE NOT EXISTS (
                        SELECT 1 FROM backup_plans p {PROFILE_JOINS}
                        WHERE p.profile_id = json_extract(item.value, '$.profile_id') AND project.id = ?2 AND archive.project_id IS NULL
                    )
                )))"),
            params![template_id, project_id, scope == FavoriteScope::Personal],
            |row| Ok(TaskFavoriteDetails { name: row.get(0)?, engine: None, revision: row.get(1)? }),
        ).optional().map_err(db_error),
        _ => Err("백업 즐겨찾기 대상을 확인하세요.".into()),
    }
}

pub(super) fn append(
    db: &Connection,
    project_id: &str,
    items: &mut Vec<WorkspaceFavorite>,
) -> Result<()> {
    let mut query = db.prepare("SELECT scope, plan_id, batch_id FROM workspace_task_favorites WHERE project_id = ?1 ORDER BY rowid")
        .map_err(db_error)?;
    let rows = query
        .query_map([project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, Option<String>>(2)?,
            ))
        })
        .map_err(db_error)?;
    for row in rows {
        let (scope, plan_id, batch_id) = row.map_err(db_error)?;
        let scope = FavoriteScope::parse(&scope)?;
        let target = match (plan_id, batch_id) {
            (Some(profile_id), None) => FavoriteTarget::BackupPlan { profile_id },
            (None, Some(template_id)) => FavoriteTarget::BackupBatchTemplate { template_id },
            _ => return Err("저장된 백업 즐겨찾기 대상을 확인할 수 없습니다.".into()),
        };
        if let Some(detail) = details(db, project_id, scope, &target)? {
            items.push(WorkspaceFavorite {
                scope,
                target,
                detail: Some(detail),
                query_preset: None,
                sql_script: None,
            });
        }
    }
    Ok(())
}

impl Store {
    pub(super) fn set_workspace_task_favorite(
        &self,
        project_id: &str,
        scope: FavoriteScope,
        target: &FavoriteTarget,
        present: bool,
    ) -> Result<()> {
        let (column, id) = key(target)?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project_id)?;
        let params = params![project_id, scope.as_str(), id];
        if present {
            if details(&tx, project_id, scope, target)?.is_none() {
                return Err(match target {
                    FavoriteTarget::BackupBatchTemplate { .. } if scope == FavoriteScope::Project => "프로젝트 즐겨찾기에는 이 프로젝트의 백업 계획으로 구성된 배치만 고정할 수 있습니다.",
                    FavoriteTarget::BackupBatchTemplate { .. } => "저장된 백업 배치 템플릿을 찾을 수 없습니다.",
                    _ => "이 프로젝트에서 저장된 백업 계획을 찾을 수 없습니다.",
                }.into());
            }
            tx.execute(&format!("INSERT INTO workspace_task_favorites(project_id, scope, {column}) VALUES (?1, ?2, ?3)
                ON CONFLICT(project_id, scope, {column}) DO NOTHING"), params).map_err(db_error)?;
        } else {
            tx.execute(&format!("DELETE FROM workspace_task_favorites WHERE project_id = ?1 AND scope = ?2 AND {column} = ?3"), params).map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }

    pub fn resolve_workspace_task_favorite(
        &self,
        project_id: &str,
        scope: FavoriteScope,
        target: &FavoriteTarget,
    ) -> Result<TaskFavoriteDetails> {
        let (column, id) = key(target)?;
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project_id)?;
        let exists: bool = tx
            .query_row(
                &format!(
                    "SELECT EXISTS(SELECT 1 FROM workspace_task_favorites
            WHERE project_id = ?1 AND scope = ?2 AND {column} = ?3)"
                ),
                params![project_id, scope.as_str(), id],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if exists {
            if let Some(detail) = details(&tx, project_id, scope, target)? {
                return Ok(detail);
            }
        }
        Err("이 프로젝트의 백업 즐겨찾기를 찾을 수 없습니다.".into())
    }
}

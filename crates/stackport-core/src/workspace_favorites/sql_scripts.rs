use super::{active_project, FavoriteScope, FavoriteTarget, WorkspaceFavorite};
use crate::{db_error, open_sql_file_with_encoding, Result, SqlDocument, SqlFileEncoding, Store};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::Serialize;
use std::path::Path;
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS workspace_sql_scripts (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    sqlite_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    postgres_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
    mysql_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
    native_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
    path TEXT NOT NULL, name TEXT NOT NULL, encoding TEXT NOT NULL,
    personal INTEGER NOT NULL DEFAULT 0 CHECK(personal IN (0, 1)),
    project INTEGER NOT NULL DEFAULT 0 CHECK(project IN (0, 1)),
    CHECK ((sqlite_id IS NOT NULL) + (postgres_id IS NOT NULL) + (mysql_id IS NOT NULL) + (native_id IS NOT NULL) = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS workspace_sql_script_path ON workspace_sql_scripts
    (project_id, COALESCE(sqlite_id, postgres_id, mysql_id, native_id), path);
CREATE INDEX IF NOT EXISTS workspace_sql_script_sqlite ON workspace_sql_scripts(sqlite_id);
CREATE INDEX IF NOT EXISTS workspace_sql_script_postgres ON workspace_sql_scripts(postgres_id);
CREATE INDEX IF NOT EXISTS workspace_sql_script_mysql ON workspace_sql_scripts(mysql_id);
CREATE INDEX IF NOT EXISTS workspace_sql_script_native ON workspace_sql_scripts(native_id);";

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct SqlScriptFavoriteDetails {
    pub name: String,
    pub profile_id: String,
    pub profile_name: String,
    pub engine: String,
}

#[derive(Serialize)]
pub struct OpenedSqlScript {
    pub detail: SqlScriptFavoriteDetails,
    pub path: String,
    pub document: SqlDocument,
}

const PROJECTION: &str = "SELECT f.id, f.name, COALESCE(s.id, p.id, m.id, n.id),
    COALESCE(s.name, p.name, json_extract(m.settings_json, '$.name'), json_extract(n.settings_json, '$.name')),
    CASE WHEN s.id IS NOT NULL THEN 'sqlite' WHEN p.id IS NOT NULL THEN 'postgres'
         WHEN m.id IS NOT NULL THEN 'mysql' ELSE n.engine END, f.personal, f.project
    FROM workspace_sql_scripts f
    LEFT JOIN profiles s ON s.id = f.sqlite_id AND s.project_id = f.project_id
    LEFT JOIN postgres_profiles p ON p.id = f.postgres_id AND p.project_id = f.project_id
    LEFT JOIN mysql_profiles m ON m.id = f.mysql_id AND m.project_id = f.project_id
    LEFT JOIN native_db_profiles n ON n.id = f.native_id AND n.project_id = f.project_id
        AND n.engine IN ('sql_server', 'oracle', 'snowflake')
    WHERE f.project_id = ?1 AND COALESCE(s.id, p.id, m.id, n.id) IS NOT NULL";

fn detail(row: &Row<'_>) -> rusqlite::Result<SqlScriptFavoriteDetails> {
    Ok(SqlScriptFavoriteDetails {
        name: row.get(1)?,
        profile_id: row.get(2)?,
        profile_name: row.get(3)?,
        engine: row.get(4)?,
    })
}

pub(super) fn append(
    db: &Connection,
    project_id: &str,
    items: &mut Vec<WorkspaceFavorite>,
) -> Result<()> {
    let mut statement = db
        .prepare(&format!(
            "{PROJECTION} ORDER BY f.name COLLATE NOCASE, f.id"
        ))
        .map_err(db_error)?;
    let rows = statement
        .query_map([project_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                detail(row)?,
                row.get::<_, bool>(5)?,
                row.get::<_, bool>(6)?,
            ))
        })
        .map_err(db_error)?;
    for row in rows {
        let (script_id, details, personal, project) = row.map_err(db_error)?;
        for (scope, pinned) in [
            (FavoriteScope::Personal, personal),
            (FavoriteScope::Project, project),
        ] {
            if pinned {
                items.push(WorkspaceFavorite {
                    scope,
                    target: FavoriteTarget::SqlScript {
                        script_id: script_id.clone(),
                    },
                    detail: None,
                    query_preset: None,
                    sql_script: Some(details.clone()),
                });
            }
        }
    }
    Ok(())
}

pub(crate) fn sql_profile_identity(
    db: &Connection,
    project_id: &str,
    profile_id: &str,
) -> Result<Option<(String, String)>> {
    db
        .query_row(
            "SELECT 'sqlite', name FROM profiles WHERE project_id = ?1 AND id = ?2 UNION ALL
         SELECT 'postgres', name FROM postgres_profiles WHERE project_id = ?1 AND id = ?2 UNION ALL
         SELECT 'mysql', json_extract(settings_json, '$.name') FROM mysql_profiles WHERE project_id = ?1 AND id = ?2 UNION ALL
         SELECT engine, json_extract(settings_json, '$.name') FROM native_db_profiles WHERE project_id = ?1 AND id = ?2",
            params![project_id, profile_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(db_error)
}

fn connection_column(db: &Connection, project_id: &str, profile_id: &str) -> Result<&'static str> {
    let (engine, _) = sql_profile_identity(db, project_id, profile_id)?
        .ok_or("이 프로젝트에서 SQL 연결을 찾을 수 없습니다.")?;
    match engine.as_str() {
        "sqlite" => Ok("sqlite_id"),
        "postgres" => Ok("postgres_id"),
        "mysql" => Ok("mysql_id"),
        "sql_server" | "oracle" | "snowflake" => Ok("native_id"),
        _ => Err("SQL 편집기를 지원하는 연결을 선택하세요.".into()),
    }
}

fn set_scope(
    db: &Connection,
    project_id: &str,
    script_id: &str,
    scope: FavoriteScope,
    present: bool,
) -> Result<()> {
    let flag = scope.as_str();
    db.execute(
        &format!("UPDATE workspace_sql_scripts SET {flag} = ?3 WHERE project_id = ?1 AND id = ?2"),
        params![project_id, script_id, present],
    )
    .map_err(db_error)?;
    db.execute("DELETE FROM workspace_sql_scripts WHERE project_id = ?1 AND id = ?2 AND personal = 0 AND project = 0",
        params![project_id, script_id],
    ).map_err(db_error)?;
    Ok(())
}

impl Store {
    pub fn pin_sql_script(
        &self,
        project_id: &str,
        profile_id: &str,
        path: &str,
        encoding: SqlFileEncoding,
        scope: FavoriteScope,
    ) -> Result<()> {
        let path = path.trim();
        let name = Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or("SQL 파일 이름을 확인하세요.")?;
        // Reuse the editor's path, size and encoding validation before persisting a reference.
        open_sql_file_with_encoding(path, Some(encoding))?;
        let encoding = serde_json::to_string(&encoding)
            .map_err(|_| "SQL 파일 인코딩을 저장할 수 없습니다.")?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project_id)?;
        let column = connection_column(&tx, project_id, profile_id)?;
        tx.execute(
            &format!(
                "INSERT INTO workspace_sql_scripts(id, project_id, {column}, path, name, encoding)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT DO NOTHING"
            ),
            params![
                Uuid::new_v4().to_string(),
                project_id,
                profile_id,
                path,
                name,
                encoding
            ],
        )
        .map_err(db_error)?;
        let id: String = tx.query_row(
            &format!("SELECT id FROM workspace_sql_scripts WHERE project_id = ?1 AND {column} = ?2 AND path = ?3"),
            params![project_id, profile_id, path], |row| row.get(0),
        ).map_err(db_error)?;
        tx.execute(
            "UPDATE workspace_sql_scripts SET encoding = ?2 WHERE id = ?1",
            params![id, encoding],
        )
        .map_err(db_error)?;
        set_scope(&tx, project_id, &id, scope, true)?;
        tx.commit().map_err(db_error)
    }

    pub fn sql_script_favorite_id(
        &self,
        project_id: &str,
        profile_id: &str,
        path: &str,
    ) -> Result<Option<String>> {
        let db = self.connect()?;
        active_project(&db, project_id)?;
        db.query_row(
            "SELECT id FROM workspace_sql_scripts WHERE project_id = ?1
            AND COALESCE(sqlite_id, postgres_id, mysql_id, native_id) = ?2 AND path = ?3",
            params![project_id, profile_id, path.trim()],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)
    }

    pub(super) fn set_sql_script_scope(
        &self,
        project_id: &str,
        script_id: &str,
        scope: FavoriteScope,
        present: bool,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project_id)?;
        set_scope(&tx, project_id, script_id, scope, present)?;
        tx.commit().map_err(db_error)
    }

    pub fn open_sql_script_favorite(
        &self,
        project_id: &str,
        script_id: &str,
        scope: FavoriteScope,
    ) -> Result<OpenedSqlScript> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project_id)?;
        let flag = scope.as_str();
        let details = tx
            .query_row(
                &format!("{PROJECTION} AND f.id = ?2 AND f.{flag}"),
                params![project_id, script_id],
                detail,
            )
            .optional()
            .map_err(db_error)?
            .ok_or("이 프로젝트에서 SQL 파일 즐겨찾기를 찾을 수 없습니다.")?;
        let (path, encoding): (String, String) = tx
            .query_row(
                "SELECT path, encoding FROM workspace_sql_scripts WHERE id = ?1",
                [script_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        let encoding =
            serde_json::from_str(&encoding).map_err(|_| "저장된 SQL 파일 인코딩을 확인하세요.")?;
        let document = open_sql_file_with_encoding(&path, Some(encoding))?;
        Ok(OpenedSqlScript {
            detail: details,
            path,
            document,
        })
    }
}

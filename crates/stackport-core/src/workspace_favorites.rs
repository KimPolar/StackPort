use crate::{db_error, open_user_db, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::path::Path;

mod tasks;
pub(crate) mod groups;
pub use tasks::TaskFavoriteDetails;
mod sql_scripts;
pub use sql_scripts::{OpenedSqlScript, SqlScriptFavoriteDetails};
pub(crate) use sql_scripts::sql_profile_identity;
pub(crate) use sql_scripts::SCHEMA as SQL_SCRIPTS_SCHEMA;
pub(crate) use tasks::SCHEMA as TASK_SCHEMA;

const TABLE: &str = "CREATE TABLE workspace_favorites (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL CHECK(scope IN ('personal', 'project')),
    kind TEXT NOT NULL,
    sqlite_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
    postgres_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
    ssh_id TEXT REFERENCES ssh_profiles(id) ON DELETE CASCADE,
    mysql_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
    redis_id TEXT REFERENCES redis_profiles(id) ON DELETE CASCADE,
    native_id TEXT REFERENCES native_db_profiles(id) ON DELETE CASCADE,
    folder_id TEXT,
    schema_name TEXT NOT NULL DEFAULT '',
    object_name TEXT NOT NULL DEFAULT '',
    FOREIGN KEY(project_id, folder_id) REFERENCES database_folders(project_id, id) ON DELETE CASCADE,
    CHECK ((sqlite_id IS NOT NULL) + (postgres_id IS NOT NULL) + (ssh_id IS NOT NULL) +
        (mysql_id IS NOT NULL) + (redis_id IS NOT NULL) + (native_id IS NOT NULL) + (folder_id IS NOT NULL) = 1),
    CHECK ((kind IN ('sqlite', 'sqlite_object') AND sqlite_id IS NOT NULL)
        OR (kind IN ('postgres', 'postgres_object') AND postgres_id IS NOT NULL)
        OR (kind = 'ssh' AND ssh_id IS NOT NULL)
        OR (kind IN ('mysql', 'mysql_object') AND mysql_id IS NOT NULL)
        OR (kind = 'redis' AND redis_id IS NOT NULL) OR (kind = 'database_folder' AND folder_id IS NOT NULL)
        OR (kind IN ('mongodb', 'mongodb_object', 'sql_server', 'sql_server_object', 'oracle', 'oracle_object', 'snowflake', 'snowflake_object') AND native_id IS NOT NULL)),
    CHECK ((kind IN ('postgres_object', 'mysql_object', 'mongodb_object', 'sql_server_object', 'oracle_object', 'snowflake_object') AND schema_name <> '' AND object_name <> '')
        OR (kind = 'sqlite_object' AND schema_name = '') OR
        (kind NOT IN ('sqlite_object', 'postgres_object', 'mysql_object', 'mongodb_object', 'sql_server_object', 'oracle_object', 'snowflake_object') AND schema_name = '' AND object_name = ''))
);";
const INDEXES: &str = "CREATE UNIQUE INDEX workspace_favorite_identity ON workspace_favorites
    (project_id, scope, kind, COALESCE(sqlite_id, postgres_id, ssh_id, mysql_id, redis_id, native_id, folder_id), schema_name, object_name);
CREATE INDEX workspace_favorite_sqlite_ref ON workspace_favorites(sqlite_id);
CREATE INDEX workspace_favorite_postgres_ref ON workspace_favorites(postgres_id);
CREATE INDEX workspace_favorite_ssh_ref ON workspace_favorites(ssh_id);
CREATE INDEX workspace_favorite_mysql_ref ON workspace_favorites(mysql_id);
CREATE INDEX workspace_favorite_redis_ref ON workspace_favorites(redis_id);
CREATE INDEX workspace_favorite_native_ref ON workspace_favorites(native_id);
CREATE INDEX workspace_favorite_folder_ref ON workspace_favorites(project_id, folder_id);";

pub(crate) fn migrate(db: &Connection) -> Result<()> {
    let mut query = db
        .prepare("SELECT name FROM pragma_table_info('workspace_favorites')")
        .map_err(db_error)?;
    let columns = query
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    drop(query);
    let has_column = |name| columns.iter().any(|column| column == name);
    if !columns.is_empty() {
        db.execute_batch("ALTER TABLE workspace_favorites RENAME TO previous_workspace_favorites;")
            .map_err(db_error)?;
    }
    db.execute_batch(TABLE).map_err(db_error)?;
    if !columns.is_empty() {
        let mut retained = vec![
            "project_id",
            "scope",
            "kind",
            "sqlite_id",
            "postgres_id",
            "ssh_id",
            "object_name",
        ];
        retained.extend(
            [
                "schema_name",
                "mysql_id",
                "redis_id",
                "native_id",
                "folder_id",
            ]
            .into_iter()
            .filter(|name| has_column(*name)),
        );
        let retained = retained.join(", ");
        db.execute_batch(&format!(
            "INSERT INTO workspace_favorites({retained}) SELECT {retained} FROM previous_workspace_favorites ORDER BY rowid;
             DROP TABLE previous_workspace_favorites;"
        )).map_err(db_error)?;
    }
    db.execute_batch(INDEXES).map_err(db_error)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FavoriteScope {
    Personal,
    Project,
}

impl FavoriteScope {
    pub(crate) fn parse(value: &str) -> Result<Self> {
        match value {
            "personal" => Ok(Self::Personal),
            "project" => Ok(Self::Project),
            _ => Err("저장된 즐겨찾기 범위를 확인할 수 없습니다.".into()),
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Project => "project",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NativeRelationalEngine {
    SqlServer,
    Oracle,
    Snowflake,
}

impl NativeRelationalEngine {
    fn favorite_kind(self) -> &'static str {
        match self {
            Self::SqlServer => "sql_server_object",
            Self::Oracle => "oracle_object",
            Self::Snowflake => "snowflake_object",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FavoriteTarget {
    Sqlite {
        profile_id: String,
    },
    SqliteObject {
        profile_id: String,
        object_name: String,
    },
    Postgres {
        profile_id: String,
    },
    PostgresObject {
        profile_id: String,
        schema_name: String,
        object_name: String,
    },
    Ssh {
        profile_id: String,
    },
    Mysql {
        profile_id: String,
    },
    MysqlObject {
        profile_id: String,
        schema_name: String,
        object_name: String,
    },
    Redis {
        profile_id: String,
    },
    Mongodb {
        profile_id: String,
    },
    MongodbObject {
        profile_id: String,
        schema_name: String,
        object_name: String,
    },
    SqlServer {
        profile_id: String,
    },
    Oracle {
        profile_id: String,
    },
    Snowflake {
        profile_id: String,
    },
    NativeRelationalObject {
        engine: NativeRelationalEngine,
        profile_id: String,
        schema_name: String,
        object_name: String,
    },
    DatabaseFolder {
        folder_id: String,
    },
    SqlTemplate {
        template_id: String,
    },
    BackupPlan {
        profile_id: String,
    },
    BackupBatchTemplate {
        template_id: String,
    },
    QueryPreset {
        preset_id: String,
    },
    SqlScript {
        script_id: String,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct WorkspaceFavorite {
    pub scope: FavoriteScope,
    pub target: FavoriteTarget,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<TaskFavoriteDetails>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query_preset: Option<crate::QueryPresetShortcut>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sql_script: Option<SqlScriptFavoriteDetails>,
}

#[derive(Clone, Copy)]
pub(crate) enum FavoriteReference {
    Sqlite,
    Postgres,
    Ssh,
    Mysql,
    Redis,
    Native,
    Folder,
}

impl FavoriteReference {
    fn column(self) -> &'static str {
        match self {
            Self::Sqlite => "sqlite_id",
            Self::Postgres => "postgres_id",
            Self::Ssh => "ssh_id",
            Self::Mysql => "mysql_id",
            Self::Redis => "redis_id",
            Self::Native => "native_id",
            Self::Folder => "folder_id",
        }
    }
}

impl FavoriteTarget {
    fn identity(&self) -> (&'static str, &str, &str, &str) {
        match self {
            Self::Sqlite { profile_id } => ("sqlite", profile_id, "", ""),
            Self::SqliteObject {
                profile_id,
                object_name,
            } => ("sqlite_object", profile_id, "", object_name),
            Self::Postgres { profile_id } => ("postgres", profile_id, "", ""),
            Self::PostgresObject {
                profile_id,
                schema_name,
                object_name,
            } => ("postgres_object", profile_id, schema_name, object_name),
            Self::Ssh { profile_id } => ("ssh", profile_id, "", ""),
            Self::Mysql { profile_id } => ("mysql", profile_id, "", ""),
            Self::MysqlObject {
                profile_id,
                schema_name,
                object_name,
            } => ("mysql_object", profile_id, schema_name, object_name),
            Self::Redis { profile_id } => ("redis", profile_id, "", ""),
            Self::Mongodb { profile_id } => ("mongodb", profile_id, "", ""),
            Self::MongodbObject {
                profile_id,
                schema_name,
                object_name,
            } => ("mongodb_object", profile_id, schema_name, object_name),
            Self::SqlServer { profile_id } => ("sql_server", profile_id, "", ""),
            Self::Oracle { profile_id } => ("oracle", profile_id, "", ""),
            Self::Snowflake { profile_id } => ("snowflake", profile_id, "", ""),
            Self::NativeRelationalObject {
                engine,
                profile_id,
                schema_name,
                object_name,
            } => (engine.favorite_kind(), profile_id, schema_name, object_name),
            Self::DatabaseFolder { folder_id } => ("database_folder", folder_id, "", ""),
            Self::SqlTemplate { template_id } => ("sql_template", template_id, "", ""),
            Self::BackupPlan { profile_id } => ("backup_plan", profile_id, "", ""),
            Self::BackupBatchTemplate { template_id } => {
                ("backup_batch_template", template_id, "", "")
            }
            Self::QueryPreset { preset_id } => ("query_preset", preset_id, "", ""),
            Self::SqlScript { script_id } => ("sql_script", script_id, "", ""),
        }
    }

    fn reference(&self) -> Option<FavoriteReference> {
        Some(match self {
            Self::Sqlite { .. } | Self::SqliteObject { .. } => FavoriteReference::Sqlite,
            Self::Postgres { .. } | Self::PostgresObject { .. } => FavoriteReference::Postgres,
            Self::Ssh { .. } => FavoriteReference::Ssh,
            Self::Mysql { .. } | Self::MysqlObject { .. } => FavoriteReference::Mysql,
            Self::Redis { .. } => FavoriteReference::Redis,
            Self::Mongodb { .. }
            | Self::MongodbObject { .. }
            | Self::SqlServer { .. }
            | Self::Oracle { .. }
            | Self::Snowflake { .. }
            | Self::NativeRelationalObject { .. } => FavoriteReference::Native,
            Self::DatabaseFolder { .. } => FavoriteReference::Folder,
            Self::SqlTemplate { .. }
            | Self::BackupPlan { .. }
            | Self::BackupBatchTemplate { .. }
            | Self::QueryPreset { .. }
            | Self::SqlScript { .. } => return None,
        })
    }

    fn verify(&self, db: &Connection, project: &str, reference: FavoriteReference) -> Result<()> {
        let (kind, target_id, _, _) = self.identity();
        let sql = match reference {
            FavoriteReference::Sqlite => {
                "SELECT path FROM profiles WHERE id = ?1 AND project_id = ?2"
            }
            FavoriteReference::Postgres => {
                "SELECT '' FROM postgres_profiles WHERE id = ?1 AND project_id = ?2"
            }
            FavoriteReference::Ssh => "SELECT '' FROM ssh_profiles WHERE id = ?1 AND project_id = ?2",
            FavoriteReference::Mysql => "SELECT '' FROM mysql_profiles WHERE id = ?1 AND project_id = ?2",
            FavoriteReference::Redis => "SELECT '' FROM redis_profiles WHERE id = ?1 AND project_id = ?2",
            FavoriteReference::Native => "SELECT '' FROM native_db_profiles WHERE id = ?1 AND project_id = ?2 AND engine = ?3",
            FavoriteReference::Folder => "SELECT '' FROM database_folders WHERE id = ?1 AND project_id = ?2",
        };
        let mut query = db.prepare(sql).map_err(db_error)?;
        let mut args: Vec<&dyn rusqlite::ToSql> = vec![&target_id, &project];
        let profile_kind = kind.strip_suffix("_object").unwrap_or(kind);
        if matches!(reference, FavoriteReference::Native) {
            args.push(&profile_kind);
        }
        let path: String = query
            .query_row(args.as_slice(), |row| row.get(0))
            .optional()
            .map_err(db_error)?
            .ok_or_else(|| match reference {
                FavoriteReference::Folder => "이 프로젝트의 즐겨찾기 대상 폴더를 찾을 수 없습니다.",
                _ => "이 프로젝트의 즐겨찾기 대상 연결을 찾을 수 없습니다.",
            })?;
        if let Self::SqliteObject { object_name, .. } = self {
            let user_db = open_user_db(Path::new(&path))?;
            let exists: bool = user_db
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM main.sqlite_schema
                  WHERE name = ?1 AND type IN ('table', 'view')
                    AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE)",
                    [object_name],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if !exists {
                return Err("즐겨찾기에 추가할 SQLite 테이블 또는 뷰를 찾을 수 없습니다.".into());
            }
        }
        Ok(())
    }
}

pub(crate) fn active_project(db: &Connection, project: &str) -> Result<()> {
    let exists: bool = db
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM projects WHERE id = ?1
         AND NOT EXISTS (SELECT 1 FROM project_archives WHERE project_id = ?1))",
            [project],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !exists {
        return Err("활성 프로젝트를 찾을 수 없습니다.".into());
    }
    Ok(())
}

impl Store {
    pub fn list_workspace_favorites(&self, project_id: &str) -> Result<Vec<WorkspaceFavorite>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        active_project(&tx, project_id)?;
        let mut statement = tx
            .prepare(
                "SELECT scope, kind, target_id, schema_name, object_name FROM (
                    SELECT scope, kind, COALESCE(sqlite_id, postgres_id, ssh_id, mysql_id, redis_id, native_id, folder_id) AS target_id,
                        schema_name, object_name, 0 AS source, rowid AS position
                    FROM workspace_favorites WHERE project_id = ?1
                    UNION ALL
                    SELECT 'personal', 'sql_template', id, '', '', 1, rowid FROM sql_templates WHERE project_id = ?1 AND personal_favorite = 1
                    UNION ALL
                    SELECT 'project', 'sql_template', id, '', '', 2, rowid FROM sql_templates WHERE project_id = ?1 AND favorite = 1
                 ) ORDER BY source, position",
            )
            .map_err(db_error)?;
        let rows = statement
            .query_map([project_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .map_err(db_error)?;
        let mut favorites = rows
            .map(|row| {
                let (scope, kind, profile_id, schema_name, object_name) = row.map_err(db_error)?;
                let scope = FavoriteScope::parse(&scope)?;
                let target = match kind.as_str() {
                    "sqlite" => FavoriteTarget::Sqlite { profile_id },
                    "sqlite_object" => FavoriteTarget::SqliteObject {
                        profile_id,
                        object_name,
                    },
                    "postgres" => FavoriteTarget::Postgres { profile_id },
                    "postgres_object" => FavoriteTarget::PostgresObject {
                        profile_id,
                        schema_name,
                        object_name,
                    },
                    "ssh" => FavoriteTarget::Ssh { profile_id },
                    "mysql" => FavoriteTarget::Mysql { profile_id },
                    "mysql_object" => FavoriteTarget::MysqlObject {
                        profile_id,
                        schema_name,
                        object_name,
                    },
                    "redis" => FavoriteTarget::Redis { profile_id },
                    "mongodb" => FavoriteTarget::Mongodb { profile_id },
                    "mongodb_object" => FavoriteTarget::MongodbObject {
                        profile_id,
                        schema_name,
                        object_name,
                    },
                    "sql_server" => FavoriteTarget::SqlServer { profile_id },
                    "oracle" => FavoriteTarget::Oracle { profile_id },
                    "snowflake" => FavoriteTarget::Snowflake { profile_id },
                    "sql_server_object" | "oracle_object" | "snowflake_object" => {
                        FavoriteTarget::NativeRelationalObject {
                            engine: match kind.as_str() {
                                "sql_server_object" => NativeRelationalEngine::SqlServer,
                                "oracle_object" => NativeRelationalEngine::Oracle,
                                _ => NativeRelationalEngine::Snowflake,
                            },
                            profile_id,
                            schema_name,
                            object_name,
                        }
                    }
                    "database_folder" => FavoriteTarget::DatabaseFolder {
                        folder_id: profile_id,
                    },
                    "sql_template" => FavoriteTarget::SqlTemplate {
                        template_id: profile_id,
                    },
                    _ => return Err("저장된 즐겨찾기 대상을 확인할 수 없습니다.".into()),
                };
                Ok(WorkspaceFavorite {
                    scope,
                    target,
                    detail: None,
                    query_preset: None,
                    sql_script: None,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        tasks::append(&tx, project_id, &mut favorites)?;
        crate::table_query_presets::shortcuts::append_favorites(&tx, project_id, &mut favorites)?;
        sql_scripts::append(&tx, project_id, &mut favorites)?;
        Ok(favorites)
    }

    pub fn set_workspace_favorite(
        &self,
        project_id: &str,
        scope: FavoriteScope,
        target: &FavoriteTarget,
        present: bool,
    ) -> Result<()> {
        if let FavoriteTarget::QueryPreset { preset_id } = target {
            return self.set_query_preset_favorite(project_id, preset_id, scope, present);
        }
        if let FavoriteTarget::SqlScript { script_id } = target {
            return self.set_sql_script_scope(project_id, script_id, scope, present);
        }
        if matches!(
            target,
            FavoriteTarget::BackupPlan { .. } | FavoriteTarget::BackupBatchTemplate { .. }
        ) {
            return self.set_workspace_task_favorite(project_id, scope, target, present);
        }
        let (kind, target_id, schema_name, object_name) = target.identity();
        let Some(reference) = target.reference() else {
            return self.set_sql_template_workspace_favorite(project_id, target_id, scope, present);
        };
        if [schema_name, object_name]
            .iter()
            .any(|name| name.len() > 16 * 1024 || name.contains('\0'))
            || matches!(
                target,
                FavoriteTarget::PostgresObject { .. }
                    | FavoriteTarget::MysqlObject { .. }
                    | FavoriteTarget::MongodbObject { .. }
                    | FavoriteTarget::NativeRelationalObject { .. }
            ) && (schema_name.is_empty() || object_name.is_empty())
        {
            return Err("즐겨찾기 객체 이름을 확인하세요.".into());
        }
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active_project(&tx, project_id)?;
        let column = reference.column();
        let selected = format!(
            "project_id = ?1 AND scope = ?2 AND kind = ?3
            AND {column} = ?4 AND schema_name = ?5 AND object_name = ?6"
        );
        let scope = scope.as_str();
        let selected_args = params![project_id, scope, kind, target_id, schema_name, object_name];
        if present {
            let exists: bool = tx
                .query_row(
                    &format!("SELECT EXISTS (SELECT 1 FROM workspace_favorites WHERE {selected})"),
                    selected_args,
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if !exists {
                target.verify(&tx, project_id, reference)?;
                tx.execute(
                    &format!("INSERT INTO workspace_favorites(project_id, scope, kind, {column}, schema_name, object_name)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)"),
                    selected_args,
                ).map_err(db_error)?;
            }
        } else {
            tx.execute(
                &format!("DELETE FROM workspace_favorites WHERE {selected}"),
                selected_args,
            )
            .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)
    }
}

pub(crate) fn copy_project_target_references(
    db: &Connection,
    reference: FavoriteReference,
    source: &str,
    destination: &str,
    from_id: &str,
    to_id: &str,
) -> Result<usize> {
    let column = reference.column();
    let favorites = db.execute(
        &format!("INSERT INTO workspace_favorites(project_id, scope, kind, {column}, schema_name, object_name)
         SELECT ?2, scope, kind, ?4, schema_name, object_name
         FROM workspace_favorites WHERE project_id = ?1 AND scope = 'project' AND {column} = ?3 ORDER BY rowid"),
        params![source, destination, from_id, to_id],
    ).map_err(db_error)?;
    let members = groups::copy_group_members(db, reference, source, destination, from_id, to_id)?;
    Ok(favorites + members)
}

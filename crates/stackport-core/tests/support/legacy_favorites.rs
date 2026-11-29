use rusqlite::Connection;

pub fn restore_legacy_favorite_schema(db: &Connection, has_schema_name: bool) {
    let schema_name = if has_schema_name { ", schema_name" } else { "" };
    db.execute_batch(&format!(
        "CREATE TABLE legacy_workspace_favorites AS
         SELECT project_id, scope, kind, sqlite_id, postgres_id, ssh_id, object_name{schema_name}
         FROM workspace_favorites ORDER BY rowid;
         DROP TABLE workspace_favorites;
         ALTER TABLE legacy_workspace_favorites RENAME TO workspace_favorites;
         CREATE INDEX workspace_favorite_sqlite_ref ON workspace_favorites(sqlite_id);
         CREATE INDEX workspace_favorite_postgres_ref ON workspace_favorites(postgres_id);
         CREATE INDEX workspace_favorite_ssh_ref ON workspace_favorites(ssh_id);"
    )).unwrap();
}

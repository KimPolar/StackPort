use rusqlite::{params, Connection};
use stackport_core::{
    ConnectionDeleteTarget as Target, DatabaseFolderEngine as Engine, FavoriteScope,
    FavoriteTarget, PostgresProfileInput, SshProfileInput, Store,
};

#[test]
fn preview_groups_shared_references_and_rejects_changed_scope_or_impact() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace.sqlite");
    let source = temp.path().join("source.sqlite");
    Connection::open(&source)
        .unwrap()
        .execute_batch("CREATE TABLE fixture(value INTEGER)")
        .unwrap();
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("선택 프로젝트").unwrap().id;
    let other = store.create_project("다른 프로젝트").unwrap().id;
    let sqlite = store
        .create_sqlite_profile(&project, "파일", source.to_str().unwrap(), "DEV")
        .unwrap();
    let postgres = store
        .create_postgres_profile(
            &project,
            PostgresProfileInput {
                name: "서버".into(),
                host: "localhost".into(),
                port: 5432,
                database: "fixture".into(),
                username: "fixture".into(),
                environment: "PROD".into(),
                ca_path: None,
            },
        )
        .unwrap();
    let targets = [
        Target::Database {
            engine: Engine::Sqlite,
            id: sqlite.id.clone(),
        },
        Target::Database {
            engine: Engine::Postgres,
            id: postgres.id.clone(),
        },
    ];
    assert!(store.preview_connection_delete(&other, &targets).is_err());
    assert!(store
        .preview_connection_delete(&project, &[targets[0].clone(), targets[0].clone()])
        .is_err());
    let db = Connection::open(&workspace).unwrap();
    db.execute("INSERT INTO postgres_sqlite_transfer_profiles(id, sqlite_id, sqlite_path, postgres_id, target_key, schema_name, name, settings, revision)
        VALUES('fixture', ?1, ?2, ?3, 'fixture', 'public', '전송 설정', '{}', 1)", params![sqlite.id, sqlite.path, postgres.id]).unwrap();
    db.execute("INSERT INTO table_query_presets(id, sqlite_id, target_key, schema_name, object_name, name, clauses, revision)
        VALUES('fixture-preset', ?1, 'sqlite', '', 'fixture', '저장 조건', '{}', 1)", [&sqlite.id]).unwrap();
    db.execute("INSERT INTO workspace_query_favorites(project_id, scope, preset_id) VALUES(?1, 'project', 'fixture-preset')", [&project]).unwrap();
    let preview = store.preview_connection_delete(&project, &targets).unwrap();
    let report = serde_json::to_value(&preview).unwrap();
    assert_eq!(report["totals"]["transfer_profiles"], 1);
    assert_eq!(report["items"][0]["impact"]["transfer_profiles"], 1);
    assert_eq!(report["items"][1]["impact"]["transfer_profiles"], 1);
    assert_eq!(report["totals"]["query_presets"], 1);
    assert_eq!(report["totals"]["favorites"], 1);

    store
        .set_workspace_favorite(
            &project,
            FavoriteScope::Project,
            &FavoriteTarget::Sqlite {
                profile_id: sqlite.id.clone(),
            },
            true,
        )
        .unwrap();
    assert!(store
        .delete_reviewed_connections(&project, &targets, &preview.fingerprint)
        .is_err());
    assert_eq!(store.list_profiles(&project).unwrap().len(), 1);
    assert_eq!(store.list_postgres_profiles(&project).unwrap().len(), 1);
    let refreshed = store.preview_connection_delete(&project, &targets).unwrap();
    let results = store
        .delete_reviewed_connections(&project, &targets, &refreshed.fingerprint)
        .unwrap();
    assert!(results.iter().all(|result| result.error.is_none()), "{results:?}");
    assert!(store.list_profiles(&project).unwrap().is_empty());
    assert!(store.list_postgres_profiles(&project).unwrap().is_empty());
    let remaining: i64 = db
        .query_row(
            "SELECT count(*) FROM postgres_sqlite_transfer_profiles",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(remaining, 0);
    assert!(source.is_file());
}

#[test]
fn returns_a_failed_item_without_restoring_completed_items() {
    let temp = tempfile::tempdir().unwrap();
    let workspace = temp.path().join("workspace.sqlite");
    let source = temp.path().join("source.sqlite");
    Connection::open(&source)
        .unwrap()
        .execute_batch("CREATE TABLE fixture(value INTEGER)")
        .unwrap();
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("삭제 검증").unwrap().id;
    let sqlite = store
        .create_sqlite_profile(&project, "파일", source.to_str().unwrap(), "DEV")
        .unwrap();
    let ssh = store
        .create_ssh_profile(
            &project,
            SshProfileInput {
                name: "셸".into(),
                host: "localhost".into(),
                port: 22,
                username: "fixture".into(),
                environment: "DEV".into(),
            },
        )
        .unwrap();
    let targets = [
        Target::Database {
            engine: Engine::Sqlite,
            id: sqlite.id,
        },
        Target::Ssh { id: ssh.id.clone() },
    ];
    let preview = store.preview_connection_delete(&project, &targets).unwrap();
    let db = Connection::open(&workspace).unwrap();
    db.execute_batch("CREATE TRIGGER reject_ssh_delete BEFORE INSERT ON audit_events
        WHEN NEW.operation='ssh_profile.delete' BEGIN SELECT RAISE(ABORT, 'fixture audit unavailable'); END").unwrap();
    let results = store
        .delete_reviewed_connections(&project, &targets, &preview.fingerprint)
        .unwrap();
    assert!(results[0].error.is_none(), "{results:?}");
    assert!(results[1].error.is_some());
    assert!(store.list_profiles(&project).unwrap().is_empty());
    assert_eq!(store.list_ssh_profiles(&project).unwrap()[0].id, ssh.id);
    assert!(source.is_file());
    db.execute_batch("DROP TRIGGER reject_ssh_delete").unwrap();
    let retry = store
        .preview_connection_delete(&project, &targets[1..])
        .unwrap();
    let results = store
        .delete_reviewed_connections(&project, &targets[1..], &retry.fingerprint)
        .unwrap();
    assert!(results[0].error.is_none());
    assert!(store.list_ssh_profiles(&project).unwrap().is_empty());
}

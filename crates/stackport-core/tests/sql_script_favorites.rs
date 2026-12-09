use rusqlite::Connection;
use stackport_core::{FavoriteScope, FavoriteTarget, SqlFileEncoding, Store, TextLineEnding};
use std::fs;

#[test]
fn sql_script_bookmarks_restore_scope_and_encoding_without_indexing_private_paths() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace.sqlite");
    let data = directory.path().join("data.sqlite");
    Connection::open(&data)
        .unwrap()
        .execute_batch("CREATE TABLE report(value TEXT);")
        .unwrap();
    let location = directory.path().join("private-subfolder");
    fs::create_dir(&location).unwrap();
    let script = location.join("report.sql");
    fs::write(&script, b"SELECT 'caf\xe9';\r\n").unwrap();
    let path = script.to_str().unwrap();
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("old project").unwrap();
    let other = store.create_project("other project").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "Reports", data.to_str().unwrap(), "DEV")
        .unwrap();
    let existing = FavoriteTarget::Sqlite {
        profile_id: profile.id.clone(),
    };
    store
        .set_workspace_favorite(&project.id, FavoriteScope::Project, &existing, true)
        .unwrap();
    drop(store);
    let fixture = Connection::open(&workspace).unwrap();
    fixture
        .execute_batch("DROP TABLE workspace_sql_scripts; PRAGMA user_version = 60;")
        .unwrap();
    drop(fixture);

    let store = Store::open(&workspace).unwrap();
    let pin = |project_id, scope| {
        store.pin_sql_script(
            project_id,
            &profile.id,
            path,
            SqlFileEncoding::Windows1252,
            scope,
        )
    };
    assert!(pin(&other.id, FavoriteScope::Project).is_err());
    assert!(store
        .pin_sql_script(
            &project.id,
            &profile.id,
            path,
            SqlFileEncoding::Utf8,
            FavoriteScope::Project
        )
        .is_err());
    pin(&project.id, FavoriteScope::Personal).unwrap();
    pin(&project.id, FavoriteScope::Project).unwrap();
    let id = store
        .sql_script_favorite_id(&project.id, &profile.id, path)
        .unwrap()
        .unwrap();
    let list = store.list_workspace_favorites(&project.id).unwrap();
    assert!(list.iter().any(|item| item.target == existing));
    let scripts: Vec<_> = list
        .iter()
        .filter(|item| item.sql_script.is_some())
        .collect();
    assert_eq!(scripts.len(), 2);
    let target = FavoriteTarget::SqlScript {
        script_id: id.clone(),
    };
    assert!(scripts.iter().all(|item| item.target == target));
    let metadata = serde_json::to_string(&list).unwrap();
    for excluded in ["private-subfolder", "SELECT", ".sqlite", "windows-1252"] {
        assert!(!metadata.contains(excluded));
    }
    drop(store);

    fs::write(&script, b"SELECT 'r\xe9sum\xe9';\r\n").unwrap();
    let store = Store::open(&workspace).unwrap();
    assert!(store
        .open_sql_script_favorite(&other.id, &id, FavoriteScope::Project)
        .is_err());
    let opened = store
        .open_sql_script_favorite(&project.id, &id, FavoriteScope::Personal)
        .unwrap();
    assert_eq!(opened.detail.profile_id, profile.id);
    assert_eq!(opened.detail.name, "report.sql");
    assert_eq!(opened.path, path);
    assert_eq!(opened.document.encoding, SqlFileEncoding::Windows1252);
    assert!(matches!(opened.document.line_ending, TextLineEnding::Crlf));
    assert_eq!(opened.document.text, "SELECT 'résumé';\n");

    store
        .set_workspace_favorite(&project.id, FavoriteScope::Personal, &target, false)
        .unwrap();
    assert!(store
        .open_sql_script_favorite(&project.id, &id, FavoriteScope::Personal)
        .is_err());
    fs::remove_file(&script).unwrap();
    assert!(store
        .open_sql_script_favorite(&project.id, &id, FavoriteScope::Project)
        .is_err());
    assert!(store
        .list_workspace_favorites(&project.id)
        .unwrap()
        .iter()
        .any(|item| item.target == target));
    store
        .set_workspace_favorite(&project.id, FavoriteScope::Project, &target, false)
        .unwrap();
    assert!(store
        .sql_script_favorite_id(&project.id, &profile.id, path)
        .unwrap()
        .is_none());

    fs::write(&script, b"SELECT 1;").unwrap();
    store
        .pin_sql_script(
            &project.id,
            &profile.id,
            path,
            SqlFileEncoding::Utf8,
            FavoriteScope::Project,
        )
        .unwrap();
    store.delete_profile(&profile.id).unwrap();
    assert!(store
        .list_workspace_favorites(&project.id)
        .unwrap()
        .is_empty());
}

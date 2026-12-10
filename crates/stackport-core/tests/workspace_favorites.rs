use rusqlite::Connection;
use stackport_core::{
    FavoriteScope, FavoriteTarget, PostgresProfileInput, SshProfileInput, Store,
    TableQueryPresetWrite, TableQueryTarget,
};
use std::sync::{Arc, Barrier};

#[path = "support/legacy_presets.rs"]
mod legacy_presets;
#[path = "support/legacy_favorites.rs"]
mod legacy_favorites;

#[test]
fn scoped_favorites_survive_restart_copy_and_profile_deletion() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let database = directory.path().join("project.sqlite");
    let data = Connection::open(&database).unwrap();
    data.execute_batch("CREATE TABLE data (n INTEGER); CREATE VIEW report AS SELECT n FROM data;")
        .unwrap();
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("original").unwrap();
    let other = store.create_project("other").unwrap();
    let sqlite = store
        .create_sqlite_profile(&project.id, "sqlite", database.to_str().unwrap(), "DEV")
        .unwrap();
    let postgres = store
        .create_postgres_profile(
            &project.id,
            PostgresProfileInput {
                name: "postgres".into(),
                host: "db.example.test".into(),
                port: 5432,
                database: "db".into(),
                username: "reader".into(),
                environment: "PROD".into(),
                ca_path: None,
            },
        )
        .unwrap();
    let ssh = store
        .create_ssh_profile(
            &project.id,
            SshProfileInput {
                name: "ssh".into(),
                host: "ssh.example.test".into(),
                port: 22,
                username: "operator".into(),
                environment: "STAGING".into(),
            },
        )
        .unwrap();
    let connection = FavoriteTarget::Sqlite {
        profile_id: sqlite.id.clone(),
    };
    let table = FavoriteTarget::SqliteObject {
        profile_id: sqlite.id.clone(),
        object_name: "data".into(),
    };
    let view = FavoriteTarget::SqliteObject {
        profile_id: sqlite.id.clone(),
        object_name: "report".into(),
    };
    let pg = FavoriteTarget::Postgres {
        profile_id: postgres.id.clone(),
    };
    let pg_objects = ["first", "second"].map(|schema_name| FavoriteTarget::PostgresObject {
        profile_id: postgres.id.clone(),
        schema_name: schema_name.into(),
        object_name: "daily".into(),
    });
    let host = FavoriteTarget::Ssh {
        profile_id: ssh.id.clone(),
    };
    let personal = FavoriteScope::Personal;
    let shared = FavoriteScope::Project;
    assert!(store
        .set_workspace_favorite(&other.id, personal, &table, true)
        .is_err());
    assert!(store
        .set_workspace_favorite(
            &project.id,
            personal,
            &FavoriteTarget::SqliteObject {
                profile_id: sqlite.id.clone(),
                object_name: "unknown".into(),
            },
            true
        )
        .is_err());
    for target in [&connection, &table] {
        store
            .set_workspace_favorite(&project.id, personal, target, true)
            .unwrap();
    }
    for target in [&table, &view, &pg, &host, &pg_objects[0], &pg_objects[1]] {
        store
            .set_workspace_favorite(&project.id, shared, target, true)
            .unwrap();
    }
    let barrier = Arc::new(Barrier::new(2));
    std::thread::scope(|threads| {
        for _ in 0..2 {
            threads.spawn(|| {
                barrier.wait();
                store
                    .set_workspace_favorite(&project.id, personal, &table, true)
                    .unwrap();
            });
        }
    });
    store.archive_project(&project.id).unwrap();
    assert!(store.list_workspace_favorites(&project.id).is_err());
    assert!(store
        .set_workspace_favorite(&project.id, shared, &view, false)
        .is_err());
    store.unarchive_project(&project.id).unwrap();
    drop(store);

    let store = Store::open(&metadata).unwrap();
    let original = store.list_workspace_favorites(&project.id).unwrap();
    assert_eq!(original.len(), 8);
    assert_eq!(
        original
            .iter()
            .filter(|item| item.scope == personal)
            .count(),
        2
    );
    let copy = store.duplicate_project(&project.id, "copy").unwrap();
    let sqlite_copy = &store.list_profiles(&copy.id).unwrap()[0];
    let pg_copy = &store.list_postgres_profiles(&copy.id).unwrap()[0];
    let ssh_copy = &store.list_ssh_profiles(&copy.id).unwrap()[0];
    let copied = store.list_workspace_favorites(&copy.id).unwrap();
    assert!(copied.iter().all(|item| item.scope == shared));
    let copied_targets: Vec<_> = copied.into_iter().map(|item| item.target).collect();
    assert_eq!(copied_targets.len(), 6);
    for name in ["data", "report"] {
        assert!(copied_targets.contains(&FavoriteTarget::SqliteObject {
            profile_id: sqlite_copy.id.clone(),
            object_name: name.into(),
        }));
    }
    assert!(copied_targets.contains(&FavoriteTarget::Postgres {
        profile_id: pg_copy.id.clone()
    }));
    for schema_name in ["first", "second"] {
        assert!(copied_targets.contains(&FavoriteTarget::PostgresObject {
            profile_id: pg_copy.id.clone(),
            schema_name: schema_name.into(),
            object_name: "daily".into(),
        }));
    }
    assert!(copied_targets.contains(&FavoriteTarget::Ssh {
        profile_id: ssh_copy.id.clone()
    }));

    data.execute_batch("DROP VIEW report;").unwrap();
    store
        .set_workspace_favorite(&project.id, shared, &view, false)
        .unwrap();
    assert_eq!(
        store.list_workspace_favorites(&project.id).unwrap().len(),
        7
    );
    store.delete_profile(&sqlite.id).unwrap();
    assert_eq!(
        store.list_workspace_favorites(&project.id).unwrap().len(),
        4
    );
    store
        .delete_postgres_profile(&postgres.id, postgres.revision)
        .unwrap();
    store.delete_ssh_profile(&ssh.id, ssh.revision).unwrap();
    assert!(store
        .list_workspace_favorites(&project.id)
        .unwrap()
        .is_empty());
    assert_eq!(store.list_workspace_favorites(&copy.id).unwrap().len(), 6);
}

#[test]
fn version_twelve_favorites_keep_their_scope_and_identity() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let data = directory.path().join("data.sqlite");
    Connection::open(&data)
        .unwrap()
        .execute_batch("CREATE VIEW report AS SELECT 42 AS value;")
        .unwrap();
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("existing").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "data", data.to_str().unwrap(), "DEV")
        .unwrap();
    let target = FavoriteTarget::SqliteObject {
        profile_id: profile.id,
        object_name: "report".into(),
    };
    store
        .set_workspace_favorite(&project.id, FavoriteScope::Project, &target, true)
        .unwrap();
    drop(store);
    let db = Connection::open(&metadata).unwrap();
    legacy_presets::restore_legacy_preset_schema(&db, false);
    legacy_favorites::restore_legacy_favorite_schema(&db, false);
    db.execute_batch(
        "DROP TABLE dictionary_runs; DROP TABLE dictionary_plans; DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans; DROP TABLE sql_parameter_sets; DROP TABLE workspace_group_members; DROP TABLE workspace_sql_scripts; DROP TABLE native_db_profiles; DROP TABLE mysql_profiles; DROP TABLE redis_profiles;
         ALTER TABLE sql_templates DROP COLUMN dialect;
         PRAGMA user_version=12;",
    )
    .unwrap();
    drop(db);

    let migrated = Store::open(&metadata).unwrap();
    let saved = migrated.list_workspace_favorites(&project.id).unwrap();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].scope, FavoriteScope::Project);
    assert_eq!(saved[0].target, target);
    let backup = std::fs::read_dir(directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.to_string_lossy().contains(".v12-"))
        .unwrap();
    let backup = Connection::open(backup).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        backup
            .query_row("SELECT object_name FROM workspace_favorites", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        "report"
    );
}

#[test]
fn version_fifty_three_keeps_postgres_object_names_and_order() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("existing").unwrap();
    let profile = store.create_postgres_profile(&project.id, PostgresProfileInput {
        name: "warehouse".into(), host: "db.example.test".into(), port: 5432, database: "db".into(),
        username: "reader".into(), environment: "DEV".into(), ca_path: None,
    }).unwrap();
    for schema in ["공유 스키마", "private"] {
        store.set_workspace_favorite(&project.id, FavoriteScope::Project, &FavoriteTarget::PostgresObject {
            profile_id: profile.id.clone(), schema_name: schema.into(), object_name: "daily".into(),
        }, true).unwrap();
    }
    let before = store.list_workspace_favorites(&project.id).unwrap();
    let db = Connection::open(&metadata).unwrap();
    legacy_favorites::restore_legacy_favorite_schema(&db, true);
    db.execute_batch("PRAGMA user_version=53;").unwrap();
    drop(db);
    let migrated = Store::open_existing(&metadata).unwrap();
    assert_eq!(migrated.list_workspace_favorites(&project.id).unwrap(), before);
}

#[test]
fn version_fifty_four_preserves_engine_favorites_when_adding_folders() {
    use stackport_core::{MongoSettings, MysqlSettings};

    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("기존 프로젝트").unwrap();
    let mysql = store.create_mysql_profile(&project.id, MysqlSettings {
        name: "주문".into(), host: "localhost".into(), port: 3306, database: Some("orders".into()),
        username: "reader".into(), environment: "DEV".into(), tls: true,
        ca_path: None, client_certificate_path: None, client_key_path: None,
    }).unwrap();
    let mongo = store.create_mongo_profile(&project.id, MongoSettings {
        name: "문서".into(), uri: "mongodb://localhost:27017/records?directConnection=true".into(),
        username: None, auth_database: None, environment: "DEV".into(), tls: true, ca_path: None,
    }).unwrap();
    for (scope, target) in [
        (FavoriteScope::Personal, FavoriteTarget::Mysql { profile_id: mysql.id }),
        (FavoriteScope::Project, FavoriteTarget::Mongodb { profile_id: mongo.id }),
    ] {
        store.set_workspace_favorite(&project.id, scope, &target, true).unwrap();
    }
    let before = store.list_workspace_favorites(&project.id).unwrap();
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("CREATE TABLE v54_favorites AS
        SELECT project_id, scope, kind, sqlite_id, postgres_id, ssh_id, mysql_id, redis_id, native_id, schema_name, object_name
        FROM workspace_favorites ORDER BY rowid;
        DROP TABLE workspace_favorites;
        ALTER TABLE v54_favorites RENAME TO workspace_favorites;
        CREATE INDEX workspace_favorite_native_ref ON workspace_favorites(native_id);
        PRAGMA user_version=54;").unwrap();
    drop(db);

    let migrated = Store::open_existing(&metadata).unwrap();
    assert_eq!(migrated.list_workspace_favorites(&project.id).unwrap(), before);
    let folder = migrated.create_database_folder(&project.id, None, "서버").unwrap();
    let target = FavoriteTarget::DatabaseFolder { folder_id: folder.id.clone() };
    migrated.set_workspace_favorite(&project.id, FavoriteScope::Project, &target, true).unwrap();
    assert_eq!(migrated.list_workspace_favorites(&project.id).unwrap().last().unwrap().target, target);
    migrated.delete_database_folder(&project.id, &folder.id, folder.revision).unwrap();
    assert_eq!(migrated.list_workspace_favorites(&project.id).unwrap(), before);
}

#[test]
fn version_fifty_five_preserves_folders_and_network_objects_follow_scope_and_profile() {
    use stackport_core::{MongoSettings, MysqlSettings};

    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("원본").unwrap();
    let other = store.create_project("다른 프로젝트").unwrap();
    let mysql = store.create_mysql_profile(&project.id, MysqlSettings {
        name: "주문".into(), host: "localhost".into(), port: 3306, database: Some("orders".into()),
        username: "reader".into(), environment: "PROD".into(), tls: true,
        ca_path: None, client_certificate_path: None, client_key_path: None,
    }).unwrap();
    let mongo = store.create_mongo_profile(&project.id, MongoSettings {
        name: "문서".into(), uri: "mongodb://localhost:27017/records?directConnection=true".into(),
        username: None, auth_database: None, environment: "PROD".into(), tls: true, ca_path: None,
    }).unwrap();
    let folder = store.create_database_folder(&project.id, None, "문서 서버").unwrap();
    let folder = FavoriteTarget::DatabaseFolder { folder_id: folder.id };
    let personal = FavoriteScope::Personal;
    let shared = FavoriteScope::Project;
    store.set_workspace_favorite(&project.id, personal, &folder, true).unwrap();
    let before = store.list_workspace_favorites(&project.id).unwrap();
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("PRAGMA user_version=55;").unwrap();
    drop(db);

    let store = Store::open_existing(&metadata).unwrap();
    assert_eq!(store.list_workspace_favorites(&project.id).unwrap(), before);
    let mysql_target = |id: &str, schema: &str| FavoriteTarget::MysqlObject {
        profile_id: id.into(), schema_name: schema.into(), object_name: "daily".into(),
    };
    let mongo_target = |id: &str| FavoriteTarget::MongodbObject {
        profile_id: id.into(), schema_name: "records".into(), object_name: "daily".into(),
    };
    assert!(store.set_workspace_favorite(&other.id, shared, &mysql_target(&mysql.id, "orders"), true).is_err());
    assert!(store.set_workspace_favorite(&project.id, shared, &mysql_target(&mysql.id, ""), true).is_err());
    for (scope, target) in [
        (shared, mysql_target(&mysql.id, "orders")),
        (personal, mysql_target(&mysql.id, "archive")),
        (shared, mongo_target(&mongo.id)),
    ] {
        store.set_workspace_favorite(&project.id, scope, &target, true).unwrap();
    }
    let copy = store.duplicate_project(&project.id, "복제본").unwrap();
    let copy_mysql = store.list_mysql_profiles(&copy.id).unwrap().remove(0);
    let copy_mongo = store.list_mongo_profiles(&copy.id).unwrap().remove(0);
    let copied = store.list_workspace_favorites(&copy.id).unwrap();
    assert_eq!(copied.len(), 2);
    assert!(copied.iter().all(|item| item.scope == shared));
    assert!(copied.iter().any(|item| item.target == mysql_target(&copy_mysql.id, "orders")));
    assert!(copied.iter().any(|item| item.target == mongo_target(&copy_mongo.id)));
    store.delete_mysql_profile(&mysql.id, mysql.revision).unwrap();
    store.delete_mongo_profile(&mongo.id, mongo.revision).unwrap();
    assert_eq!(store.list_workspace_favorites(&project.id).unwrap(), before);
    assert_eq!(store.list_workspace_favorites(&copy.id).unwrap(), copied);
}

#[test]
fn version_fifty_six_keeps_existing_objects_and_native_favorites_remap_by_engine_and_schema() {
    use stackport_core::{oracle, snowflake, sql_server, MysqlSettings, NativeRelationalEngine};
    use NativeRelationalEngine::{Oracle, Snowflake, SqlServer};

    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("favorites").unwrap();
    let mysql = store.create_mysql_profile(&project.id, MysqlSettings {
        name: "MySQL".into(), host: "localhost".into(), port: 3306, database: Some("orders".into()),
        username: "reader".into(), environment: "DEV".into(), tls: true,
        ca_path: None, client_certificate_path: None, client_key_path: None,
    }).unwrap();
    let existing = FavoriteTarget::MysqlObject { profile_id: mysql.id, schema_name: "orders".into(), object_name: "daily".into() };
    let personal = FavoriteScope::Personal;
    let shared = FavoriteScope::Project;
    store.set_workspace_favorite(&project.id, personal, &existing, true).unwrap();
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("PRAGMA user_version=56;").unwrap();
    drop(db);
    let store = Store::open_existing(&metadata).unwrap();
    assert_eq!(store.list_workspace_favorites(&project.id).unwrap()[0].target, existing);

    let sql_server = store.create_sql_server_profile(&project.id, sql_server::ProfileSettings {
        name: "SQL Server".into(), host: "localhost".into(), port: 1433, database: "demo".into(),
        authentication: sql_server::Authentication::SqlLogin, username: Some("reader".into()),
        encryption: sql_server::Encryption::Required, ca_path: None, environment: "DEV".into(),
    }).unwrap();
    let oracle = store.create_oracle_profile(&project.id, oracle::ProfileSettings {
        name: "Oracle".into(), host: "localhost".into(), port: 2484, service: "FREEPDB1".into(),
        target: oracle::Target::ServiceName, username: "reader".into(), transport: oracle::Transport::Tcps,
        ca_path: None, environment: "DEV".into(),
    }).unwrap();
    let snowflake = store.create_snowflake_profile(&project.id, snowflake::ProfileSettings {
        name: "Snowflake".into(), host: "fixture.snowflakecomputing.com".into(), database: "DEMO".into(),
        warehouse: None, role: None, auth: snowflake::Auth::Pat, environment: "DEV".into(),
    }).unwrap();
    let target = |engine, id: &str, schema: &str| FavoriteTarget::NativeRelationalObject {
        engine, profile_id: id.into(), schema_name: schema.into(), object_name: "Daily".into(),
    };
    assert!(store.set_workspace_favorite(&project.id, shared, &target(Oracle, &sql_server.id, "report"), true).is_err());
    for (engine, id) in [(SqlServer, &sql_server.id), (Oracle, &oracle.id), (Snowflake, &snowflake.id)] {
        store.set_workspace_favorite(&project.id, personal, &target(engine, id, "archive"), true).unwrap();
        store.set_workspace_favorite(&project.id, shared, &target(engine, id, "report"), true).unwrap();
    }
    let copy = store.duplicate_project(&project.id, "copy").unwrap();
    let copied = store.list_workspace_favorites(&copy.id).unwrap();
    assert_eq!(copied.len(), 3);
    let copied_ids = [
        (SqlServer, store.list_sql_server_profiles(&copy.id).unwrap().remove(0).id),
        (Oracle, store.list_oracle_profiles(&copy.id).unwrap().remove(0).id),
        (Snowflake, store.list_snowflake_profiles(&copy.id).unwrap().remove(0).id),
    ];
    for (engine, id) in copied_ids {
        assert!(copied.iter().any(|item| item.scope == shared && item.target == target(engine, &id, "report")));
    }
    store.delete_snowflake_profile(&snowflake.id, snowflake.revision).unwrap();
    assert_eq!(store.list_workspace_favorites(&project.id).unwrap().len(), 5);
    assert_eq!(store.list_workspace_favorites(&copy.id).unwrap(), copied);
}

#[test]
fn version_fifty_eight_adds_backup_favorites_without_copying_operational_plans() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let source = directory.path().join("source.sqlite");
    Connection::open(&source).unwrap().execute_batch("CREATE TABLE data (id INTEGER PRIMARY KEY);").unwrap();
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("backup source").unwrap();
    let sqlite = store.create_sqlite_profile(&project.id, "Daily", source.to_str().unwrap(), "DEV").unwrap();
    store.save_sqlite_backup_plan(&sqlite.id, serde_json::from_value(serde_json::json!({
        "directory": directory.path(), "prefix": "daily", "retention_days": 7,
    })).unwrap()).unwrap();
    let connection = FavoriteTarget::Sqlite { profile_id: sqlite.id.clone() };
    let scope = FavoriteScope::Project;
    store.set_workspace_favorite(&project.id, scope, &connection, true).unwrap();
    let before = store.list_workspace_favorites(&project.id).unwrap();
    drop(store);
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("DROP TABLE workspace_task_favorites; PRAGMA user_version = 58;").unwrap();
    drop(db);

    let store = Store::open_existing(&metadata).unwrap();
    assert_eq!(store.list_workspace_favorites(&project.id).unwrap(), before);
    let plan = FavoriteTarget::BackupPlan { profile_id: sqlite.id };
    store.set_workspace_favorite(&project.id, scope, &plan, true).unwrap();
    let detail = store.resolve_workspace_task_favorite(&project.id, scope, &plan).unwrap();
    assert_eq!(detail.name, "Daily");
    assert_eq!(detail.engine.as_deref(), Some("sqlite"));
    let duplicate = store.duplicate_project(&project.id, "copy").unwrap();
    let copied = store.list_workspace_favorites(&duplicate.id).unwrap();
    assert_eq!(copied.len(), 1);
    assert!(matches!(copied[0].target, FavoriteTarget::Sqlite { .. }));
    assert!(store.resolve_workspace_task_favorite(&duplicate.id, scope, &plan).is_err());
}

#[test]
fn version_eleven_keeps_query_presets_and_gets_a_verified_backup() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("existing").unwrap();
    let data = directory.path().join("data.sqlite");
    Connection::open(&data)
        .unwrap()
        .execute_batch("CREATE TABLE data (n INTEGER);")
        .unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "data", data.to_str().unwrap(), "DEV")
        .unwrap();
    let target = TableQueryTarget::Sqlite {
        profile_id: profile.id,
        object: "data".into(),
    };
    store.write_table_query_preset(&target, TableQueryPresetWrite::Create {
        name: "Existing sort".into(),
        clauses: serde_json::from_str(r#"{"conjunction":"all","filters":[],"sort":[{"column":"n","direction":"asc","nulls":"last"}]}"#).unwrap(),
    }).unwrap();
    let preset = store
        .list_table_query_presets(&target)
        .unwrap()
        .pop()
        .unwrap();
    drop(store);
    let db = Connection::open(&metadata).unwrap();
    legacy_presets::restore_legacy_preset_schema(&db, false);
    db.execute_batch("DROP TABLE dictionary_runs; DROP TABLE dictionary_plans; DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans; DROP TABLE sql_parameter_sets; DROP TABLE workspace_favorites; DROP TABLE workspace_group_members; DROP TABLE workspace_sql_scripts; DROP TABLE native_db_profiles; DROP TABLE mysql_profiles; DROP TABLE redis_profiles; ALTER TABLE sql_templates DROP COLUMN dialect; PRAGMA user_version=11;")
        .unwrap();
    drop(db);

    let migrated = Store::open(&metadata).unwrap();
    assert_eq!(migrated.list_projects().unwrap(), [project.clone()]);
    assert_eq!(
        migrated.list_table_query_presets(&target).unwrap()[0].id,
        preset.id
    );
    assert!(migrated
        .list_workspace_favorites(&project.id)
        .unwrap()
        .is_empty());
    let mut backups = std::fs::read_dir(directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.to_string_lossy().contains(".v11-"));
    let backup = backups.next().unwrap();
    assert!(backups.next().is_none());
    let backup = Connection::open(backup).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, u32>(0))
            .unwrap(),
        11
    );
    assert_eq!(
        backup
            .pragma_query_value(None, "integrity_check", |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    let saved: String = backup
        .query_row("SELECT id FROM table_query_presets", [], |row| row.get(0))
        .unwrap();
    assert_eq!(saved, preset.id);
}

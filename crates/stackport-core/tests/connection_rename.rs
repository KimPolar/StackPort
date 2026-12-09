use rusqlite::Connection;
use stackport_core::{
    ConnectionName, ConnectionProfileTarget as Target, ConnectionRename,
    DatabaseFolderEngine as Engine, MongoSettings, PostgresProfileInput, SshProfileInput, Store,
};

fn database(engine: Engine, id: &str) -> Target {
    Target::Database {
        engine,
        id: id.into(),
    }
}

fn rename(current: &ConnectionName, name: &str) -> ConnectionRename {
    ConnectionRename {
        current: current.clone(),
        name: name.into(),
    }
}

#[test]
fn renames_mixed_connections_and_allows_swapping_unique_names() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Workspace").unwrap().id;
    let other = store.create_project("Other").unwrap().id;
    let file = temp.path().join("source.sqlite");
    Connection::open(&file)
        .unwrap()
        .execute_batch("CREATE TABLE sample (id INTEGER)")
        .unwrap();
    let sqlite = store
        .create_sqlite_profile(&project, "Local", file.to_str().unwrap(), "DEV")
        .unwrap();
    let postgres = |name: &str| {
        store
            .create_postgres_profile(
                &project,
                PostgresProfileInput {
                    name: name.into(),
                    host: "127.0.0.1".into(),
                    port: 5432,
                    database: "sample".into(),
                    username: "fixture".into(),
                    environment: "DEV".into(),
                    ca_path: None,
                },
            )
            .unwrap()
    };
    let first = postgres("First");
    let second = postgres("Second");
    let occupied = postgres("Occupied");
    let mongo = store
        .create_mongo_profile(
            &project,
            MongoSettings {
                name: "Mongo".into(),
                uri: "mongodb://127.0.0.1:27017".into(),
                username: None,
                auth_database: None,
                environment: "DEV".into(),
                tls: false,
                ca_path: None,
            },
        )
        .unwrap();
    let ssh = store
        .create_ssh_profile(
            &project,
            SshProfileInput {
                name: "Server".into(),
                host: "127.0.0.1".into(),
                port: 22,
                username: "fixture".into(),
                environment: "PROD".into(),
            },
        )
        .unwrap();
    let targets = [
        database(Engine::Sqlite, &sqlite.id),
        database(Engine::Postgres, &first.id),
        database(Engine::Postgres, &second.id),
        database(Engine::Mongo, &mongo.id),
        Target::Ssh { id: ssh.id.clone() },
    ];
    assert!(store.list_connection_names(&other, &targets).is_err());
    assert!(store
        .list_connection_names(&project, &[database(Engine::SqlServer, &mongo.id)])
        .is_err());
    assert!(store
        .list_connection_names(&project, &[targets[0].clone(), targets[0].clone()])
        .is_err());
    let reviewed = store.list_connection_names(&project, &targets).unwrap();
    let conflict = [
        rename(&reviewed[0], "Renamed local"),
        rename(&reviewed[1], "occupied"),
    ];
    assert!(store
        .rename_connections(&project, &conflict)
        .unwrap_err()
        .contains("이미 있습니다"));
    assert_eq!(
        store.list_connection_names(&project, &targets).unwrap(),
        reviewed
    );
    assert!(store
        .list_audit_events(None)
        .unwrap()
        .events
        .iter()
        .all(|event| event.operation != "connection.rename"));

    let edits: Vec<_> = reviewed
        .iter()
        .zip([
            "  Local renamed  ",
            "Second",
            "First",
            "Mongo renamed",
            "Server renamed",
        ])
        .map(|(current, name)| rename(current, name))
        .collect();
    let renamed = store.rename_connections(&project, &edits).unwrap();
    assert_eq!(
        renamed
            .iter()
            .map(|row| row.name.as_str())
            .collect::<Vec<_>>(),
        [
            "Local renamed",
            "Second",
            "First",
            "Mongo renamed",
            "Server renamed"
        ]
    );
    assert_eq!(store.list_profiles(&project).unwrap()[0].path, sqlite.path);
    let new_mongo = store.mongo_profile(&mongo.id, mongo.revision + 1).unwrap();
    assert_eq!(new_mongo.settings.name, "Mongo renamed");
    assert_eq!(new_mongo.settings.uri, mongo.settings.uri);
    assert_eq!(store.postgres_profile(&occupied.id).unwrap(), occupied);
    let new_ssh = store.ssh_profile(&ssh.id).unwrap();
    assert_eq!(new_ssh.revision, ssh.revision + 1);
    assert_eq!(new_ssh.environment, "PROD");
    assert_eq!(new_ssh.host, ssh.host);
    assert!(store
        .rename_connections(&project, &edits)
        .unwrap_err()
        .contains("변경되었습니다"));
    assert!(store
        .rename_connections(&project, &[rename(&renamed[1], " ")])
        .is_err());
    assert!(store
        .rename_connections(&project, &[rename(&renamed[1], "Second")])
        .unwrap()
        .is_empty());
    let audits = store
        .list_audit_events(None)
        .unwrap()
        .events
        .into_iter()
        .filter(|event| event.operation == "connection.rename")
        .collect::<Vec<_>>();
    assert_eq!(audits.len(), 5);
    assert!(audits.iter().all(
        |event| event.correlation_id == audits[0].correlation_id && event.object_name.is_none()
    ));
    assert_eq!(
        store.list_connection_names(&project, &targets).unwrap(),
        renamed
    );
    store.archive_project(&project).unwrap();
    assert!(store
        .rename_connections(&project, &[rename(&renamed[0], "Archived")])
        .is_err());
}

use rusqlite::Connection;
use stackport_core::{
    DatabaseFolderEngine, FavoriteTarget, SshProfileInput, Store, WorkspaceGroupWrite,
};

#[test]
fn groups_classify_and_copy_connections_and_objects_without_moving_them() {
    let directory = tempfile::tempdir().unwrap();
    let metadata = directory.path().join("metadata.sqlite");
    let source_db = directory.path().join("source.sqlite");
    let db = Connection::open(&source_db).unwrap();
    db.execute_batch(
        r#"CREATE TABLE items(value TEXT); CREATE VIEW "보고서 ""일일""" AS SELECT value FROM items;"#,
    )
    .unwrap();
    drop(db);

    let store = Store::open(&metadata).unwrap();
    let project = store.create_project("project").unwrap();
    let other = store.create_project("other").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "Database", source_db.to_str().unwrap(), "DEV")
        .unwrap();
    let ssh = store
        .create_ssh_profile(
            &project.id,
            SshProfileInput {
                name: "SSH".into(),
                host: "localhost".into(),
                port: 22,
                username: "fixture".into(),
                environment: "DEV".into(),
            },
        )
        .unwrap();
    let folder = store
        .create_database_folder(&project.id, None, "Physical")
        .unwrap();
    store
        .move_database_connection(
            &project.id,
            DatabaseFolderEngine::Sqlite,
            &profile.id,
            None,
            Some(&folder.id),
        )
        .unwrap();
    drop(store);

    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("DROP TABLE workspace_group_members; DROP TABLE workspace_groups; PRAGMA user_version = 61;").unwrap();
    drop(db);
    let store = Store::open(&metadata).unwrap();
    let create = |project: &str, name: &str| {
        store.write_workspace_group(project, WorkspaceGroupWrite::Create { name: name.into() })
    };
    create(&project.id, "Review").unwrap();
    create(&project.id, "Shared").unwrap();
    assert!(create(&project.id, "review").is_err());
    create(&other.id, "Review").unwrap();
    let foreign = store.list_workspace_groups(&other.id).unwrap().remove(0).id;
    let groups = store.list_workspace_groups(&project.id).unwrap();
    let [review, shared] = groups.as_slice() else {
        panic!("expected the two named groups");
    };
    let connection = FavoriteTarget::Sqlite {
        profile_id: profile.id.clone(),
    };
    let object = FavoriteTarget::SqliteObject {
        profile_id: profile.id.clone(),
        object_name: "보고서 \"일일\"".into(),
    };
    let host = FavoriteTarget::Ssh { profile_id: ssh.id };
    let both = [review.id.clone(), shared.id.clone()];
    store
        .change_workspace_group_memberships(&project.id, &connection, &both, &[])
        .unwrap();
    store
        .change_workspace_group_memberships(&project.id, &object, &both, &[])
        .unwrap();
    store
        .change_workspace_group_memberships(&project.id, &host, &both[..1], &[])
        .unwrap();
    assert!(store
        .change_workspace_group_memberships(
            &project.id,
            &connection,
            &[foreign.clone()],
            &both[..1]
        )
        .is_err());
    assert!(store
        .change_workspace_group_memberships(&other.id, &connection, &[foreign], &[])
        .is_err());
    assert!(store
        .change_workspace_group_memberships(
            &project.id,
            &FavoriteTarget::SqliteObject {
                profile_id: profile.id.clone(),
                object_name: "missing".into()
            },
            &both,
            &[]
        )
        .is_err());
    let groups = store.list_workspace_groups(&project.id).unwrap();
    assert_eq!(
        groups[0].members,
        [connection.clone(), object.clone(), host]
    );
    assert_eq!(groups[1].members, [connection.clone(), object.clone()]);
    let layout = store.database_folders(&project.id).unwrap();
    assert_eq!(layout.placements[0].folder_id, folder.id);

    let copied = store.duplicate_project(&project.id, "Copy").unwrap();
    let copied_groups = store.list_workspace_groups(&copied.id).unwrap();
    assert_eq!(
        copied_groups
            .iter()
            .map(|g| (&g.name, g.members.len()))
            .collect::<Vec<_>>(),
        groups
            .iter()
            .map(|g| (&g.name, g.members.len()))
            .collect::<Vec<_>>()
    );
    assert_ne!(copied_groups[0].id, groups[0].id);
    let copied_profile = store.list_profiles(&copied.id).unwrap().remove(0);
    let copied_object = FavoriteTarget::SqliteObject {
        profile_id: copied_profile.id.clone(),
        object_name: "보고서 \"일일\"".into(),
    };
    assert!(copied_groups[0].members.contains(&copied_object));
    store
        .change_workspace_group_memberships(
            &copied.id,
            &copied_object,
            &[],
            &[copied_groups[0].id.clone()],
        )
        .unwrap();
    assert_eq!(
        store.list_workspace_groups(&copied.id).unwrap()[0]
            .members
            .len(),
        2
    );

    let review = &groups[0];
    store
        .write_workspace_group(
            &project.id,
            WorkspaceGroupWrite::Rename {
                id: review.id.clone(),
                revision: review.revision,
                name: "Updated".into(),
            },
        )
        .unwrap();
    assert!(store
        .write_workspace_group(
            &project.id,
            WorkspaceGroupWrite::Delete {
                id: review.id.clone(),
                revision: review.revision,
            }
        )
        .is_err());
    store
        .write_workspace_group(
            &project.id,
            WorkspaceGroupWrite::Delete {
                id: review.id.clone(),
                revision: review.revision + 1,
            },
        )
        .unwrap();
    assert_eq!(store.list_profiles(&project.id).unwrap().len(), 1);
    assert_eq!(store.list_ssh_profiles(&project.id).unwrap().len(), 1);
    assert_eq!(
        store.list_workspace_groups(&project.id).unwrap()[0].members,
        [connection, object]
    );
    store.delete_profile(&profile.id).unwrap();
    assert!(store.list_workspace_groups(&project.id).unwrap()[0]
        .members
        .is_empty());
    assert!(source_db.is_file());
}

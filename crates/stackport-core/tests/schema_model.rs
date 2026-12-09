use serde_json::json;
use stackport_core::{ModelDefinition, Store};

fn document(name: &str) -> ModelDefinition {
    serde_json::from_value(json!({
        "format": 1, "name": name, "kind": "logical",
        "entities": [{
            "id": "10000000-0000-4000-8000-000000000001", "name": "orders",
            "columns": [{
                "id": "20000000-0000-4000-8000-000000000001", "name": "order_id",
                "data_type": "INTEGER", "required": true, "primary_key": true
            }]
        }],
        "relationships": []
    }))
    .unwrap()
}

#[test]
fn model_versions_keep_scope_and_resolve_draft_conflicts() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace.sqlite");
    let store = Store::open(&workspace).unwrap();
    let other_window = Store::open(&workspace).unwrap();
    let project = store.create_project("Design").unwrap().id;
    let other = store.create_project("Other").unwrap().id;
    let id = store
        .create_schema_model(&project, document("Orders"))
        .unwrap();
    assert!(store.open_schema_model(&other, &id).is_err());
    assert!(store.list_schema_models(&other).unwrap().is_empty());

    let incomplete = document("");
    let stamp = store
        .save_schema_model_draft(&project, &id, 1, None, Some(incomplete))
        .unwrap()
        .unwrap();
    assert!(other_window
        .save_schema_model_draft(&project, &id, 1, None, None)
        .is_err());
    assert!(store
        .save_schema_model(&project, &id, 1, Some(&stamp), document(""))
        .is_err());

    let opened = other_window.open_schema_model(&project, &id).unwrap();
    assert_eq!(opened.document.name, "Orders");
    assert_eq!(opened.draft.unwrap().document.name, "");
    assert!(store.list_schema_models(&project).unwrap()[0].has_draft);

    assert_eq!(
        store
            .save_schema_model(&project, &id, 1, Some(&stamp), document("Orders v2"))
            .unwrap(),
        2
    );
    assert!(other_window
        .save_schema_model(&project, &id, 1, Some(&stamp), document("Stale"))
        .is_err());
    assert!(store
        .open_schema_model(&project, &id)
        .unwrap()
        .draft
        .is_none());
    assert_eq!(
        store
            .read_schema_model_version(&project, &id, 1)
            .unwrap()
            .name,
        "Orders"
    );

    let stamp = store
        .save_schema_model_draft(&project, &id, 2, None, Some(document("Pending")))
        .unwrap()
        .unwrap();
    let duplicate = store.duplicate_project(&project, "Copy").unwrap().id;
    let copy = store.list_schema_models(&duplicate).unwrap().pop().unwrap();
    assert_ne!(copy.id, id);
    assert!(!copy.has_draft);
    assert_eq!(
        store
            .list_schema_model_versions(&duplicate, &copy.id)
            .unwrap()
            .len(),
        2
    );
    assert!(other_window
        .delete_schema_model(&project, &id, 2, None)
        .is_err());
    store
        .delete_schema_model(&project, &id, 2, Some(&stamp))
        .unwrap();
    assert!(store.list_schema_models(&project).unwrap().is_empty());
    assert!(store.open_schema_model(&duplicate, &copy.id).is_ok());
    store.delete_project(&duplicate).unwrap();

    let raw = rusqlite::Connection::open(workspace).unwrap();
    for table in [
        "schema_models",
        "schema_model_versions",
        "schema_model_drafts",
    ] {
        let count: i64 = raw
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0);
    }
}

#[test]
fn upgrades_a_v67_workspace_before_storing_models() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace.sqlite");
    let project = Store::open(&workspace)
        .unwrap()
        .create_project("Existing")
        .unwrap()
        .id;
    let raw = rusqlite::Connection::open(&workspace).unwrap();
    raw.execute_batch("DROP TABLE schema_model_drafts; DROP TABLE schema_model_versions; DROP TABLE schema_models;
        PRAGMA user_version=67;").unwrap();
    drop(raw);
    let store = Store::open(&workspace).unwrap();
    assert!(store.list_schema_models(&project).unwrap().is_empty());
    assert!(store
        .create_schema_model(&project, document("Drafting"))
        .is_ok());
    assert!(directory.path().read_dir().unwrap().flatten().any(|entry| {
        entry
            .file_name()
            .to_string_lossy()
            .starts_with("workspace.sqlite.v67-")
    }));
}

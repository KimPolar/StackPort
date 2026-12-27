use serde_json::json;
use stackport_core::{preview_schema_model_ddl, render_model_dictionary, ModelDefinition, ModelDictionaryFormat, ModelEngine, Store};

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
fn mysql_family_models_preserve_case_sensitive_tables_and_round_trip_through_archives() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace.sqlite");
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("Physical models").unwrap().id;
    let existing = store.create_schema_model(&project, document("Existing")).unwrap();
    drop(store);
    rusqlite::Connection::open(&workspace).unwrap().pragma_update(None, "user_version", 72).unwrap();
    let store = Store::open(&workspace).unwrap();
    assert_eq!(store.open_schema_model(&project, &existing).unwrap().document, document("Existing"));
    let connection = rusqlite::Connection::open(&workspace).unwrap();
    assert_eq!(connection.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 81);
    assert!(std::fs::read_dir(directory.path()).unwrap().flatten()
        .any(|entry| entry.file_name().to_string_lossy().starts_with("workspace.sqlite.v72-")));

    for (name, engine) in [("MySQL", ModelEngine::Mysql), ("MariaDB", ModelEngine::MariaDb)] {
        let mut model = document(name);
        model.engine = Some(engine);
        let entity = &mut model.entities[0];
        entity.schema = Some("sales".into());
        entity.columns[0].data_type = format!("ENUM('{}')", "x".repeat(300));
        let mut distinct = serde_json::to_value(&*entity).unwrap();
        distinct["id"] = json!(uuid::Uuid::new_v4());
        distinct["name"] = json!("Orders");
        distinct["columns"][0]["id"] = json!(uuid::Uuid::new_v4());
        model.entities.push(serde_json::from_value(distinct).unwrap());
        let mut duplicate = serde_json::to_value(&model.entities[1].columns[0]).unwrap();
        duplicate["id"] = json!(uuid::Uuid::new_v4());
        duplicate["name"] = json!("ORDER_ID");
        model.entities[1].columns.push(serde_json::from_value(duplicate).unwrap());
        assert!(model.validate_for_save().unwrap_err().contains("중복된 속성"));
        model.entities[1].columns.pop();
        let ddl = serde_json::to_value(preview_schema_model_ddl(&model, engine).unwrap()).unwrap();
        assert!(ddl["sql"].as_str().unwrap().contains("ENGINE=InnoDB"));

        let expected = serde_json::to_string(&model).unwrap();
        let id = store.create_schema_model(&project, model).unwrap();
        let path = directory.path().join(format!("{name}.spmodel.json"));
        let path = path.to_str().unwrap();
        store.export_model_archive(&project, &id, 1, None, None, path).unwrap();
        let preview = serde_json::to_value(stackport_core::preview_model_archive(path).unwrap()).unwrap();
        let copy = store.import_model_archive(&project, path, preview["fingerprint"].as_str().unwrap(), false).unwrap();
        assert_eq!(serde_json::to_string(&store.open_schema_model(&project, &copy).unwrap().document).unwrap(), expected);
    }
}

#[test]
fn persists_diagram_pages_groups_layers_and_draft_and_rejects_invalid_placements() {
    let folder = tempfile::tempdir().unwrap();
    let store = Store::open(&folder.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Diagram").unwrap().id;
    let id = store.create_schema_model(&project, document("Layout")).unwrap();
    let mut version = serde_json::to_value(document("Layout")).unwrap();
    let page = uuid::Uuid::new_v4();
    let other = uuid::Uuid::new_v4();
    let layer = uuid::Uuid::new_v4();
    let group = uuid::Uuid::new_v4();
    let note = uuid::Uuid::new_v4();
    version["format"] = json!(2);
    version["diagram"] = json!({
        "pages": [{"id": page, "name": "Orders"}, {"id": other, "name": "More"}],
        "layers": [{"id": layer, "name": "Review", "visible": false}],
        "groups": [{"id": group, "name": "Entities", "page": page, "color": "blue"}],
        "nodes": [{"entity": version["entities"][0]["id"], "page": page, "x": 210, "y": 360, "color": "teal", "group": group}],
        "notes": [{"id": note, "page": other, "x": 44, "y": 57, "text": "메모\n검토", "color": "amber", "layer": layer}]
    });
    let expected = || serde_json::from_value::<ModelDefinition>(version.clone()).unwrap();
    let mut invalid = version.clone();
    invalid["diagram"]["nodes"][0]["page"] = json!(other);
    let wrong: ModelDefinition = serde_json::from_value(invalid).unwrap();
    assert!(store.save_schema_model_draft(&project, &id, 1, None, Some(wrong)).is_err());
    assert!(store.open_schema_model(&project, &id).unwrap().draft.is_none());
    let stamp = store.save_schema_model_draft(&project, &id, 1, None, Some(expected())).unwrap().unwrap();
    assert_eq!(store.open_schema_model(&project, &id).unwrap().draft.unwrap().document, expected());
    assert_eq!(store.save_schema_model(&project, &id, 1, Some(&stamp), expected()).unwrap(), 2);
    let path = folder.path().join("layout.spmodel.json");
    store.export_model_archive(&project, &id, 2, None, None, path.to_str().unwrap()).unwrap();
    let preview = serde_json::to_value(stackport_core::preview_model_archive(path.to_str().unwrap()).unwrap()).unwrap();
    let copy = store.import_model_archive(&project, path.to_str().unwrap(), preview["fingerprint"].as_str().unwrap(), false).unwrap();
    assert_eq!(store.open_schema_model(&project, &copy).unwrap().document, expected());
}

#[test]
fn dictionary_escapes_comments_and_preserves_primary_key_order() {
    let mut model = document("Orders & details");
    let table = &mut model.entities[0];
    table.primary_key_name = Some("order_pk".into());
    table.columns[0].primary_key_position = Some(2);
    table.columns[0].comment = Some("=<img src=\"example\">\r\n다음 줄 | 주석".into());
    table.columns.push(serde_json::from_value(json!({
        "id": "20000000-0000-4000-8000-000000000002", "name": "tenant", "data_type": "TEXT",
        "required": true, "primary_key": true, "primary_key_position": 1
    })).unwrap());
    let scope = Some(table.id);
    let html = render_model_dictionary(&model, Some(3), scope, ModelDictionaryFormat::Html).unwrap();
    assert_eq!((html.entities, html.columns, html.relationships), (1, 2, 0));
    assert!(html.text.contains("<title>Orders &amp; details 데이터 사전</title>"));
    assert!(html.text.contains("기본 키 · order_pk (tenant, order_id)"));
    assert!(html.text.contains("=&lt;img src=\"example\"&gt;<br>다음 줄 | 주석"));
    let markdown = render_model_dictionary(&model, None, scope, ModelDictionaryFormat::Markdown).unwrap();
    assert!(markdown.text.contains("다음 줄 \\| 주석"));
    let csv = render_model_dictionary(&model, Some(3), scope, ModelDictionaryFormat::Csv).unwrap();
    assert!(csv.text.starts_with('\u{feff}'));
    assert!(csv.text.contains("\"'=<img src=\"\"example\"\">\r\n다음 줄 | 주석\""));
    assert!(render_model_dictionary(&model, Some(3), Some(uuid::Uuid::nil()), ModelDictionaryFormat::Html).is_err());
}

#[test]
fn bulk_review_validates_identity_types_and_comment_removal() {
    let directory = tempfile::tempdir().unwrap();
    let store = Store::open(&directory.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Design").unwrap().id;
    let model = || {
        let mut model = document("Orders");
        model.engine = Some(ModelEngine::Sqlite);
        model.entities[0].columns[0].comment = Some("Original".into());
        model
    };
    let edit = |data_type: &str, comment: Option<&str>| {
        serde_json::from_value(json!({
            "entity": "10000000-0000-4000-8000-000000000001",
            "column": "20000000-0000-4000-8000-000000000001",
            "name": "order_id", "data_type": data_type, "required": true, "comment": comment
        })).unwrap()
    };
    assert!(store.preview_model_bulk_edit(&project, model(), vec![edit("INTEGER, x TEXT", None)]).is_err());
    assert!(store.preview_model_bulk_edit(&project, model(), vec![edit("INT", None), edit("INT", None)]).is_err());
    let cleared = store.preview_model_bulk_edit(&project, model(), vec![edit("INTEGER", Some("\n "))]).unwrap();
    assert!(serde_json::to_value(cleared).unwrap()["document"]["entities"][0]["columns"][0].get("comment").is_none());

    let mut annotated = model();
    annotated.entities[0].columns[0].comment = Some("Title\r\nSELECT 3;\rLast line".into());
    let ddl = serde_json::to_value(preview_schema_model_ddl(&annotated, ModelEngine::Sqlite).unwrap()).unwrap();
    let sql = ddl["sql"].as_str().unwrap();
    assert!(sql.contains("-- Title\n-- SELECT 3;\n-- Last line"));
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(sql).unwrap();
    db.execute("INSERT INTO orders (order_id) VALUES (1)", []).unwrap();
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
    let entry = store.list_schema_models(&project).unwrap().pop().unwrap();
    assert!(entry.has_draft);
    assert_eq!(entry.draft_stamp.as_deref(), Some(stamp.as_str()));
    let stamp = other_window
        .save_schema_model_draft(
            &project,
            &id,
            1,
            Some(&stamp),
            Some(document("Private draft")),
        )
        .unwrap()
        .unwrap();
    let changed = store.list_schema_models(&project).unwrap().pop().unwrap();
    assert_eq!(changed.draft_stamp.as_deref(), Some(stamp.as_str()));
    assert_ne!(entry.draft_stamp, changed.draft_stamp);
    assert_eq!(entry.version.revision, changed.version.revision);
    assert!(!serde_json::to_string(&changed)
        .unwrap()
        .contains("Private draft"));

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
    assert!(copy.draft_stamp.is_none());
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

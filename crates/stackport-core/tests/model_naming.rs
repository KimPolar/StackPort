use serde_json::{json, Value};
use stackport_core::{
    preview_schema_model_ddl, read_schema_model_ddl, ModelDefinition, ModelEngine, Store,
};
use uuid::Uuid;

#[test]
fn naming_policy_migrates_copies_and_rejects_stale_writes() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Project").unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE model_naming_rules; PRAGMA user_version=68;")
        .unwrap();
    drop(db);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.model_naming_rules(&project.id).unwrap().revision, 0);
    let input = || {
        serde_json::from_value(json!({
            "table": {"prefix": "tbl_", "max_chars": 36, "letter_case": "lower"},
            "column": {"suffix": "_id"},
            "key": {"prefix": "key_"}
        }))
        .unwrap()
    };
    assert_eq!(
        store
            .save_model_naming_rules(&project.id, 0, input())
            .unwrap(),
        1
    );
    assert!(store
        .save_model_naming_rules(&project.id, 0, input())
        .unwrap_err()
        .contains("다시 불러온"));
    let clone = store.duplicate_project(&project.id, "Copy").unwrap();
    let cloned = store.model_naming_rules(&clone.id).unwrap();
    assert_eq!(cloned.revision, 1);
    assert_eq!(
        serde_json::to_value(cloned.rules).unwrap()["column"]["suffix"],
        "_id"
    );
    assert_eq!(
        store
            .save_model_naming_rules(&clone.id, 1, serde_json::from_value(json!({})).unwrap())
            .unwrap(),
        2
    );
    let updated = store.model_naming_rules(&project.id).unwrap();
    assert_eq!(
        serde_json::to_value(updated.rules).unwrap()["table"]["prefix"],
        "tbl_"
    );
}

#[test]
fn checks_name_by_object_kind_and_engine() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(&root.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Project").unwrap();
    let settings = serde_json::from_value(json!({
        "table": {"prefix": "tbl_", "max_chars": 20, "letter_case": "lower"},
        "column": {"suffix": "_id"},
        "key": {"prefix": "key_"},
    }))
    .unwrap();
    store
        .save_model_naming_rules(&project.id, 0, settings)
        .unwrap();
    let table = Uuid::new_v4();
    let model: ModelDefinition = serde_json::from_value(json!({
        "format": 2, "kind": "logical", "name": "Names", "relationships": [],
        "entities": [{
            "id": table, "schema": "한".repeat(22), "name": "Order",
            "columns": [{"id": Uuid::new_v4(), "name": "ILIKE", "data_type": "INTEGER", "required": true, "primary_key": true}]
        }]
    })).unwrap();
    let pg = serde_json::to_value(
        store
            .check_model_names(&project.id, &model, ModelEngine::Postgres)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(pg.as_array().unwrap().len(), 4);
    assert_eq!(pg[0]["entity"], table.to_string());
    assert!(pg[0]["messages"][0].as_str().unwrap().contains("66바이트"));
    assert!(pg[1]["messages"]
        .as_array()
        .unwrap()
        .contains(&json!("PostgreSQL 예약어입니다.")));
    assert!(pg[2]["messages"]
        .as_array()
        .unwrap()
        .contains(&json!("PostgreSQL 예약어입니다.")));
    assert_eq!(pg[3]["target"], "primary_key");
    assert_eq!(pg[3]["name"], Value::Null);
    let sqlite = serde_json::to_value(
        store
            .check_model_names(&project.id, &model, ModelEngine::Sqlite)
            .unwrap(),
    )
    .unwrap();
    assert_eq!(sqlite.as_array().unwrap().len(), 3);
    assert!(sqlite[0]["messages"]
        .as_array()
        .unwrap()
        .contains(&json!("SQLite 키워드입니다.")));
    assert!(!sqlite[1]["messages"]
        .as_array()
        .unwrap()
        .contains(&json!("SQLite 키워드입니다.")));
}

#[test]
fn named_constraints_survive_ddl_reading_and_output() {
    let root = tempfile::tempdir().unwrap();
    let file = root.path().join("keys.sql");
    std::fs::write(&file, "CREATE TABLE parent (id INTEGER CONSTRAINT \"Key Parent\" PRIMARY KEY);
      CREATE TABLE child (parent_id INTEGER, CONSTRAINT key_child FOREIGN KEY (parent_id) REFERENCES parent(id));").unwrap();
    let imported = serde_json::to_value(
        read_schema_model_ddl(file.to_str().unwrap(), ModelEngine::Sqlite, None).unwrap(),
    )
    .unwrap();
    assert_eq!(imported["tables"][0]["primary_key_name"], "Key Parent");
    assert_eq!(
        imported["tables"][1]["foreign_keys"][0]["name"],
        "key_child"
    );
    let (parent, child, id, parent_id) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    let model: ModelDefinition = serde_json::from_value(json!({
        "format": 2, "kind": "physical", "name": "Keys",
        "entities": [
            {"id": parent, "name": "parent", "primary_key_name": "Key \"Parent\"",
                "columns": [{"id": id, "name": "id", "data_type": "INTEGER", "required": true, "primary_key": true}]},
            {"id": child, "name": "child",
                "columns": [{"id": parent_id, "name": "parent_id", "data_type": "INTEGER", "required": false, "primary_key": false}]}
        ],
        "relationships": [{"id": Uuid::new_v4(), "source": child, "target": parent, "name": "key_child",
            "cardinality": "many_to_one", "identifying": false, "optional": true,
            "fields": [{"source": parent_id, "target": id}]}],
    })).unwrap();
    let sqlite_ddl =
        serde_json::to_value(preview_schema_model_ddl(&model, ModelEngine::Sqlite).unwrap())
            .unwrap();
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(sqlite_ddl["sql"].as_str().unwrap())
        .unwrap();
    assert!(db
        .execute("INSERT INTO child (parent_id) VALUES (3)", [])
        .is_err());
    let sql = db
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE name='parent'",
            [],
            |row| row.get::<_, String>(0),
        )
        .unwrap();
    assert!(sql.contains("CONSTRAINT \"Key \"\"Parent\"\"\" PRIMARY KEY"));
    let pg_ddl =
        serde_json::to_value(preview_schema_model_ddl(&model, ModelEngine::Postgres).unwrap())
            .unwrap();
    assert!(pg_ddl["sql"]
        .as_str()
        .unwrap()
        .contains("ADD CONSTRAINT \"key_child\" FOREIGN KEY"));
}

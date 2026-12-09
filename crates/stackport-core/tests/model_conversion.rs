use serde_json::{json, Value};
use stackport_core::{
    preview_schema_model_conversion, preview_schema_model_ddl, ModelDefinition, ModelEngine,
};
use uuid::Uuid;

fn field(name: &str, data_type: &str, primary_key: bool, default_sql: Option<&str>) -> Value {
    json!({ "id": Uuid::new_v4(), "name": name, "data_type": data_type, "required": false, "primary_key": primary_key, "default_sql": default_sql })
}

fn table(schema: Option<&str>, name: &str, columns: Vec<Value>) -> Value {
    json!({ "id": Uuid::new_v4(), "schema": schema, "name": name, "columns": columns })
}

fn model(
    engine: Option<ModelEngine>,
    entities: Vec<Value>,
    relationships: Vec<Value>,
) -> ModelDefinition {
    serde_json::from_value(json!({
        "format": if engine.is_none() { 1 } else { 2 },
        "kind": if engine.is_none() { "logical" } else { "physical" },
        "engine": engine, "name": "Source", "entities": entities, "relationships": relationships,
    }))
    .unwrap()
}

#[test]
fn converts_a_logical_model_and_preserves_portable_constraints() {
    let entity = table(
        None,
        "invoice",
        vec![
            field("id", "integer", true, None),
            field("amount", "DECIMAL(12, 3)", false, Some("-12.375")),
            field("label", "VARCHAR(20)", false, Some("'일반'")),
            field("ready", "boolean", false, Some("0")),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(None, vec![entity], vec![]),
        ModelEngine::Postgres,
        vec![],
    )
    .unwrap();
    let document = preview.document.unwrap();
    assert_eq!(document.engine, Some(ModelEngine::Postgres));
    assert_eq!(serde_json::to_value(&document).unwrap()["kind"], "physical");
    let columns = &document.entities[0].columns;
    assert_eq!(
        columns
            .iter()
            .map(|column| column.data_type.as_str())
            .collect::<Vec<_>>(),
        ["BIGINT", "NUMERIC(12,3)", "VARCHAR(20)", "BOOLEAN"]
    );
    assert!(columns[0].required);
    assert_eq!(columns[1].default_sql.as_deref(), Some("-12.375"));
    assert_eq!(columns[2].default_sql.as_deref(), Some("'일반'"));
    assert_eq!(columns[3].default_sql.as_deref(), Some("FALSE"));
    assert!(preview_schema_model_ddl(&document, ModelEngine::Postgres).is_ok());
}

#[test]
fn remaps_postgres_names_and_foreign_keys_and_reports_semantic_losses() {
    let parent = table(
        Some("inventory"),
        "item",
        vec![field("id", "bigserial", true, None)],
    );
    let child = table(
        Some("public"),
        "item",
        vec![
            field("item_id", "bigint", false, None),
            field("visible", "boolean", false, Some("TRUE")),
            field("caption", "text", false, Some("'상태'::text")),
            field("labels", "text[]", false, Some("ARRAY['a']")),
        ],
    );
    let relation = json!({
        "id": Uuid::new_v4(), "source": child["id"], "target": parent["id"], "cardinality": "many_to_one",
        "identifying": false, "optional": true, "on_delete": "CASCADE",
        "fields": [{ "source": child["columns"][0]["id"], "target": parent["columns"][0]["id"] }],
    });
    let source = || {
        model(
            Some(ModelEngine::Postgres),
            vec![parent.clone(), child.clone()],
            vec![relation.clone()],
        )
    };
    let blocked = preview_schema_model_conversion(source(), ModelEngine::Sqlite, vec![]).unwrap();
    assert!(blocked.document.is_none());
    assert!(blocked
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.object == "public.item.labels"));
    let choices = serde_json::from_value(json!([{ "entity": child["id"], "column": child["columns"][3]["id"], "data_type": "TEXT" }])).unwrap();
    let preview = preview_schema_model_conversion(source(), ModelEngine::Sqlite, choices).unwrap();
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.object == "public.item.labels" && issue.message.contains("기본값")));
    let converted = preview.document.unwrap();
    assert_eq!(converted.entities[0].name, "inventory__item");
    assert_eq!(converted.entities[1].name, "item");
    assert_eq!(
        converted.relationships[0].on_delete.as_deref(),
        Some("CASCADE")
    );
    let ddl =
        serde_json::to_value(preview_schema_model_ddl(&converted, ModelEngine::Sqlite).unwrap())
            .unwrap();
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(ddl["sql"].as_str().unwrap()).unwrap();
    db.execute_batch(
        "INSERT INTO inventory__item DEFAULT VALUES; INSERT INTO item (item_id) VALUES (1);",
    )
    .unwrap();
    let value = db
        .query_row("SELECT visible,caption FROM item", [], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .unwrap();
    assert_eq!(value, (1, "상태".into()));
    db.execute("DELETE FROM inventory__item", []).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM item", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn flags_target_name_collisions_and_incomplete_foreign_keys() {
    let a = table(
        Some("public"),
        "Order",
        vec![field("id", "bigint", true, None)],
    );
    let b = table(
        Some("public"),
        "order",
        vec![field("ref", "text", false, None)],
    );
    let blocked = preview_schema_model_conversion(
        model(
            Some(ModelEngine::Postgres),
            vec![a.clone(), b.clone()],
            vec![],
        ),
        ModelEngine::Sqlite,
        vec![],
    )
    .unwrap();
    assert!(blocked.document.is_none());
    assert!(blocked
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.message.contains("이름이 중복")));

    let relation = json!({
        "id": Uuid::new_v4(), "source": b["id"], "target": a["id"], "cardinality": "many_to_many",
        "identifying": false, "optional": true, "fields": [],
    });
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![a, b], vec![relation]),
        ModelEngine::Postgres,
        vec![],
    )
    .unwrap();
    assert!(preview.document.unwrap().relationships.is_empty());
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.message.contains("열 대응이 없는 관계")));
}

#[test]
fn converts_sqlite_affinity_and_reports_rowid_behavior() {
    let table = table(
        None,
        "events",
        vec![
            field("id", "INTEGER", true, None),
            field("label", "VARCHAR(32)", false, Some("'선택'")),
            field("payload", "BLOB", false, None),
            field("score", "FLOATING POINT", false, None),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Sqlite), vec![table], vec![]),
        ModelEngine::Postgres,
        vec![],
    )
    .unwrap();
    let document = preview.document.unwrap();
    assert_eq!(
        document.entities[0]
            .columns
            .iter()
            .map(|column| column.data_type.as_str())
            .collect::<Vec<_>>(),
        ["BIGINT", "TEXT", "BYTEA", "BIGINT"]
    );
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.message.contains("행 ID 자동 생성")));
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.object == "events.label" && issue.message.contains("길이")));
}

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

#[test]
fn converts_logical_types_to_mysql_and_mariadb_with_portable_defaults() {
    let record = table(
        Some("app"),
        "events",
        vec![
            field("id", "UUID", true, None),
            field("label", "VARCHAR(40)", false, Some("'O''Brien'")),
            field("charge", "DECIMAL(12,3)", false, Some("-2.125")),
            field(
                "received",
                "TIMESTAMP(3) WITH TIME ZONE",
                false,
                Some("CURRENT_TIMESTAMP(3)"),
            ),
            field("active", "BOOLEAN", false, Some("TRUE")),
            field("body", "JSON", false, Some("'{\"active\":true}'")),
        ],
    );
    for (engine, id_type) in [
        (ModelEngine::Mysql, "CHAR(36)"),
        (ModelEngine::MariaDb, "UUID"),
    ] {
        let result = preview_schema_model_conversion(
            model(None, vec![record.clone()], vec![]),
            engine,
            vec![],
        )
        .unwrap();
        assert!(
            !result.issues.iter().any(|issue| issue.blocked),
            "{}",
            serde_json::to_string(&result.issues).unwrap()
        );
        let document = result.document.unwrap();
        let columns = &document.entities[0].columns;
        assert_eq!(
            columns
                .iter()
                .map(|column| column.data_type.as_str())
                .collect::<Vec<_>>(),
            [
                id_type,
                "VARCHAR(40)",
                "DECIMAL(12,3)",
                "DATETIME(3)",
                "BOOLEAN",
                "JSON"
            ]
        );
        assert_eq!(
            columns
                .iter()
                .skip(1)
                .filter_map(|column| column.default_sql.as_deref())
                .collect::<Vec<_>>(),
            [
                "'O''Brien'",
                "-2.125",
                "CURRENT_TIMESTAMP(3)",
                "TRUE",
                "'{\"active\":true}'"
            ]
        );
        assert!(
            result
                .issues
                .iter()
                .any(|issue| issue.object == "app.events.received"
                    && issue.message.contains("시간대"))
        );
        assert!(preview_schema_model_ddl(&document, engine).is_ok());
    }
}

#[test]
fn widens_mysql_unsigned_types_and_keeps_the_largest_default_in_sqlite() {
    let record = table(
        Some("orders"),
        "usage",
        vec![
            field(
                "huge",
                "BIGINT(20) UNSIGNED",
                false,
                Some("18446744073709551615"),
            ),
            field("stock", "SMALLINT UNSIGNED", false, Some("65535")),
            field("quantity", "INT(11)", false, Some("2147483647")),
            field("cost", "DECIMAL(19, 4) UNSIGNED", false, Some("4.2500")),
            field(
                "stage",
                "ENUM('첫 단계','두 번째')",
                false,
                Some("'첫 단계'"),
            ),
            field("elapsed", "TIME(6)", false, None),
        ],
    );
    let source = || model(Some(ModelEngine::Mysql), vec![record.clone()], vec![]);
    let result = preview_schema_model_conversion(source(), ModelEngine::Postgres, vec![]).unwrap();
    let document = result.document.unwrap();
    let columns = &document.entities[0].columns;
    assert_eq!(
        columns
            .iter()
            .map(|column| column.data_type.as_str())
            .collect::<Vec<_>>(),
        [
            "NUMERIC(20,0)",
            "INTEGER",
            "INTEGER",
            "NUMERIC(19,4)",
            "TEXT",
            "TEXT"
        ]
    );
    assert_eq!(
        columns[0].default_sql.as_deref(),
        Some("18446744073709551615")
    );
    assert_eq!(columns[2].default_sql.as_deref(), Some("2147483647"));
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.object.ends_with(".stage") && issue.message.contains("열거")));
    let sqlite = preview_schema_model_conversion(source(), ModelEngine::Sqlite, vec![])
        .unwrap()
        .document
        .unwrap();
    assert_eq!(sqlite.entities[0].name, "orders__usage");
    let ddl = serde_json::to_value(preview_schema_model_ddl(&sqlite, ModelEngine::Sqlite).unwrap())
        .unwrap();
    let db = rusqlite::Connection::open_in_memory().unwrap();
    db.execute_batch(ddl["sql"].as_str().unwrap()).unwrap();
    db.execute("INSERT INTO orders__usage DEFAULT VALUES", [])
        .unwrap();
    let value: String = db
        .query_row("SELECT huge FROM orders__usage", [], |row| row.get(0))
        .unwrap();
    assert_eq!(value, "18446744073709551615");
}

#[test]
fn preserves_mysql_family_enums_and_requires_a_choice_for_mariadb_scale() {
    let record = table(
        None,
        "events",
        vec![
            field("mode", "enum('left )','두  칸')", false, Some("'두  칸'")),
            field("amount", "DECIMAL(12, 3) UNSIGNED", false, Some("12.125")),
            field(
                "exact",
                "DECIMAL(65,33)",
                false,
                Some("0.000000000000000000000000000000001"),
            ),
        ],
    );
    let source = || model(Some(ModelEngine::MariaDb), vec![record.clone()], vec![]);
    let result = preview_schema_model_conversion(source(), ModelEngine::Mysql, vec![]).unwrap();
    assert!(result.document.is_none());
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.object == "events.exact"));
    let choices = serde_json::from_value(json!([{ "entity": record["id"],
        "column": record["columns"][2]["id"], "data_type": "DECIMAL(65,30)" }]))
    .unwrap();
    let result = preview_schema_model_conversion(source(), ModelEngine::Mysql, choices).unwrap();
    let document = result.document.unwrap();
    let columns = &document.entities[0].columns;
    assert_eq!(columns[0].data_type, "enum('left )','두  칸')");
    assert_eq!(columns[0].default_sql.as_deref(), Some("'두  칸'"));
    assert_eq!(columns[1].default_sql.as_deref(), Some("12.125"));
    assert!(columns[2].default_sql.is_none());
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.object == "events.exact" && issue.message.contains("기본값")));
}

#[test]
fn converts_mysql_foreign_key_actions_and_checks_column_case() {
    let mut parent = table(
        Some("sales"),
        "products",
        vec![field("key", "TEXT", true, None)],
    );
    parent["primary_key_name"] = json!("products_pkey");
    let child = table(
        Some("sales"),
        "orders",
        vec![field("product_key", "TEXT", false, None)],
    );
    let relation = json!({
        "id": Uuid::new_v4(), "source": child["id"], "target": parent["id"], "cardinality": "many_to_one",
        "identifying": false, "optional": true, "on_delete": "SET DEFAULT",
        "fields": [{ "source": child["columns"][0]["id"], "target": parent["columns"][0]["id"] }],
    });
    let source = model(
        Some(ModelEngine::Postgres),
        vec![parent, child],
        vec![relation],
    );
    let result = preview_schema_model_conversion(source, ModelEngine::Mysql, vec![]).unwrap();
    let document = result.document.unwrap();
    assert_eq!(
        document.entities[0].primary_key_name.as_deref(),
        Some("PRIMARY")
    );
    assert!(document
        .entities
        .iter()
        .all(|table| table.columns[0].data_type == "VARCHAR(191)"));
    assert_eq!(
        document.relationships[0].on_delete.as_deref(),
        Some("RESTRICT")
    );
    assert!(result
        .issues
        .iter()
        .any(|issue| issue.message.contains("SET DEFAULT을 RESTRICT")));
    let collision = table(
        None,
        "people",
        vec![
            field("ID", "BIGINT", true, None),
            field("id", "BIGINT", false, None),
        ],
    );
    let blocked = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![collision], vec![]),
        ModelEngine::MariaDb,
        vec![],
    )
    .unwrap();
    assert!(blocked.document.is_none());
    assert!(blocked
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.message.contains("열 이름이 중복")));
}

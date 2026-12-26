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
fn converts_to_snowflake_with_declared_keys_column_comments_and_escaped_defaults() {
    let mut id = field("id", "INTEGER", true, None);
    id["identity"] = json!("always");
    let mut code = field("code", "VARCHAR(32)", false, Some(r"'O''Brien\path'::text"));
    code["comment"] = json!("표시 이름");
    let mut order = table(
        Some("Sales"),
        "Order",
        vec![
            id,
            code.clone(),
            field("total", "DECIMAL(20,6)", false, Some("-0.125")),
            field("created", "TIMESTAMP(5) WITH TIME ZONE", false, None),
            field("payload", "jsonb", false, None),
        ],
    );
    order["indexes"] = json!([
        { "id": Uuid::new_v4(), "name": "UQ_CODE", "unique": true, "columns": [{ "column": code["id"] }] },
        { "id": Uuid::new_v4(), "name": "IX_CODE", "columns": [{ "column": code["id"] }], "where_sql":"code IS NOT NULL" }
    ]);
    let link = field("order_code", "VARCHAR(32)", false, None);
    let line = table(Some("Sales"), "Line", vec![link.clone()]);
    let relation = json!({
        "id": Uuid::new_v4(), "source": line["id"], "target": order["id"], "name": "FK_CODE",
        "cardinality": "many_to_one", "optional": true, "identifying": false,
        "fields": [{ "source": link["id"], "target": code["id"] }]
    });
    let preview = preview_schema_model_conversion(
        model(
            Some(ModelEngine::Postgres),
            vec![order, line],
            vec![relation],
        ),
        ModelEngine::Snowflake,
        vec![],
    )
    .unwrap();
    let document = preview.document.unwrap_or_else(|| {
        panic!(
            "{:?}",
            preview
                .issues
                .iter()
                .map(|issue| &issue.message)
                .collect::<Vec<_>>()
        )
    });
    assert_eq!(document.relationships.len(), 1);
    let entity = &document.entities[0];
    assert!(entity.indexes.is_empty());
    assert_eq!(entity.constraints.len(), 1);
    assert_eq!(entity.columns[1].comment.as_deref(), Some("표시 이름"));
    assert_eq!(
        entity.columns[1].default_sql.as_deref(),
        Some(r"'O''Brien\\path'")
    );
    assert_eq!(entity.columns[2].default_sql.as_deref(), Some("-0.125"));
    assert_eq!(entity.columns[3].data_type, "TIMESTAMP_TZ(5)");
    assert_eq!(entity.columns[4].data_type, "VARIANT");
    assert!(preview
        .issues
        .iter()
        .any(|item| item.message.contains("선언 전용")));
    assert!(preview
        .issues
        .iter()
        .any(|item| item.object == "Sales.Order.IX_CODE"));
    let ddl =
        serde_json::to_value(preview_schema_model_ddl(&document, ModelEngine::Snowflake).unwrap())
            .unwrap();
    let sql = ddl["sql"].as_str().unwrap();
    assert!(
        sql.contains(r#""id" NUMBER(10, 0) AUTOINCREMENT NOT NULL"#),
        "{sql}"
    );
    assert!(
        sql.contains(r#"CONSTRAINT "UQ_CODE" UNIQUE ("code")"#),
        "{sql}"
    );
    assert!(
        sql.contains(r#"REFERENCES "Sales"."Order" ("code")"#),
        "{sql}"
    );
}

#[test]
fn converts_snowflake_hybrid_tables_with_explicit_loss_review_for_each_target() {
    let mut id = field("ID", "NUMBER(16,0)", true, None);
    id["identity"] = json!("by_default");
    id["snowflake_identity"] = json!({"start":"9007199254740993", "increment":"3", "ordered":true});
    let mut code = field("CODE", "VARCHAR(32)", false, Some("'고객'"));
    code["comment"] = json!("표시 이름");
    let mut entity = table(
        None,
        "CLIENTS",
        vec![
            id.clone(),
            code.clone(),
            field("BALANCE", "NUMBER(35,7)", false, Some("-0.0000001")),
            field("STAMP", "TIMESTAMP_LTZ(9)", false, None),
            field("DOCUMENT", "VARIANT", false, None),
            field("COUNTER", "BIGINT", false, None),
        ],
    );
    entity["snowflake_hybrid"] = json!(true);
    entity["indexes"] = json!([
        { "id": Uuid::new_v4(), "name": "IX_CODE", "columns": [{ "column": code["id"] }], "include": [id["id"]] }
    ]);
    entity["constraints"] = json!([
        { "id": Uuid::new_v4(), "kind": "check", "name":"CK_CODE", "expression":"code IS NOT NULL" }
    ]);
    for target in [
        ModelEngine::Postgres,
        ModelEngine::Mysql,
        ModelEngine::MariaDb,
        ModelEngine::Sqlite,
        ModelEngine::SqlServer,
        ModelEngine::Oracle,
    ] {
        let preview = preview_schema_model_conversion(
            model(Some(ModelEngine::Snowflake), vec![entity.clone()], vec![]),
            target,
            vec![],
        )
        .unwrap();
        let document = preview.document.unwrap_or_else(|| {
            panic!(
                "{target:?}: {:?}",
                preview
                    .issues
                    .iter()
                    .map(|issue| &issue.message)
                    .collect::<Vec<_>>()
            )
        });
        let table = &document.entities[0];
        assert!(!table.snowflake_hybrid);
        assert_eq!(table.indexes.len(), 1);
        assert!(table.indexes[0].include.is_empty());
        assert_eq!(table.constraints.len(), 1);
        assert!(table.columns[0].snowflake_identity.is_none());
        assert!(table.columns[0].identity.is_some());
        assert_eq!(table.columns[1].comment.as_deref(), Some("표시 이름"));
        assert!(preview
            .issues
            .iter()
            .any(|item| item.message.contains("INCLUDE")));
        assert!(preview
            .issues
            .iter()
            .any(|item| item.message.contains("시작값")));
        assert!(preview
            .issues
            .iter()
            .any(|item| item.message.contains("하이브리드")));
        if target == ModelEngine::Postgres {
            assert_eq!(table.columns[2].data_type, "NUMERIC(35,7)");
            assert_eq!(table.columns[3].data_type, "TIMESTAMPTZ(6)");
            assert_eq!(table.columns[4].data_type, "JSONB");
            assert_eq!(table.columns[5].data_type, "NUMERIC(38,0)");
        } else if target == ModelEngine::Sqlite {
            assert_eq!(table.columns[2].data_type, "TEXT");
            assert_eq!(
                table.columns[2].default_sql.as_deref(),
                Some("'-0.0000001'")
            );
        }
    }
}

#[test]
fn converts_logical_and_native_declarations_to_snowflake_standard_tables() {
    for (source, declaration, expected) in [
        (None, "DECIMAL(38,37)", "NUMBER(38,37)"),
        (Some(ModelEngine::Sqlite), "INTEGER", "NUMBER(19,0)"),
        (Some(ModelEngine::Mysql), "TIMESTAMP(3)", "TIMESTAMP_LTZ(3)"),
        (Some(ModelEngine::MariaDb), "BIT(13)", "BINARY(2)"),
        (
            Some(ModelEngine::SqlServer),
            "DATETIMEOFFSET(7)",
            "TIMESTAMP_TZ(7)",
        ),
        (Some(ModelEngine::SqlServer), "NVARCHAR(MAX)", "VARCHAR"),
        (Some(ModelEngine::Oracle), "DATE", "TIMESTAMP_NTZ(0)"),
        (
            Some(ModelEngine::Oracle),
            "VARCHAR2(100 CHAR)",
            "VARCHAR(100)",
        ),
    ] {
        let entity = table(None, "log", vec![field("value", declaration, false, None)]);
        let preview = preview_schema_model_conversion(
            model(source, vec![entity], vec![]),
            ModelEngine::Snowflake,
            vec![],
        )
        .unwrap();
        let document = preview.document.unwrap_or_else(|| {
            panic!(
                "{source:?} {declaration}: {:?}",
                preview
                    .issues
                    .iter()
                    .map(|issue| &issue.message)
                    .collect::<Vec<_>>()
            )
        });
        assert_eq!(document.entities[0].columns[0].data_type, expected);
    }
}

#[test]
fn snowflake_conversion_requires_an_explicit_choice_for_typed_arrays() {
    let entity = table(
        None,
        "samples",
        vec![
            field("amounts", "NUMERIC(12,4)[]", false, None),
            field("labels", "VARCHAR(24)[]", false, None),
            field("matrix", "INTEGER ARRAY", false, None),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![entity], vec![]),
        ModelEngine::Snowflake,
        vec![],
    )
    .unwrap();
    assert!(preview.document.is_none());
    assert_eq!(preview.mappings.len(), 3);
    assert!(preview.mappings.iter().all(|item| item.automatic.is_none()));
}

#[test]
fn converting_a_nullable_snowflake_identity_reports_the_nullability_change() {
    let mut counter = field("counter", "NUMBER(16,0)", false, None);
    counter["identity"] = json!("by_default");
    let entity = table(None, "samples", vec![counter]);
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Snowflake), vec![entity], vec![]),
        ModelEngine::Postgres,
        vec![],
    )
    .unwrap();
    let converted = preview.document.unwrap();
    let column = &converted.entities[0].columns[0];
    assert!(column.required && column.identity.is_some());
    assert!(preview
        .issues
        .iter()
        .any(|item| item.object.ends_with(".counter") && item.message.contains("NOT NULL")));
}

#[test]
fn snowflake_conversion_limits_require_review_and_preserve_unsigned_defaults() {
    let large = field("amount", "DECIMAL(38,38)", false, None);
    let table = table(
        None,
        "invoice",
        vec![
            field(
                "order_id",
                "BIGINT UNSIGNED",
                true,
                Some("18446744073709551615"),
            ),
            large.clone(),
        ],
    );
    let source = || model(Some(ModelEngine::MariaDb), vec![table.clone()], vec![]);
    let preview =
        preview_schema_model_conversion(source(), ModelEngine::Snowflake, vec![]).unwrap();
    assert!(preview.document.is_none());
    assert_eq!(
        preview.mappings[0].automatic.as_deref(),
        Some("NUMBER(20,0)")
    );
    assert!(preview.mappings[1].automatic.is_none());
    let choice = serde_json::from_value(json!({
        "entity": table["id"], "column": large["id"], "data_type":"VARCHAR"
    }))
    .unwrap();
    let reviewed =
        preview_schema_model_conversion(source(), ModelEngine::Snowflake, vec![choice]).unwrap();
    let result = reviewed.document.unwrap();
    assert_eq!(
        result.entities[0].columns[0].default_sql.as_deref(),
        Some("18446744073709551615")
    );
    assert_eq!(result.entities[0].columns[1].data_type, "VARCHAR");
    assert!(reviewed
        .issues
        .iter()
        .any(|item| item.message.contains("직접 지정한 자료형")));
}

#[test]
fn converts_postgres_to_oracle_and_reports_unportable_relations_and_indexes() {
    let mut id = field("id", "integer", true, None);
    id["required"] = json!(true);
    id["identity"] = json!("always");
    let name = field("name", "varchar(40)", false, Some("'한글'::text"));
    let mut parent = table(Some("App"), "invoice", vec![id.clone(), name.clone()]);
    parent["constraints"] = json!([
        { "id": Uuid::new_v4(), "kind": "check", "name": "ck_name", "expression": "name IS NOT NULL" }
    ]);
    parent["indexes"] = json!([
        { "id": Uuid::new_v4(), "name": "ix_partial", "unique": false, "columns": [{ "column": name["id"], "descending": false }], "where_sql": "name IS NOT NULL" }
    ]);
    let entry = field("invoice_id", "integer", false, None);
    let child = table(
        Some("App"),
        "entry",
        vec![
            entry.clone(),
            field("active", "boolean", false, Some("TRUE")),
            field("amount", "NUMERIC(21,3)", false, Some("-12.375")),
        ],
    );
    let link = json!({ "id": Uuid::new_v4(), "source": child["id"], "target": parent["id"], "name": "fk_entry",
        "cardinality": "many_to_one", "optional": true, "identifying": false, "on_delete": "SET DEFAULT", "on_update": "CASCADE",
        "fields": [{ "source": entry["id"], "target": id["id"] }] });
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![parent, child], vec![link]),
        ModelEngine::Oracle,
        vec![],
    )
    .unwrap();
    let document = preview.document.unwrap_or_else(|| {
        panic!(
            "{:?}",
            preview
                .issues
                .iter()
                .map(|issue| &issue.message)
                .collect::<Vec<_>>()
        )
    });
    let columns = &document.entities[0].columns;
    assert_eq!(columns[0].data_type, "NUMBER(10,0)");
    assert_eq!(
        serde_json::to_value(&columns[0]).unwrap()["identity"],
        "always"
    );
    assert_eq!(columns[1].data_type, "VARCHAR2(40 CHAR)");
    assert_eq!(columns[1].default_sql.as_deref(), Some("'한글'"));
    assert_eq!(
        document.entities[1].columns[1].default_sql.as_deref(),
        Some("1")
    );
    assert_eq!(
        document.entities[1].columns[2].default_sql.as_deref(),
        Some("-12.375")
    );
    assert_eq!(
        document.relationships[0].on_update.as_deref(),
        Some("NO ACTION")
    );
    assert_eq!(
        document.relationships[0].on_delete.as_deref(),
        Some("NO ACTION")
    );
    assert!(document.entities[0].indexes.is_empty());
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.message.contains("필터 동작")));
    let ddl =
        serde_json::to_value(preview_schema_model_ddl(&document, ModelEngine::Oracle).unwrap())
            .unwrap();
    let sql = ddl["sql"].as_str().unwrap();
    assert!(sql.contains("CHECK (\"name\" IS NOT NULL)"));
    assert!(sql.contains("CONSTRAINT \"fk_entry\" FOREIGN KEY"));
}

#[test]
fn converts_oracle_native_types_and_keeps_high_precision_explicit() {
    let entity = table(
        Some("APP"),
        "EVENTS",
        vec![
            field("ID", "NUMBER(10)", true, None),
            field("STAMP", "DATE", false, None),
            field("LABEL", "VARCHAR2(50 CHAR)", false, Some("q'[O'Brien]'")),
            field("EXACT", "NUMBER(31,8)", false, Some("-0.00000003")),
            field("DATA", "BLOB", false, None),
        ],
    );
    let source = || model(Some(ModelEngine::Oracle), vec![entity.clone()], vec![]);
    let preview = preview_schema_model_conversion(source(), ModelEngine::Postgres, vec![]).unwrap();
    let document = preview.document.unwrap();
    assert_eq!(
        document.entities[0]
            .columns
            .iter()
            .map(|column| column.data_type.as_str())
            .collect::<Vec<_>>(),
        [
            "BIGINT",
            "TIMESTAMP",
            "VARCHAR(50)",
            "NUMERIC(31,8)",
            "BYTEA"
        ]
    );
    assert_eq!(
        document.entities[0].columns[2].default_sql.as_deref(),
        Some("'O''Brien'")
    );
    assert_eq!(
        document.entities[0].columns[3].default_sql.as_deref(),
        Some("-0.00000003")
    );
    let preview = preview_schema_model_conversion(source(), ModelEngine::Sqlite, vec![]).unwrap();
    let document = preview.document.unwrap();
    assert_eq!(document.entities[0].columns[3].data_type, "TEXT");
    assert_eq!(
        document.entities[0].columns[3].default_sql.as_deref(),
        Some("'-0.00000003'")
    );
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.message.contains("정밀도 손실")));
    for target in [
        ModelEngine::SqlServer,
        ModelEngine::Mysql,
        ModelEngine::MariaDb,
    ] {
        let preview = preview_schema_model_conversion(source(), target, vec![]).unwrap();
        assert!(
            preview.document.is_some(),
            "{target:?}: {:?}",
            preview
                .issues
                .iter()
                .map(|issue| &issue.message)
                .collect::<Vec<_>>()
        );
    }

    let high_precision = table(
        None,
        "large_values",
        vec![
            field("exact", "DECIMAL(65,30)", false, None),
            field(
                "count",
                "BIGINT UNSIGNED",
                false,
                Some("18446744073709551615"),
            ),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Mysql), vec![high_precision], vec![]),
        ModelEngine::Oracle,
        vec![],
    )
    .unwrap();
    assert!(preview.document.is_none());
    assert_eq!(
        preview.mappings[1].automatic.as_deref(),
        Some("NUMBER(20,0)")
    );
    assert!(!preview
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.object == "large_values.count"));
    assert!(preview
        .issues
        .iter()
        .any(|issue| issue.blocked && issue.object == "large_values.exact"));

    let label = table(
        None,
        "labels",
        vec![field("note", "NVARCHAR(50)", false, Some("N'한글'"))],
    );
    let document = preview_schema_model_conversion(
        model(Some(ModelEngine::SqlServer), vec![label], vec![]),
        ModelEngine::Oracle,
        vec![],
    )
    .unwrap()
    .document
    .unwrap();
    let column = &document.entities[0].columns[0];
    assert_eq!(column.data_type, "NVARCHAR2(50)");
    assert_eq!(column.default_sql.as_deref(), Some("N'한글'"));
}

#[test]
fn converts_postgres_to_sql_server_and_keeps_alternate_key_relationships() {
    let mut id = field("id", "bigserial", true, None);
    id["required"] = json!(true);
    let code = field("code", "varchar(50)", false, Some("'분류'::text"));
    let mut parent = table(Some("catalog"), "item", vec![id, code.clone()]);
    parent["constraints"] = json!([
        { "id": Uuid::new_v4(), "kind": "unique", "name": "uq_item_code", "columns": [code["id"]] },
        { "id": Uuid::new_v4(), "kind": "check", "name": "ck_item_code", "expression": "length(code) > 0" }
    ]);
    parent["indexes"] = json!([
        { "id": Uuid::new_v4(), "name": "ix_item_partial", "unique": true, "columns": [{ "column": code["id"], "descending": false }], "where_sql": "length(code) > 0" },
        { "id": Uuid::new_v4(), "name": "ix_item_present", "unique": false, "columns": [{ "column": code["id"], "descending": false }], "where_sql": "code IS NOT NULL" }
    ]);
    let mut reference = field("item_code", "varchar(50)", false, Some("lower('draft')"));
    reference["required"] = json!(true);
    let child = table(
        None,
        "entry",
        vec![
            reference.clone(),
            field("active", "boolean", false, Some("TRUE")),
            field("total", "numeric(12,3)", false, Some("-12.375")),
        ],
    );
    let link = json!({
        "id": Uuid::new_v4(), "source": child["id"], "target": parent["id"], "name": "fk_entry_item",
        "cardinality": "many_to_one", "optional": false, "identifying": false, "on_delete": "SET DEFAULT", "on_update": "RESTRICT",
        "fields": [{ "source": reference["id"], "target": code["id"] }],
    });
    let conversion = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![parent, child], vec![link]),
        ModelEngine::SqlServer,
        vec![],
    )
    .unwrap();
    assert!(conversion
        .issues
        .iter()
        .any(|item| item.object.ends_with("ck_item_code") && item.message.contains("CHECK")));
    assert!(conversion
        .issues
        .iter()
        .any(|item| item.object.ends_with("ix_item_partial") && item.message.contains("필터")));
    assert!(conversion
        .issues
        .iter()
        .any(|item| item.message.contains("SET DEFAULT") && item.message.contains("NO ACTION")));
    assert!(conversion
        .issues
        .iter()
        .any(|item| item.message.contains("NULL이 포함된 키")));
    let document = conversion
        .document
        .unwrap_or_else(|| panic!("{:?}", serde_json::to_string(&conversion.issues)));
    let fields = &document.entities[0].columns;
    assert_eq!(fields[0].data_type, "BIGINT");
    assert_eq!(
        serde_json::to_value(fields[0].identity).unwrap(),
        "by_default"
    );
    assert_eq!(fields[1].data_type, "NVARCHAR(50)");
    assert_eq!(fields[1].default_sql.as_deref(), Some("N'분류'"));
    assert_eq!(
        document.entities[1].columns[1].default_sql.as_deref(),
        Some("1")
    );
    assert_eq!(
        document.entities[1].columns[2].default_sql.as_deref(),
        Some("-12.375")
    );
    assert_eq!(document.entities[0].constraints.len(), 1);
    assert_eq!(document.entities[0].indexes.len(), 1);
    assert_eq!(
        document.entities[0].indexes[0].where_sql.as_deref(),
        Some("[code] IS NOT NULL")
    );
    assert_eq!(
        document.relationships[0].on_delete.as_deref(),
        Some("NO ACTION")
    );
    assert_eq!(
        document.relationships[0].on_update.as_deref(),
        Some("NO ACTION")
    );
    let ddl = preview_schema_model_ddl(&document, ModelEngine::SqlServer).unwrap();
    let sql = serde_json::to_value(ddl).unwrap()["sql"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(sql.contains("[id] BIGINT IDENTITY(1, 1) NOT NULL"));
    assert!(sql
        .contains("REFERENCES [catalog].[item] ([code]) ON DELETE NO ACTION ON UPDATE NO ACTION"));
}

#[test]
fn converts_sql_server_generated_types_and_defaults_to_supported_targets() {
    let mut id = field("id", "[bigint]", true, None);
    id["identity"] = json!("by_default");
    let entity = table(
        Some("dbo"),
        "ledger",
        vec![
            id,
            field("edition", "timestamp", false, None),
            field("label", "nvarchar(50)", false, Some("((N'상태''값'))")),
            field("active", "bit", false, Some("((1))")),
            field("changed_at", "datetimeoffset(7)", false, None),
            field("cost", "money", false, Some("((1.2345))")),
            field("external_id", "uniqueidentifier", false, None),
        ],
    );
    for (engine, expected, active) in [
        (
            ModelEngine::Postgres,
            [
                "BIGINT",
                "BYTEA",
                "VARCHAR(50)",
                "BOOLEAN",
                "TIMESTAMPTZ(6)",
                "NUMERIC(19,4)",
                "UUID",
            ],
            "TRUE",
        ),
        (
            ModelEngine::Mysql,
            [
                "BIGINT",
                "BINARY(8)",
                "VARCHAR(50)",
                "BOOLEAN",
                "DATETIME(6)",
                "DECIMAL(19,4)",
                "CHAR(36)",
            ],
            "1",
        ),
        (
            ModelEngine::MariaDb,
            [
                "BIGINT",
                "BINARY(8)",
                "VARCHAR(50)",
                "BOOLEAN",
                "DATETIME(6)",
                "DECIMAL(19,4)",
                "UUID",
            ],
            "1",
        ),
        (
            ModelEngine::Sqlite,
            [
                "INTEGER", "BLOB", "TEXT", "INTEGER", "TEXT", "NUMERIC", "TEXT",
            ],
            "1",
        ),
    ] {
        let conversion = preview_schema_model_conversion(
            model(Some(ModelEngine::SqlServer), vec![entity.clone()], vec![]),
            engine,
            vec![],
        )
        .unwrap();
        assert!(conversion
            .issues
            .iter()
            .any(|item| item.object.ends_with("edition") && item.message.contains("행 버전")));
        let document = conversion.document.unwrap_or_else(|| {
            panic!(
                "{engine:?}: {:?}",
                serde_json::to_string(&conversion.issues)
            )
        });
        let columns = &document.entities[0].columns;
        assert_eq!(
            columns
                .iter()
                .map(|column| column.data_type.as_str())
                .collect::<Vec<_>>(),
            expected
        );
        assert_eq!(columns[2].default_sql.as_deref(), Some("'상태''값'"));
        assert_eq!(columns[3].default_sql.as_deref(), Some(active));
        assert_eq!(columns[5].default_sql.as_deref(), Some("1.2345"));
        assert_eq!(
            serde_json::to_value(columns[0].identity).unwrap(),
            "by_default"
        );
        let ddl = preview_schema_model_ddl(&document, engine).unwrap();
        if engine == ModelEngine::Sqlite {
            let sql = serde_json::to_value(ddl).unwrap()["sql"]
                .as_str()
                .unwrap()
                .to_owned();
            let db = rusqlite::Connection::open_in_memory().unwrap();
            db.execute_batch(&sql).unwrap();
            db.execute_batch("INSERT INTO dbo__ledger DEFAULT VALUES; DELETE FROM dbo__ledger; INSERT INTO dbo__ledger DEFAULT VALUES;").unwrap();
            let stored: (i64, String, i64) = db
                .query_row("SELECT id, label, active FROM dbo__ledger", [], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .unwrap();
            assert_eq!(stored, (2, "상태'값".into(), 1));
        }
    }
}

#[test]
fn sql_server_conversion_reports_collisions_and_widens_unsigned_integers() {
    let source = table(
        Some("patch"),
        "items",
        vec![
            field("id", "BIGINT UNSIGNED", true, Some("18446744073709551615")),
            field("caption", "VARCHAR(500)", false, Some("'내용'")),
            field("oversize", "DECIMAL(40,2)", false, Some("1.02")),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Mysql), vec![source.clone()], vec![]),
        ModelEngine::SqlServer,
        vec![],
    )
    .unwrap();
    assert!(preview.document.is_none());
    assert!(preview
        .issues
        .iter()
        .any(|item| item.blocked && item.object.ends_with("oversize")));
    let overrides = serde_json::from_value(json!([{"entity": source["id"], "column": source["columns"][2]["id"], "data_type": "DECIMAL(38,10)"}])).unwrap();
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Mysql), vec![source], vec![]),
        ModelEngine::SqlServer,
        overrides,
    )
    .unwrap();
    let document = preview
        .document
        .unwrap_or_else(|| panic!("{:?}", serde_json::to_string(&preview.issues)));
    assert_eq!(document.entities[0].columns[0].data_type, "DECIMAL(20,0)");
    assert_eq!(
        document.entities[0].columns[0].default_sql.as_deref(),
        Some("18446744073709551615")
    );
    assert_eq!(document.entities[0].columns[1].data_type, "NVARCHAR(500)");
    let upper = table(Some("dbo"), "Sample", vec![field("id", "INT", true, None)]);
    let lower = table(
        None,
        "sample",
        vec![
            field("Á", "INT", false, None),
            field("á", "INT", false, None),
        ],
    );
    let preview = preview_schema_model_conversion(
        model(Some(ModelEngine::Postgres), vec![upper, lower], vec![]),
        ModelEngine::SqlServer,
        vec![],
    )
    .unwrap();
    assert!(preview.document.is_none());
    assert_eq!(
        preview
            .issues
            .iter()
            .filter(|item| item.blocked && item.message.contains("이름이 중복"))
            .count(),
        2
    );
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

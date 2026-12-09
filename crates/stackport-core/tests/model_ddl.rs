use serde_json::{json, Value};
use stackport_core::{read_schema_model_ddl, ModelEngine, SqlFileEncoding};
use std::fs;

fn read(sql: &str, engine: ModelEngine) -> Result<Value, String> {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("schema.sql");
    fs::write(&file, sql).unwrap();
    read_schema_model_ddl(file.to_str().unwrap(), engine, None)
        .map(|snapshot| serde_json::to_value(snapshot).unwrap())
        .map_err(|error| error.to_string())
}

#[test]
fn sqlite_preserves_composite_keys_and_resolves_case_insensitively() {
    let ddl = r#"
        CREATE TABLE Child (code TEXT, revision INTEGER,
            FOREIGN KEY(code, revision) REFERENCES parent ON DELETE CASCADE ON UPDATE SET NULL);
        CREATE TABLE Parent (Revision INTEGER, [Code] TEXT NOT NULL DEFAULT 'New',
            PRIMARY KEY([code], revision), CHECK (Revision > 0));
        ALTER TABLE Child ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
        CREATE INDEX child_code ON Child(code);
        INSERT INTO Parent VALUES (1, 'demo');
    "#;
    let snapshot = read(ddl, ModelEngine::Sqlite).unwrap();
    assert_eq!(snapshot["ignored_statements"], 2);
    assert_eq!(snapshot["omitted_options"], 1);
    let parent = &snapshot["tables"][1];
    assert_eq!(parent["source"], json!({"name": "Parent"}));
    assert_eq!(parent["columns"][0]["primary_key_position"], 2);
    assert_eq!(parent["columns"][1]["primary_key_position"], 1);
    assert_eq!(parent["columns"][1]["default_sql"], "'New'");
    let child = &snapshot["tables"][0];
    assert_eq!(child["columns"][2]["not_null"], true);
    assert_eq!(child["columns"][2]["default_sql"], "1");
    let keys = child["foreign_keys"].as_array().unwrap();
    assert_eq!(keys.len(), 2);
    for (sequence, key) in keys.iter().enumerate() {
        assert_eq!(key["target_table"], parent["name"]);
        assert_eq!(key["sequence"], sequence);
        assert_eq!(key["on_delete"], "CASCADE");
        assert_eq!(key["on_update"], "SET NULL");
        assert!(key["to_column"].is_null());
    }
}

#[test]
fn postgres_reads_dump_markers_schemas_quoted_names_and_alter_table() {
    let ddl = r#"
\restrict Sample12
        SET statement_timeout = 0;
        SELECT pg_catalog.set_config('search_path', '', false);
        CREATE SCHEMA sales;
        SET search_path TO sales, public;
        CREATE TABLE Orders (customer_id bigint, notes text DEFAULT $$first
\unrestrict PreserveThisLiteral
last$$);
        CREATE TABLE sales."Customer" ("ID" bigint);
        ALTER TABLE ONLY sales."Customer" ADD CONSTRAINT customer_pk PRIMARY KEY ("ID");
        ALTER TABLE ONLY sales.orders ADD CONSTRAINT order_customer FOREIGN KEY (customer_id)
            REFERENCES "Customer"("ID") ON DELETE RESTRICT;
        ALTER TABLE ONLY sales.orders ALTER COLUMN customer_id SET NOT NULL;
        ALTER TABLE ONLY sales.orders ALTER COLUMN customer_id SET DEFAULT 5;
\unrestrict Sample12
    "#;
    let snapshot = read(ddl, ModelEngine::Postgres).unwrap();
    assert_eq!(snapshot["ignored_statements"], 3);
    let orders = &snapshot["tables"][0];
    assert_eq!(
        orders["source"],
        json!({"schema": "sales", "name": "orders"})
    );
    assert_eq!(orders["columns"][0]["not_null"], true);
    assert_eq!(orders["columns"][0]["default_sql"], "5");
    assert!(orders["columns"][1]["default_sql"]
        .as_str()
        .unwrap()
        .contains("\\unrestrict PreserveThisLiteral"));
    let customer = &snapshot["tables"][1];
    assert_eq!(customer["label"], "sales.\"Customer\"");
    assert_eq!(customer["columns"][0]["primary_key_position"], 1);
    assert_eq!(customer["columns"][0]["not_null"], true);
    assert_eq!(orders["foreign_keys"][0]["target_table"], customer["name"]);
    assert_eq!(orders["foreign_keys"][0]["to_column"], "ID");
    assert_eq!(orders["foreign_keys"][0]["on_delete"], "RESTRICT");
}

#[test]
fn reads_the_explicit_file_encoding() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("schema.sql");
    let text = "CREATE TABLE 고객 (이름 TEXT);";
    fs::write(
        &file,
        text.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let result = read_schema_model_ddl(
        file.to_str().unwrap(),
        ModelEngine::Sqlite,
        Some(SqlFileEncoding::Utf16Le),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap()["tables"][0]["label"],
        "고객"
    );
}

#[test]
fn refuses_stale_table_shapes_and_reports_parse_errors_without_sql_text() {
    let rename = read(
        "CREATE TABLE t(id integer); ALTER TABLE t RENAME COLUMN id TO key;",
        ModelEngine::Sqlite,
    );
    assert!(rename.unwrap_err().contains("ALTER TABLE"));
    let drop = read(
        "CREATE TABLE t(id integer); DROP TABLE t;",
        ModelEngine::Postgres,
    );
    assert!(drop.unwrap_err().contains("삭제하는 DDL"));
    let syntax = read(
        "CREATE TABLE t (id integer,\n 'private-value');",
        ModelEngine::Postgres,
    )
    .unwrap_err();
    assert!(syntax.contains("2행"));
    assert!(!syntax.contains("private-value"));
}

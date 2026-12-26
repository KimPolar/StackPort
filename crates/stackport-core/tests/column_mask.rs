//! An integration-test executable has its own desktop-lifetime policy.
use rusqlite::Connection;
use serde_json::json;
use stackport_core::{
    CsvOptions, DataSearchInput, ExportQuery, QueryOutcome, RowChange, Store, TableQuery,
};

#[test]
fn workspace_mask_reaches_queries_files_and_secondary_reads_without_modifying_source() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let source = dir.path().join("source.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch("
        CREATE TABLE people (email TEXT PRIMARY KEY, payload BLOB, note TEXT);
        INSERT INTO people VALUES ('private@example.com',X'DEADBEEF','public'),('private2',NULL,'ok');
        CREATE TABLE orders (id INTEGER PRIMARY KEY, owner TEXT REFERENCES people(email));
        INSERT INTO orders VALUES(1,'private@example.com');").unwrap();
    let initial = Store::open(&path).unwrap();
    let saved = initial
        .save_column_mask_settings(1, vec!["Email".into(), "payload".into()])
        .unwrap();
    let store = Store::open_existing(&path).unwrap();
    store.activate_column_mask().unwrap();
    let pending = store
        .save_column_mask_settings(saved.revision, vec![])
        .unwrap();
    assert_eq!(pending.active, ["Email", "payload"]);
    assert!(pending.columns.is_empty());
    let project = store.create_project("test").unwrap();
    let id = store
        .create_sqlite_profile(&project.id, "test", source.to_str().unwrap(), "DEV")
        .unwrap()
        .id;
    let token = || store.prepare_query().unwrap();
    let sql = "SELECT note, email, payload, email AS EMAIL FROM people ORDER BY note DESC";
    let page = store.query(&id, sql, 0).unwrap();
    assert_eq!(page.masked_columns, [1, 2, 3]);
    assert_eq!(page.rows[0][0].display, "public");
    for row in &page.rows {
        for cell in &row[1..] {
            assert_eq!(cell.display, "••••");
            assert_eq!(cell.kind, "text");
            assert!(!cell.truncated && !cell.lossy_text);
        }
    }
    let batch = store
        .query_document_prepared(
            &token(),
            &id,
            "SELECT email FROM people; SELECT payload FROM people;",
            None,
        )
        .unwrap();
    let result = serde_json::to_value(batch).unwrap();
    assert_eq!(result["items"].as_array().unwrap().len(), 2);
    assert_eq!(result.to_string().matches("••••").count(), 4);
    let request = || {
        serde_json::from_value::<TableQuery>(json!({
            "object":"people", "sort":[], "filters":[], "conjunction":"all"
        }))
        .unwrap()
    };
    for ext in ["csv", "json"] {
        let output = dir.path().join(format!("results.{ext}"));
        let destination = output.to_str().unwrap().to_string();
        let query = ExportQuery::Table { request: request() };
        let outcome = if ext == "csv" {
            store.export_csv_prepared(
                &token(),
                &id,
                &query,
                &CsvOptions {
                    destination,
                    include_header: false,
                    spreadsheet_safe: false,
                },
            )
        } else {
            store.export_json_prepared(&token(), &id, &query, &destination)
        }
        .unwrap();
        let QueryOutcome::Exported { report } = outcome else {
            panic!("missing file")
        };
        assert_eq!((report.rows, report.masked_fields), (2, 4));
        let text = std::fs::read_to_string(output).unwrap();
        assert!(text.contains("public"));
        assert_eq!(text.matches("••••").count(), 4);
        assert!(!text.contains("private") && !text.to_ascii_lowercase().contains("deadbeef"));
    }
    assert!(store
        .sqlite_column_statistics(&token(), &id, &request(), "email")
        .is_err());
    assert!(store
        .sqlite_column_statistics(&token(), &id, &request(), "note")
        .is_ok());
    assert!(store
        .begin_row_change(&id, "people", RowChange::Insert)
        .is_err());
    assert!(store.sqlite_relations(&id, "people").unwrap().is_empty());
    assert!(store.sqlite_foreign_keys(&id, "orders").unwrap().is_empty());
    let search = |term: &str| {
        store
            .search_sqlite_values(
                &id,
                &token(),
                DataSearchInput {
                    term: term.into(),
                    schema: None,
                    table: "people".into(),
                    column: String::new(),
                    case_sensitive: false,
                    whole: false,
                },
            )
            .unwrap()
    };
    assert!(search("private").hits.is_empty());
    assert!(search("public").hits[0].keys.is_empty());
    assert_eq!(
        db.query_row("SELECT email FROM people WHERE note='public'", [], |row| {
            row.get::<_, String>(0)
        })
        .unwrap(),
        "private@example.com"
    );
}

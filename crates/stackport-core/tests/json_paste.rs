use rusqlite::Connection;
use serde_json::Value;
use stackport_core::{
    parse_json_paste, EditInput, ExportQuery, QueryOutcome, RowChange, RowInsertField, Store,
};

fn setup() -> (tempfile::TempDir, Store, String, Connection) {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("source.sqlite");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TABLE dest (id INTEGER PRIMARY KEY, n INTEGER, label TEXT DEFAULT 'fallback', b BLOB, r REAL);"
    ).unwrap();
    let store = Store::open(root.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("clipboard").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "fixture", path.to_str().unwrap(), "PROD")
        .unwrap()
        .id;
    (root, store, profile, db)
}

fn field(column: &str, kind: &str, value: &str) -> RowInsertField {
    RowInsertField {
        column: column.into(),
        input: EditInput {
            kind: kind.into(),
            value: value.into(),
        },
    }
}

#[test]
fn exported_sqlite_values_round_trip_through_a_single_approved_production_paste() {
    let (root, store, profile, db) = setup();
    let export = root.path().join("typed.json");
    let query = ExportQuery::Sql {
        sql: "SELECT 9223372036854775807 AS n, '' AS label, x'0041ff' AS b, 3.125 AS r
              UNION ALL SELECT 0, NULL, x'', 1e999"
            .into(),
        parameters: None,
    };
    let outcome = store
        .export_json_prepared(
            &store.prepare_query().unwrap(),
            &profile,
            &query,
            export.to_str().unwrap(),
        )
        .unwrap();
    assert!(matches!(outcome, QueryOutcome::Exported { .. }));
    let parsed = parse_json_paste(&std::fs::read_to_string(export).unwrap()).unwrap();
    let table = serde_json::to_value(parsed).unwrap();
    let columns: Vec<String> = serde_json::from_value(table["headers"].clone()).unwrap();
    let rows = || {
        table["rows"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| {
                row.as_array()
                    .unwrap()
                    .iter()
                    .zip(&columns)
                    .map(|(cell, name)| {
                        let kind = cell["kind"].as_str().unwrap();
                        let kind = if kind == "blob" { "blob_hex" } else { kind };
                        field(name, kind, cell["value"].as_str().unwrap())
                    })
                    .collect()
            })
            .collect()
    };

    let session = store
        .begin_row_change(&profile, "dest", RowChange::Paste)
        .unwrap();
    let preview = || {
        store
            .preview_json_paste(&session.token, columns.clone(), rows())
            .unwrap()
    };
    let first = preview();
    let second = preview();
    assert_eq!(second.rows.len(), 2);
    assert_eq!(
        second.rows[0][0].as_ref().unwrap().display,
        "9223372036854775807"
    );
    assert_eq!(second.rows[0][2].as_ref().unwrap().display, "\\x0041ff");
    assert!(store
        .apply_row_paste(&session.token, &first.approval, "PROD")
        .is_err());
    let apply =
        |confirmation| store.apply_row_paste(&session.token, &second.approval, confirmation);
    assert!(apply("prod").is_err());
    assert_eq!(
        db.query_row("SELECT count(*) FROM dest", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(apply("PROD").unwrap().rows, 2);
    assert!(apply("PROD").is_err());
    let exact: i64 = db
        .query_row(
            "SELECT count(*) FROM dest WHERE
            (id=1 AND n=9223372036854775807 AND label='' AND b=x'0041ff' AND r=3.125)
            OR (id=2 AND n=0 AND label IS NULL AND b=x'' AND r=1e999)",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(exact, 2);
    let events = store.list_audit_events(None).unwrap().events;
    assert!(events
        .iter()
        .any(|event| event.operation == "sqlite.row.paste"
            && event.outcome == "succeeded"
            && event.affected_count == Some(2)));
    assert!(!events
        .iter()
        .any(|event| event.operation == "sqlite.row.import"));
    assert!(!serde_json::to_string(&events)
        .unwrap()
        .contains("9223372036854775807"));
}

#[test]
fn clipboard_preserves_missing_fields_and_rolls_back_if_affinity_changes_a_later_value() {
    let (_root, store, profile, db) = setup();
    let source = parse_json_paste(r#"[{"n":9007199254740993},{"n":"0003","label":null}]"#).unwrap();
    let table = serde_json::to_value(source).unwrap();
    assert_eq!(table["rows"][0][1], Value::Null);
    assert_eq!(table["rows"][1][1]["kind"], "null");
    let session = store
        .begin_row_change(&profile, "dest", RowChange::Paste)
        .unwrap();
    let preview = store
        .preview_json_paste(
            &session.token,
            vec!["n".into(), "label".into()],
            vec![
                vec![field(
                    "n",
                    "integer",
                    table["rows"][0][0]["value"].as_str().unwrap(),
                )],
                vec![field("n", "text", "0003"), field("label", "null", "")],
            ],
        )
        .unwrap();
    assert!(preview.rows[0][1].is_none());
    assert_eq!(preview.rows[1][1].as_ref().unwrap().kind, "null");
    let error = store
        .apply_row_paste(&session.token, &preview.approval, "PROD")
        .err()
        .unwrap();
    assert!(
        error.contains("붙여넣기 2행") && error.contains("저장 타입") && error.contains("롤백"),
        "{error}"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM dest", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert!(store
        .list_audit_events(None)
        .unwrap()
        .events
        .iter()
        .any(|event| event.operation == "sqlite.row.paste" && event.outcome == "failed"));
}

#[test]
fn previews_are_bound_to_the_batch_source_and_recheck_clipboard_limits_after_mapping() {
    let (_root, store, profile, _) = setup();
    let paste = store
        .begin_row_change(&profile, "dest", RowChange::Paste)
        .unwrap();
    let file = store
        .begin_row_change(&profile, "dest", RowChange::ImportFile)
        .unwrap();
    let columns = || vec!["label".into()];
    let make = |count, text: &str| {
        (0..count)
            .map(|_| vec![field("label", "text", text)])
            .collect()
    };
    let preview = || {
        store
            .preview_json_paste(&paste.token, columns(), make(100, "x"))
            .unwrap()
    };
    let previous = preview();
    assert_eq!(previous.rows.len(), 100);
    assert!(store
        .preview_json_import(&paste.token, columns(), make(1, "x"))
        .is_err());
    assert!(store
        .apply_row_paste(&paste.token, &previous.approval, "PROD")
        .is_err());
    let file_preview = store
        .preview_json_import(&file.token, columns(), make(101, "x"))
        .unwrap();
    assert_eq!(file_preview.rows.len(), 25);
    assert!(store
        .preview_json_paste(&file.token, columns(), make(1, "x"))
        .is_err());
    assert!(store
        .apply_row_paste(&file.token, &file_preview.approval, "PROD")
        .is_err());
    assert!(store
        .preview_json_paste(&paste.token, columns(), make(101, "x"))
        .is_err());
    assert!(store
        .preview_json_paste(&paste.token, vec!["label".into(); 65], make(1, "x"))
        .err()
        .unwrap()
        .contains("64열"));
    let renewed = preview();
    assert!(store
        .preview_json_paste(&paste.token, columns(), make(65, &"x".repeat(4096)))
        .err()
        .unwrap()
        .contains("256 KiB"));
    assert!(store
        .apply_row_paste(&paste.token, &renewed.approval, "PROD")
        .is_err());
}

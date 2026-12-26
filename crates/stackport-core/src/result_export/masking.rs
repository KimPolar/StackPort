use super::*;
use serde_json::{json, Value};
use std::sync::OnceLock;

const CSV: ExportFormat = ExportFormat::Csv {
    include_header: false,
    spreadsheet_safe: true,
};

fn policy() -> &'static ColumnMask {
    static TEST: OnceLock<ColumnMask> = OnceLock::new();
    TEST.get_or_init(|| ColumnMask::new(&["secret", "전화번호"]))
}

fn file(dir: &Path, format: ExportFormat) -> ExportFile {
    let path = dir.join(format!("rows.{}", format.label().to_ascii_lowercase()));
    let mut file = ExportFile::open(path.to_str().unwrap(), format).unwrap();
    file.mask = policy();
    file
}

fn column(name: &str, data_type: &str) -> TypedExportColumn {
    TypedExportColumn {
        name: name.into(),
        data_type: data_type.into(),
        numeric: data_type == "int",
        encoding: (data_type == "binary").then_some("hex"),
    }
}

#[test]
fn sqlite_masks_even_null_blob_and_invalid_text_without_reading_values() {
    let dir = tempfile::tempdir().unwrap();
    let db = rusqlite::Connection::open_in_memory().unwrap();
    let mut stmt = db
        .prepare(
            "SELECT * FROM (SELECT 3 AS id, NULL AS secret, x'DEADBEEF' AS secret,
                    CAST(x'FF' AS TEXT) AS 전화번호, '=public' AS label
             UNION ALL SELECT 4, 'hidden', 8.5, 12345, 'ok')",
        )
        .unwrap();
    let columns: Vec<String> = stmt.column_names().iter().map(|&s| s.into()).collect();
    assert_eq!(columns[2], "secret:1");
    for format in [CSV, ExportFormat::Json] {
        let mut output = file(dir.path(), format);
        output.sqlite_header(&columns).unwrap();
        let mut cursor = stmt.query([]).unwrap();
        for index in 0..2 {
            output
                .write_row(cursor.next().unwrap().unwrap(), index)
                .unwrap();
        }
        let report = output.finish().unwrap().publish(2).unwrap();
        assert_eq!(report.masked_fields, 6);
        let text = fs::read_to_string(report.path).unwrap();
        if matches!(format, ExportFormat::Json) {
            let body: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(body["columns"], json!(columns));
            assert_eq!(
                body["rows"],
                json!([
                    [{"integer":"3"}, MASKED, MASKED, MASKED, "=public"],
                    [{"integer":"4"}, MASKED, MASKED, MASKED, "ok"]
                ])
            );
        } else {
            let fields = format!("\"{MASKED}\",\"{MASKED}\",\"{MASKED}\"");
            assert_eq!(
                text,
                format!("3,{fields},\"'=public\"\r\n4,{fields},\"ok\"\r\n")
            );
            assert_eq!(report.protected_fields, 1);
        }
    }
}

#[test]
fn typed_json_declares_masked_bytes_and_numbers_as_text_and_csv_never_retains_them() {
    let dir = tempfile::tempdir().unwrap();
    let columns = [
        column("secret", "binary"),
        column("id", "int"),
        column("전화번호", "int"),
        column("data", "binary"),
        column("secret", "text"),
    ];
    for format in [CSV, ExportFormat::Json] {
        let mut output = file(dir.path(), format);
        output
            .typed_header("stackport.mysql-results", &columns)
            .unwrap();
        output
            .write_typed_row(
                [
                    TypedExportValue::Binary(&[0xCC, 0xDD]),
                    TypedExportValue::Text("42"),
                    TypedExportValue::Number("56789"),
                    TypedExportValue::Binary(&[0xAB, 0xCD]),
                    TypedExportValue::Null,
                ],
                &columns,
                0,
            )
            .unwrap();
        let report = output.finish().unwrap().publish(1).unwrap();
        assert_eq!(report.masked_fields, 3);
        let text = fs::read_to_string(report.path).unwrap();
        if matches!(format, ExportFormat::Json) {
            let body: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(
                body["rows"],
                json!([[MASKED, "42", MASKED, "ABCD", MASKED]])
            );
            assert_eq!(
                body["columns"][0],
                json!({"name":"secret","data_type":"text"})
            );
            assert_eq!(body["columns"][2]["data_type"], "text");
            assert_eq!(body["columns"][3]["encoding"], "hex");
            assert_eq!(columns[0].encoding, Some("hex"));
        } else {
            assert_eq!(
                text,
                format!("\"{MASKED}\",42,\"{MASKED}\",\"X'ABCD'\",\"{MASKED}\"\r\n")
            );
        }
    }
}

#[test]
fn batch_recomputes_mask_for_each_statement_and_aggregates_counts() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("batch.json");
    let mut batch =
        JsonResultBatch::open(path.to_str().unwrap(), "stackport.postgres-script-results").unwrap();
    batch.file.mask = policy();
    batch
        .start(1, &[column("secret", "bytea"), column("id", "int")])
        .unwrap();
    batch
        .row([Ok(Some(JsonResultCell::Binary(&[0xFF]))), Ok(None)])
        .unwrap();
    batch.end(Some(1)).unwrap();
    batch.start(2, &[]).unwrap();
    batch.end(Some(0)).unwrap();
    batch
        .start(3, &[column("data", "bytea"), column("secret", "int")])
        .unwrap();
    batch
        .row([Ok(Some(JsonResultCell::Binary(&[0xAB]))), Ok(None)])
        .unwrap();
    batch.end(Some(1)).unwrap();
    let (ready, rows) = batch.finish().unwrap();
    let report = ready.publish(rows).unwrap();
    assert_eq!((report.rows, report.masked_fields), (2, 2));
    let body: Value = serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
    let parts = &body["statements"];
    assert_eq!(parts[0]["columns"][0]["data_type"], "text");
    assert_eq!(parts[0]["rows"], json!([[MASKED, null]]));
    assert_eq!(parts[1]["rows"], json!([]));
    assert_eq!(parts[2]["rows"], json!([[{"binary_hex":"AB"}, MASKED]]));
}

#[test]
fn mongo_document_paths_do_not_inherit_relational_column_rules() {
    let dir = tempfile::tempdir().unwrap();
    let columns = [column("secret", "text")];
    let mut output = file(dir.path(), CSV);
    output
        .typed_header("stackport.mongodb-results", &columns)
        .unwrap();
    output
        .write_typed_row([TypedExportValue::Text("value")], &columns, 0)
        .unwrap();
    let report = output.finish().unwrap().publish(1).unwrap();
    assert_eq!(report.masked_fields, 0);
    assert_eq!(fs::read_to_string(report.path).unwrap(), "\"value\"\r\n");
}

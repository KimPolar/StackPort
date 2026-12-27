use rusqlite::Connection;
use serde_json::json;
use stackport_core::{Cell, ExportQuery, QueryOutcome, QueryPage, SqlParameterValue, Store};
use std::mem::size_of;
use tempfile::TempDir;

struct Fixture {
    store: Store,
    id: String,
    db: Connection,
    _dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("source.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE sales(id INTEGER PRIMARY KEY, amount INTEGER, region TEXT);
             WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<260)
             INSERT INTO sales SELECT i, 9007199254740992+i, iif(i%2=0,'서울','제주') FROM seq;
             CREATE VIEW report AS SELECT region, amount FROM sales;",
        )
        .unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("test").unwrap();
        let profile = store
            .create_sqlite_profile(&project.id, "test", path.to_str().unwrap(), "DEV")
            .unwrap();
        Self {
            store,
            id: profile.id,
            db,
            _dir: dir,
        }
    }

    fn read(&self, query: &ExportQuery) -> Result<QueryPage, String> {
        let token = self.store.prepare_query().unwrap();
        let result = self.store.sqlite_dataset_prepared(&token, &self.id, query);
        assert!(!self.store.cancel_query(&token).unwrap());
        match result? {
            QueryOutcome::Completed { result } => {
                assert_eq!(result.page, 0);
                assert!(!result.has_more);
                assert_eq!(result.metrics.rows_read, result.rows.len());
                assert!(result.generated_sql.is_none());
                Ok(result)
            }
            other => panic!("unexpected response: {other:?}"),
        }
    }
}

fn sql(text: &str) -> ExportQuery {
    ExportQuery::Sql {
        sql: text.into(),
        parameters: None,
    }
}

#[test]
fn refreshes_all_rows_with_bound_parameters_and_exact_integer_text() {
    let f = Fixture::new();
    let request = |region: &str| ExportQuery::Sql {
        sql: "SELECT amount FROM report WHERE region=:area ORDER BY amount;".into(),
        parameters: Some(vec![SqlParameterValue::Text(region.into())]),
    };
    let page = f.read(&request("제주")).unwrap();
    assert_eq!(page.rows.len(), 130);
    assert_eq!(page.rows[0][0].kind, "integer");
    assert_eq!(page.rows[0][0].display, "9007199254740993");
    assert_eq!(page.rows[129][0].display, "9007199254741251");
    assert!(f.read(&request("제주' OR 1=1 --")).unwrap().rows.is_empty());
    f.db.execute("DELETE FROM sales WHERE id=1", []).unwrap();
    let next = f.read(&request("제주")).unwrap();
    assert_eq!(next.rows.len(), 129);
    assert_eq!(next.rows[0][0].display, "9007199254740995");
}

#[test]
fn follows_table_and_view_filters_and_sort_without_pagination() {
    let f = Fixture::new();
    for object in ["sales", "report"] {
        let source: ExportQuery = serde_json::from_value(json!({
            "kind":"table",
            "request": {
                "object":object,"conjunction":"all",
                "filters":[{"column":"region","condition":{"kind":"eq","value":{"kind":"text","value":"서울"}}}],
                "sort":[{"column":"amount","direction":"desc","nulls":"last"}]
            }
        })).unwrap();
        let page = f.read(&source).unwrap();
        let amount = page
            .columns
            .iter()
            .position(|name| name == "amount")
            .unwrap();
        assert_eq!(page.rows.len(), 130);
        assert_eq!(page.rows[0][amount].display, "9007199254741252");
        assert_eq!(page.rows[129][amount].display, "9007199254740994");
    }
}

#[test]
fn masks_duplicate_column_names_and_marks_unusable_values() {
    let f = Fixture::new();
    f.store
        .save_column_mask_settings(1, vec!["private_value".into()])
        .unwrap();
    f.store.activate_column_mask().unwrap();
    let page = f
        .read(&sql(
            "SELECT 'private@example.test' AS private_value, NULL AS PRIVATE_VALUE,
                printf('%05000d',1) AS preview, CAST(X'80' AS TEXT) AS invalid,
                X'DEADBEEF' AS bytes, NULL AS missing",
        ))
        .unwrap();
    assert_eq!(page.masked_columns, [0, 1]);
    let row = &page.rows[0];
    assert!(row[..2].iter().all(|cell| cell.display == "••••"));
    assert!(row[2].truncated);
    assert!(row[3].lossy_text);
    assert_eq!(row[4].kind, "blob");
    assert_eq!(row[5].kind, "null");
    let output = serde_json::to_string(&page).unwrap();
    assert!(!output.contains("private@example.test"));
    assert!(!output.contains("DEADBEEF"));

    // A protected value's original length must not affect the reported budget.
    let short = f.read(&sql("SELECT 'x' AS private_value")).unwrap();
    let long = f
        .read(&sql("SELECT printf('%05000d', 1) AS private_value"))
        .unwrap();
    let expected = size_of::<String>()
        + "private_value".len()
        + size_of::<Vec<Cell>>()
        + size_of::<Cell>()
        + "••••".len();
    assert_eq!(short.metrics.dataset_bytes, Some(expected));
    assert_eq!(long.metrics.dataset_bytes, Some(expected));
    assert_eq!(
        serde_json::to_value(&long).unwrap()["metrics"]["dataset_bytes"],
        expected
    );
}

#[test]
fn charges_dataset_headers_and_utf8_rows_but_omits_the_metric_for_pages_and_batches() {
    let f = Fixture::new();
    let empty = f.read(&sql("SELECT '서울' AS 지역 WHERE 0")).unwrap();
    let two = f
        .read(&sql("SELECT '서울' AS 지역 UNION ALL SELECT '제주'"))
        .unwrap();
    let header = size_of::<String>() + "지역".len();
    let row = size_of::<Vec<Cell>>() + size_of::<Cell>() + "서울".len();
    assert_eq!(empty.metrics.dataset_bytes, Some(header));
    assert_eq!(two.metrics.dataset_bytes, Some(header + 2 * row));

    let page = f.store.query(&f.id, "SELECT 1", 0).unwrap();
    assert!(page.metrics.dataset_bytes.is_none());
    assert!(serde_json::to_value(&page.metrics)
        .unwrap()
        .get("dataset_bytes")
        .is_none());
    let token = f.store.prepare_query().unwrap();
    let batch = f
        .store
        .query_document_prepared(&token, &f.id, "SELECT 1; SELECT 2", None)
        .unwrap();
    let json = serde_json::to_value(&batch).unwrap();
    let items = json["items"].as_array().unwrap();
    assert_eq!(items.len(), 2);
    for item in items {
        let metrics = item["result"]["metrics"].as_object().unwrap();
        assert!(!metrics.contains_key("dataset_bytes"));
    }
}

#[test]
fn rejects_oversize_results_instead_of_returning_a_partial_dataset() {
    let f = Fixture::new();
    let sequence = |count| {
        format!("WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<{count})")
    };
    let wide = |count| {
        let fields = (0..count)
            .map(|i| format!("{i} AS n{i}"))
            .collect::<Vec<_>>();
        format!("SELECT {}", fields.join(","))
    };
    let rows = f
        .read(&sql(&(sequence(10_000) + " SELECT i FROM seq")))
        .unwrap();
    assert_eq!(rows.rows.len(), 10_000);
    assert_eq!(f.read(&sql(&wide(128))).unwrap().columns.len(), 128);
    for statement in [
        sequence(10_001) + " SELECT i FROM seq",
        wide(129),
        sequence(2200) + " SELECT printf('%04096d', i) AS label FROM seq",
        "SELECT zeroblob(8388609) AS bytes".into(),
    ] {
        let error = f.read(&sql(&statement)).unwrap_err();
        assert!(error.contains("8 MiB"), "{error}");
    }
}

#[test]
fn refuses_writes_multiple_statements_and_unbound_queries_without_echoing_sql() {
    let f = Fixture::new();
    for statement in [
        "DELETE FROM sales RETURNING 'secret-value'",
        "SELECT 'secret-value'; SELECT 2;",
        "SELECT 'secret-value' FROM secret_table",
        "SELECT :secret",
        "PRAGMA schema_version",
    ] {
        let error = f.read(&sql(statement)).unwrap_err();
        assert!(!error.contains("secret") && !error.contains("SELECT"));
    }
    assert_eq!(
        f.read(&sql("SELECT count(*) FROM sales")).unwrap().rows[0][0].display,
        "260"
    );
}

#[test]
fn cancellation_drops_the_entire_read_and_consumes_its_request_token() {
    let f = Fixture::new();
    let token = f.store.prepare_query().unwrap();
    let store = f.store.clone();
    let id = f.id.clone();
    let request = token.clone();
    let running = std::thread::spawn(move || {
        let query = sql(
            "WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<1000000000)
             SELECT 1 UNION ALL SELECT sum(i) FROM seq",
        );
        store.sqlite_dataset_prepared(&request, &id, &query)
    });
    std::thread::sleep(std::time::Duration::from_millis(150));
    assert!(f.store.cancel_query(&token).unwrap());
    assert!(matches!(
        running.join().unwrap().unwrap(),
        QueryOutcome::Cancelled
    ));
    assert!(f
        .store
        .sqlite_dataset_prepared(&token, &f.id, &sql("SELECT 1"))
        .is_err());
    assert_eq!(f.read(&sql("SELECT 2")).unwrap().rows.len(), 1);
}

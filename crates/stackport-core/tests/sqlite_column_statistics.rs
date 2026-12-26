use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{Store, TableQuery};

struct Fixture {
    _root: tempfile::TempDir,
    store: Store,
    profile: String,
}

impl Fixture {
    fn new(sql: &str) -> Self {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("source.sqlite");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        let store = Store::open(root.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("stats").unwrap();
        let profile = store
            .create_sqlite_profile(&project.id, "fixture", path.to_str().unwrap(), "DEV")
            .unwrap()
            .id;
        Self {
            _root: root,
            store,
            profile,
        }
    }

    fn scan(&self, query: Value, column: &str) -> Result<Value, String> {
        let token = self.store.prepare_query()?;
        let request: TableQuery = serde_json::from_value(query).unwrap();
        let result = self
            .store
            .sqlite_column_statistics(&token, &self.profile, &request, column);
        assert!(!self.store.cancel_query(&token)?);
        result.map(|value| serde_json::to_value(value).unwrap())
    }

    fn count(&self, query: Value) -> Result<String, String> {
        let token = self.store.prepare_query()?;
        let request: TableQuery = serde_json::from_value(query).unwrap();
        let result = self
            .store
            .sqlite_record_count(&token, &self.profile, &request);
        assert!(!self.store.cancel_query(&token)?);
        result
    }
}

fn table(name: &str) -> Value {
    json!({"object": name, "filters": [], "conjunction": "all", "sort": []})
}

fn total(bars: &Value) -> u64 {
    bars.as_array()
        .unwrap()
        .iter()
        .map(|b| b["count"].as_u64().unwrap())
        .sum()
}

#[test]
fn record_count_includes_null_rows_and_never_loads_large_values() {
    let f = Fixture::new(
        "CREATE TABLE t(v);
         INSERT INTO t VALUES (NULL), (NULL), (''), (0), (x'00');
         CREATE TABLE empty(v);
         CREATE VIEW oversized AS SELECT zeroblob(17000000) AS v FROM t;",
    );
    assert_eq!(f.count(table("t")).unwrap(), "5");
    assert_eq!(f.count(table("empty")).unwrap(), "0");
    assert_eq!(f.count(table("oversized")).unwrap(), "5");
}

#[test]
fn record_count_matches_applied_filters_across_pages_on_a_quoted_view() {
    let f = Fixture::new(
        r#"CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT);
           WITH RECURSIVE ids(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM ids WHERE v < 205)
             INSERT INTO t SELECT v, CASE WHEN v <= 201 THEN 'x'' OR 1=1 --' END FROM ids;
           CREATE VIEW "v""iew" AS SELECT id AS "row""id", name FROM t;"#,
    );
    let mut request = table("v\"iew");
    request["filters"] = json!([
        {"column":"name", "condition":{"kind":"eq","value":{"kind":"text","value":"x' OR 1=1 --"}}},
        {"column":"row\"id", "condition":{"kind":"gt","value":{"kind":"integer","value":"1"}}}
    ]);
    request["sort"] = json!([{"column":"row\"id","direction":"desc","nulls":"last"}]);
    assert_eq!(f.count(request.clone()).unwrap(), "200");
    request["filters"][1]["condition"]["value"]["value"] = json!("205");
    assert_eq!(f.count(request.clone()).unwrap(), "0");
    request["conjunction"] = json!("any");
    assert_eq!(f.count(request.clone()).unwrap(), "201");
    request["filters"][1]["condition"]["value"]["value"] = json!("203");
    assert_eq!(f.count(request).unwrap(), "203");
}

#[test]
fn record_count_revalidates_identifiers_and_consumes_cancelled_tokens() {
    let f = Fixture::new("CREATE TABLE t(v); INSERT INTO t VALUES (1);");
    assert!(f.count(table("sqlite_schema")).is_err());
    assert!(f.count(table("t\"; DROP TABLE t;--")).is_err());
    let mut stale = table("t");
    stale["sort"] = json!([{"column":"gone","direction":"desc","nulls":"last"}]);
    assert!(f.count(stale).is_err());
    let mut stale = table("t");
    stale["filters"] = json!([{"column":"gone","condition":{"kind":"is_null"}}]);
    assert!(f.count(stale).is_err());
    let token = f.store.prepare_query().unwrap();
    let request: TableQuery = serde_json::from_value(table("t")).unwrap();
    assert!(f.store.cancel_query(&token).unwrap());
    let read = || f.store.sqlite_record_count(&token, &f.profile, &request);
    assert!(read().unwrap_err().contains("중단"));
    assert!(read().is_err());
    assert_eq!(f.count(table("t")).unwrap(), "1");
}

#[test]
fn record_count_can_interrupt_a_running_scan() {
    let f = Fixture::new(
        "CREATE VIEW endless AS WITH RECURSIVE ids(v) AS (
             VALUES(1) UNION ALL SELECT v+1 FROM ids
         ) SELECT v FROM ids;",
    );
    let token = f.store.prepare_query().unwrap();
    let request: TableQuery = serde_json::from_value(table("endless")).unwrap();
    std::thread::scope(|scope| {
        let runner = scope.spawn(|| f.store.sqlite_record_count(&token, &f.profile, &request));
        std::thread::sleep(std::time::Duration::from_millis(80));
        assert!(f.store.cancel_query(&token).unwrap());
        assert!(runner.join().unwrap().unwrap_err().contains("중단"));
    });
    assert!(!f.store.cancel_query(&token).unwrap());
}

#[test]
fn filtered_view_scans_all_pages_and_binds_values() {
    let fixture = Fixture::new(
        r#"
        CREATE TABLE source(id INTEGER PRIMARY KEY, name TEXT);
        WITH RECURSIVE t(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM t WHERE v < 205)
            INSERT INTO source SELECT v, CASE WHEN v = 205 THEN 'other' ELSE 'x'' OR 1=1 --' END FROM t;
        CREATE VIEW "v""iew" AS SELECT id AS "co""l", name FROM source;"#,
    );
    let mut request = table("v\"iew");
    request["filters"] = json!([{"column":"name", "condition":{"kind":"eq",
        "value":{"kind":"text","value":"x' OR 1=1 --"}}}]);
    request["sort"] = json!([{"column":"co\"l","direction":"desc","nulls":"last"}]);
    let result = fixture.scan(request.clone(), "co\"l").unwrap();
    assert_eq!(result["rows"], 204);
    assert_eq!(result["numeric"], 204);
    assert_eq!(result["distinct"], 204);
    assert_eq!(result["sum"], "20910");
    assert_eq!(result["mean"], "102.5");
    assert_eq!(result["approximate"], false);
    assert_eq!(result["min"], "1");
    assert_eq!(result["max"], "204");
    assert_eq!(result["frequencies"].as_array().unwrap().len(), 8);
    assert_eq!(
        result["bins"][0],
        json!({"label":"1 이상 26.375 미만","count":26})
    );
    assert_eq!(
        result["bins"][7],
        json!({"label":"178.625 이상 204 이하","count":26})
    );
    assert_eq!(total(&result["bins"]), 204);
    request["filters"][0]["condition"]["value"]["value"] = json!("missing");
    let empty = fixture.scan(request, "co\"l").unwrap();
    assert_eq!(empty["rows"], 0);
    assert_eq!(empty["distinct"], 0);
    assert_eq!(empty["frequencies"], json!([]));
    assert_eq!(empty["bins"], json!([]));
    assert!(empty["sum"].is_null());
    assert!(empty["mean"].is_null());
    assert!(empty["min"].is_null());
    assert!(empty["max"].is_null());
}

#[test]
fn null_empty_text_blob_and_numeric_storage_classes_stay_separate() {
    let fixture = Fixture::new(
        "CREATE TABLE mixed(v);
         INSERT INTO mixed VALUES(NULL),(''),(''),(0),('0'),(0.0),(x''),(x'00'),(x'00'),(cast(x'80' as text));",
    );
    let result = fixture.scan(table("mixed"), "v").unwrap();
    assert_eq!(result["rows"], 10);
    assert_eq!(result["nulls"], 1);
    assert_eq!(result["empty"], 2);
    assert_eq!(result["numeric"], 2);
    assert_eq!(result["distinct"], 6);
    assert_eq!(result["sum"], "0");
    assert_eq!(result["approximate"], true);
    assert_eq!(result["bins"], json!([{"label":"0","count":2}]));
    assert_eq!(
        result["frequencies"],
        json!([
            {"label":"(빈 문자열)","count":2},
            {"label":"0","count":2},
            {"label":"BLOB · 0x00 (1 B)","count":2},
            {"label":"\"0\"","count":1},
            {"label":"BLOB · 0x (0 B)","count":1},
            {"label":"UTF-8 오류 · 0x80 (1 B)","count":1},
        ])
    );
}

#[test]
fn integer_totals_and_bins_do_not_pass_through_double_precision() {
    let fixture = Fixture::new(
        "CREATE TABLE big(v INTEGER);
         INSERT INTO big VALUES (9223372036854775806),(9223372036854775807);
         CREATE TABLE span(v INTEGER);
         INSERT INTO span VALUES (-9223372036854775808), (0), (9223372036854775807);",
    );
    let result = fixture.scan(table("big"), "v").unwrap();
    assert_eq!(result["sum"], "18446744073709551613");
    assert_eq!(result["mean"], "9223372036854775806.5");
    assert_eq!(result["approximate"], false);
    assert_eq!(result["min"], "9223372036854775806");
    assert_eq!(result["max"], "9223372036854775807");
    assert_eq!(result["distinct"], 2);
    assert_eq!(result["bins"][0]["count"], 1);
    assert_eq!(result["bins"][7]["count"], 1);
    let span = fixture.scan(table("span"), "v").unwrap();
    assert_eq!(span["sum"], "-1");
    assert_eq!(span["approximate"], true);
    assert_eq!(span["mean"], "-0.33333333");
    assert_eq!(span["bins"][4]["count"], 1);
    assert_eq!(total(&span["bins"]), 3);
}

#[test]
fn real_histogram_uses_half_open_intervals_and_rejects_infinity() {
    let fixture = Fixture::new(
        "CREATE TABLE samples(v REAL);
         INSERT INTO samples VALUES (-0.5),(-0.375),(-0.25),(-0.125),(0),(0.125),(0.25),(0.375),(0.5);
         CREATE VIEW unbounded AS SELECT 1e999 AS v;"
    );
    let result = fixture.scan(table("samples"), "v").unwrap();
    assert_eq!(result["mean"], "0");
    assert_eq!(result["approximate"], true);
    assert_eq!(
        result["bins"][0],
        json!({"label":"-0.5 이상 -0.375 미만","count":1})
    );
    assert_eq!(
        result["bins"][7],
        json!({"label":"0.375 이상 0.5 이하","count":2})
    );
    assert_eq!(total(&result["bins"]), 9);
    assert!(fixture
        .scan(table("unbounded"), "v")
        .unwrap_err()
        .contains("무한대"));
}

#[test]
fn compensation_preserves_small_terms_and_exact_integer_subtotals() {
    let f = Fixture::new(
        "CREATE TABLE t(v);
         INSERT INTO t VALUES (9223372036854775807),(-9223372036854775808),(0.125),(1e100),(-1e100);
         CREATE VIEW overflow AS SELECT 1e308 AS v UNION ALL SELECT 1e308;",
    );
    let result = f.scan(table("t"), "v").unwrap();
    assert_eq!(result["sum"], "-0.875");
    assert_eq!(result["mean"], "-0.175");
    assert_eq!(result["numeric"], 5);
    assert_eq!(result["approximate"], true);
    assert_eq!(total(&result["bins"]), 5);
    assert!(f.scan(table("overflow"), "v").unwrap_err().contains("범위"));
}

#[test]
fn cancellation_interrupts_a_running_filtered_view() {
    let f = Fixture::new(
        "CREATE VIEW endless AS WITH RECURSIVE t(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM t)
          SELECT sum(v) AS v FROM t;",
    );
    let token = f.store.prepare_query().unwrap();
    let query: TableQuery = serde_json::from_value(table("endless")).unwrap();
    std::thread::scope(|scope| {
        let runner = scope.spawn(|| {
            f.store
                .sqlite_column_statistics(&token, &f.profile, &query, "v")
        });
        std::thread::sleep(std::time::Duration::from_millis(80));
        assert!(f.store.cancel_query(&token).unwrap());
        assert!(runner.join().unwrap().unwrap_err().contains("중단"));
    });
    assert!(!f.store.cancel_query(&token).unwrap());
}

#[test]
fn stale_identifiers_duplicate_sort_and_cancelled_tokens_are_rejected() {
    let f = Fixture::new("CREATE TABLE t(v); INSERT INTO t VALUES (1);");
    assert!(f.scan(table("t"), "rowid").is_err());
    assert!(f.scan(table("t"), "v\" FROM t; DROP TABLE t;--").is_err());
    assert!(f.scan(table("sqlite_schema"), "name").is_err());
    let mut bad = table("t");
    bad["filters"] = json!([{"column":"gone","condition":{"kind":"is_null"}}]);
    assert!(f.scan(bad, "v").is_err());
    let mut bad_sort = table("t");
    let sort = json!({"column":"gone","direction":"desc","nulls":"last"});
    bad_sort["sort"] = json!([sort]);
    assert!(f.scan(bad_sort.clone(), "v").is_err());
    bad_sort["sort"][0]["column"] = json!("v");
    bad_sort["sort"] = json!([bad_sort["sort"][0], bad_sort["sort"][0]]);
    assert!(f.scan(bad_sort, "v").is_err());
    let request: TableQuery = serde_json::from_value(table("t")).unwrap();
    let token = f.store.prepare_query().unwrap();
    assert!(f.store.cancel_query(&token).unwrap());
    let error = f
        .store
        .sqlite_column_statistics(&token, &f.profile, &request, "v")
        .unwrap_err();
    assert!(error.contains("중단"));
    assert!(f
        .store
        .sqlite_column_statistics(&token, &f.profile, &request, "v")
        .is_err());
    assert_eq!(f.scan(table("t"), "v").unwrap()["sum"], "1");
}

#[test]
fn bounds_apply_to_the_source_before_preview_truncation_and_never_return_partial_totals() {
    let f = Fixture::new(
        "CREATE VIEW labels AS SELECT printf('%01024d', 1) AS v UNION ALL SELECT printf('%01024d', 2);
         CREATE VIEW large AS SELECT zeroblob(9000000) AS v UNION ALL SELECT zeroblob(9000001);
         CREATE VIEW wide AS SELECT zeroblob(17000000) AS v;
         CREATE VIEW many AS WITH RECURSIVE t(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM t WHERE v < 250001)
            SELECT v FROM t;",
    );
    let labels = f.scan(table("labels"), "v").unwrap();
    assert_eq!(labels["distinct"], 2);
    assert!(labels["frequencies"][0]["label"].as_str().unwrap().len() < 100);
    assert_ne!(
        labels["frequencies"][0]["label"],
        labels["frequencies"][1]["label"]
    );
    assert!(f.scan(table("large"), "v").unwrap_err().contains("16 MiB"));
    assert!(f.scan(table("wide"), "v").unwrap_err().contains("16 MiB"));
    assert!(f.scan(table("many"), "v").unwrap_err().contains("250,000"));
}

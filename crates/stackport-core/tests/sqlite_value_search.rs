use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{DataSearchInput, DataSearchReport, Store};

struct Fixture {
    _dir: tempfile::TempDir,
    store: Store,
    id: String,
}

impl Fixture {
    fn new(sql: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("search.db");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("search").unwrap();
        let id = store
            .create_sqlite_profile(&project.id, "values", path.to_str().unwrap(), "DEV")
            .unwrap()
            .id;
        Self {
            _dir: dir,
            store,
            id,
        }
    }

    fn run(&self, input: DataSearchInput) -> Result<DataSearchReport, String> {
        let token = self.store.prepare_query().unwrap();
        let report = self.store.search_sqlite_values(&self.id, &token, input);
        assert!(!self.store.cancel_query(&token).unwrap());
        report
    }
}

fn search(term: &str) -> DataSearchInput {
    DataSearchInput {
        term: term.into(),
        table: String::new(),
        schema: None,
        column: String::new(),
        case_sensitive: false,
        whole: false,
    }
}

#[test]
fn literal_unicode_after_page_one_opens_one_row_with_composite_keys() {
    let f = Fixture::new(
        r#"
        CREATE TABLE "배송 ""test"""("지역" TEXT, "주문" INTEGER, "수신""처" TEXT, PRIMARY KEY("주문","지역")) WITHOUT ROWID;
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<151)
        INSERT INTO "배송 ""test""" SELECT '서울', i, '보통' FROM n;
        INSERT INTO "배송 ""test""" VALUES('제주',9007199254740993,'🇰🇷 (%_''.*) 한글 ÄÖÜ');
        CREATE VIEW copy AS SELECT * FROM "배송 ""test""";
        CREATE TABLE secondary(id INTEGER PRIMARY KEY, value TEXT);
        INSERT INTO secondary VALUES(7,'ÄÖÜ');
    "#,
    );
    let mut input = search("äöü");
    let all = f.run(input.clone()).unwrap();
    assert_eq!(
        (all.scanned_tables, all.hits.len(), all.skipped_tables),
        (2, 2, 0)
    );
    input.column = "수신\"".into();
    input.table = "\"TEST".into();
    let report = f.run(input.clone()).unwrap();
    assert_eq!(report.hits.len(), 1);
    let hit = &report.hits[0];
    assert_eq!(hit.column, "수신\"처");
    assert_eq!(hit.table, "배송 \"test\"");
    assert_eq!(hit.keys.len(), 2);
    assert!(hit
        .keys
        .iter()
        .any(|key| key.kind == "integer" && key.value == "9007199254740993"));
    let filters: Vec<Value> = hit.keys.iter().map(|key| json!({"column": key.column, "condition":{"kind":"eq","value":{"kind":key.kind,"value":key.value}}})).collect();
    let query = serde_json::from_value(
        json!({"object": hit.table, "filters": filters, "conjunction":"all","sort":[]}),
    )
    .unwrap();
    let result = f
        .store
        .query_object_prepared(&f.store.prepare_query().unwrap(), &f.id, &query, 0)
        .unwrap();
    let result = serde_json::to_value(result).unwrap();
    let rows = result["result"]["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0][2]["display"], hit.excerpt);
    assert_eq!(f.run(search("%_'.*")).unwrap().hits.len(), 1);
    input.case_sensitive = true;
    assert!(f.run(input).unwrap().hits.is_empty());
    assert!(f.run(search("' OR 1=1 --")).unwrap().hits.is_empty());
}

#[test]
fn skips_non_scalar_or_computed_values_and_never_returns_partial_keys() {
    let f = Fixture::new(
        r#"
        CREATE TABLE samples(k TEXT PRIMARY KEY, label, computed TEXT AS ('match'));
        INSERT INTO samples VALUES (NULL,'match'),('missing',NULL),('binary',x'6D61746368'),
         ('invalid',cast(x'ff6D61746368' AS TEXT)),('x','matching'),
         (printf('%0130d',0),'match'),('n',17.25),('exact','MATCH');
        CREATE TABLE quoted(a TEXT,b BLOB,label,PRIMARY KEY(a,b));
        INSERT INTO quoted VALUES ('one',x'00','match');
        CREATE VIEW ignored AS SELECT * FROM samples;
    "#,
    );
    let mut input = search("match");
    input.whole = true;
    let found = f.run(input).unwrap();
    assert_eq!(found.hits.len(), 4);
    assert_eq!(found.skipped_columns, 1);
    assert!(found.hits.iter().all(|hit| hit.column == "label"));
    assert_eq!(
        found.hits.iter().filter(|hit| hit.keys.is_empty()).count(),
        3
    );
    assert_eq!(f.run(search("17.25")).unwrap().hits.len(), 1);
    assert!(f.run(search("NULL")).unwrap().hits.is_empty());
}

#[test]
fn pragma_names_cannot_replace_the_catalog_or_expose_views_and_shadow_tables() {
    let f = Fixture::new(
        r#"
        CREATE TABLE pragma_table_list(schema TEXT, type TEXT, name TEXT);
        INSERT INTO pragma_table_list VALUES('main','table','fake_view');
        CREATE TABLE pragma_table_xinfo(label TEXT);
        INSERT INTO pragma_table_xinfo VALUES('needle');
        CREATE TABLE "a'""b"(id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO "a'""b" VALUES(42,'needle');
        CREATE VIEW fake_view AS SELECT 'needle' AS label;
        CREATE VIRTUAL TABLE docs USING fts5(label);
        INSERT INTO docs VALUES('needle');
    "#,
    );
    let result = f.run(search("needle")).unwrap();
    assert_eq!(result.scanned_tables, 3);
    assert_eq!(result.skipped_tables, 0);
    assert_eq!(result.hits.len(), 2);
    assert_eq!(result.hits[0].table, "a'\"b");
    assert_eq!(result.hits[0].keys[0].value, "42");
    assert_eq!(result.hits[1].table, "pragma_table_xinfo");
}

#[test]
fn large_blobs_and_text_never_discard_searchable_siblings() {
    let f = Fixture::new(
        r#"
        CREATE TABLE large_blob(id INTEGER PRIMARY KEY, payload, sibling TEXT);
        INSERT INTO large_blob VALUES(1, zeroblob(16777217), 'needle');
        CREATE TABLE large_text(id INTEGER PRIMARY KEY, payload, sibling TEXT);
        INSERT INTO large_text VALUES(1, printf('%01048570d',0) || 'needle', NULL);
        INSERT INTO large_text VALUES(2, 'needle' || printf('%01048571d',0), 'needle');
        INSERT INTO large_text VALUES(3, NULL, 'needle');
    "#,
    );
    let mut input = search("needle");
    input.table = "large_blob".into();
    let blobs = f.run(input.clone()).unwrap();
    assert_eq!(blobs.skipped_tables, 0);
    assert_eq!(blobs.hits.len(), 1);
    assert_eq!(blobs.hits[0].column, "sibling");
    assert!(!blobs.truncated);

    input.table = "large_text".into();
    let text = f.run(input.clone()).unwrap();
    assert_eq!(text.skipped_tables, 0);
    assert_eq!(text.oversized_cells, 1);
    assert!(text.truncated);
    assert_eq!(text.hits.len(), 3);
    assert_eq!(text.hits[0].column, "payload");
    assert_eq!(text.hits[0].keys[0].value, "1");
    assert_eq!(text.hits[1].column, "sibling");
    assert_eq!(text.hits[1].keys[0].value, "2");
    assert_eq!(text.hits[2].keys[0].value, "3");
    input.column = "sibling".into();
    let scoped = f.run(input).unwrap();
    assert!(!scoped.truncated);
    assert_eq!(scoped.hits.len(), 2);
}

#[test]
fn wide_tables_share_a_sixteen_mib_read_budget_between_projected_columns() {
    let columns = (0..30)
        .map(|i| format!("c{i} TEXT"))
        .collect::<Vec<_>>()
        .join(",");
    // 32 projected fields allow exactly 512 KiB each. The two Unicode values
    // differ by a byte and both fit when the search is scoped to the payload.
    let f = Fixture::new(&format!(
        "CREATE TABLE wide(id INTEGER PRIMARY KEY, payload TEXT, {columns});
         INSERT INTO wide(id,payload) VALUES(1, printf('%0524285d',0) || '끝'),
         (2, printf('%0524286d',0) || '끝');"
    ));
    let mut input = search("끝");
    let all = f.run(input.clone()).unwrap();
    assert!(all.truncated);
    assert_eq!(all.oversized_cells, 1);
    assert_eq!(all.hits.len(), 1);
    assert_eq!(all.hits[0].keys[0].value, "1");
    input.column = "payload".into();
    let scoped = f.run(input).unwrap();
    assert!(!scoped.truncated);
    assert_eq!(scoped.hits.len(), 2);
}

#[test]
fn long_values_show_context_from_the_original_value_and_limit_results() {
    let f = Fixture::new(
        r#"
        CREATE TABLE big(id INTEGER PRIMARY KEY, memo);
        INSERT INTO big VALUES(1, printf('%010000d',0) || '가나다😀' || printf('%010000d',0));
        WITH RECURSIVE n(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM n WHERE i<202)
        INSERT INTO big SELECT i,'many' FROM n;
    "#,
    );
    let result = f.run(search("나다")).unwrap();
    let value = &result.hits[0].excerpt;
    assert!(value.starts_with('…') && value.ends_with('…') && value.contains("가나다😀"));
    assert!(value.chars().count() <= 180);
    let result = f.run(search("many")).unwrap();
    assert_eq!(result.hits.len(), 200);
    assert!(result.truncated);
    assert!(!f.run(search("no match")).unwrap().truncated);
}

#[test]
fn table_and_column_limits_are_explicit_and_filters_can_reach_beyond_them() {
    let cols = (0..129)
        .map(|i| format!("c{i:03} TEXT"))
        .collect::<Vec<_>>()
        .join(", ");
    let mut sql = format!("CREATE TABLE items({cols});INSERT INTO items(c128) VALUES ('found');");
    for i in 0..256 {
        sql += &format!("CREATE TABLE t{i:03}(memo TEXT);");
    }
    sql += "INSERT INTO t255 VALUES ('found');";
    let f = Fixture::new(&sql);
    let mut input = search("found");
    let report = f.run(input.clone()).unwrap();
    assert!(report.truncated);
    assert_eq!(report.scanned_tables, 256);
    assert_eq!(report.skipped_columns, 1);
    assert!(report.hits.is_empty());
    input.table = "t255".into();
    assert_eq!(f.run(input.clone()).unwrap().hits.len(), 1);
    input.table.clear();
    input.column = "c128".into();
    assert_eq!(f.run(input).unwrap().hits.len(), 1);
}

#[test]
fn validates_inputs_consumes_tokens_and_honours_pre_cancel() {
    let f = Fixture::new("CREATE TABLE t(s TEXT); INSERT INTO t VALUES ('ok');");
    for term in ["", "a\0b", &"a".repeat(129)] {
        assert!(f.run(search(term)).is_err());
    }
    let mut other = search("ok");
    other.schema = Some("temp".into());
    assert!(f.run(other).is_err());
    let token = f.store.prepare_query().unwrap();
    assert!(f.store.cancel_query(&token).unwrap());
    assert!(f
        .store
        .search_sqlite_values(&f.id, &token, search("ok"))
        .unwrap_err()
        .contains("중단"));
    assert!(!f.store.cancel_query(&token).unwrap());
    assert!(f
        .store
        .search_sqlite_values(&f.id, &token, search("ok"))
        .is_err());
    assert_eq!(f.run(search("ok")).unwrap().hits.len(), 1);
}

use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use stackport_core::{SqliteDataSyncSelection, Store};
use std::path::Path;
use tempfile::TempDir;

struct Fixture {
    dir: TempDir,
    store: Store,
    source: String,
    target: String,
}

const TABLE: &str = "order\"items";
const CREATE: &str = r#"CREATE TABLE "order""items" (
    name TEXT, seq INTEGER, scope TEXT, value, local TEXT DEFAULT 'target default'
);"#;

impl Fixture {
    fn new(source_ddl: &str, target_ddl: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("동기화 테스트").unwrap();
        for (name, ddl) in [("source", source_ddl), ("target", target_ddl)] {
            let path = dir.path().join(format!("{name}.sqlite"));
            Connection::open(&path).unwrap().execute_batch(ddl).unwrap();
        }
        let profile = |name: &str, environment| {
            store
                .create_sqlite_profile(
                    &project.id,
                    name,
                    dir.path().join(format!("{name}.sqlite")).to_str().unwrap(),
                    environment,
                )
                .unwrap()
                .id
        };
        let source = profile("source", "DEV");
        let target = profile("target", "PROD");
        Self {
            dir,
            store,
            source,
            target,
        }
    }

    fn db(&self, name: &str) -> Connection {
        Connection::open(self.dir.path().join(format!("{name}.sqlite"))).unwrap()
    }

    fn compare(
        &self,
        source_filter: Value,
        target_filter: Value,
        columns: &[&str],
    ) -> Result<Value, String> {
        let side =
            |profile: &str, filter| json!({"profile_id":profile,"table":TABLE,"filter":filter});
        let input = json!({
            "source": side(&self.source, source_filter), "target": side(&self.target, target_filter),
            "keys": ["name", "seq"], "columns": columns,
        });
        self.store
            .compare_sqlite_data(serde_json::from_value(input).unwrap())
            .map(|result| serde_json::to_value(result).unwrap())
    }

    fn apply(
        &self,
        comparison: &Value,
        flags: (bool, bool, bool),
        path: &Path,
        production: &str,
    ) -> Result<Value, String> {
        let (insert, update, delete) = flags;
        let selection: SqliteDataSyncSelection =
            serde_json::from_value(json!({"insert":insert,"update":update,"delete":delete}))
                .unwrap();
        self.store
            .apply_sqlite_data_sync(
                comparison["token"].as_str().unwrap(),
                selection,
                path.to_str().unwrap(),
                true,
                production,
            )
            .map(|report| serde_json::to_value(report).unwrap())
    }
}

fn no_filter() -> Value {
    json!({"filters":[],"sort":[],"conjunction":"all"})
}

fn within(value: &str) -> Value {
    json!({"filters":[{"column":"scope","condition":{"kind":"eq","value":{"kind":"text","value":value}}}],
           "sort":[],"conjunction":"all"})
}

#[test]
fn scoped_composite_keys_preserve_types_and_excluded_values_and_require_opt_in_delete() {
    let fixture = Fixture::new(CREATE, CREATE);
    fixture.db("source").execute_batch(r#"INSERT INTO "order""items" VALUES
        ('a',1,'active',x'00ff','private source'), ('a',2,'active',9007199254740993,'private source'),
        ('a',4,'archived','outside source','private source'), ('a',5,'active',NULL,'private source'),
        ('z',1,'archived','ignored','private source');"#).unwrap();
    fixture.db("target").execute_batch(r#"INSERT INTO "order""items" VALUES
        ('a',1,'active','outdated','private target'), ('a',3,'active','delete later','private target'),
        ('a',4,'active','protected target','private target'), ('a',5,'active',NULL,'private target'),
        ('z',1,'archived','ignored target','private target');"#).unwrap();
    assert_eq!(
        fixture.store.sqlite_data_tables(&fixture.target).unwrap(),
        vec![TABLE]
    );
    let comparison = fixture
        .compare(within("active"), within("active"), &["scope", "value"])
        .unwrap();
    assert_eq!(
        comparison["counts"],
        json!({"insert":1,"update":1,"delete":1,"outside_scope":1,"unchanged":1})
    );
    assert_eq!(comparison["requires_production_confirmation"], true);
    assert!(comparison["sql"]["update"]
        .as_str()
        .unwrap()
        .contains(r#"main."order""items""#));
    let conflict = comparison["samples"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["change"] == "outside_scope")
        .unwrap();
    assert_eq!(conflict["source_in_scope"], false);
    assert_eq!(conflict["target_in_scope"], true);
    assert_eq!(
        comparison["samples"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["change"] == "update")
            .unwrap()["source"][3]["kind"],
        "blob"
    );
    let backup = fixture.dir.path().join("before.sqlite");
    assert!(fixture
        .apply(&comparison, (true, true, false), &backup, "")
        .unwrap_err()
        .contains("PROD"));
    assert!(!backup.exists());
    let result = fixture
        .apply(&comparison, (true, true, false), &backup, "PROD")
        .unwrap();
    assert_eq!(result["applied"]["insert"], 1);
    assert_eq!(result["applied"]["update"], 1);
    assert_eq!(result["applied"]["delete"], 0);
    assert_eq!(result["verified_rows"], 5);
    assert_eq!(result["sha256"].as_str().unwrap().len(), 64);
    let target = fixture.db("target");
    let row: (String, String) = target
        .query_row(
            r#"SELECT hex(value), local FROM "order""items" WHERE name='a' AND seq=1"#,
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(row, ("00FF".into(), "private target".into()));
    let row: (i64, String) = target
        .query_row(
            r#"SELECT value, local FROM "order""items" WHERE name='a' AND seq=2"#,
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(row, (9007199254740993, "target default".into()));
    let old: String = Connection::open(&backup)
        .unwrap()
        .query_row(
            r#"SELECT value FROM "order""items" WHERE name='a' AND seq=1"#,
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(old, "outdated");
    let replay = fixture
        .apply(&comparison, (true, true, false), &backup, "PROD")
        .unwrap_err();
    assert!(replay.contains("만료"));
    let remaining = fixture
        .compare(within("active"), within("active"), &["scope", "value"])
        .unwrap();
    assert_eq!(remaining["counts"]["delete"], 1);
    let report = fixture
        .apply(
            &remaining,
            (false, false, true),
            &fixture.dir.path().join("before-delete.sqlite"),
            "PROD",
        )
        .unwrap();
    assert_eq!(report["applied"]["delete"], 1);
    let present = |seq| {
        target
            .query_row(
                r#"SELECT value FROM "order""items" WHERE name='a' AND seq=?1"#,
                [seq],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .unwrap()
    };
    assert_eq!(present(3), None);
    assert_eq!(present(4).as_deref(), Some("protected target"));
    let audit = fixture.store.list_audit_events(None).unwrap().events;
    let audit = serde_json::to_string(&audit).unwrap();
    assert!(audit.contains("sqlite-reviewed-data-sync-with-backup"));
    assert!(!audit.contains("private target") && !audit.contains("before.sqlite"));
}

#[test]
fn stale_source_or_target_blocks_apply_and_duplicate_or_null_keys_block_compare() {
    let fixture = Fixture::new(CREATE, CREATE);
    fixture
        .db("source")
        .execute_batch(r#"INSERT INTO "order""items" VALUES ('a',1,'active','source',NULL)"#)
        .unwrap();
    fixture
        .db("target")
        .execute_batch(r#"INSERT INTO "order""items" VALUES ('a',1,'active','target',NULL)"#)
        .unwrap();
    for side in ["source", "target"] {
        let comparison = fixture
            .compare(no_filter(), no_filter(), &["value"])
            .unwrap();
        fixture
            .db(side)
            .execute_batch(r#"UPDATE "order""items" SET value=value||' concurrent'"#)
            .unwrap();
        let backup = fixture.dir.path().join("should-not-exist.sqlite");
        assert!(fixture
            .apply(&comparison, (false, true, false), &backup, "PROD")
            .unwrap_err()
            .contains("변경되었습니다"));
        assert!(!backup.exists());
    }
    let source = fixture.db("source");
    source
        .execute_batch(r#"INSERT INTO "order""items" VALUES ('a',1,'archived','duplicate',NULL)"#)
        .unwrap();
    assert!(fixture
        .compare(within("active"), within("active"), &["value"])
        .unwrap_err()
        .contains("중복"));
    source
        .execute_batch(r#"UPDATE "order""items" SET seq=NULL WHERE scope='archived'"#)
        .unwrap();
    assert!(fixture
        .compare(within("active"), within("active"), &["value"])
        .unwrap_err()
        .contains("NULL"));
}

#[test]
fn replacement_conflict_or_filter_drift_rolls_back_previous_updates() {
    let target = r#"CREATE TABLE "order""items" (
        name TEXT, seq INTEGER, scope TEXT DEFAULT 'archived', value UNIQUE ON CONFLICT REPLACE, local TEXT
    ); INSERT INTO "order""items" VALUES ('a',1,'active','target',NULL),('a',3,'archived','duplicate',NULL);"#;
    let fixture = Fixture::new(CREATE, target);
    let source = fixture.db("source");
    source.execute_batch(r#"INSERT INTO "order""items" VALUES ('a',1,'active','updated',NULL),('a',2,'active','duplicate',NULL)"#).unwrap();
    let read = || {
        fixture
            .db("target")
            .query_row(
                r#"SELECT value FROM "order""items" WHERE seq=1"#,
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
    };
    let comparison = fixture
        .compare(within("active"), within("active"), &["value"])
        .unwrap();
    let conflict = fixture
        .apply(
            &comparison,
            (true, true, false),
            &fixture.dir.path().join("unique.sqlite"),
            "PROD",
        )
        .unwrap_err();
    assert!(conflict.contains("UNIQUE"), "{conflict}");
    assert_eq!(read(), "target");
    source
        .execute_batch(r#"UPDATE "order""items" SET value='new' WHERE seq=2"#)
        .unwrap();
    let comparison = fixture
        .compare(within("active"), within("active"), &["value"])
        .unwrap();
    let error = fixture
        .apply(
            &comparison,
            (true, true, false),
            &fixture.dir.path().join("scope.sqlite"),
            "PROD",
        )
        .unwrap_err();
    assert!(error.contains("불일치 1행"), "{error}");
    assert_eq!(read(), "target");
    let rows: i32 = fixture
        .db("target")
        .query_row(r#"SELECT count(*) FROM "order""items""#, [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(rows, 2);
}

#[test]
fn side_effects_never_commit_and_triggered_tables_remain_comparable() {
    let source = format!(r#"{CREATE} CREATE UNIQUE INDEX lookup ON "order""items"(name,seq);"#);
    let target = format!(
        r#"{source}
        CREATE TABLE child (name, seq, FOREIGN KEY(name,seq) REFERENCES "order""items"(name,seq) ON DELETE CASCADE);
        INSERT INTO "order""items" VALUES ('a',1,'active','target',NULL);
        INSERT INTO child VALUES ('a',1);"#
    );
    let fixture = Fixture::new(&source, &target);
    let comparison = fixture.compare(no_filter(), no_filter(), &[]).unwrap();
    let error = fixture
        .apply(
            &comparison,
            (false, false, true),
            &fixture.dir.path().join("cascade.sqlite"),
            "PROD",
        )
        .unwrap_err();
    assert!(error.contains("연쇄"), "{error}");
    let target_db = fixture.db("target");
    let count: i64 = target_db
        .query_row("SELECT count(*) FROM child", [], |row| row.get(0))
        .unwrap();
    assert_eq!(count, 1);
    target_db.execute_batch(r#"CREATE TRIGGER items_changed AFTER DELETE ON "order""items" BEGIN DELETE FROM child; END"#).unwrap();
    let comparison = fixture.compare(no_filter(), no_filter(), &[]).unwrap();
    assert_eq!(comparison["counts"]["delete"], 1);
    assert!(comparison["token"].is_null());
    assert!(comparison["apply_unavailable"]
        .as_str()
        .unwrap()
        .contains("트리거"));
}

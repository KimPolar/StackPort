use rusqlite::{Connection, OptionalExtension};
use serde_json::{json, Value};
use stackport_core::{SqliteDataSyncSelection, SqliteSyncSides, Store};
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

fn row_id(comparison: &Value, seq: i64) -> u64 {
    comparison["samples"]
        .as_array()
        .unwrap()
        .iter()
        .find_map(|row| {
            let entry = if row["source"].is_null() {
                &row["target"]
            } else {
                &row["source"]
            };
            (entry[1]["display"].as_str()?.parse::<i64>().ok()? == seq)
                .then(|| row["row_id"].as_u64().unwrap())
        })
        .unwrap()
}

fn plan_input(bidirectional: bool, fill: bool, priority: &str, rows: Value) -> Value {
    json!({
        "bidirectional": bidirectional, "selection": {"insert":fill,"update":priority!="skip","delete":false},
        "priority":priority, "rows":rows,
    })
}

impl Fixture {
    fn preview(&self, comparison: &Value, input: Value) -> Result<Value, String> {
        self.store
            .preview_sqlite_data_sync(
                comparison["review_token"].as_str().unwrap(),
                serde_json::from_value(input).unwrap(),
            )
            .map(|result| serde_json::to_value(result).unwrap())
    }

    fn apply_preview(
        &self,
        comparison: &Value,
        approval: &Value,
        names: (&str, &str),
        confirmation: &str,
    ) -> Result<Value, String> {
        let path = |name: &str| {
            (!name.is_empty()).then(|| self.dir.path().join(name).to_str().unwrap().to_owned())
        };
        self.store
            .apply_reviewed_sqlite_data_sync(
                comparison["review_token"].as_str().unwrap(),
                approval["approval"].as_str().unwrap(),
                SqliteSyncSides {
                    source: path(names.0),
                    target: path(names.1),
                },
                true,
                confirmation,
            )
            .map(|report| serde_json::to_value(report).unwrap())
    }

    fn values(&self, name: &str) -> Vec<(i64, String)> {
        let conn = self.db(name);
        let mut statement = conn
            .prepare(r#"SELECT seq, value FROM "order""items" ORDER BY seq"#)
            .unwrap();
        statement
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    }
}

#[test]
fn manual_overrides_beat_priority_and_both_backups_precede_an_atomic_commit() {
    let fixture = Fixture::new(CREATE, CREATE);
    fixture
        .db("source")
        .execute_batch(
            r#"INSERT INTO "order""items" VALUES
        ('a',1,'active','source one','private'),('a',2,'active','source two','private'),
        ('a',4,'active','source four','private'),('a',5,'active','source five','private'),
        ('a',7,'active','source seven','private'),('a',9,'archived','outside','private');"#,
        )
        .unwrap();
    fixture
        .db("target")
        .execute_batch(
            r#"INSERT INTO "order""items" VALUES
        ('a',1,'active','target one','local'),('a',3,'active','target three','local'),
        ('a',7,'active','target seven','local'),('a',9,'active','protected','local');"#,
        )
        .unwrap();
    let comparison = fixture
        .compare(within("active"), within("active"), &["scope", "value"])
        .unwrap();
    let choice = |seq, decision| json!({"row_id":row_id(&comparison,seq),"decision":decision});
    let invalid = plan_input(true, true, "keep_target", json!([choice(9, "keep_source")]));
    assert!(fixture
        .preview(&comparison, invalid)
        .unwrap_err()
        .contains("범위 충돌"));
    let input = plan_input(
        true,
        true,
        "keep_target",
        json!([
            choice(1, "keep_source"),
            choice(4, "skip"),
            choice(5, "keep_target"),
        ]),
    );
    let older = fixture.preview(&comparison, input.clone()).unwrap();
    let preview = fixture.preview(&comparison, input).unwrap();
    let fields = &preview["destinations"];
    assert_eq!(
        fields["source"]["counts"],
        json!({"insert":1,"update":1,"delete":1,"outside_scope":0,"unchanged":0})
    );
    assert_eq!(fields["target"]["counts"]["update"], 1);
    assert!(fields["source"]["sql"]["update"]
        .as_str()
        .unwrap()
        .contains("sync_peer."));
    assert!(fields["target"]["sql"]["insert"]
        .as_str()
        .unwrap()
        .contains("main."));
    assert_eq!(preview["requires_production_confirmation"], true);
    let names = ("old-source.sqlite", "old-target.sqlite");
    assert!(fixture
        .apply_preview(&comparison, &older, names, "PROD")
        .unwrap_err()
        .contains("검토가 바뀌었습니다"));
    assert!(fixture
        .apply_preview(&comparison, &preview, names, "")
        .unwrap_err()
        .contains("PROD"));
    assert!(fixture
        .apply_preview(
            &comparison,
            &preview,
            ("old-source.sqlite", "old-source.sqlite"),
            "PROD"
        )
        .unwrap_err()
        .contains("서로 다른"));
    assert!(!fixture.dir.path().join(names.0).exists());
    let report = fixture
        .apply_preview(&comparison, &preview, names, "PROD")
        .unwrap();
    assert_eq!(report["source"]["verified_rows"], 5);
    assert_eq!(report["target"]["verified_rows"], 5);
    let text = |rows: &[(i64, &str)]| {
        rows.iter()
            .map(|(id, value)| (*id, (*value).to_owned()))
            .collect::<Vec<_>>()
    };
    assert_eq!(
        fixture.values("source"),
        text(&[
            (1, "source one"),
            (2, "source two"),
            (3, "target three"),
            (4, "source four"),
            (7, "target seven"),
            (9, "outside")
        ])
    );
    assert_eq!(
        fixture.values("target"),
        text(&[
            (1, "source one"),
            (2, "source two"),
            (3, "target three"),
            (7, "target seven"),
            (9, "protected")
        ])
    );
    assert_eq!(fixture.values("old-source")[2], (4, "source four".into()));
    assert_eq!(fixture.values("old-target")[0], (1, "target one".into()));
    let audits = fixture.store.list_audit_events(None).unwrap().events;
    let counts: Vec<_> = audits
        .iter()
        .filter(|event| event.operation == "sqlite.data.sync" && event.outcome == "succeeded")
        .filter_map(|event| event.affected_count)
        .collect();
    assert_eq!(counts, vec![2, 3]);
}

#[test]
fn a_failure_on_the_second_file_rolls_back_the_already_modified_first_file() {
    let target_ddl = CREATE.replace(
        "scope TEXT, value,",
        "scope TEXT, value CHECK(value <> 'bad right'),",
    );
    let fixture = Fixture::new(CREATE, &target_ddl);
    fixture
        .db("source")
        .execute_batch(
            r#"INSERT INTO "order""items" VALUES
      ('a',1,'active','source one',NULL),('a',2,'active','bad right',NULL);"#,
        )
        .unwrap();
    fixture
        .db("target")
        .execute_batch(
            r#"INSERT INTO "order""items" VALUES
      ('a',1,'active','target one',NULL),('a',2,'active','target two',NULL);"#,
        )
        .unwrap();
    let comparison = fixture
        .compare(no_filter(), no_filter(), &["value"])
        .unwrap();
    let choice = |seq, decision| json!({"row_id":row_id(&comparison,seq),"decision":decision});
    let input = plan_input(
        true,
        false,
        "skip",
        json!([choice(1, "keep_target"), choice(2, "keep_source")]),
    );
    let preview = fixture.preview(&comparison, input).unwrap();
    let fail = fixture
        .apply_preview(
            &comparison,
            &preview,
            ("old-source.sqlite", "old-target.sqlite"),
            "PROD",
        )
        .unwrap_err();
    assert!(
        fail.contains("대상 적용 실패") && fail.contains("CHECK"),
        "{fail}"
    );
    assert_eq!(fixture.values("source"), fixture.values("old-source"));
    assert_eq!(fixture.values("target"), fixture.values("old-target"));
    assert_eq!(fixture.values("source")[0].1, "source one");
    assert_eq!(fixture.values("target")[1].1, "target two");
}

#[test]
fn later_rows_remain_selectable_and_stale_review_never_writes() {
    let fixture = Fixture::new(CREATE, CREATE);
    fixture
        .db("source")
        .execute_batch(
            r#"WITH RECURSIVE n(i) AS
      (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 14)
      INSERT INTO "order""items" SELECT 'a',i,'active','new '||i,NULL FROM n;"#,
        )
        .unwrap();
    let comparison = fixture
        .compare(no_filter(), no_filter(), &["value"])
        .unwrap();
    let second_page = |comparison: &Value| {
        let page = fixture
            .store
            .sqlite_data_differences(
                comparison["review_token"].as_str().unwrap(),
                serde_json::from_value(json!({"change":"insert","offset":12})).unwrap(),
            )
            .unwrap();
        serde_json::to_value(page).unwrap()
    };
    let page = second_page(&comparison);
    assert_eq!(page["rows"].as_array().unwrap().len(), 2);
    let id = page["rows"][0]["row_id"].as_u64().unwrap();
    assert_eq!(page["rows"][0]["source"][1]["display"], "13");
    let input = plan_input(
        false,
        false,
        "skip",
        json!([{"row_id":id,"decision":"keep_source"}]),
    );
    let preview = fixture.preview(&comparison, input).unwrap();
    let result = fixture
        .apply_preview(&comparison, &preview, ("", "backup.sqlite"), "PROD")
        .unwrap();
    assert!(result["source"].is_null());
    assert_eq!(fixture.values("target"), vec![(13, "new 13".into())]);
    let comparison = fixture
        .compare(no_filter(), no_filter(), &["value"])
        .unwrap();
    let page = second_page(&comparison);
    assert_eq!(page["rows"][0]["source"][1]["display"], "14");
    let input = plan_input(
        false,
        false,
        "skip",
        json!([
            {"row_id":page["rows"][0]["row_id"],"decision":"keep_source"},
        ]),
    );
    let preview = fixture.preview(&comparison, input).unwrap();
    fixture
        .db("source")
        .execute_batch(r#"UPDATE "order""items" SET value='changed' WHERE seq=14"#)
        .unwrap();
    let fail = fixture
        .apply_preview(&comparison, &preview, ("", "stale.sqlite"), "PROD")
        .unwrap_err();
    assert!(fail.contains("변경되었습니다"), "{fail}");
    assert!(!fixture.dir.path().join("stale.sqlite").exists());
    assert_eq!(fixture.values("target"), vec![(13, "new 13".into())]);
}

#[test]
fn wal_blocks_a_two_file_plan_and_still_allows_one_writable_destination() {
    let fixture = Fixture::new(CREATE, CREATE);
    let source = fixture.db("source");
    source
        .execute_batch(r#"INSERT INTO "order""items" VALUES ('a',1,'active','source',NULL);"#)
        .unwrap();
    fixture
        .db("target")
        .execute_batch(r#"INSERT INTO "order""items" VALUES ('a',2,'active','target',NULL);"#)
        .unwrap();
    let comparison = fixture
        .compare(no_filter(), no_filter(), &["value"])
        .unwrap();
    let input = plan_input(true, true, "skip", json!([]));
    let preview = fixture.preview(&comparison, input).unwrap();
    source.execute_batch("PRAGMA journal_mode=WAL;").unwrap();
    let blocked = fixture
        .apply_preview(
            &comparison,
            &preview,
            ("blocked-left.sqlite", "blocked-right.sqlite"),
            "PROD",
        )
        .unwrap_err();
    assert!(blocked.contains("저널 모드는 wal"), "{blocked}");
    assert!(!fixture.dir.path().join("blocked-left.sqlite").exists());
    assert!(!fixture.dir.path().join("blocked-right.sqlite").exists());
    let comparison = fixture
        .compare(no_filter(), no_filter(), &["value"])
        .unwrap();
    let input = plan_input(true, true, "skip", json!([]));
    assert!(fixture
        .preview(&comparison, input)
        .unwrap_err()
        .contains("저널 모드는 wal"));
    let input = plan_input(
        true,
        false,
        "skip",
        json!([{"row_id":row_id(&comparison,2),"decision":"keep_target"}]),
    );
    let preview = fixture.preview(&comparison, input).unwrap();
    assert!(preview["destinations"]["target"].is_null());
    assert_eq!(preview["requires_production_confirmation"], false);
    let report = fixture
        .apply_preview(&comparison, &preview, ("old-source.sqlite", ""), "")
        .unwrap();
    assert_eq!(report["source"]["applied"]["insert"], 1);
    assert_eq!(
        fixture.values("source"),
        vec![(1, "source".into()), (2, "target".into())]
    );
    assert_eq!(fixture.values("target"), vec![(2, "target".into())]);
}

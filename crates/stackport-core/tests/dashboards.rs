use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{
    DashboardInput, SqlTemplateDialect, SqlTemplateInput, SqlTemplateWrite, Store,
};

fn definition(name: &str) -> Value {
    json!({
        "id": null, "revision": null, "name": name, "source": { "kind": "result" },
        "layout": {
            "columns": ["a".repeat(64), "0".repeat(64)],
            "charts": [{
                "title": "한글 차트", "kind": "bar", "unit": "원", "color": "#ABc123",
                "labels": true, "dimension": 0, "measure": 1, "rollup": "sum",
                "sort": "desc", "limit": 8
            }],
            "filter_columns": [0]
        }
    })
}

fn input(value: &Value) -> DashboardInput {
    serde_json::from_value(value.clone()).unwrap()
}

#[test]
fn chart_specific_sources_are_validated_and_mapped_on_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    for kind in [
        "treemap",
        "table",
        "radar",
        "funnel",
        "pareto",
        "waterfall",
        "box",
        "range",
        "histogram",
        "scatter",
        "bubble",
        "map",
        "heatmap",
    ] {
        let mut value = definition(kind);
        let chart = &mut value["layout"]["charts"][0];
        chart["kind"] = json!(kind);
        match kind {
            "box" | "range" => chart["rollup"] = json!("mean"),
            "histogram" => {
                chart["dimension"] = Value::Null;
                chart["rollup"] = json!("count");
            }
            "scatter" | "bubble" | "map" | "heatmap" => {
                chart["axis"] = json!(1);
                chart["measure"] = Value::Null;
                chart["rollup"] = json!("count");
            }
            _ => {}
        }
        let saved = store.save_dashboard(&project, input(&value)).unwrap();
        let loaded = store
            .read_dashboard(&project, &saved.summary.id, None)
            .unwrap();
        assert_eq!(
            serde_json::to_value(&loaded.layout).unwrap(),
            value["layout"]
        );
        for bad in [0, 2] {
            value["name"] = json!("invalid");
            value["layout"]["charts"][0]["axis"] = json!(bad);
            assert!(
                store.save_dashboard(&project, input(&value)).is_err(),
                "{kind}"
            );
        }
    }
}

#[test]
fn old_layouts_are_immutable_and_optimistic_writes_and_deletes_are_project_scoped() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("A").unwrap().id;
    let other = store.create_project("B").unwrap().id;
    let first = definition("  Sales  ");
    let saved = store.save_dashboard(&project, input(&first)).unwrap();
    let id = &saved.summary.id;
    assert_eq!(saved.summary.name, "Sales");
    assert_eq!(saved.summary.revision, 1);
    assert_eq!(saved.latest_revision, 1);
    assert!(saved.summary.updated_at.ends_with('Z'));
    assert_eq!(saved.summary.chart_count, 1);
    let dto = serde_json::to_value(&saved).unwrap();
    assert_eq!(dto["source"], first["source"]);
    assert_eq!(dto["layout"], first["layout"]);
    assert_eq!(dto["id"], *id);
    assert!(store
        .save_dashboard(&project, input(&definition("sales")))
        .is_err());
    assert!(store.list_dashboards(&other).unwrap().is_empty());
    assert!(store.read_dashboard(&other, id, None).is_err());
    assert!(store.delete_dashboard(&other, id, 1).is_err());

    let mut changed = definition("변경됨");
    changed["id"] = json!(id);
    changed["revision"] = json!(1);
    changed["layout"]["charts"][0]["kind"] = json!("donut");
    assert!(store.save_dashboard(&other, input(&changed)).is_err());
    let second = store.save_dashboard(&project, input(&changed)).unwrap();
    assert_eq!(second.summary.revision, 2);
    assert!(store.save_dashboard(&project, input(&changed)).is_err());
    assert!(store.delete_dashboard(&project, id, 1).is_err());
    let reopened = Store::open_existing(&path).unwrap();
    let list = reopened.list_dashboards(&project).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].name, "변경됨");
    assert_eq!(list[0].revision, 2);
    let old = reopened.read_dashboard(&project, id, Some(1)).unwrap();
    assert_eq!(old.summary.name, "Sales");
    assert_eq!(old.latest_revision, 2);
    assert_eq!(old.layout.charts[0].kind, "bar");
    let current = reopened.read_dashboard(&project, id, None).unwrap();
    assert_eq!(current.layout.charts[0].kind, "donut");
    assert!(reopened.read_dashboard(&project, id, Some(3)).is_err());
    let mut restored = first.clone();
    restored["id"] = json!(id);
    restored["revision"] = json!(old.latest_revision);
    assert_eq!(
        reopened
            .save_dashboard(&project, input(&restored))
            .unwrap()
            .summary
            .revision,
        3
    );
    assert_eq!(
        store
            .read_dashboard(&project, id, Some(2))
            .unwrap()
            .layout
            .charts[0]
            .kind,
        "donut"
    );

    store.archive_project(&project).unwrap();
    assert!(store.list_dashboards(&project).is_err());
    assert!(store.read_dashboard(&project, id, Some(1)).is_err());
    assert!(store.delete_dashboard(&project, id, 3).is_err());
    assert!(store.save_dashboard(&project, input(&changed)).is_err());
    store.unarchive_project(&project).unwrap();
    let duplicate = store.duplicate_project(&project, "사본").unwrap();
    assert!(store.list_dashboards(&duplicate.id).unwrap().is_empty());
    store.delete_dashboard(&project, id, 3).unwrap();
    assert!(store.read_dashboard(&project, id, None).is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM dashboard_revisions", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let operations: String = db.query_row(
        "SELECT group_concat(operation, ',') FROM (SELECT operation FROM audit_events
         WHERE operation LIKE 'dashboard.%' AND project_id = ?1 AND object_name IS NULL AND profile_id IS NULL
         AND policy = 'local-project-dashboard-metadata' ORDER BY rowid)", [&project], |r| r.get(0),
    ).unwrap();
    assert_eq!(
        operations,
        "dashboard.create,dashboard.update,dashboard.update,dashboard.delete"
    );
    store.save_dashboard(&other, input(&first)).unwrap();
    store.delete_project(&other).unwrap();
    for table in ["dashboards", "dashboard_revisions"] {
        assert_eq!(
            db.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}

#[test]
fn validates_source_ownership_template_dialect_and_exact_version_without_copying_secrets() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("A").unwrap().id;
    let other = store.create_project("B").unwrap().id;
    let file = temp.path().join("private-source.sqlite");
    Connection::open(&file)
        .unwrap()
        .execute_batch("CREATE TABLE sales(amount INTEGER)")
        .unwrap();
    let profile = store
        .create_sqlite_profile(&project, "A", file.to_str().unwrap(), "DEV")
        .unwrap();
    let peer = store
        .create_sqlite_profile(&other, "B", file.to_str().unwrap(), "DEV")
        .unwrap();
    // Metadata operations do not open customer databases.
    std::fs::remove_file(&file).unwrap();
    let mut item = definition("표");
    item["source"] = json!({"kind":"sqlite_object","profile_id":profile.id,"object":"sales"});
    assert!(store.save_dashboard(&other, input(&item)).is_err());
    let saved = store.save_dashboard(&project, input(&item)).unwrap();
    let template = |name: &str, dialect| SqlTemplateInput {
        name: name.into(),
        folder: String::new(),
        favorite: false,
        sql: "SELECT 'sensitive-literal' AS label, :threshold AS amount".into(),
        dialect,
    };
    let sql = store
        .save_sql_template(
            &project,
            SqlTemplateWrite::Create {
                template: template("SQL", SqlTemplateDialect::Common),
            },
        )
        .unwrap();
    let pg = store
        .save_sql_template(
            &project,
            SqlTemplateWrite::Create {
                template: template("PG", SqlTemplateDialect::Postgres),
            },
        )
        .unwrap();
    item["name"] = json!("조회");
    item["source"] = json!({"kind":"sqlite_template","profile_id":profile.id,"template_id":pg.summary.id,"template_revision":1});
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    item["source"]["template_id"] = json!(sql.summary.id);
    item["source"]["profile_id"] = json!(peer.id);
    assert!(store.save_dashboard(&other, input(&item)).is_err());
    item["source"]["profile_id"] = json!(profile.id);
    let linked = store.save_dashboard(&project, input(&item)).unwrap();
    store
        .save_sql_template(
            &project,
            SqlTemplateWrite::Update {
                id: sql.summary.id.clone(),
                revision: 1,
                template: template("SQL", SqlTemplateDialect::Sqlite),
            },
        )
        .unwrap();
    item["id"] = json!(linked.summary.id);
    item["revision"] = json!(1);
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    item["source"]["template_revision"] = json!(2);
    store.save_dashboard(&project, input(&item)).unwrap();
    store
        .delete_sql_template(&project, &sql.summary.id, 2)
        .unwrap();
    item["revision"] = json!(2);
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    store.delete_profile(&profile.id).unwrap();
    assert!(store
        .read_dashboard(&project, &saved.summary.id, None)
        .is_ok());
    assert!(store
        .read_dashboard(&project, &linked.summary.id, Some(1))
        .is_ok());
    let db = Connection::open(&path).unwrap();
    let contents: String = db
        .query_row(
            "SELECT group_concat(source || layout) FROM dashboard_revisions",
            [],
            |r| r.get(0),
        )
        .unwrap();
    for secret in ["private-source", "sensitive-literal", "SELECT", "threshold"] {
        assert!(!contents.contains(secret));
    }
}

#[test]
fn rejects_opaque_extra_properties_and_malformed_layouts() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("A").unwrap().id;
    for (location, key) in [
        ("", "credentials"),
        ("/source", "sql"),
        ("/source", "parameters"),
        ("/layout", "rows"),
        ("/layout", "filter_values"),
        ("/layout/charts/0", "id"),
    ] {
        let mut item = definition("오류");
        item.pointer_mut(location).unwrap()[key] = json!("secret");
        assert!(
            serde_json::from_value::<DashboardInput>(item).is_err(),
            "{location} {key}"
        );
    }
    for (path, value) in [
        ("/name", json!("  ")),
        ("/name", json!("이".repeat(101))),
        ("/id", json!("id")),
        ("/revision", json!(1)),
        ("/layout/columns", json!([])),
        ("/layout/columns/0", json!("F".repeat(64))),
        ("/layout/columns/1", json!("a".repeat(64))),
        ("/layout/columns/0", json!("raw label")),
        ("/layout/charts", json!([])),
        ("/layout/filter_columns", json!([0, 0])),
        ("/layout/filter_columns", json!([2])),
        ("/layout/charts/0/measure", Value::Null),
        ("/layout/charts/0/dimension", json!(2)),
        ("/layout/charts/0/color", json!("red")),
        ("/layout/charts/0/title", json!("이".repeat(61))),
        ("/layout/charts/0/unit", json!("unit\nunit")),
        ("/layout/charts/0/rollup", json!("count")),
        ("/layout/charts/0/kind", json!("unsupported")),
        ("/layout/charts/0/sort", json!("field")),
        ("/layout/charts/0/limit", json!(13)),
    ] {
        let mut item = definition("오류");
        *item.pointer_mut(path).unwrap() = value;
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{path}"
        );
    }
    assert!(store.list_dashboards(&project).unwrap().is_empty());
}

#[test]
fn previous_version_survives_failed_audit_and_version_limit() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("A").unwrap().id;
    let mut item = definition("원본");
    let id = store
        .save_dashboard(&project, input(&item))
        .unwrap()
        .summary
        .id;
    item["id"] = json!(id);
    item["revision"] = json!(1);
    item["name"] = json!("편집");
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TRIGGER stop_write BEFORE INSERT ON audit_events
        WHEN NEW.operation LIKE 'dashboard.%' BEGIN SELECT RAISE(ABORT, 'abort'); END;",
    )
    .unwrap();
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    assert!(store.delete_dashboard(&project, &id, 1).is_err());
    assert_eq!(
        store
            .read_dashboard(&project, &id, None)
            .unwrap()
            .summary
            .name,
        "원본"
    );
    assert!(store.read_dashboard(&project, &id, Some(2)).is_err());
    db.execute_batch("DROP TRIGGER stop_write").unwrap();
    for revision in 1..100 {
        item["revision"] = json!(revision);
        assert_eq!(
            store
                .save_dashboard(&project, input(&item))
                .unwrap()
                .summary
                .revision,
            revision + 1
        );
    }
    item["revision"] = json!(100);
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    assert_eq!(
        store
            .read_dashboard(&project, &id, None)
            .unwrap()
            .latest_revision,
        100
    );
    assert_eq!(
        store
            .read_dashboard(&project, &id, Some(1))
            .unwrap()
            .summary
            .name,
        "원본"
    );
}

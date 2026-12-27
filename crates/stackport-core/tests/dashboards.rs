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

fn calculated_layout() -> Value {
    let mut item = definition("월별 매출");
    let layout = &mut item["layout"];
    // Each source is used only by a calculation. The chart and filters use
    // indices in the appended range, and the final two fields are reusable.
    layout["columns"] = json!(["a".repeat(64), "b".repeat(64), "c".repeat(64)]);
    layout["fields"] = json!([
        {"name":"단가", "kind":"convert", "column":1, "format":"number"},
        {"name":"금액", "kind":"math", "column":3, "op":"multiply", "operand":{"column":2}},
        {"name":"주문 월", "kind":"date", "column":0, "part":"month"},
        {"name":"월 평균", "kind":"window", "column":4, "rollup":"mean", "partition":5},
        {"name":"구분", "kind":"condition", "column":4, "op":"gte", "operand":{"column":6},
            "yes":"평균 이상", "no":"평균 미만"},
        {"name":"공급가", "kind":"math", "column":4, "op":"divide", "operand":{"literal":"1.10"}},
        {"name":"전체 합계", "kind":"window", "column":8, "rollup":"sum", "partition":null}
    ]);
    let chart = &mut layout["charts"][0];
    chart["kind"] = json!("heatmap");
    chart["dimension"] = json!(5);
    chart["measure"] = json!(4);
    chart["axis"] = json!(7);
    layout["filter_columns"] = json!([6, 7]);
    item
}

fn controlled_layout() -> Value {
    let mut item = calculated_layout();
    let layout = &mut item["layout"];
    layout["filter_columns"] = json!([0, 1, 2, 6, 7]);
    layout["controls"] = json!([
        {"column":0, "mode":"date", "name":""},
        {"column":1, "mode":"number", "name":"Price"},
        {"column":2, "mode":"value", "name":""},
        {"column":6, "mode":"number", "name":"price"},
        {"column":7, "mode":"value", "name":"🧾".repeat(24)}
    ]);
    item
}

fn paged_layout(counts: &[usize]) -> Value {
    let mut item = controlled_layout();
    let layout = &mut item["layout"];
    let mut charts = Vec::new();
    let mut pages = Vec::new();
    for (index, count) in counts.iter().copied().enumerate() {
        pages.push(json!({"name": format!("페이지 {index}"), "count": count}));
        for position in 0..count {
            let mut chart = layout["charts"][0].clone();
            chart["title"] = json!(format!("{index} · {position}"));
            charts.push(chart);
        }
    }
    layout["pages"] = Value::Array(pages);
    layout["charts"] = Value::Array(charts);
    item
}

#[test]
fn v80_migration_preserves_revisions_and_allows_eight_ordered_pages() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DROP TABLE dashboard_revisions;
         CREATE TABLE dashboard_revisions (
            dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 100),
            name TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
            chart_count INTEGER NOT NULL CHECK (chart_count BETWEEN 1 AND 6),
            source TEXT NOT NULL,
            layout TEXT NOT NULL,
            PRIMARY KEY (dashboard_id, revision)
         );
         PRAGMA user_version=80;",
    )
    .unwrap();
    let first = store
        .save_dashboard(&project, input(&definition("초안")))
        .unwrap();
    let id = &first.summary.id;
    let mut item = calculated_layout();
    item["id"] = json!(id);
    item["revision"] = json!(1);
    let second = store.save_dashboard(&project, input(&item)).unwrap();
    drop(db);
    drop(store);

    let migrated = Store::open_existing(&path).unwrap();
    let backup = std::fs::read_dir(temp.path())
        .unwrap()
        .flatten()
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("workspace.sqlite.v80-")
        })
        .unwrap();
    let old = Connection::open(backup.path()).unwrap();
    assert_eq!(
        old.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        80
    );
    let db = Connection::open(&path).unwrap();
    let rows = |db: &Connection| {
        db.prepare(
            "SELECT json_array(rowid, dashboard_id, revision, name, updated_at, chart_count, source, layout)
             FROM dashboard_revisions ORDER BY rowid",
        )
        .unwrap()
        .query_map([], |row| row.get::<_, String>(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
    };
    assert_eq!(rows(&db), rows(&old));
    let mut item = paged_layout(&[6; 8]);
    item["id"] = json!(id);
    item["revision"] = json!(2);
    for chart in item["layout"]["charts"].as_array_mut().unwrap() {
        chart.as_object_mut().unwrap().remove("axis");
        chart["kind"] = json!("pareto");
        chart["tooltip"] = json!("rows");
        chart["legend"] = json!("hidden");
        chart["grid"] = json!(false);
    }
    migrated.save_dashboard(&project, input(&item)).unwrap();
    let reopened = Store::open_existing(&path).unwrap();
    assert_eq!(
        reopened.list_dashboards(&project).unwrap()[0].chart_count,
        48
    );
    for (revision, expected) in [
        (1, serde_json::to_value(&first.layout).unwrap()),
        (2, serde_json::to_value(&second.layout).unwrap()),
        (3, item["layout"].clone()),
    ] {
        let saved = reopened
            .read_dashboard(&project, id, Some(revision))
            .unwrap();
        assert_eq!(saved.latest_revision, 3);
        assert_eq!(serde_json::to_value(saved.layout).unwrap(), expected);
    }
    assert!(db
        .execute("UPDATE dashboard_revisions SET chart_count=49", [])
        .is_err());
    reopened.delete_project(&project).unwrap();
    assert!(rows(&db).is_empty());
    assert_eq!(rows(&old).len(), 2);
}

#[test]
fn pages_must_exactly_cover_charts_and_only_store_names_and_sizes() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    for item in [
        paged_layout(&[1, 0]),
        paged_layout(&[7]),
        paged_layout(&[1; 9]),
    ] {
        assert!(store.save_dashboard(&project, input(&item)).is_err());
    }
    for (path, bad) in [
        ("/pages", json!([])),
        ("/pages/0/count", json!(1)),
        ("/pages/0/count", json!(3)),
        ("/pages/0/name", json!("페이지 1")),
        ("/pages/0/name", json!("")),
        ("/pages/0/name", json!(" 앞")),
        ("/pages/0/name", json!("끝\u{feff}")),
        ("/pages/0/name", json!("두\n줄")),
        ("/pages/0/name", json!("📊".repeat(21))),
        ("/charts/7/dimension", json!(50)),
    ] {
        let mut item = paged_layout(&[2, 6]);
        *item["layout"].pointer_mut(path).unwrap() = bad;
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{path}"
        );
    }
    let mut item = paged_layout(&[2, 6]);
    item["layout"].as_object_mut().unwrap().remove("pages");
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    for key in ["sql", "values", "selected", "interval", "rows"] {
        let mut item = paged_layout(&[1]);
        item["layout"]["pages"][0][key] = json!("private");
        assert!(serde_json::from_value::<DashboardInput>(item).is_err());
    }
    assert!(store.list_dashboards(&project).unwrap().is_empty());
    let mut item = paged_layout(&[1, 6, 2]);
    item["layout"]["pages"][0]["name"] = json!("📊".repeat(20));
    item["layout"]["pages"][1]["name"] = json!("Profit");
    item["layout"]["pages"][2]["name"] = json!("profit");
    let saved = store.save_dashboard(&project, input(&item)).unwrap();
    assert_eq!(serde_json::to_value(saved.layout).unwrap(), item["layout"]);
    item["layout"]["pages"][1]["count"] = json!(5);
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE dashboard_revisions SET layout=?1 WHERE dashboard_id=?2",
            rusqlite::params![item["layout"].to_string(), saved.summary.id],
        )
        .unwrap();
    assert!(store
        .read_dashboard(&project, &saved.summary.id, None)
        .is_err());
}

#[test]
fn filter_controls_round_trip_beside_legacy_revisions_and_reject_tampering() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    let legacy = calculated_layout();
    let mut empty = legacy.clone();
    empty["layout"]["controls"] = json!([]);
    empty["layout"]["pages"] = json!([]);
    let saved = store.save_dashboard(&project, input(&empty)).unwrap();
    assert_eq!(
        serde_json::to_value(saved.layout).unwrap(),
        legacy["layout"]
    );
    let id = saved.summary.id;
    let mut item = controlled_layout();
    item["id"] = json!(id);
    item["revision"] = json!(1);
    store.save_dashboard(&project, input(&item)).unwrap();
    let reopened = Store::open_existing(&path).unwrap();
    for (revision, expected) in [(1, &legacy), (2, &item)] {
        let saved = reopened
            .read_dashboard(&project, &id, Some(revision))
            .unwrap();
        assert_eq!(
            serde_json::to_value(saved.layout).unwrap(),
            expected["layout"]
        );
    }

    let db = Connection::open(&path).unwrap();
    for (key, value) in [("lower", json!("private")), ("mode", json!("number"))] {
        let mut bad = item["layout"].clone();
        bad["controls"][4][key] = value;
        db.execute(
            "UPDATE dashboard_revisions SET layout=?1 WHERE dashboard_id=?2 AND revision=2",
            rusqlite::params![bad.to_string(), id],
        )
        .unwrap();
        assert!(reopened.read_dashboard(&project, &id, None).is_err());
        assert!(reopened.read_dashboard(&project, &id, Some(1)).is_ok());
    }
}

#[test]
fn controls_accept_only_display_settings_on_unique_compatible_filter_columns() {
    for key in [
        "values", "keys", "lower", "upper", "range", "selected", "sql",
    ] {
        let mut item = controlled_layout();
        item["layout"]["controls"][0][key] = json!("private");
        assert!(
            serde_json::from_value::<DashboardInput>(item).is_err(),
            "{key}"
        );
    }
    for key in ["column", "mode", "name"] {
        let mut item = controlled_layout();
        item["layout"]["controls"][0]
            .as_object_mut()
            .unwrap()
            .remove(key);
        assert!(
            serde_json::from_value::<DashboardInput>(item).is_err(),
            "{key}"
        );
    }
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    for (path, value) in [
        ("/0/column", json!(1)), // Duplicate.
        ("/0/column", json!(5)), // Valid calculated field, absent from filter_columns.
        ("/0/column", json!(10)),
        ("/0/mode", json!("script")),
        ("/3/mode", json!("date")),   // Numeric window.
        ("/4/mode", json!("number")), // Text condition.
        ("/0/name", json!("Price")),
        ("/0/name", json!(" 시작일")),
        ("/0/name", json!("종료일\u{3000}")),
        ("/0/name", json!("\u{feff}금액")),
        ("/0/name", json!("주문\n금액")),
        ("/0/name", json!("🧾".repeat(25))),
    ] {
        let mut item = controlled_layout();
        *item["layout"]["controls"].pointer_mut(path).unwrap() = value;
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{path}"
        );
    }
    let mut sparse = controlled_layout();
    sparse["layout"]["controls"] = json!([{"column":2, "mode":"value", "name":"서버"}]);
    store.save_dashboard(&project, input(&sparse)).unwrap();
}

#[test]
fn calculated_fields_round_trip_and_tampered_revisions_fail_closed() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    let original = definition("월별 매출");
    let id = store
        .save_dashboard(&project, input(&original))
        .unwrap()
        .summary
        .id;
    let mut item = calculated_layout();
    item["id"] = json!(id);
    item["revision"] = json!(1);
    store.save_dashboard(&project, input(&item)).unwrap();
    let reopened = Store::open_existing(&path).unwrap();
    for (revision, expected) in [(1, &original), (2, &item)] {
        let saved = reopened
            .read_dashboard(&project, &id, Some(revision))
            .unwrap();
        assert_eq!(
            serde_json::to_value(saved.layout).unwrap(),
            expected["layout"]
        );
    }

    let db = Connection::open(&path).unwrap();
    for (key, value) in [
        ("column", json!(4)),
        ("rows", json!(["private"])),
        ("format", json!("text")), // Would feed text to the multiplication.
    ] {
        let mut bad = item["layout"].clone();
        bad["fields"][0][key] = value;
        db.execute(
            "UPDATE dashboard_revisions SET layout=?1 WHERE dashboard_id=?2 AND revision=2",
            rusqlite::params![bad.to_string(), id],
        )
        .unwrap();
        assert!(reopened.read_dashboard(&project, &id, None).is_err());
        assert!(reopened.read_dashboard(&project, &id, Some(1)).is_ok());
    }
}

#[test]
fn calculations_only_accept_known_operations_and_exact_operand_shapes() {
    for (path, value) in [
        ("/fields/0/kind", json!("script")),
        ("/fields/0/format", json!("binary")),
        ("/fields/1/op", json!("gte")),
        ("/fields/1/operand", json!({"column":2, "literal":"1"})),
        ("/fields/1/operand", json!({"column":2, "sql":"private"})),
        ("/fields/1/operand", json!({"literal":1})),
        ("/fields/1/operand", json!({"column":-1})),
        ("/fields/2/part", json!("epoch")),
        ("/fields/3/rollup", json!("median")),
        ("/fields/4/op", json!("add")),
    ] {
        let mut item = calculated_layout();
        *item["layout"].pointer_mut(path).unwrap() = value;
        assert!(
            serde_json::from_value::<DashboardInput>(item).is_err(),
            "{path}"
        );
    }
    let mut item = calculated_layout();
    item["layout"]["fields"][4]["rows"] = json!(["private"]);
    assert!(serde_json::from_value::<DashboardInput>(item).is_err());
    let mut item = calculated_layout();
    item["layout"]["fields"][3]
        .as_object_mut()
        .unwrap()
        .remove("partition");
    assert!(serde_json::from_value::<DashboardInput>(item).is_err());
}

#[test]
fn calculated_fields_reject_invalid_labels_numbers_and_forward_references() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    for (path, value) in [
        ("/fields/0/name", json!("")),
        ("/fields/0/name", json!("단가 ")),
        ("/fields/0/name", json!("금액")),
        ("/fields/0/name", json!("🧾".repeat(25))),
        ("/fields/0/column", json!(3)), // Self.
        ("/fields/1/column", json!(8)), // A later field.
        ("/fields/1/operand/column", json!(4)),
        ("/fields/1/operand/column", json!(1)), // Leaves source 2 unused.
        ("/fields/3/partition", json!(6)),
        ("/fields/4/operand/column", json!(7)),
        ("/fields/4/yes", json!("평균 미만")),
        ("/fields/4/no", json!("개\n행")),
        ("/fields/4/no", json!("가".repeat(49))),
        ("/charts/0/dimension", json!(10)),
        ("/charts/0/axis", json!(10)),
        ("/charts/0/measure", json!(10)),
        ("/filter_columns", json!([10])),
    ] {
        let mut item = calculated_layout();
        *item["layout"].pointer_mut(path).unwrap() = value;
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{path}"
        );
    }
    for literal in [
        "",
        "-",
        "+1",
        " 1",
        "1.",
        ".5",
        "1e2",
        "0",
        "-00.00",
        "NaN",
        "1+1",
        "５",
        &"1".repeat(65),
    ] {
        let mut item = calculated_layout();
        item["layout"]["fields"][5]["operand"]["literal"] = json!(literal);
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{literal}"
        );
    }
    assert!(store.list_dashboards(&project).unwrap().is_empty());

    let mut item = calculated_layout();
    item["layout"]["fields"][5]["operand"]["literal"] = json!("1".repeat(64));
    let fields = item["layout"]["fields"].as_array_mut().unwrap();
    for i in 7..13 {
        fields.push(
            json!({"name":format!("결과 {i}"), "kind":"convert", "column":i+2, "format":"text"}),
        );
    }
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    item["layout"]["fields"].as_array_mut().unwrap().pop();
    item["layout"]["filter_columns"] = json!([6, 7, 14]);
    store.save_dashboard(&project, input(&item)).unwrap();
}

#[test]
fn calculations_and_chart_bindings_respect_known_output_types() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    // The fixture groups by calculated month (5) and classification (7).
    for (path, value) in [
        ("/fields/0/format", json!("text")),
        ("/fields/4/column", json!(5)),
        ("/fields/4/operand", json!({"column":5})),
        ("/fields/5/column", json!(7)),
        ("/fields/5/operand", json!({"column":7})),
        ("/charts/0/measure", json!(5)),
    ] {
        let mut item = calculated_layout();
        *item["layout"].pointer_mut(path).unwrap() = value;
        assert!(
            store.save_dashboard(&project, input(&item)).is_err(),
            "{path}"
        );
    }
    for rollup in ["sum", "mean", "min", "max", "count", "distinct"] {
        let mut item = calculated_layout();
        item["name"] = json!(rollup);
        let window = &mut item["layout"]["fields"][3];
        window["rollup"] = json!(rollup);
        window["column"] = json!(5);
        let valid = matches!(rollup, "count" | "distinct");
        assert_eq!(
            store.save_dashboard(&project, input(&item)).is_ok(),
            valid,
            "{rollup}"
        );
    }
    for kind in ["scatter", "map", "bubble"] {
        for (x, y) in [(5, 6), (4, 7), (4, 6)] {
            let mut item = calculated_layout();
            item["name"] = json!(kind);
            let chart = &mut item["layout"]["charts"][0];
            chart["kind"] = json!(kind);
            chart["dimension"] = json!(x);
            chart["axis"] = json!(y);
            chart["measure"] = Value::Null;
            chart["rollup"] = json!("count");
            assert_eq!(
                store.save_dashboard(&project, input(&item)).is_ok(),
                (x, y) == (4, 6),
                "{kind} {x} {y}"
            );
        }
    }
    let mut item = calculated_layout();
    let chart = &mut item["layout"]["charts"][0];
    chart.as_object_mut().unwrap().remove("axis");
    chart["kind"] = json!("histogram");
    chart["dimension"] = Value::Null;
    chart["measure"] = json!(7);
    chart["rollup"] = json!("count");
    assert!(store.save_dashboard(&project, input(&item)).is_err());
    item["layout"]["charts"][0]["kind"] = json!("bar");
    item["layout"]["charts"][0]["rollup"] = json!("distinct");
    store.save_dashboard(&project, input(&item)).unwrap();
}

#[test]
fn chart_specific_sources_and_display_settings_round_trip_on_reopen() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    for (kind, legend, grid) in [
        ("bar", None, true),
        ("horizontal", None, true),
        ("lollipop", None, true),
        ("line", None, true),
        ("area", None, true),
        ("pie", Some("left"), false),
        ("donut", Some("hidden"), false),
        ("treemap", Some("left"), false),
        ("kpi", None, false),
        ("table", None, false),
        ("radar", None, true),
        ("funnel", None, false),
        ("pareto", Some("hidden"), true),
        ("waterfall", Some("hidden"), true),
        ("box", Some("hidden"), true),
        ("range", Some("hidden"), true),
        ("histogram", None, true),
        ("scatter", None, true),
        ("bubble", None, true),
        ("map", None, false),
        ("heatmap", Some("hidden"), false),
    ] {
        let mut value = definition(kind);
        let chart = &mut value["layout"]["charts"][0];
        chart["kind"] = json!(kind);
        chart["tooltip"] = json!(if grid { "rows" } else { "off" });
        if let Some(position) = legend {
            chart["legend"] = json!(position);
        }
        if grid {
            chart["grid"] = json!(false);
        }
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
fn invalid_display_settings_cannot_publish_or_load_a_revision() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Analysis").unwrap().id;
    let legacy = definition("열기");
    let id = store
        .save_dashboard(&project, input(&legacy))
        .unwrap()
        .summary
        .id;
    let mut item = legacy.clone();
    item["id"] = json!(id);
    item["revision"] = json!(1);
    for (kind, key, value) in [
        ("bar", "tooltip", json!("custom SQL")),
        ("bar", "tooltip", json!("")),
        ("bar", "legend", json!("hidden")),
        ("pareto", "legend", json!("left")),
        ("pie", "legend", json!("right")),
        ("pie", "grid", json!(false)),
        ("bar", "grid", json!(true)),
    ] {
        let mut bad = item.clone();
        let chart = &mut bad["layout"]["charts"][0];
        chart["kind"] = json!(kind);
        chart[key] = value;
        assert!(
            store.save_dashboard(&project, input(&bad)).is_err(),
            "{kind} {key}"
        );
    }
    for (key, value) in [
        ("legend", Value::Null),
        ("grid", Value::Null),
        ("tooltip", Value::Null),
        ("legend", json!(true)),
        ("grid", json!("false")),
        ("tooltip", json!({"rows": ["private"]})),
    ] {
        let mut bad = item.clone();
        bad["layout"]["charts"][0][key] = value;
        assert!(
            serde_json::from_value::<DashboardInput>(bad).is_err(),
            "{key}"
        );
    }

    item["layout"]["charts"][0]["grid"] = json!(false);
    store.save_dashboard(&project, input(&item)).unwrap();
    item["layout"]["charts"][0]["kind"] = json!("pie");
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE dashboard_revisions SET layout=?1 WHERE dashboard_id=?2 AND revision=2",
            rusqlite::params![item["layout"].to_string(), id],
        )
        .unwrap();
    assert!(store.read_dashboard(&project, &id, None).is_err());
    let old = store.read_dashboard(&project, &id, Some(1)).unwrap();
    assert_eq!(serde_json::to_value(old.layout).unwrap(), legacy["layout"]);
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

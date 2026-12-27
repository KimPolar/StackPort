use serde_json::{json, Value};
use stackport_core::Store;

#[test]
fn chart_export_keeps_exact_values_and_rejects_masked_fields_and_invalid_files() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    store
        .save_column_mask_settings(1, vec!["mail".into()])
        .unwrap();
    store.activate_column_mask().unwrap();
    let file = temp.path().join("summary.csv");
    let path = file.to_str().unwrap();
    for role in ["dimension", "measure", "axis"] {
        let mut chart = coordinates("heatmap", 1);
        chart["rollup"] = json!("sum");
        chart["measure"] = json!("amount");
        chart[role] = json!(" MAIL:1 ");
        assert!(store.save_analysis_csv(path, chart).is_err());
        assert!(!file.exists());
    }
    let rows = vec![(
        " =1+1".to_owned(),
        "-9007199254740993.25".to_owned(),
        2,
        true,
    )];
    let write = |dimension, measure, data: &[_]| {
        store.save_chart_csv(path, dimension, measure, "sum", data)
    };
    assert!(write(Some("MAIL:1"), Some("value"), &rows).is_err());
    assert!(write(Some("region"), Some("mail"), &rows).is_err());
    assert!(write(
        Some("region"),
        Some("value"),
        &[("a".into(), "-1+3".into(), 1, false)]
    )
    .is_err());
    assert!(write(Some("region"), Some("value"), &vec![rows[0].clone(); 13]).is_err());
    assert!(!file.exists());
    let report = write(Some("region"), Some("value"), &rows).unwrap();
    assert_eq!(report.protected_fields, 1);
    assert_eq!(report.rows, 1);
    assert!(write(Some("region"), Some("value"), &rows).is_err());
    let content = std::fs::read_to_string(file).unwrap();
    assert!(content.contains("합계 · value"));
    assert!(content.contains("\"' =1+1\",-9007199254740993.25,2,\"예\""));
}

fn coordinates(kind: &str, count: usize) -> Value {
    let row = json!({"label":"group", "value":"2", "count":2, "approximate":false, "x":"-1.25", "y":"23"});
    json!({"kind":kind, "dimension":"x", "axis":"y", "measure":null, "rollup":"count", "rows":vec![row;count]})
}

#[test]
fn analysis_csv_preserves_coordinate_numbers_and_protects_categorical_axes() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for (kind, limit) in [
        ("scatter", 500),
        ("bubble", 500),
        ("map", 500),
        ("heatmap", 144),
    ] {
        let file = dir.path().join(format!("{kind}.csv"));
        let path = file.to_str().unwrap();
        assert!(store
            .save_analysis_csv(path, coordinates(kind, limit + 1))
            .is_err());
        let mut input = coordinates(kind, limit);
        let row = match kind {
            "scatter" => {
                input["rows"][0]["y"] = json!("9007199254740993.125");
                "-1.25,9007199254740993.125,2,2,\"아니요\""
            }
            "heatmap" => {
                input["rollup"] = json!("mean");
                input["measure"] = json!("점수");
                input["rows"][0] = json!({"label":"unused", "value":"0.12345679", "count":3, "approximate":true,
                    "x":"=HYPERLINK()", "y":" @tag"});
                "\"'=HYPERLINK()\",\"' @tag\",0.12345679,3,\"예\""
            }
            _ => {
                input["measure"] = json!("amount");
                input["rollup"] = json!("sum");
                input["rows"][0]["value"] = json!("9007199254740993.125");
                "-1.25,23,9007199254740993.125,2,\"아니요\""
            }
        };
        let report = store.save_analysis_csv(path, input.clone()).unwrap();
        assert_eq!(report.rows, limit as u64);
        assert!(store.save_analysis_csv(path, input).is_err());
        let csv = std::fs::read_to_string(&file).unwrap();
        assert_eq!(csv.lines().nth(1), Some(row));
        assert!(!csv.contains("unused"));
    }
}

#[test]
fn rounded_measurements_can_be_aggregated_but_counts_remain_exact() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for rollup in ["count", "distinct", "min", "max", "sum", "mean"] {
        let mut input = coordinates("heatmap", 1);
        input["rollup"] = json!(rollup);
        input["rows"][0]["approximate"] = json!(true);
        if rollup != "count" {
            input["measure"] = json!("비율");
        }
        let file = dir.path().join(format!("{rollup}.csv"));
        let result = store.save_analysis_csv(file.to_str().unwrap(), input);
        if matches!(rollup, "count" | "distinct") {
            assert!(result.is_err());
            assert!(!file.exists());
        } else {
            result.unwrap();
            let csv = std::fs::read_to_string(file).unwrap();
            assert!(csv.lines().nth(1).unwrap().ends_with(",\"예\""));
        }
    }
}

#[test]
fn distribution_csv_includes_empty_bins_quartiles_whiskers_and_outlier_counts() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let hist = json!({"kind":"histogram", "dimension":null, "axis":null, "measure":"cost", "rollup":"count",
        "rows":[{"label":"[0, 1/3)", "value":"0", "count":0, "approximate":false},
            {"label":"[1/3, 2/3)", "value":"1", "count":1, "approximate":false},
            {"label":"[2/3, 1]", "value":"2", "count":2, "approximate":false}]});
    let file = dir.path().join("hist.csv");
    store
        .save_analysis_csv(file.to_str().unwrap(), hist)
        .unwrap();
    let csv = std::fs::read_to_string(&file).unwrap();
    assert!(csv.contains("\"구간 · cost\",\"행 수\""));
    assert!(csv.contains("\"[0, 1/3)\",0\r\n\"[1/3, 2/3)\",1\r\n\"[2/3, 1]\",2\r\n"));
    for kind in ["box", "range"] {
        let file = dir.path().join(format!("{kind}.csv"));
        let path = file.to_str().unwrap();
        let mut input = json!({"kind":kind,"dimension":"region","axis":null,"measure":"metric","rollup":"mean",
            "rows":[{"label":"서울","value":"5.2","count":5,"approximate":false,
                "box":{"min":"-1","q1":"1","median":"2","q3":"4","max":"20","low":"-1","high":"4","outliers":1}}]});
        for (key, value) in [
            ("max", json!("1+2")),
            ("q3", json!("NaN")),
            ("outliers", json!(7)),
            ("extra", json!("raw data")),
        ] {
            let mut bad = input.clone();
            bad["rows"][0]["box"][key] = value;
            assert!(store.save_analysis_csv(path, bad).is_err());
        }
        let first = input["rows"][0].clone();
        input["rows"] = json!(vec![first; 13]);
        assert!(store.save_analysis_csv(path, input.clone()).is_err());
        input["rows"].as_array_mut().unwrap().truncate(1);
        store.save_analysis_csv(path, input).unwrap();
        let csv = std::fs::read_to_string(&file).unwrap();
        assert_eq!(
            csv.lines().nth(1),
            Some("\"서울\",5.2,-1,1,2,4,20,-1,4,1,5,\"아니요\"")
        );
    }
}

#[test]
fn invalid_analysis_cannot_leave_a_partial_csv_or_write_other_formats() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let output = dir.path().join("out");
    std::fs::create_dir(&output).unwrap();
    let path = output.join("analysis.csv");
    let save = |input| store.save_analysis_csv(path.to_str().unwrap(), input);
    let mut chart = coordinates("scatter", 2);
    assert!(store
        .save_analysis_csv(
            output.join("analysis.html").to_str().unwrap(),
            chart.clone()
        )
        .is_err());
    for (field, value) in [
        ("kind", json!("other")),
        ("axis", Value::Null),
        ("measure", json!("unexpected")),
        ("rows", json!([])),
        ("secret", json!("data")),
        ("rollup", json!("sum")),
    ] {
        let mut invalid = chart.clone();
        invalid[field] = value;
        assert!(save(invalid).is_err());
    }
    for (field, value) in [
        ("x", json!("-2*3")),
        ("y", json!("1e9")),
        ("y", Value::Null),
        ("value", json!("=2")),
        ("extra", json!(true)),
        ("label", json!("x\0y")),
    ] {
        let mut invalid = chart.clone();
        invalid["rows"][1][field] = value;
        assert!(save(invalid).is_err());
    }
    chart["rows"][0]["value"] = json!("10000");
    chart["rows"][0]["count"] = json!(10000);
    assert!(save(chart).is_err());
    assert_eq!(std::fs::read_dir(output).unwrap().count(), 0);
}

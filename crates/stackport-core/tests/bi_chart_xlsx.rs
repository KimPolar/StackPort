use serde_json::{json, Value};
use stackport_core::Store;
use std::{fs, io::Read, path::Path};
use zip::ZipArchive;

fn part(archive: &mut ZipArchive<fs::File>, name: &str) -> String {
    let mut xml = String::new();
    archive
        .by_name(name)
        .unwrap()
        .read_to_string(&mut xml)
        .unwrap();
    xml
}

fn sheet(path: &Path) -> String {
    let mut archive = ZipArchive::new(fs::File::open(path).unwrap()).unwrap();
    assert_eq!(archive.len(), 6);
    assert!(part(&mut archive, "[Content_Types].xml").contains("/xl/worksheets/sheet1.xml"));
    assert!(part(&mut archive, "_rels/.rels").contains(r#"Target="xl/workbook.xml""#));
    assert!(part(&mut archive, "xl/workbook.xml").contains(r#"sheetId="1" r:id="rId1""#));
    let links = part(&mut archive, "xl/_rels/workbook.xml.rels");
    assert!(links.contains(r#"Target="worksheets/sheet1.xml""#));
    assert!(links.contains(r#"Target="styles.xml""#));
    assert!(!links.contains("External"));
    assert!(part(&mut archive, "xl/styles.xml").contains(r#"<cellXfs count="2">"#));
    let xml = part(&mut archive, "xl/worksheets/sheet1.xml");
    assert!(xml.contains(r#"state="frozen""#));
    assert!(xml.contains(r#"customWidth="1""#));
    assert!(xml.contains(r#"<c r="A1" s="1" t="inlineStr">"#));
    assert!(!xml.contains("<f"));
    assert!(!xml.contains("<hyperlink"));
    xml
}

fn number(xml: &str, address: &str, expected: &str) {
    assert!(xml.contains(&format!(r#"<c r="{address}" t="n"><v>{expected}</v></c>"#)));
}

fn text(xml: &str, address: &str, expected: &str) {
    assert!(xml.contains(&format!(
        r#"<c r="{address}" t="inlineStr"><is><t xml:space="preserve">{expected}</t></is></c>"#
    )));
}

#[test]
fn workbook_preserves_literals_precision_and_summary_columns_without_overwriting() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let path = dir.path().join("요약.XLSX");
    let rows = [
        (" =1+1".into(), "-9007199254740993.25".into(), 2, true),
        (
            "모임 <&>\u{1}\r\n_x000A_ ".into(),
            "-12.50".into(),
            7,
            false,
        ),
        ("</t><f>1</f>".into(), "1234567890123456".into(), 3, false),
        ("+30".into(), "123456789012345".into(), 1, false),
    ];
    let save = || {
        store.save_chart_xlsx(
            path.to_str().unwrap(),
            Some("=A1"),
            Some("금액 & 환율"),
            "sum",
            &rows,
        )
    };
    let report = save().unwrap();
    let bytes = fs::read(&path).unwrap();
    assert_eq!(report.format, "XLSX");
    assert_eq!(Path::new(&report.path), path);
    assert_eq!(report.rows, 4);
    assert_eq!(report.protected_fields, 3);
    assert_eq!(report.masked_fields, 0);
    assert_eq!(report.size_bytes, bytes.len() as u64);
    let xml = sheet(&path);
    assert!(xml.contains(r#"<dimension ref="A1:D5"/>"#));
    assert!(xml.contains(r#"<autoFilter ref="A1:D5"/>"#));
    for header in [
        "=A1",
        "합계 · 금액 &amp; 환율",
        "집계에 사용한 행",
        "반올림",
    ] {
        assert!(xml.contains(&format!(">{header}</t>")));
    }
    text(&xml, "A2", " =1+1");
    text(&xml, "B2", "-9007199254740993.25");
    number(&xml, "C2", "2");
    text(&xml, "D2", "예");
    text(
        &xml,
        "A3",
        "모임 &lt;&amp;&gt;_x0001__x000D_\n_x005F_x000A_ ",
    );
    number(&xml, "B3", "-12.50");
    text(&xml, "D3", "아니요");
    text(&xml, "A4", "&lt;/t&gt;&lt;f&gt;1&lt;/f&gt;");
    text(&xml, "B4", "1234567890123456");
    text(&xml, "A5", "+30");
    number(&xml, "B5", "123456789012345");
    assert!(save().is_err());
    assert_eq!(fs::read(path).unwrap(), bytes);
}

fn coordinates(kind: &str, count: usize) -> Value {
    let point = json!({"label":"unused","value":"2","count":2,"approximate":false,
                       "x":"-1.25","y":"23"});
    json!({"kind":kind,"dimension":"x","axis":"y","rollup":"count","rows":vec![point;count]})
}

#[test]
fn coordinates_and_heatmaps_use_different_axis_types_and_respect_limits() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for (kind, limit) in [
        ("scatter", 500),
        ("bubble", 500),
        ("map", 500),
        ("heatmap", 144),
    ] {
        let path = dir.path().join(format!("{kind}.xlsx"));
        let save = |input| store.save_analysis_xlsx(path.to_str().unwrap(), input);
        assert!(save(coordinates(kind, limit + 1)).is_err());
        let mut input = coordinates(kind, limit);
        if kind == "heatmap" {
            input["rows"][0]["x"] = json!("=HYPERLINK()");
            input["rows"][0]["y"] = json!(" @name");
        } else {
            input["rows"][0]["y"] = json!("9007199254740993.125");
        }
        if kind != "scatter" {
            input["measure"] = json!("점수");
            input["rollup"] = json!("sum");
            input["rows"][0]["approximate"] = json!(true);
            input["rows"][0]["value"] = json!("1.20");
        }
        let report = save(input).unwrap();
        assert_eq!(report.rows, limit as u64);
        let xml = sheet(&path);
        assert!(!xml.contains("unused"));
        assert!(xml.contains(&format!(r#"<autoFilter ref="A1:E{}"/>"#, limit + 1)));
        if kind == "heatmap" {
            // Both labels in row 2 and the remaining "-1.25" category labels
            // start with a formula prefix. Coordinate charts keep those numeric.
            assert_eq!(report.protected_fields as usize, 2 + (limit - 1));
            text(&xml, "A2", "=HYPERLINK()");
            text(&xml, "B2", " @name");
            text(&xml, "A3", "-1.25");
        } else {
            assert_eq!(report.protected_fields, 0);
            number(&xml, "A2", "-1.25");
            text(&xml, "B2", "9007199254740993.125");
        }
        number(&xml, "C2", if kind == "scatter" { "2" } else { "1.20" });
        number(&xml, "D2", "2");
        text(
            &xml,
            "E2",
            if kind == "scatter" {
                "아니요"
            } else {
                "예"
            },
        );
    }
}

#[test]
fn distribution_sheets_keep_empty_bins_quartiles_and_outliers() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let path = dir.path().join("histogram.xlsx");
    let input = json!({"kind":"histogram","rollup":"count","measure":"값",
        "rows":[{"label":"0 ~ 10","value":"0","count":0,"approximate":false}]});
    store
        .save_analysis_xlsx(path.to_str().unwrap(), input)
        .unwrap();
    let xml = sheet(&path);
    assert!(xml.contains(r#"<autoFilter ref="A1:B2"/>"#));
    text(&xml, "A2", "0 ~ 10");
    number(&xml, "B2", "0");
    for kind in ["box", "range"] {
        let path = dir.path().join(format!("{kind}.xlsx"));
        let input = json!({"kind":kind, "dimension":"지역", "measure":"값", "rollup":"mean",
            "rows":[{"label":"서울", "value":"5.2","count":5,"approximate":true,
                "box":{"min":"-1","q1":"1","median":"2","q3":"4","max":"20",
                       "low":"-1","high":"4","outliers":1}}]});
        let save = |input| store.save_analysis_xlsx(path.to_str().unwrap(), input);
        let mut malformed = input.clone();
        malformed["rows"][0]["box"]["high"] = json!("4-3");
        assert!(save(malformed).is_err());
        save(input).unwrap();
        let xml = sheet(&path);
        assert!(xml.contains(r#"<autoFilter ref="A1:L2"/>"#));
        text(&xml, "A2", "서울");
        for (col, value) in ('B'..='K').zip(["5.2", "-1", "1", "2", "4", "20", "-1", "4", "1", "5"])
        {
            number(&xml, &format!("{col}2"), value);
        }
        text(&xml, "L2", "예");
    }
}

#[test]
fn masked_columns_are_blocked_and_derived_header_masks_are_applied() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    store
        .save_column_mask_settings(1, vec!["secret".into(), "합계 · tax".into()])
        .unwrap();
    store.activate_column_mask().unwrap();
    let file = dir.path().join("masked.xlsx");
    let path = file.to_str().unwrap();
    for role in ["dimension", "axis", "measure"] {
        let mut input = coordinates("heatmap", 1);
        input["measure"] = json!("sales");
        input["rollup"] = json!("sum");
        input[role] = json!(" SECRET:1 ");
        assert!(store.save_analysis_xlsx(path, input).is_err());
    }
    let rows = [("Seoul".into(), "483.73".into(), 1, false)];
    let save = |x, y| store.save_chart_xlsx(path, Some(x), Some(y), "sum", &rows);
    assert!(save("secret", "tax").is_err());
    assert!(save("city", "SECRET:1").is_err());
    assert!(!file.exists());
    let report = save("city", "tax").unwrap();
    assert_eq!(report.masked_fields, 1);
    let xml = sheet(&file);
    text(&xml, "B2", "••••");
    assert!(!xml.contains("483.73"));
}

#[test]
fn invalid_rows_and_paths_leave_no_workbook_or_staging_file() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let out = dir.path().join("output");
    fs::create_dir(&out).unwrap();
    for path in [
        out.join("chart.csv"),
        out.join("missing/chart.xlsx"),
        "chart.xlsx".into(),
    ] {
        assert!(store
            .save_analysis_xlsx(path.to_str().unwrap(), coordinates("map", 1))
            .is_err());
    }
    let file = out.join("chart.xlsx");
    let path = file.to_str().unwrap();
    for (field, value) in [
        ("x", json!("1</v>")),
        ("y", json!("0.3e5")),
        ("value", json!("NaN")),
        ("count", json!(10001)),
        ("label", json!("a\0b")),
        ("source", json!("secret")),
    ] {
        let mut input = coordinates("scatter", 2);
        input["rows"][1][field] = value;
        assert!(store.save_analysis_xlsx(path, input).is_err());
    }
    let save = |rows: &[_]| store.save_chart_xlsx(path, None, Some("value"), "min", rows);
    let row = ("a".into(), "1".into(), 1, false);
    assert!(save(&[]).is_err());
    assert!(save(&vec![row.clone(); 13]).is_err());
    assert!(save(&[("x".into(), "9+9".into(), 1, false)]).is_err());
    assert!(save(&[row, ("x".repeat(32_768), "1".into(), 1, false)]).is_err());
    assert_eq!(fs::read_dir(out).unwrap().count(), 0);
}

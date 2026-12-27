use serde_json::{json, Value};
use stackport_core::{save_diagram, DashboardArtwork, DiagramExportFormat, Store};

fn sample(count: usize) -> Value {
    let charts = (1..=count)
        .map(|index| {
            json!({
                "title": format!("차트 {index} <&>"),
                "subtitle": "수량 · 28행",
                "total": "전체 평균 32.5개",
                "columns": ["category", "amount"],
                "nodes": [
                    {"tag":"rect","attrs":{"width":"560","height":"280","fill":"#fff"}},
                    {"tag":"text","children":[{"tag":"#text","text":"<script/> 계정 & 이름"}]}
                ]
            })
        })
        .collect::<Vec<_>>();
    json!({"name":"집계 </title><script/>","caption":"전체 28행","dark":false,"charts":charts})
}

fn artwork(data: Value) -> DashboardArtwork {
    serde_json::from_value(data).unwrap()
}

#[test]
fn standalone_chart_keeps_full_metadata_and_only_writes_a_new_svg() {
    let mut data = sample(1);
    data["dark"] = json!(true);
    let long = "부서별 매출".repeat(32);
    data["charts"][0]["title"] = json!(long);
    let svg = artwork(data).chart_svg().unwrap();
    assert!(svg.starts_with(r#"<svg xmlns="http://www.w3.org/2000/svg""#));
    assert!(svg.contains(&format!("<title>{long}</title>")));
    assert!(svg.contains("…</text>"));
    assert!(svg.contains("#202b29"));
    assert!(svg.contains("전체 평균 32.5개"));
    assert!(svg.contains("&lt;script/&gt; 계정 &amp; 이름"));
    assert!(!svg.contains("<script"));
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("차트.svg");
    let write = |format| save_diagram(file.to_str().unwrap(), format, svg.as_bytes());
    assert!(write(DiagramExportFormat::Pdf).is_err());
    assert_eq!(write(DiagramExportFormat::Svg).unwrap(), svg.len());
    assert!(write(DiagramExportFormat::Svg).is_err());
    assert_eq!(std::fs::read_to_string(file).unwrap(), svg);
}

#[test]
fn printable_sheets_have_up_to_four_charts_in_order() {
    for count in 1usize..=6 {
        let board = artwork(sample(count));
        let html = board.print_html().unwrap();
        assert!(html.contains("default-src 'none'"));
        assert!(!html.contains("<script"));
        assert_eq!(html.matches("<section>").count(), count.div_ceil(4));
        assert_eq!(html.matches("<svg ").count(), count);
        assert_eq!(board.chart_svg().is_ok(), count == 1);
        for (i, sheet) in html.split("<section>").skip(1).enumerate() {
            let n = (count - 4 * i).min(4);
            assert_eq!(sheet.matches("<svg ").count(), n);
            assert!(sheet.contains(&format!("차트 {} &lt;&amp;&gt;", i * 4 + 1)));
        }
    }
    for n in [0, 7] {
        assert!(artwork(sample(n)).print_html().is_err());
    }
}

#[test]
fn rejects_extra_markup_masked_axes_and_oversized_labels_before_printing() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    store
        .save_column_mask_settings(1, vec!["private".into()])
        .unwrap();
    store.activate_column_mask().unwrap();
    let mut raw = sample(1);
    raw["charts"][0]["html"] = json!("<img>");
    assert!(serde_json::from_value::<DashboardArtwork>(raw).is_err());
    for (field, value) in [
        ("columns", json!(["date", " PRIVATE:1 ", "amount"])),
        (
            "nodes",
            json!([{"tag":"image","attrs":{"href":"file:///data"}}]),
        ),
        ("nodes", json!([{"tag":"g","attrs":{"onclick":"alert(1)"}}])),
        ("subtitle", json!("a".repeat(32769))),
    ] {
        let mut data = sample(1);
        data["charts"][0][field] = value;
        let board = artwork(data);
        assert!(board.print_html().is_err());
        assert!(board.chart_svg().is_err());
    }
}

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

fn named_pages(counts: &[usize]) -> Value {
    let mut data = sample(counts.iter().sum());
    data["pages"] = Value::Array(
        counts
            .iter()
            .enumerate()
            .map(|(i, count)| json!({"name":format!("지점 {}", i + 1), "count":count}))
            .collect(),
    );
    data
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
            let wide_rows = match n {
                2 => 2,
                3 => 1,
                _ => 0,
            };
            assert_eq!(sheet.matches("<article>").count(), wide_rows);
            assert_eq!(
                sheet.matches("<strong>전체 평균 32.5개</strong>").count(),
                wide_rows
            );
            assert!(sheet.contains(&format!("차트 {} &lt;&amp;&gt;", i * 4 + 1)));
        }
    }
    for n in [0, 7] {
        assert!(artwork(sample(n)).print_html().is_err());
    }
}

#[test]
fn named_pages_start_fresh_sheets_and_repeat_escaped_headers_on_continuations() {
    let mut data = named_pages(&[6, 1, 2]);
    data["pages"][0]["name"] = json!("서울 </h2><script/> & 부산");
    let long_name = "매출".repeat(20);
    data["pages"][1]["name"] = json!(long_name);
    let html = artwork(data).print_html().unwrap();
    assert!(!html.contains("<script"));
    let sheets: Vec<_> = html.split("<section>").skip(1).collect();
    assert_eq!(sheets.len(), 4);
    let first = "서울 &lt;/h2&gt;&lt;script/&gt; &amp; 부산";
    for (i, (tab, indices)) in [
        (first, 1..=4),
        (first, 5..=6),
        (long_name.as_str(), 7..=7),
        ("지점 3", 8..=9),
    ]
    .into_iter()
    .enumerate()
    {
        let sheet = sheets[i];
        assert!(sheet.contains("<h1>집계 &lt;/title&gt;&lt;script/&gt;</h1>"));
        assert!(sheet.contains(&format!("<h2>{tab}</h2>")));
        assert!(sheet.contains(&format!("{} / 4</span>", i + 1)));
        assert!(sheet.contains("<p>전체 28행</p>"));
        let titles: Vec<_> = sheet
            .split("<title>")
            .skip(1)
            .map(|part| part.split_once("</title>").unwrap().0)
            .collect();
        let expected: Vec<_> = indices.map(|n| format!("차트 {n} &lt;&amp;&gt;")).collect();
        assert_eq!(titles, expected);
    }
}

#[test]
fn maximum_dashboard_keeps_all_charts_and_enforces_document_size_across_pages() {
    let mut data = named_pages(&[6; 8]);
    let html = artwork(data.clone()).print_html().unwrap();
    assert_eq!(html.matches("<section>").count(), 16);
    assert_eq!(html.matches("<svg ").count(), 48);
    assert!(html.contains("16 / 16</span>"));
    // Each chart fits the metadata limits, but escaping expands the document.
    for chart in data["charts"].as_array_mut().unwrap() {
        for field in ["title", "subtitle", "total"] {
            chart[field] = json!("&".repeat(32 * 1024));
        }
    }
    assert!(artwork(data)
        .print_html()
        .unwrap_err()
        .contains("너무 큽니다"));
}

#[test]
fn rejects_malformed_page_boundaries_names_and_svg_page_metadata() {
    let one = artwork(named_pages(&[1]));
    assert!(one.print_html().is_ok());
    assert!(one.chart_svg().is_err());
    for counts in [&[7usize][..], &[1, 0], &[1; 9]] {
        assert!(artwork(named_pages(counts)).print_html().is_err());
    }
    for (field, wrong) in [
        ("count", json!(1)),
        ("count", json!(3)),
        ("name", json!("지점 2")),
        ("name", json!("  지점")),
        ("name", json!("")),
        ("name", json!("A\tB")),
        ("name", json!("한".repeat(41))),
    ] {
        let mut data = named_pages(&[2, 1]);
        data["pages"][0][field] = wrong;
        assert!(artwork(data).print_html().is_err());
    }
    let mut data = named_pages(&[1]);
    data["pages"][0]["html"] = json!("<b>html</b>");
    assert!(serde_json::from_value::<DashboardArtwork>(data).is_err());
}

#[test]
fn rejects_extra_markup_masked_axes_and_oversized_labels_before_printing() {
    let temp = tempfile::tempdir().unwrap();
    let store = Store::open(&temp.path().join("workspace.sqlite")).unwrap();
    store
        .save_column_mask_settings(1, vec!["private".into()])
        .unwrap();
    store.activate_column_mask().unwrap();
    let mut hidden = named_pages(&[6, 1, 2]);
    hidden["charts"][8]["columns"] = json!([" PRIVATE:1 "]);
    assert!(artwork(hidden).print_html().is_err());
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

use serde_json::json;
use stackport_core::{
    render_diagram, save_diagram, save_diagram_png, DiagramExportData, DiagramExportFormat,
};

fn sample() -> DiagramExportData {
    let nodes = (0..7).map(|index| {
        let columns = (0..12).map(|field| json!({
            "name": format!("field_{field}"), "data_type": "VARCHAR(24)", "primary": 0, "foreign": false
        })).collect::<Vec<_>>();
        json!({ "id": format!("t{index}"), "label": format!("table <{index}>"), "columns": columns, "missing": false })
    }).collect::<Vec<_>>();
    serde_json::from_value(json!({
        "title": "ERD & report", "nodes": nodes,
        "edges": [
            { "source": "t0", "target": "t1", "label": "fk_ab", "fields": "field_0 → field_1", "unresolved": false },
            { "source": "t1", "target": "t2", "label": "fk_bc", "fields": "field_3 → field_0", "unresolved": false },
            { "source": "t0", "target": "t0", "label": "fk_self", "fields": "field_4 → field_1", "unresolved": true }
        ]
    })).unwrap()
}

#[test]
fn diagram_keeps_all_columns_and_cross_page_labels_in_vector_print_layout() {
    let all = render_diagram(sample(), None).unwrap();
    assert_eq!((all.nodes, all.edges), (7, 3));
    assert!(all.pages > 1);
    assert_eq!(
        all.print_html.matches("<section class=\"sheet\">").count(),
        all.pages
    );
    assert!(all.print_html.contains("size:A4 landscape"));
    assert!(all.svg.contains("ERD &amp; report"));
    assert!(all.svg.contains("table &lt;6&gt;"));
    assert_eq!(all.svg.matches(">field_11</text>").count(), 7);
    assert!(all.svg.contains("fk_self"));
    assert!(all.svg.contains("class=\"edge unresolved\""));

    let scoped = render_diagram(sample(), Some("t0")).unwrap();
    assert_eq!((scoped.nodes, scoped.edges), (2, 2));
    assert!(!scoped.svg.contains("fk_bc"));
    assert!(render_diagram(sample(), Some("unknown")).is_err());
}

#[test]
fn diagram_output_uses_new_files_and_rejects_bad_png() {
    let folder = tempfile::tempdir().unwrap();
    let destination = folder.path().join("model.svg");
    let path = destination.to_str().unwrap();
    let svg = render_diagram(sample(), Some("t0")).unwrap().svg;
    save_diagram(path, DiagramExportFormat::Svg, svg.as_bytes()).unwrap();
    assert!(save_diagram(path, DiagramExportFormat::Svg, b"replacement").is_err());
    assert_eq!(std::fs::read_to_string(destination).unwrap(), svg);
    let bad = folder.path().join("invalid.png");
    assert!(save_diagram_png(bad.to_str().unwrap(), "dGVzdA==").is_err());
    assert!(!bad.exists());
}

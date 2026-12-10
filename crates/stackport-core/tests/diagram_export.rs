use serde_json::json;
use stackport_core::{
    render_diagram, save_diagram, save_diagram_png, DiagramExportData, DiagramExportFormat,
};
use uuid::Uuid;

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

#[test]
fn saved_pages_keep_coordinates_and_cross_page_links_without_hidden_content() {
    let [first, second, empty, group, hidden, a, b, c, secret, note, secret_note] =
        std::array::from_fn(|_| Uuid::new_v4());
    let node = |id, label| json!({ "id": id, "label": label, "columns": [], "missing": false });
    let edge = |source, target, label| {
        json!({
            "source": source, "target": target, "label": label, "fields": "parent_id → id", "unresolved": false
        })
    };
    let data = json!({
        "title": "Saved & arranged",
        "nodes": [node(a, "Accounts"), node(b, "Orders"), node(c, "Archive"), node(secret, "Hidden table")],
        "edges": [edge(a, b, "orders_fk"), edge(b, c, "archive_fk"), edge(a, secret, "hidden_fk")],
        "layout": {
            "pages": [{"id": first, "name": "Main"}, {"id": second, "name": "History"}, {"id": empty, "name": "Next"}],
            "layers": [{"id": hidden, "name": "Hidden layer", "visible": false}],
            "groups": [{"id": group, "name": "Core <entities>", "page": first, "color": "blue"}],
            "nodes": [
                {"entity": a, "page": first, "x": 96, "y": 53, "color": "teal", "group": group},
                {"entity": b, "page": first, "x": 408, "y": 53, "color": "neutral", "group": group},
                {"entity": c, "page": second, "x": 27, "y": 60, "color": "rose"},
                {"entity": secret, "page": first, "x": 30000, "y": 30000, "color": "neutral", "layer": hidden}
            ],
            "notes": [
                {"id": note, "page": first, "x": 400, "y": 220, "text": "Check <orders>\nthen archive", "color": "amber"},
                {"id": secret_note, "page": first, "x": 50, "y": 60, "text": "Hidden note", "color": "amber", "layer": hidden}
            ]
        }
    });
    let render = |page: Option<Uuid>| {
        let mut selected = data.clone();
        selected["layout_page"] = json!(page);
        render_diagram(serde_json::from_value(selected).unwrap(), None)
    };
    let all = render(None).unwrap();
    assert_eq!((all.nodes, all.edges, all.pages), (3, 2, 3));
    assert!(all.width < 1000 && all.height < 2000);
    assert!(all
        .svg
        .contains("data-tone=\"teal\" transform=\"translate(96 53)\""));
    assert!(all.svg.contains("Core &lt;entities&gt;"));
    assert!(all
        .svg
        .contains("data-tone=\"amber\" transform=\"translate(400 220)\""));
    assert!(all.svg.contains(">Check &lt;orders&gt;</text>"));
    assert!(all.svg.contains(">then archive</text>"));
    assert!(all.svg.contains("<path class=\"edge\" d=\"M 316 121"));
    assert!(all
        .svg
        .contains("class=\"edge-label saved-link-label\" x=\"362\" y=\"116\">R1</text>"));
    assert!(all.svg.contains("Orders (Main) → Archive (History)"));
    assert!(all.svg.contains("표시할 테이블이나 주석이 없습니다"));
    assert_eq!(
        all.print_html.matches("<section class=\"sheet\">").count(),
        3
    );
    for output in [&all.svg, &all.print_html] {
        assert!(
            !output.contains("Hidden table")
                && !output.contains("Hidden note")
                && !output.contains("hidden_fk")
        );
    }

    let history = render(Some(second)).unwrap();
    assert_eq!((history.nodes, history.edges, history.pages), (1, 1, 1));
    assert!(history
        .svg
        .contains("R2 · Orders (Main) → Archive (History)"));
    assert!(!history.svg.contains("Core &lt;entities&gt;"));
    assert!(!history.svg.contains("translate(96 53)"));
    assert!(render(Some(Uuid::new_v4())).is_err());

    let mut tight_layout = data;
    tight_layout["layout"]["nodes"][1]["x"] = json!(326);
    let tight = render_diagram(serde_json::from_value(tight_layout).unwrap(), None).unwrap();
    assert!(tight.svg.contains("<path class=\"edge\" d=\"M 316 121"));
    assert!(tight.svg.contains("R1 · Accounts → Orders"));
    assert!(!tight.svg.contains("class=\"edge-label saved-link-label\""));
}

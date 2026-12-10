use super::{
    text, wrap, xml, DiagramArtwork, DiagramExportData, DiagramExportEdge, DiagramExportNode,
    ARROW, MAX_SVG_BYTES, STYLE,
};
use crate::schema_model::diagram_layout::{Color, ModelDiagramLayout, NamedItem, Node, Note};
use crate::Result;
use std::{
    collections::{HashMap, HashSet},
    fmt::Write,
};
use uuid::Uuid;

// The same card and annotation bounds as ModelLayoutCanvas.
const CARD_WIDTH: u32 = 220;
const CARD_HEIGHT: u32 = 150;
const NOTE_WIDTH: u32 = 210;
const NOTE_HEIGHT: u32 = 120;
const HEADER: u32 = 76;
const INSET: u32 = 24;
const PAGE_GAP: u32 = 16;
const LAYOUT_STYLE: &str = concat!(
    ".saved-page{fill:#fff}.saved-group,.saved-node,.saved-note{--tone:#91a8a8;--tint:#eef3f2}",
    "[data-tone=teal]{--tone:#339781;--tint:#e5f3ef}[data-tone=blue]{--tone:#4e85cf;--tint:#edf3fc}",
    "[data-tone=amber]{--tone:#c88920;--tint:#fff4da}[data-tone=rose]{--tone:#c66384;--tint:#fbeef3}",
    ".saved-group rect,.saved-note rect{fill:var(--tint);stroke:var(--tone)}.saved-group rect{fill-opacity:.62}",
    ".saved-node .frame{stroke:var(--tone)}.saved-node .cap{fill:var(--tint);stroke:none}",
    ".saved-group text,.saved-page-name{font-weight:700}.saved-page-name{font-size:15px}",
    ".saved-link-label{text-anchor:middle}",
);

struct Sheet {
    width: u32,
    height: u32,
    content: String,
}

struct Link<'a> {
    number: usize,
    edge: &'a DiagramExportEdge,
    from: &'a Node,
    to: &'a Node,
}

fn tone(color: &Color) -> &'static str {
    match color {
        Color::Neutral => "neutral",
        Color::Teal => "teal",
        Color::Blue => "blue",
        Color::Amber => "amber",
        Color::Rose => "rose",
    }
}

fn single_line(value: &str, limit: usize) -> String {
    let lines = wrap(value, limit);
    let mut first = lines[0].clone();
    if lines.len() > 1 {
        first.pop();
        first.push('…');
    }
    first
}

fn draw_node(content: &mut String, placement: &Node, node: &DiagramExportNode) {
    let Node { x, y, color, .. } = placement;
    let label = xml(&node.label);
    let _ = write!(content, "<g class=\"saved-node\" data-tone=\"{}\" transform=\"translate({x} {y})\"><title>{label}</title><rect class=\"frame\" width=\"{CARD_WIDTH}\" height=\"{CARD_HEIGHT}\" rx=\"7\"/><path class=\"cap\" d=\"M 1 8 Q 1 1 8 1 H 212 Q 219 1 219 8 V 33 H 1 Z\"/>", tone(color));
    text(content, 10, 22, "entity", &single_line(&node.label, 23));
    let columns = node
        .columns
        .iter()
        .filter(|column| column.primary > 0 || column.foreign)
        .chain(
            node.columns
                .iter()
                .filter(|column| column.primary == 0 && !column.foreign),
        );
    for (index, column) in columns.take(4).enumerate() {
        let y = 52 + index as u32 * 20;
        let key = match (column.primary > 0, column.foreign) {
            (true, true) => "PK/FK",
            (true, false) => "PK",
            (false, true) => "FK",
            (false, false) => "",
        };
        let _ = write!(
            content,
            "<g><title>{} · {}</title>",
            xml(&column.name),
            xml(&column.data_type)
        );
        text(content, 10, y, "key", key);
        text(content, 47, y, "column", &single_line(&column.name, 13));
        text(content, 143, y, "type", &single_line(&column.data_type, 10));
        content.push_str("</g>");
    }
    if node.columns.len() > 4 {
        text(
            content,
            10,
            134,
            "muted",
            &format!("열 {}개 더 있음", node.columns.len() - 4),
        );
    }
    content.push_str("</g>");
}

fn draw_link(content: &mut String, link: &Link<'_>) {
    let Link {
        from,
        to,
        number,
        edge,
    } = link;
    let x_distance = to.x.abs_diff(from.x);
    let y_distance = to.y.abs_diff(from.y);
    let (path, label) = if from.entity == to.entity {
        let x = from.x + CARD_WIDTH;
        let y = from.y + 38;
        let end = from.y + 108;
        let pivot = x + 50;
        (
            format!("M {x} {y} C {pivot} {y}, {pivot} {end}, {x} {end}"),
            Some((x + 56, y + 37)),
        )
    } else if x_distance >= y_distance {
        let right = from.x <= to.x;
        let start = from.x + if right { CARD_WIDTH } else { 0 };
        let end = to.x + if right { 0 } else { CARD_WIDTH };
        let pivot = (start + end) / 2;
        let (y1, y2) = (from.y + 68, to.y + 68);
        (
            format!("M {start} {y1} C {pivot} {y1}, {pivot} {y2}, {end} {y2}"),
            (x_distance >= CARD_WIDTH + 48).then_some((pivot, (y1 + y2) / 2 - 5)),
        )
    } else {
        let down = from.y <= to.y;
        let start = from.y + if down { CARD_HEIGHT } else { 0 };
        let end = to.y + if down { 0 } else { CARD_HEIGHT };
        let pivot = (start + end) / 2;
        let (x1, x2) = (from.x + 110, to.x + 110);
        (
            format!("M {x1} {start} C {x1} {pivot}, {x2} {pivot}, {x2} {end}"),
            (y_distance >= CARD_HEIGHT + 32).then_some(((x1 + x2) / 2 + 24, pivot)),
        )
    };
    let style = if edge.unresolved {
        "edge unresolved"
    } else {
        "edge"
    };
    let _ = write!(content, "<path class=\"{style}\" d=\"{path}\" marker-end=\"url(#erd-arrow)\"><title>{}</title></path>", xml(&edge.label));
    if let Some((x, y)) = label {
        text(
            content,
            x,
            y,
            "edge-label saved-link-label",
            &format!("R{number}"),
        );
    }
}

fn draw_note(content: &mut String, note: &Note) -> bool {
    let Note {
        x,
        y,
        text: value,
        color,
        ..
    } = note;
    let lines: Vec<_> = value
        .split('\n')
        .flat_map(|line| wrap(line.trim_end_matches('\r'), 27))
        .collect();
    let _ = write!(content, "<g class=\"saved-note\" data-tone=\"{}\" transform=\"translate({x} {y})\"><title>{}</title><rect width=\"{NOTE_WIDTH}\" height=\"{NOTE_HEIGHT}\" rx=\"7\"/>", tone(color), xml(value));
    for (index, line) in lines.iter().take(5).enumerate() {
        text(content, 10, 22 + index as u32 * 16, "", line);
    }
    let overflow = lines.len() > 5;
    if overflow {
        text(content, 10, 104, "muted", "아래에서 주석 전체 보기");
    }
    content.push_str("</g>");
    overflow
}

fn paragraph(content: &mut String, value: &str, limit: usize, y: &mut u32) {
    for line in value
        .split('\n')
        .flat_map(|line| wrap(line.trim_end_matches('\r'), limit))
    {
        text(content, INSET, *y, "reference-text", &line);
        *y += 16;
    }
    *y += 5;
}

fn sheet(
    title: &str,
    page: &NamedItem,
    layout: &ModelDiagramLayout,
    nodes: &[&Node],
    notes: &[&Note],
    links: &[&Link<'_>],
    tables: &HashMap<Uuid, &DiagramExportNode>,
    page_names: &HashMap<Uuid, &str>,
) -> Sheet {
    let width = nodes
        .iter()
        .map(|node| node.x + CARD_WIDTH + 72)
        .chain(notes.iter().map(|note| note.x + NOTE_WIDTH + INSET))
        .max()
        .unwrap_or(0)
        .max(620);
    let scene_height = nodes
        .iter()
        .map(|node| node.y + CARD_HEIGHT + INSET)
        .chain(notes.iter().map(|note| note.y + NOTE_HEIGHT + INSET))
        .max()
        .unwrap_or(0)
        .max(130);
    let mut content = String::new();
    text(
        &mut content,
        INSET,
        30,
        "heading",
        &single_line(title, ((width - 2 * INSET) / 13) as usize),
    );
    text(
        &mut content,
        INSET,
        54,
        "saved-page-name",
        &single_line(&page.name, ((width - 2 * INSET) / 9) as usize),
    );
    let _ = write!(content, "<line class=\"divider\" x2=\"{width}\" y1=\"64\" y2=\"64\"/><g transform=\"translate(0 {HEADER})\">");
    for group in layout.groups.iter().filter(|group| group.page == page.id) {
        let mut members = nodes.iter().filter(|node| node.group == Some(group.id));
        let Some(first) = members.next() else {
            continue;
        };
        let (left, top, right, bottom) = members.fold(
            (first.x, first.y, first.x, first.y),
            |(left, top, right, bottom), node| {
                (
                    left.min(node.x),
                    top.min(node.y),
                    right.max(node.x),
                    bottom.max(node.y),
                )
            },
        );
        let x = left.saturating_sub(12);
        let y = top.saturating_sub(30);
        let width = right + CARD_WIDTH + 12 - x;
        let height = bottom + CARD_HEIGHT + 12 - y;
        let _ = write!(content, "<g class=\"saved-group\" data-tone=\"{}\"><title>{}</title><rect x=\"{x}\" y=\"{y}\" width=\"{width}\" height=\"{height}\" rx=\"7\"/>", tone(&group.color), xml(&group.name));
        text(
            &mut content,
            x + 11,
            y + 19,
            "",
            &single_line(&group.name, ((width - 22) / 8) as usize),
        );
        content.push_str("</g>");
    }
    for link in links.iter().filter(|link| link.from.page == link.to.page) {
        draw_link(&mut content, link);
    }
    for node in nodes {
        draw_node(&mut content, node, tables[&node.entity]);
    }
    let long_notes: Vec<_> = notes
        .iter()
        .filter(|note| draw_note(&mut content, note))
        .collect();
    if nodes.is_empty() && notes.is_empty() {
        text(
            &mut content,
            INSET,
            34,
            "muted",
            "표시할 테이블이나 주석이 없습니다.",
        );
    }
    content.push_str("</g>");

    let mut y = HEADER + scene_height;
    let limit = ((width - 2 * INSET) / 8).min(160) as usize;
    if !links.is_empty() {
        text(&mut content, INSET, y, "reference-title", "관계 상세");
        y += 20;
        for link in links {
            let source = &tables[&link.from.entity].label;
            let target = &tables[&link.to.entity].label;
            let endpoints = if link.from.page == link.to.page {
                format!("{source} → {target}")
            } else {
                format!(
                    "{source} ({}) → {target} ({})",
                    page_names[&link.from.page], page_names[&link.to.page]
                )
            };
            let link_label = format!(
                "R{} · {endpoints} · {} · {}",
                link.number, link.edge.label, link.edge.fields
            );
            paragraph(&mut content, &link_label, limit, &mut y);
        }
    }
    if !long_notes.is_empty() {
        text(&mut content, INSET, y, "reference-title", "주석 전체");
        y += 20;
        for note in long_notes {
            paragraph(&mut content, &note.text, limit, &mut y);
        }
    }
    Sheet {
        width,
        height: y + INSET,
        content,
    }
}

pub(super) fn render(
    data: &DiagramExportData,
    layout: &ModelDiagramLayout,
) -> Result<DiagramArtwork> {
    let ids: HashMap<_, _> = data
        .nodes
        .iter()
        .map(|node| {
            let id = Uuid::parse_str(&node.id).map_err(|_| "모델 테이블 식별자를 확인하세요.")?;
            Ok((node.id.as_str(), id))
        })
        .collect::<Result<_>>()?;
    let tables: HashMap<_, _> = data
        .nodes
        .iter()
        .map(|node| (ids[node.id.as_str()], node))
        .collect();
    layout.validate(tables.keys().copied())?;
    if tables.len() != data.nodes.len() || layout.nodes.len() != tables.len() {
        return Err("모델 테이블의 저장 배치를 확인하세요.".into());
    }
    let page_names: HashMap<_, _> = layout
        .pages
        .iter()
        .map(|page| (page.id, page.name.as_str()))
        .collect();
    if data
        .layout_page
        .is_some_and(|id| !page_names.contains_key(&id))
    {
        return Err("출력할 관계도 페이지를 확인하세요.".into());
    }
    let selected = |page| data.layout_page.is_none_or(|id| id == page);
    let hidden: HashSet<_> = layout
        .layers
        .iter()
        .filter(|layer| !layer.visible)
        .map(|layer| layer.id)
        .collect();
    let visible = |layer: Option<Uuid>| layer.is_none_or(|id| !hidden.contains(&id));
    let placements: HashMap<_, _> = layout
        .nodes
        .iter()
        .filter(|node| visible(node.layer))
        .map(|node| (node.entity, node))
        .collect();
    let links: Vec<_> = data
        .edges
        .iter()
        .filter_map(|edge| {
            let from = *placements.get(&ids[edge.source.as_str()])?;
            let to = *placements.get(&ids[edge.target.as_str()])?;
            Some((edge, from, to))
        })
        .enumerate()
        .filter(|(_, (_, from, to))| selected(from.page) || selected(to.page))
        .map(|(index, (edge, from, to))| Link {
            number: index + 1,
            edge,
            from,
            to,
        })
        .collect();
    let relationship_bytes: usize = links
        .iter()
        .map(|link| {
            link.edge.label.len()
                + link.edge.fields.len()
                + tables[&link.from.entity].label.len()
                + tables[&link.to.entity].label.len()
        })
        .sum();
    if relationship_bytes > 4 * 1024 * 1024 {
        return Err("관계도가 너무 큽니다. 페이지를 하나씩 출력하거나 레이어를 숨기세요.".into());
    }

    let mut sheets = Vec::new();
    let mut content_bytes = 0;
    for page in layout.pages.iter().filter(|page| selected(page.id)) {
        let nodes: Vec<_> = layout
            .nodes
            .iter()
            .filter(|node| node.page == page.id && visible(node.layer))
            .collect();
        let notes: Vec<_> = layout
            .notes
            .iter()
            .filter(|note| note.page == page.id && visible(note.layer))
            .collect();
        let page_links: Vec<_> = links
            .iter()
            .filter(|link| link.from.page == page.id || link.to.page == page.id)
            .collect();
        let sheet = sheet(
            &data.title,
            page,
            layout,
            &nodes,
            &notes,
            &page_links,
            &tables,
            &page_names,
        );
        content_bytes += sheet.content.len();
        if content_bytes > MAX_SVG_BYTES - 16_384 {
            return Err(
                "관계도가 너무 큽니다. 페이지를 하나씩 출력하거나 레이어를 숨기세요.".into(),
            );
        }
        sheets.push(sheet);
    }

    let width = sheets.iter().map(|sheet| sheet.width).max().unwrap_or(0);
    let pages = sheets.len();
    let height =
        sheets.iter().map(|sheet| sheet.height).sum::<u32>() + (pages as u32 - 1) * PAGE_GAP;
    if height > 262_144 {
        return Err("관계도가 너무 깁니다. 페이지를 하나씩 출력하거나 레이어를 숨기세요.".into());
    }
    let title = xml(&data.title);
    let mut svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\" role=\"img\"><title>{title}</title><style>{STYLE}{LAYOUT_STYLE}</style><defs>{ARROW}</defs><rect width=\"{width}\" height=\"{height}\" fill=\"#e4eceb\"/>");
    let mut print_html = format!(concat!("<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\">",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
        "<title>{}</title><style>@page{{size:A4 landscape;margin:10mm}}body{{margin:0}}",
        ".sheet{{break-inside:avoid}}.sheet:not(:last-child){{break-after:page}}.sheet svg{{display:block}}",
        "{}{}</style></head><body><svg xmlns=\"http://www.w3.org/2000/svg\" width=\"0\" height=\"0\" style=\"position:absolute\" aria-hidden=\"true\"><defs>{}</defs></svg>"), title, STYLE, LAYOUT_STYLE, ARROW);
    let mut top = 0;
    for sheet in sheets {
        let Sheet {
            width: page_width,
            height: page_height,
            content,
        } = sheet;
        let _ = write!(svg, "<g transform=\"translate(0 {top})\"><rect class=\"saved-page\" width=\"{width}\" height=\"{page_height}\"/>{content}</g>");
        top += page_height + PAGE_GAP;
        let scale = (1030.0 / f64::from(page_width))
            .min(680.0 / f64::from(page_height))
            .min(1.0);
        let (print_width, print_height) = (
            f64::from(page_width) * scale,
            f64::from(page_height) * scale,
        );
        let _ = write!(print_html, "<section class=\"sheet\"><svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{print_width:.2}\" height=\"{print_height:.2}\" viewBox=\"0 0 {page_width} {page_height}\">{content}</svg></section>");
    }
    svg.push_str("</svg>");
    print_html.push_str("</body></html>");
    Ok(DiagramArtwork {
        svg,
        width,
        height,
        pages,
        print_html,
        nodes: placements
            .values()
            .filter(|node| selected(node.page))
            .count(),
        edges: links.len(),
    })
}

use crate::schema_model::diagram_layout::ModelDiagramLayout;
use crate::{local_file::write_new_file, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fmt::Write,
};
use uuid::Uuid;

mod saved_layout;

const CARD: u32 = 300;
const GAP: u32 = 76;
const MARGIN: u32 = 28;
const MAX_PNG_BYTES: usize = 24 * 1024 * 1024;
const MAX_SVG_BYTES: usize = 16 * 1024 * 1024;
const PAGE_HEIGHT: u32 = 640;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DiagramExportFormat {
    Svg,
    Png,
    Pdf,
}

impl DiagramExportFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Svg => "svg",
            Self::Png => "png",
            Self::Pdf => "pdf",
        }
    }
}

#[derive(Deserialize)]
pub struct DiagramExportData {
    title: String,
    nodes: Vec<DiagramExportNode>,
    edges: Vec<DiagramExportEdge>,
    layout: Option<ModelDiagramLayout>,
    layout_page: Option<Uuid>,
}

#[derive(Deserialize)]
struct DiagramExportNode {
    id: String,
    label: String,
    columns: Vec<DiagramExportColumn>,
    missing: bool,
}

#[derive(Deserialize)]
struct DiagramExportColumn {
    name: String,
    data_type: String,
    primary: u32,
    foreign: bool,
}

#[derive(Deserialize)]
struct DiagramExportEdge {
    source: String,
    target: String,
    label: String,
    fields: String,
    unresolved: bool,
}

#[derive(Serialize)]
pub struct DiagramArtwork {
    pub svg: String,
    pub width: u32,
    pub height: u32,
    pub nodes: usize,
    pub edges: usize,
    pub pages: usize,
    #[serde(skip)]
    pub print_html: String,
}

struct Card<'a> {
    node: &'a DiagramExportNode,
    x: u32,
    y: u32,
    row: usize,
    title: Vec<String>,
    fields: Vec<(Vec<String>, Vec<String>)>,
    height: u32,
}

impl<'a> Card<'a> {
    fn new(node: &'a DiagramExportNode) -> Self {
        let title = wrap(&node.label, 35);
        let fields: Vec<_> = node
            .columns
            .iter()
            .map(|column| (wrap(&column.name, 19), wrap(&column.data_type, 14)))
            .collect();
        let body_height: usize = fields
            .iter()
            .map(|(name, data_type)| 9 + 15 * name.len().max(data_type.len()))
            .sum();
        Self {
            node,
            x: 0,
            y: 0,
            row: 0,
            height: (19 + 18 * title.len() + body_height.max(28) + 2) as u32,
            title,
            fields,
        }
    }
}

fn wrap(input: &str, limit: usize) -> Vec<String> {
    let mut lines = vec![String::new()];
    let mut units = 0;
    for character in input.chars() {
        let character = if character.is_control() {
            ' '
        } else {
            character
        };
        let width = if character.is_ascii() { 1 } else { 2 };
        if units + width > limit {
            lines.push(String::new());
            units = 0;
        }
        lines.last_mut().unwrap().push(character);
        units += width;
    }
    lines
}

fn xml(value: &str) -> String {
    let mut text = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => text.push_str("&amp;"),
            '<' => text.push_str("&lt;"),
            '>' => text.push_str("&gt;"),
            '"' => text.push_str("&quot;"),
            '\'' => text.push_str("&apos;"),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => text.push(' '),
            c => text.push(c),
        }
    }
    text
}

fn text(svg: &mut String, x: u32, y: u32, class: &str, value: &str) {
    let _ = write!(
        svg,
        "<text class=\"{class}\" x=\"{x}\" y=\"{y}\">{}</text>",
        xml(value)
    );
}

fn draw_card(svg: &mut String, card: &Card<'_>) {
    let Card {
        x,
        y,
        node,
        height,
        title,
        fields,
        ..
    } = card;
    let header = 19 + 18 * title.len() as u32;
    let style = if node.missing { "card absent" } else { "card" };
    let _ = write!(svg, "<g class=\"{style}\"><title>{}</title><rect class=\"frame\" x=\"{x}\" y=\"{y}\" width=\"{CARD}\" height=\"{height}\" rx=\"7\"/><rect class=\"cap\" x=\"{}\" y=\"{}\" width=\"{}\" height=\"{header}\" rx=\"6\"/>", xml(&node.label), x + 1, y + 1, CARD - 2);
    for (index, line) in title.iter().enumerate() {
        text(svg, x + 12, y + 24 + index as u32 * 18, "entity", line);
    }
    let mut top = y + header;
    if fields.is_empty() {
        text(
            svg,
            x + 12,
            top + 18,
            "muted",
            if node.missing {
                "참조 대상 정보 없음"
            } else {
                "등록된 열 없음"
            },
        );
    }
    for (index, (name, data_type)) in fields.iter().enumerate() {
        let height = 9 + 15 * name.len().max(data_type.len()) as u32;
        let column = &node.columns[index];
        let primary = if column.primary > 0 {
            format!("PK{}", column.primary)
        } else {
            String::new()
        };
        let keys = [primary.as_str(), if column.foreign { "FK" } else { "" }]
            .into_iter()
            .filter(|item| !item.is_empty())
            .collect::<Vec<_>>()
            .join(" ");
        let _ = write!(
            svg,
            "<path class=\"divider\" d=\"M {} {top} h {}\"/>",
            x + 1,
            CARD - 2
        );
        text(svg, x + 12, top + 16, "key", &keys);
        for (line, value) in name.iter().enumerate() {
            text(svg, x + 69, top + 16 + line as u32 * 15, "column", value);
        }
        for (line, value) in data_type.iter().enumerate() {
            text(svg, x + 197, top + 16 + line as u32 * 15, "type", value);
        }
        top += height;
    }
    svg.push_str("</g>\n");
}

fn draw_edge(
    svg: &mut String,
    source: &Card<'_>,
    target: &Card<'_>,
    end_of_row: &[u32],
    edge: &DiagramExportEdge,
    index: usize,
) -> (u32, u32) {
    let lane = index as u32 % 8;
    let sx = source.x + 34 + lane * 32;
    let sy = source.y + source.height;
    let tx = target.x + CARD - 72 - lane * 12;
    let ty = target.y + target.height;
    let source_lane = end_of_row[source.row] + 17 + lane * 5;
    let target_lane = end_of_row[target.row] + 17 + lane * 5;
    let path = if source.row == target.row {
        format!("M {sx} {sy} V {source_lane} H {tx} V {}", ty + 1)
    } else {
        let trunk = source.x + CARD + 14 + lane * 5;
        format!(
            "M {sx} {sy} V {source_lane} H {trunk} V {target_lane} H {tx} V {}",
            ty + 1
        )
    };
    let details = format!(
        "{} → {} · {}",
        source.node.label, target.node.label, edge.fields
    );
    let class = if edge.unresolved {
        "edge unresolved"
    } else {
        "edge"
    };
    let _ = write!(
        svg,
        "<g><title>{}</title><path class=\"{class}\" d=\"{path}\" marker-end=\"url(#erd-arrow)\"/>",
        xml(&details)
    );
    svg.push_str("</g>\n");
    (sx + 5, source_lane - 4)
}

const STYLE: &str = concat!(
    "text{font:12px 'Segoe UI','Malgun Gothic',sans-serif;fill:#20333b}.heading{font-size:22px;font-weight:700}.meta,.muted{fill:#51646c}",
    ".frame{fill:#fff;stroke:#91a8a8}.cap{fill:#e4f0ec}.entity{font-size:14px;font-weight:700;fill:#184c40}.absent .frame{stroke-dasharray:4 3}.absent .cap{fill:#f3eeea}",
    ".divider{stroke:#dce6e4}.column,.type,.key{font:11px Consolas,'Malgun Gothic',monospace}.key{font-weight:700;fill:#146e56}.type{fill:#50646c}",
    ".edge{fill:none;stroke:#427d75;stroke-width:1.35}.unresolved{stroke-dasharray:5 4}.edge-label{fill:#184c40;font-weight:700;paint-order:stroke;stroke:#fff;stroke-width:3}",
    ".reference-title{font-weight:700;font-size:12px}.reference-text{fill:#465b63}",
);
const ARROW: &str = "<marker id=\"erd-arrow\" markerWidth=\"8\" markerHeight=\"8\" refX=\"7\" refY=\"4\" orient=\"auto\"><path fill=\"#427d75\" d=\"M 0 0 L 8 4 L 0 8 Z\"/></marker>";

struct Scene {
    content: String,
    width: u32,
    height: u32,
    cuts: Vec<u32>,
}

pub fn render_diagram(data: DiagramExportData, scope: Option<&str>) -> Result<DiagramArtwork> {
    if (data.nodes.is_empty() && data.layout.is_none())
        || data.nodes.len() > 1024
        || data.edges.len() > 8192
        || data.title.chars().count() > 512
    {
        return Err("관계도 출력 범위를 확인하세요.".into());
    }
    let by_id: HashMap<_, _> = data
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), node))
        .collect();
    if by_id.len() != data.nodes.len()
        || scope.is_some_and(|key| !by_id.contains_key(key))
        || data.edges.iter().any(|edge| {
            !by_id.contains_key(edge.source.as_str()) || !by_id.contains_key(edge.target.as_str())
        })
    {
        return Err("관계도에서 참조할 테이블을 확인하세요.".into());
    }
    if let Some(layout) = &data.layout {
        if scope.is_some() {
            return Err("저장한 배치에서는 출력할 페이지를 선택하세요.".into());
        }
        return saved_layout::render(&data, layout);
    }
    if data.layout_page.is_some() {
        return Err("출력할 관계도 페이지를 확인하세요.".into());
    }
    let edges: Vec<_> = data
        .edges
        .iter()
        .filter(|edge| scope.is_none_or(|key| edge.source == key || edge.target == key))
        .collect();
    let mut adjacent: HashMap<&str, Vec<&str>> = HashMap::new();
    for edge in &edges {
        adjacent.entry(&edge.source).or_default().push(&edge.target);
        adjacent.entry(&edge.target).or_default().push(&edge.source);
    }
    let seeds = scope.into_iter().chain(
        data.nodes
            .iter()
            .map(|node| node.id.as_str())
            .filter(|_| scope.is_none()),
    );
    let mut visited = HashSet::new();
    let mut cards = Vec::new();
    for seed in seeds {
        let mut queue = VecDeque::from([seed]);
        while let Some(id) = queue.pop_front() {
            if visited.insert(id) {
                cards.push(id);
                queue.extend(adjacent.get(id).into_iter().flatten().copied());
            }
        }
    }
    let field_bytes: usize = cards
        .iter()
        .map(|id| by_id[id])
        .flat_map(|node| &node.columns)
        .map(|column| 32 + column.name.len() + column.data_type.len())
        .sum();
    let description_bytes: usize = edges
        .iter()
        .map(|edge| edge.fields.len() + edge.label.len())
        .sum();
    if field_bytes.saturating_add(description_bytes) > 4 * 1024 * 1024 {
        return Err("관계도가 너무 큽니다. 선택한 테이블과 연결된 관계를 출력하세요.".into());
    }
    let columns = (1..=4)
        .find(|count| count * count >= cards.len())
        .unwrap_or(4);
    let scene = build_scene(&data.title, &cards, &edges, &by_id, columns)?;
    let Scene {
        content,
        width,
        height,
        ..
    } = &scene;
    let svg = format!("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{height}\" viewBox=\"0 0 {width} {height}\" role=\"img\"><title>{}</title><style>{STYLE}</style><defs>{ARROW}</defs><rect width=\"{width}\" height=\"{height}\" fill=\"#fff\"/>{content}</svg>", xml(&data.title));
    let print_scene = if columns > 2 {
        Some(build_scene(&data.title, &cards, &edges, &by_id, 2)?)
    } else {
        None
    };
    let (pages, print_html) = print_diagram(&data.title, print_scene.as_ref().unwrap_or(&scene));
    Ok(DiagramArtwork {
        svg,
        width: *width,
        height: *height,
        nodes: cards.len(),
        edges: edges.len(),
        pages,
        print_html,
    })
}

fn build_scene(
    title: &str,
    ids: &[&str],
    edges: &[&DiagramExportEdge],
    by_id: &HashMap<&str, &DiagramExportNode>,
    columns: usize,
) -> Result<Scene> {
    let mut cards: Vec<_> = ids.iter().map(|id| Card::new(by_id[id])).collect();
    let width = MARGIN * 2 + columns as u32 * CARD + columns.saturating_sub(1) as u32 * GAP + 24;
    let header = wrap(title, ((width - 2 * MARGIN) / 13) as usize);
    let mut y = 62 + header.len() as u32 * 24;
    let mut row_ends = Vec::new();
    for (row, cards) in cards.chunks_mut(columns).enumerate() {
        let height = cards.iter().map(|card| card.height).max().unwrap_or(0);
        for (column, card) in cards.iter_mut().enumerate() {
            card.row = row;
            card.x = MARGIN + column as u32 * (CARD + GAP);
            card.y = y;
        }
        row_ends.push(y + height);
        y += height + GAP;
    }
    let by_card: HashMap<_, _> = cards
        .iter()
        .map(|card| (card.node.id.as_str(), card))
        .collect();
    let mut content = String::new();
    for (index, line) in header.iter().enumerate() {
        text(
            &mut content,
            MARGIN,
            34 + index as u32 * 24,
            "heading",
            line,
        );
    }
    text(
        &mut content,
        MARGIN,
        34 + header.len() as u32 * 24,
        "meta",
        &format!(
            "테이블 {}개 · 관계 {}개 · PK 기본 키 · FK 외래 키",
            cards.len(),
            edges.len()
        ),
    );
    let edge_labels: Vec<_> = edges
        .iter()
        .enumerate()
        .map(|(index, edge)| {
            draw_edge(
                &mut content,
                by_card[edge.source.as_str()],
                by_card[edge.target.as_str()],
                &row_ends,
                edge,
                index,
            )
        })
        .collect();
    for card in &cards {
        draw_card(&mut content, card);
    }
    for (index, (x, y)) in edge_labels.into_iter().enumerate() {
        text(&mut content, x, y, "edge-label", &format!("R{}", index + 1));
    }
    let mut cuts: Vec<_> = row_ends.into_iter().map(|end| end + GAP / 2).collect();
    if !edges.is_empty() {
        text(&mut content, MARGIN, y - 5, "entity", "관계와 참조 열");
        y += 18;
        let capacity = ((width - MARGIN * 2) / 8) as usize;
        for (index, edge) in edges.iter().enumerate() {
            let source = &by_id[edge.source.as_str()].label;
            let target = &by_id[edge.target.as_str()].label;
            let descriptor = if edge.label.is_empty() {
                String::new()
            } else {
                format!(" · {}", edge.label)
            };
            let title = format!("R{}   {source} → {target}{descriptor}", index + 1);
            for line in wrap(&title, capacity) {
                text(&mut content, MARGIN, y, "reference-title", &line);
                y += 17;
            }
            if !edge.fields.is_empty() {
                for line in wrap(&edge.fields, capacity - 3) {
                    text(&mut content, MARGIN + 12, y, "reference-text", &line);
                    y += 16;
                }
            }
            y += 7;
            cuts.push(y - 11);
        }
    }
    let height = y + MARGIN;
    if content.len() > MAX_SVG_BYTES || width > 4096 || height > 131_072 {
        return Err("관계도가 너무 큽니다. 선택한 테이블과 연결된 관계를 출력하세요.".into());
    }
    Ok(Scene {
        content,
        width,
        height,
        cuts,
    })
}

fn print_diagram(title: &str, scene: &Scene) -> (usize, String) {
    let Scene {
        content,
        width,
        height,
        cuts,
    } = scene;
    let mut rows = Vec::new();
    let mut top = 0;
    while top < *height {
        let ideal = (top + PAGE_HEIGHT).min(*height);
        let bottom = if ideal == *height {
            *height
        } else {
            cuts.iter()
                .copied()
                .rfind(|end| *end <= ideal && *end > top + 200)
                .unwrap_or(ideal)
        };
        rows.push((top, bottom));
        top = bottom;
    }
    let count = rows.len();
    let title = xml(title);
    let mut html = format!(concat!("<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\">",
        "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">",
        "<title>{}</title><style>@page{{size:A4 landscape;margin:10mm}}body{{margin:0;color:#20333b;font:11pt 'Segoe UI',sans-serif}}",
        ".sheet:not(:last-child){{break-after:page}}.sheet div{{border-bottom:1px solid #91a8a8;padding-bottom:5px;margin-bottom:8px}}",
        ".sheet svg{{display:block;max-width:100%;height:auto}}{}</style></head><body>",
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"0\" height=\"0\" style=\"position:absolute\" aria-hidden=\"true\"><defs>{}<g id=\"erd-print\">{}</g></defs></svg>"), title, STYLE, ARROW, content);
    for (index, (top, bottom)) in rows.into_iter().enumerate() {
        let page = index + 1;
        let h = bottom - top;
        let _ = write!(html, "<section class=\"sheet\"><div>{title} · {page}/{count}</div><svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{width}\" height=\"{h}\" viewBox=\"0 {top} {width} {h}\"><use href=\"#erd-print\"/></svg></section>");
    }
    html.push_str("</body></html>");
    (count, html)
}

pub fn save_diagram(
    destination: &str,
    format: DiagramExportFormat,
    content: &[u8],
) -> Result<usize> {
    write_new_file(
        destination,
        Some(format.extension()),
        ".stackport-erd-",
        content,
    )
}

pub fn save_diagram_png(destination: &str, encoded: &str) -> Result<usize> {
    if encoded.len() > MAX_PNG_BYTES.div_ceil(3) * 4 {
        return Err("PNG가 너무 큽니다. 배율을 낮추거나 관계도 범위를 줄이세요.".into());
    }
    let png = STANDARD
        .decode(encoded)
        .map_err(|_| "PNG 데이터를 읽을 수 없습니다.")?;
    if !(33..=MAX_PNG_BYTES).contains(&png.len())
        || !png.starts_with(b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR")
        || !png.ends_with(b"\0\0\0\0IEND\xaeB`\x82")
    {
        return Err("유효한 PNG 데이터가 없습니다.".into());
    }
    let width = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let height = u32::from_be_bytes(png[20..24].try_into().unwrap());
    if !(1..=16_384).contains(&width)
        || !(1..=16_384).contains(&height)
        || width * height > 32_000_000
    {
        return Err("PNG 배율을 낮추거나 관계도 범위를 줄이세요.".into());
    }
    save_diagram(destination, DiagramExportFormat::Png, &png)
}

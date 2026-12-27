//! The webview supplies chart primitives, never an SVG document or raw markup.
use serde::Deserialize;
use std::collections::BTreeMap;
use std::fmt::Write;

const MAX_DEPTH: usize = 16;
const MAX_NODES: usize = 40_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_GEOMETRY: usize = 128 * 1024; // Includes the land outlines in biWorld.ts.
const INVALID: &str = "차트에 지원하지 않는 SVG 요소 또는 속성이 있습니다.";
const TOO_LARGE: &str = "차트가 내보내기 크기 제한을 초과했습니다.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Node {
    pub tag: String,
    #[serde(default)]
    pub attrs: BTreeMap<String, String>,
    #[serde(default)]
    pub children: Vec<Node>,
    #[serde(default)]
    pub text: Option<String>,
}

fn number(value: &str, min: f64, max: f64) -> bool {
    value.len() <= 32 && value.parse::<f64>().is_ok_and(|n| (min..=max).contains(&n))
}

fn coordinate(value: &str) -> bool {
    number(value, -1_000_000., 1_000_000.)
}

fn paint(value: &str) -> bool {
    if let Some(hex) = value.strip_prefix('#') {
        return matches!(hex.len(), 3 | 6) && hex.bytes().all(|b| b.is_ascii_hexdigit());
    }
    if let Some(hsl) = value.strip_prefix("hsl(").and_then(|s| s.strip_suffix(')')) {
        let mut parts = hsl.split(',').map(str::trim_ascii);
        let percent = |s: &str| s.strip_suffix('%').is_some_and(|v| number(v, 0., 100.));
        return parts.next().is_some_and(coordinate)
            && parts.next().is_some_and(percent)
            && parts.next().is_some_and(percent)
            && parts.next().is_none();
    }
    matches!(value, "none" | "transparent")
}

// Only the numeric grammar emitted by BiChart and its chart families. In
// particular, scientific notation may contain an 'e' inside a coordinate.
fn coordinates(value: &str, command: char) -> bool {
    let mut count = 0;
    for part in value.trim().split([',', ' ']) {
        let valid = match (command, count) {
            ('A', 0 | 1) => number(part, 0., 1_000_000.),
            ('A', 3 | 4) => matches!(part, "0" | "1"),
            _ => coordinate(part),
        };
        if !valid {
            return false;
        }
        count += 1;
    }
    match command {
        'M' | 'L' | 'l' => count >= 2 && count % 2 == 0,
        'A' => count == 7,
        'H' | 'h' | 'V' => count == 1,
        _ => false,
    }
}

fn path(mut data: &str) -> bool {
    if !data.starts_with('M') {
        return false;
    }
    while let Some(command) = data.chars().next() {
        data = &data[command.len_utf8()..];
        let end = data
            .find(['M', 'L', 'l', 'A', 'H', 'h', 'V', 'Z'])
            .unwrap_or(data.len());
        let (args, rest) = data.split_at(end);
        if command == 'Z' {
            if !args.trim().is_empty() || !(rest.is_empty() || rest.starts_with('M')) {
                return false;
            }
        } else if !coordinates(args, command) {
            return false;
        }
        data = rest;
    }
    true
}

fn transform(value: &str) -> bool {
    let Some((offset, suffix)) = value
        .strip_prefix("translate(")
        .and_then(|v| v.split_once(')'))
    else {
        return false;
    };
    let Some((x, y)) = offset.split_once([',', ' ']) else {
        return false;
    };
    coordinate(x) && coordinate(y) && matches!(suffix, "" | " rotate(-90)" | " scale(1.2)")
}

fn attribute(tag: &str, name: &str, value: &str) -> bool {
    if tag == "title" || !value.is_ascii() || value.bytes().any(|b| b.is_ascii_control()) {
        return false;
    }
    match name {
        "d" => tag == "path" && value.len() <= MAX_GEOMETRY && path(value),
        "points" => {
            matches!(tag, "polygon" | "polyline")
                && value.len() <= MAX_GEOMETRY
                && coordinates(value, 'L')
        }
        _ if value.len() > 128 => false,
        "x" | "y" => matches!(tag, "text" | "rect") && coordinate(value),
        "x1" | "x2" | "y1" | "y2" => tag == "line" && coordinate(value),
        "cx" | "cy" => tag == "circle" && coordinate(value),
        "r" => tag == "circle" && number(value, 0., 1_000_000.),
        "width" | "height" | "rx" => tag == "rect" && number(value, 0., 1_000_000.),
        "transform" => matches!(tag, "g" | "text") && transform(value),
        "fill" | "stroke" => paint(value),
        "fill-rule" => matches!(value, "evenodd" | "nonzero"),
        "opacity" | "fill-opacity" | "stroke-opacity" => number(value, 0., 1.),
        "stroke-width" => number(value, 0., 512.),
        "stroke-dasharray" => value == "3 2",
        "stroke-linejoin" => matches!(value, "round" | "bevel" | "miter"),
        "text-anchor" => matches!(value, "start" | "middle" | "end"),
        "font-size" => number(value, 1., 512.),
        "font-weight" => number(value, 1., 1000.),
        "paint-order" => value == "stroke",
        _ => false,
    }
}

pub(super) fn escaped(xml: &mut String, value: &str) -> Result<(), String> {
    if xml.len() + value.len() > MAX_BYTES {
        return Err(TOO_LARGE.into());
    }
    for c in value.chars() {
        match c {
            '&' => xml.push_str("&amp;"),
            '<' => xml.push_str("&lt;"),
            '>' => xml.push_str("&gt;"),
            '"' => xml.push_str("&quot;"),
            '\'' => xml.push_str("&apos;"),
            c if c.is_control() || matches!(c, '\u{fffe}' | '\u{ffff}') => xml.push(' '),
            _ => xml.push(c),
        }
        if xml.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
    }
    Ok(())
}

fn append(
    xml: &mut String,
    nodes: &[Node],
    parent: &str,
    depth: usize,
    remaining: &mut usize,
) -> Result<(), String> {
    if depth > MAX_DEPTH || nodes.len() > *remaining {
        return Err(TOO_LARGE.into());
    }
    *remaining -= nodes.len();
    for node in nodes {
        let tag = node.tag.as_str();
        if tag == "#text" {
            if !matches!(parent, "text" | "title")
                || !node.attrs.is_empty()
                || !node.children.is_empty()
            {
                return Err(INVALID.into());
            }
            escaped(xml, node.text.as_deref().ok_or(INVALID)?)?;
            continue;
        }
        let allowed = match tag {
            "title" => !matches!(parent, "svg" | "title"),
            "g" | "rect" | "text" | "circle" | "line" | "path" | "polyline" | "polygon" => {
                matches!(parent, "svg" | "g")
            }
            _ => false,
        };
        if !allowed || node.text.is_some() {
            return Err(INVALID.into());
        }
        write!(xml, "<{tag}").unwrap();
        for (name, value) in &node.attrs {
            if !attribute(tag, name, value) {
                return Err(INVALID.into());
            }
            write!(xml, " {name}=\"").unwrap();
            escaped(xml, value)?;
            xml.push('"');
        }
        if node.children.is_empty() {
            xml.push_str("/>");
        } else {
            xml.push('>');
            append(xml, &node.children, tag, depth + 1, remaining)?;
            write!(xml, "</{tag}>").unwrap();
        }
        if xml.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
    }
    Ok(())
}

pub(super) fn render(nodes: &[Node]) -> Result<String, String> {
    if nodes.is_empty() {
        return Err(INVALID.into());
    }
    let mut xml = String::new();
    let mut remaining = MAX_NODES;
    append(&mut xml, nodes, "svg", 1, &mut remaining)?;
    Ok(xml)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, Value};

    fn fragment(value: Value) -> Result<String, String> {
        render(&from_value::<Vec<Node>>(value).unwrap())
    }

    #[test]
    fn renders_chart_shapes_and_escapes_text() {
        let xml = fragment(json!([
            {"tag":"rect","attrs":{"fill":"#fff","width":"560","height":"280"}},
            {"tag":"g","attrs":{"transform":"translate(64 30) scale(1.2)"},"children":[
                {"tag":"title","children":[{"tag":"#text","text":"한국 & <script>\"'\u{0}\u{ffff}"}]},
                {"tag":"path","attrs":{"d":"M10,10 20,0 25,31ZM0,0 0,1 1,1Z","fill-rule":"evenodd"}},
                {"tag":"circle","attrs":{"r":"3.5","cx":"1e-7","cy":"10","fill":"hsl(-20, 58%, 72%)"}},
                {"tag":"line","attrs":{"x1":"1","x2":"8","stroke-dasharray":"3 2"}},
                {"tag":"polygon","attrs":{"points":"0,5 10,8 -1,9","fill":"transparent"}},
                {"tag":"polyline","attrs":{"points":"0,5 10,8","stroke-linejoin":"round"}},
                {"tag":"text","attrs":{"transform":"translate(14 125) rotate(-90)","font-weight":"650"},
                 "children":[{"tag":"#text","text":"축"},{"tag":"title","children":[{"tag":"#text","text":"세로축"}]}]}
            ]}
        ])).unwrap();
        assert!(xml.contains("<title>한국 &amp; &lt;script&gt;&quot;&apos;  </title>"));
        assert!(xml.ends_with(">축<title>세로축</title></text></g>"));
        assert!(path(
            "M10 10 A110 110 0 1 1 10 20 L0 0 A60 60 0 1 0 30 10 Z"
        ));
        assert!(path("M91 23V227H535 M20 15h532 M192 21 l5 5 -5 5 -5 -5 Z"));
        assert!(transform("translate(25.5,-5)"));
    }

    #[test]
    fn rejects_untrusted_markup_attributes_and_malformed_values() {
        assert!(from_value::<Node>(json!({"tag":"g","html":"<script/>"})).is_err());
        for tag in [
            "script",
            "svg",
            "foreignObject",
            "use",
            "image",
            "a",
            "animate",
            "title",
            "g/>",
        ] {
            assert!(fragment(json!([{"tag":tag}])).is_err());
        }
        for name in [
            "onclick",
            "href",
            "xlink:href",
            "xmlns",
            "style",
            "filter",
            "font-family",
            "tabindex",
            "role",
            "aria-label",
            "pointer-events",
        ] {
            assert!(!attribute("g", name, "1"));
        }
        for value in [
            "url(#x)",
            "url(https://example.org)",
            "var(--a)",
            "hsl(1,2%,3%) url(x)",
            "#fff\" onclick=\"x",
        ] {
            assert!(fragment(json!([{"tag":"rect","attrs":{"fill":value}}])).is_err());
        }
        assert!(!attribute("g", "transform", "translate(1 2) scale(1e50)"));
        assert!(!attribute("line", "x1", "NaN"));
        assert!(!attribute("g", "opacity", "1.1"));
        assert!(!attribute("path", "d", "M0 0 A1 1 0 3 0 1 1"));
        assert!(!attribute("path", "d", "M0 0Z<script>"));
        assert!(!attribute("polygon", "points", "1,2 3,inf"));
        assert!(fragment(json!([{"tag":"text","text":"raw"}])).is_err());
        assert!(fragment(json!([{"tag":"text","children":[{"tag":"#text"}]}])).is_err());
        assert!(fragment(json!([{"tag":"#text","text":"outside"}])).is_err());
    }

    #[test]
    fn bounds_geometry_depth_total_nodes_and_escaped_bytes() {
        let world = format!("M{}Z", "120.4,170 120.1,170.5 ".repeat(3000));
        assert!(attribute("path", "d", &world));
        assert!(!attribute("path", "d", &world.repeat(3)));
        let mut nested = json!({"tag":"g"});
        for _ in 0..MAX_DEPTH {
            nested = json!({"tag":"g","children":[nested]});
        }
        assert_eq!(fragment(json!([nested])).unwrap_err(), TOO_LARGE);
        let mut group: Node = from_value(json!({"tag":"g"})).unwrap();
        group.children = (0..MAX_NODES)
            .map(|_| from_value(json!({"tag":"line"})).unwrap())
            .collect();
        assert_eq!(render(&[group]).unwrap_err(), TOO_LARGE);
        assert_eq!(fragment(json!([{"tag":"text","children":[{"tag":"#text","text":"&".repeat(MAX_BYTES / 5)}]}])).unwrap_err(), TOO_LARGE);
    }
}

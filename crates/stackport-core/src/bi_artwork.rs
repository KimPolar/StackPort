//! Compose a frozen chart or dashboard without running its source query.
mod scene;

use crate::{result_export::visible_columns, Result};
use serde::Deserialize;
use std::fmt::Write;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardArtwork {
    name: String,
    caption: String,
    dark: bool,
    charts: Vec<Chart>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Chart {
    title: String,
    subtitle: String,
    total: String,
    columns: Vec<String>,
    nodes: Vec<scene::Node>,
}

fn escape(value: &str) -> Result<String> {
    let mut xml = String::new();
    scene::escaped(&mut xml, value)?;
    Ok(xml)
}

// Allow roughly one em per CJK glyph. Keep full strings in the SVG metadata.
fn fit(value: &str, size: usize) -> Result<String> {
    let mut remaining = 520 * 100 / size;
    for (i, c) in value.char_indices() {
        let width = match c {
            ' ' | '.' | ',' | ':' | 'i' | 'l' => 35,
            'a'..='z' | '0'..='9' if c != 'w' && c != 'm' => 62,
            'A'..='Z' if c != 'W' && c != 'M' => 78,
            _ => 105,
        };
        if remaining < width + 105 {
            return Ok(escape(&value[..i])? + "…");
        }
        remaining -= width;
    }
    escape(value)
}

impl DashboardArtwork {
    fn validate(&self) -> Result<()> {
        if !(1..=6).contains(&self.charts.len())
            || self.name.trim().is_empty()
            || self.name.chars().count() > 100
            || self.caption.len() > 2048
        {
            return Err("대시보드 이름과 차트 수를 확인하세요.".into());
        }
        for chart in &self.charts {
            if chart.columns.len() > 3
                || chart.title.trim().is_empty()
                || [&chart.title, &chart.subtitle, &chart.total]
                    .iter()
                    .any(|s| s.len() > 32 * 1024)
            {
                return Err("차트 제목과 열 구성을 확인하세요.".into());
            }
            visible_columns(chart.columns.iter().map(String::as_str))?;
        }
        Ok(())
    }

    fn svg(&self, chart: &Chart, standalone: bool) -> Result<String> {
        let (bg, ink, muted) = if self.dark {
            ("#202b29", "#edf5f0", "#b4c9be")
        } else {
            ("#ffffff", "#213733", "#526a5f")
        };
        let height = if standalone { 400 } else { 376 };
        let title = escape(&chart.title)?;
        let desc = escape(&format!(
            "{} · {} · {}",
            chart.subtitle, chart.total, self.caption
        ))?;
        let mut svg = format!(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="1120" height="{}" viewBox="0 0 560 {height}" font-family="Segoe UI, Malgun Gothic, sans-serif" font-size="13" fill="{ink}">
<title>{title}</title><desc>{desc}</desc>
<rect width="560" height="{height}" fill="{bg}"/>
<text x="18" y="26" font-size="17" font-weight="700">{}</text>
<text x="18" y="48" fill="{muted}">{}</text>
<g transform="translate(0 62)">{}</g>
<text x="18" y="364" font-weight="600">{}</text>"#,
            height * 2,
            fit(&chart.title, 17)?,
            fit(&chart.subtitle, 13)?,
            scene::render(&chart.nodes)?,
            fit(&chart.total, 13)?,
        );
        if standalone {
            write!(
                svg,
                r#"<text x="18" y="386" font-size="12" fill="{muted}">{}</text>"#,
                fit(&self.caption, 12)?
            )
            .unwrap();
        }
        svg.push_str("</svg>");
        Ok(svg)
    }

    pub fn chart_svg(&self) -> Result<String> {
        self.validate()?;
        if self.charts.len() != 1 {
            return Err("SVG 파일은 차트 하나씩 저장하세요.".into());
        }
        self.svg(&self.charts[0], true)
    }

    pub fn print_html(&self) -> Result<String> {
        self.validate()?;
        let name = escape(&self.name)?;
        let caption = escape(&self.caption)?;
        let pages = self.charts.len().div_ceil(4);
        let mut html = format!(
            r#"<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>{name}</title><style>{PRINT_STYLE}</style></head><body>"#
        );
        for (index, charts) in self.charts.chunks(4).enumerate() {
            write!(html, r#"<section><header><h1>{name}</h1><span>StackPort &nbsp; · &nbsp; {} / {pages}</span></header><p>{caption}</p><main>"#, index + 1).unwrap();
            for chart in charts {
                html.push_str(&self.svg(chart, false)?);
                if html.len() > 16 * 1024 * 1024 {
                    return Err("인쇄할 대시보드가 너무 큽니다. 차트를 개별로 저장하세요.".into());
                }
            }
            html.push_str("</main></section>");
        }
        html.push_str("</body></html>");
        Ok(html)
    }
}

const PRINT_STYLE: &str = "
@page { size: A4 landscape; margin: 9mm }
body { margin: 0; color: #213733; font: 10pt 'Segoe UI', 'Malgun Gothic', sans-serif; -webkit-print-color-adjust: exact }
section { break-inside: avoid }
section + section { break-before: page }
header { display: flex; align-items: baseline; justify-content: space-between; gap: 8mm }
h1, p { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; margin: 0 }
h1 { font-size: 16pt }
span { flex: none; font-weight: 600; color: #157b69 }
p { margin: 1mm 0 3mm; color: #526a5f }
main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3mm }
svg { box-sizing: border-box; width: 100%; height: 83mm; border: 1px solid #d6e1dd }
svg:only-child { grid-column: span 2; height: 169mm }
";

//! Compose a frozen chart or dashboard without running its source query.
mod scene;

use crate::{result_export::visible_columns, DashboardPage, Result};
use serde::Deserialize;
use std::fmt::Write;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardArtwork {
    name: String,
    caption: String,
    dark: bool,
    charts: Vec<Chart>,
    #[serde(default)]
    pages: Vec<DashboardPage>,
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
        DashboardPage::validate(&self.pages, self.charts.len())?;
        if self.name.trim().is_empty()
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

    // A wide row leaves room for a full-height 2:1 plot and a separate
    // caption. Use it for two plots, or for the last of three on a sheet.
    fn print_row(&self, chart: &Chart) -> Result<String> {
        let ink = if self.dark { "#edf5f0" } else { "#213733" };
        let title = escape(&chart.title)?;
        let subtitle = escape(&chart.subtitle)?;
        let total = escape(&chart.total)?;
        let plot = scene::render(&chart.nodes)?;
        Ok(format!(
            r#"<article><div><h3>{title}</h3><small>{subtitle}</small><strong>{total}</strong></div>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 560 280" font-family="Segoe UI, Malgun Gothic, sans-serif" font-size="13" fill="{ink}"><title>{title}</title>{plot}</svg></article>"#
        ))
    }

    pub fn chart_svg(&self) -> Result<String> {
        self.validate()?;
        if self.charts.len() != 1 || !self.pages.is_empty() {
            return Err("SVG 파일은 차트 하나씩 저장하세요.".into());
        }
        self.svg(&self.charts[0], true)
    }

    pub fn print_html(&self) -> Result<String> {
        self.validate()?;
        let name = escape(&self.name)?;
        let caption = escape(&self.caption)?;
        // Partition by dashboard tab first. A new tab always begins on a
        // fresh sheet, even when there was room on the preceding one.
        let mut sheets = Vec::new();
        if self.pages.is_empty() {
            sheets.extend(self.charts.chunks(4).map(|group| (None, group)));
        } else {
            let mut remaining = self.charts.as_slice();
            for page in &self.pages {
                let (charts, rest) = remaining.split_at(page.count);
                sheets.extend(charts.chunks(4).map(|group| (Some(&page.name), group)));
                remaining = rest;
            }
        }
        let pages = sheets.len();
        let mut html = format!(
            r#"<!doctype html><html lang="ko"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>{name}</title><style>{PRINT_STYLE}</style></head><body>"#
        );
        for (index, (tab, charts)) in sheets.into_iter().enumerate() {
            write!(html, "<section><header><h1>{name}</h1>").unwrap();
            if let Some(tab) = tab {
                write!(html, "<h2>{}</h2>", escape(tab)?).unwrap();
            }
            write!(html, "<span>StackPort &nbsp; · &nbsp; {} / {pages}</span></header><p>{caption}</p><main>", index + 1).unwrap();
            for (position, chart) in charts.iter().enumerate() {
                if charts.len() == 2 || (charts.len() == 3 && position == 2) {
                    html.push_str(&self.print_row(chart)?);
                } else {
                    html.push_str(&self.svg(chart, false)?);
                }
                if html.len() + "</main></section></body></html>".len() > 16 * 1024 * 1024 {
                    return Err(
                        "인쇄할 대시보드가 너무 큽니다. 페이지나 차트를 나눠 저장하세요.".into(),
                    );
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
header { display: flex; align-items: baseline; gap: 4mm }
h1, p { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; margin: 0 }
h1 { min-width: 0; font-size: 16pt }
h2 { flex: none; margin: 0; border-left: 0.5mm solid #91a8a8; padding-left: 4mm; font-size: 12pt; white-space: pre; color: #33544b }
span { margin-left: auto; flex: none; font-weight: 600; color: #157b69 }
p { margin: 1mm 0 3mm; color: #526a5f }
main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 3mm }
svg { box-sizing: border-box; width: 100%; height: 83mm; border: 1px solid #d6e1dd }
svg:only-child { grid-column: span 2; height: 169mm }
article { grid-column: span 2; display: grid; grid-template-columns: minmax(0, 1fr) 165mm; height: 83mm; box-sizing: border-box; border: 1px solid #d6e1dd; overflow: hidden }
article svg { border: 0; height: 100% }
article div { display: flex; flex-direction: column; justify-content: center; min-width: 0; padding: 7mm; background: #f3f7f5; overflow-wrap: anywhere; line-height: 1.4 }
article h3, article small, article strong { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden }
article h3 { font-size: 15pt; margin: 0 }
article small { margin-top: 2mm; color: #526a5f; font-size: 10pt; -webkit-line-clamp: 3 }
article strong { padding-top: 3mm; margin-top: 5mm; border-top: 1px solid #d6e1dd; color: #126a5a; font-size: 13pt }
";

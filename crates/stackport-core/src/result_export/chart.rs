use super::{
    ColumnMask, ExportFile, ExportFormat, ExportReport, TypedExportColumn, TypedExportValue,
};
use crate::{Result, Store};
use serde::Deserialize;

mod workbook;

fn decimal(raw: &str) -> bool {
    let unsigned = raw.strip_prefix('-').unwrap_or(raw);
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    raw.len() <= 4096
        && match unsigned.split_once('.') {
            Some((whole, fraction)) => digits(whole) && digits(fraction),
            None => digits(unsigned),
        }
}

fn aggregate_name(rollup: &str) -> Result<&'static str> {
    Ok(match rollup {
        "count" => "행 수",
        "sum" => "합계",
        "mean" => "평균",
        "min" => "최솟값",
        "max" => "최댓값",
        "distinct" => "고유값 수",
        _ => return Err("집계 방식을 확인하세요.".into()),
    })
}

pub(crate) fn visible_columns<'a>(names: impl IntoIterator<Item = &'a str>) -> Result<()> {
    let mask = ColumnMask::current();
    for name in names {
        if mask.matches(name) || name.len() > 4096 || name.contains('\0') {
            return Err("이 열은 차트로 내보낼 수 없습니다.".into());
        }
    }
    Ok(())
}

impl Store {
    /// Export just the visible aggregates. Never replay the underlying query or
    /// accept a client-supplied path for any other type of document.
    pub fn save_chart_csv(
        &self,
        destination: &str,
        dimension: Option<&str>,
        measure: Option<&str>,
        rollup: &str,
        rows: &[(String, String, u32, bool)],
    ) -> Result<ExportReport> {
        Format::Csv.chart(destination, dimension, measure, rollup, rows)
    }

    pub fn save_chart_xlsx(
        &self,
        destination: &str,
        dimension: Option<&str>,
        measure: Option<&str>,
        rollup: &str,
        rows: &[(String, String, u32, bool)],
    ) -> Result<ExportReport> {
        Format::Xlsx.chart(destination, dimension, measure, rollup, rows)
    }

    pub fn save_analysis_csv(
        &self,
        destination: &str,
        input: serde_json::Value,
    ) -> Result<ExportReport> {
        Format::Csv.analysis(destination, input)
    }

    pub fn save_analysis_xlsx(
        &self,
        destination: &str,
        input: serde_json::Value,
    ) -> Result<ExportReport> {
        Format::Xlsx.analysis(destination, input)
    }
}

enum Format {
    Csv,
    Xlsx,
}

enum ChartFile {
    Csv(ExportFile, Vec<TypedExportColumn>),
    Xlsx(Box<workbook::Workbook>),
}

impl Format {
    fn open(self, destination: &str, names: Vec<String>, rows: usize) -> Result<ChartFile> {
        if matches!(self, Self::Xlsx) {
            let sheet = workbook::Workbook::create(destination, &names, rows)?;
            return Ok(ChartFile::Xlsx(Box::new(sheet)));
        }
        let columns = names
            .into_iter()
            .map(|name| TypedExportColumn {
                name,
                data_type: "text".into(),
                numeric: false,
                encoding: None,
            })
            .collect::<Vec<_>>();
        let file = ExportFile::create_typed(
            destination,
            ExportFormat::Csv {
                include_header: true,
                spreadsheet_safe: true,
            },
            "stackport.chart",
            &columns,
        )?;
        Ok(ChartFile::Csv(file, columns))
    }

    fn chart(
        self,
        destination: &str,
        dimension: Option<&str>,
        measure: Option<&str>,
        rollup: &str,
        rows: &[(String, String, u32, bool)],
    ) -> Result<ExportReport> {
        let label = aggregate_name(rollup)?;
        visible_columns(dimension.into_iter().chain(measure))?;
        if (rollup == "count") != measure.is_none()
            || rows.is_empty()
            || rows.len() > 12
            || rows.iter().any(|(group, value, count, _)| {
                !text_ok(group) || !decimal(value) || *count > 10_000
            })
        {
            return Err("차트 집계 결과를 확인하세요.".into());
        }
        let mut output = self.open(
            destination,
            vec![
                dimension.unwrap_or("그룹").to_string(),
                measure.map_or_else(|| label.to_string(), |name| format!("{label} · {name}")),
                "집계에 사용한 행".to_string(),
                "반올림".to_string(),
            ],
            rows.len(),
        )?;
        for (index, (group, value, count, rounded)) in rows.iter().enumerate() {
            let count = count.to_string();
            output.write_row(
                index,
                [
                    TypedExportValue::Text(group),
                    TypedExportValue::Number(value),
                    TypedExportValue::Number(&count),
                    TypedExportValue::Text(if *rounded { "예" } else { "아니요" }),
                ],
            )?;
        }
        output.publish(rows.len() as u64)
    }

    fn analysis(self, destination: &str, input: serde_json::Value) -> Result<ExportReport> {
        let chart: Analysis = serde_json::from_value(input).map_err(|_| INVALID.to_string())?;
        let mut output = self.open(destination, chart.headers()?, chart.rows.len())?;
        for (i, point) in chart.rows.iter().enumerate() {
            let count = point.count.to_string();
            let outliers = point
                .stats
                .as_ref()
                .map(|s| s.outliers.to_string())
                .unwrap_or_default();
            let values = point.values(chart.kind, &count, &outliers)?;
            output.write_row(i, values)?;
        }
        output.publish(chart.rows.len() as u64)
    }
}

impl ChartFile {
    fn write_row<'a>(
        &mut self,
        index: usize,
        values: impl IntoIterator<Item = TypedExportValue<'a>>,
    ) -> Result<()> {
        match self {
            Self::Csv(file, columns) => file.write_typed_row(values, columns, index as u64),
            Self::Xlsx(sheet) => sheet.write_row(index + 2, values),
        }
    }

    fn publish(self, rows: u64) -> Result<ExportReport> {
        match self {
            Self::Csv(file, _) => file.finish()?.publish(rows),
            Self::Xlsx(sheet) => sheet.publish(),
        }
    }
}

const INVALID: &str = "차트 분석 결과를 확인하세요.";

#[derive(Clone, Copy, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Kind {
    Box,
    Range,
    Histogram,
    Scatter,
    Bubble,
    Map,
    Heatmap,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Analysis {
    kind: Kind,
    dimension: Option<String>,
    axis: Option<String>,
    measure: Option<String>,
    rollup: String,
    rows: Vec<AnalysisPoint>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AnalysisPoint {
    label: String,
    value: String,
    count: u32,
    approximate: bool,
    x: Option<String>,
    y: Option<String>,
    #[serde(rename = "box")]
    stats: Option<BoxStats>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BoxStats {
    min: String,
    q1: String,
    median: String,
    q3: String,
    max: String,
    low: String,
    high: String,
    outliers: u32,
}

impl Analysis {
    fn headers(&self) -> Result<Vec<String>> {
        let limit = match self.kind {
            Kind::Scatter | Kind::Bubble | Kind::Map => 500,
            Kind::Heatmap => 144,
            Kind::Box | Kind::Range | Kind::Histogram => 12,
        };
        let names = [
            self.dimension.as_deref(),
            self.axis.as_deref(),
            self.measure.as_deref(),
        ];
        visible_columns(names.into_iter().flatten())?;
        let label = aggregate_name(&self.rollup)?;
        if self.rows.is_empty()
            || self.rows.len() > limit
            || self.rows.iter().map(|p| u64::from(p.count)).sum::<u64>() > 10_000
            || self.rows.iter().any(|p| {
                !text_ok(&p.label)
                    || !decimal(&p.value)
                    || (self.kind != Kind::Histogram && p.count == 0)
                    // Numeric measures can already be rounded by a calculated field.
                    || (p.approximate && matches!(self.rollup.as_str(), "count" | "distinct"))
                    || (self.rollup == "count" && p.value != p.count.to_string())
            })
        {
            return Err(INVALID.into());
        }
        let metric = self
            .measure
            .as_ref()
            .map_or_else(|| label.to_string(), |name| format!("{label} · {name}"));
        match (self.kind, names, self.rollup.as_str()) {
            (Kind::Histogram, [None, None, Some(column)], "count") => {
                Ok(vec![format!("구간 · {column}"), label.into()])
            }
            (Kind::Box | Kind::Range, [group, None, Some(_)], "mean") => Ok(vec![
                group.unwrap_or("그룹").into(),
                metric,
                "최솟값".into(),
                "제1사분위수".into(),
                "중앙값".into(),
                "제3사분위수".into(),
                "최댓값".into(),
                "아래 수염".into(),
                "위 수염".into(),
                "이상치 수".into(),
                "집계에 사용한 행".into(),
                "반올림".into(),
            ]),
            (
                Kind::Scatter | Kind::Bubble | Kind::Map | Kind::Heatmap,
                [Some(x), Some(y), None],
                "count",
            )
            | (Kind::Bubble | Kind::Map | Kind::Heatmap, [Some(x), Some(y), Some(_)], "sum")
            | (Kind::Heatmap, [Some(x), Some(y), Some(_)], "mean" | "min" | "max" | "distinct") => {
                Ok(vec![
                    x.into(),
                    y.into(),
                    metric,
                    "집계에 사용한 행".into(),
                    "반올림".into(),
                ])
            }
            _ => Err(INVALID.into()),
        }
    }
}

fn text_ok(text: &str) -> bool {
    text.len() <= 32768 && !text.contains('\0')
}

impl AnalysisPoint {
    // Separate category fields are always written as protected text.
    // Only strict, complete decimal strings can enter numeric cells.
    fn values<'a>(
        &'a self,
        kind: Kind,
        count: &'a str,
        outliers: &'a str,
    ) -> Result<Vec<TypedExportValue<'a>>> {
        use TypedExportValue::{Number, Text};
        let rounded = Text(if self.approximate { "예" } else { "아니요" });
        match (kind, self.x.as_deref(), self.y.as_deref(), &self.stats) {
            (Kind::Histogram, None, None, None) => Ok(vec![Text(&self.label), Number(count)]),
            (Kind::Box | Kind::Range, None, None, Some(stats)) => {
                let values = [
                    &stats.min,
                    &stats.q1,
                    &stats.median,
                    &stats.q3,
                    &stats.max,
                    &stats.low,
                    &stats.high,
                ];
                if stats.outliers > self.count || !values.iter().all(|value| decimal(value)) {
                    return Err(INVALID.into());
                }
                let mut row = vec![Text(&self.label), Number(&self.value)];
                row.extend(values.map(|value| Number(value)));
                row.extend([Number(outliers), Number(count), rounded]);
                Ok(row)
            }
            (Kind::Heatmap, Some(x), Some(y), None) if text_ok(x) && text_ok(y) => Ok(vec![
                Text(x),
                Text(y),
                Number(&self.value),
                Number(count),
                rounded,
            ]),
            (Kind::Scatter | Kind::Bubble | Kind::Map, Some(x), Some(y), None)
                if decimal(x) && decimal(y) =>
            {
                Ok(vec![
                    Number(x),
                    Number(y),
                    Number(&self.value),
                    Number(count),
                    rounded,
                ])
            }
            _ => Err(INVALID.into()),
        }
    }
}

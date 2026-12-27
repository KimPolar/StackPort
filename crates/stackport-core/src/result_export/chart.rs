use super::{
    ColumnMask, ExportFile, ExportFormat, ExportReport, TypedExportColumn, TypedExportValue,
};
use crate::{Result, Store};

fn decimal(raw: &str) -> bool {
    let unsigned = raw.strip_prefix('-').unwrap_or(raw);
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit());
    raw.len() <= 4096
        && match unsigned.split_once('.') {
            Some((whole, fraction)) => digits(whole) && digits(fraction),
            None => digits(unsigned),
        }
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
        let label = match rollup {
            "count" => "행 수",
            "sum" => "합계",
            "mean" => "평균",
            "min" => "최솟값",
            "max" => "최댓값",
            "distinct" => "고유값 수",
            _ => return Err("집계 방식을 확인하세요.".into()),
        };
        let mask = ColumnMask::current();
        for name in dimension.into_iter().chain(measure) {
            if mask.matches(name) || name.len() > 4096 || name.contains('\0') {
                return Err("이 열은 차트로 내보낼 수 없습니다.".into());
            }
        }
        if (rollup == "count") != measure.is_none()
            || rows.is_empty()
            || rows.len() > 12
            || rows.iter().any(|(group, value, count, _)| {
                group.len() > 32768 || group.contains('\0') || !decimal(value) || *count > 10_000
            })
        {
            return Err("차트 집계 결과를 확인하세요.".into());
        }
        let columns = [
            dimension.unwrap_or("그룹").to_string(),
            measure.map_or_else(|| label.to_string(), |name| format!("{label} · {name}")),
            "집계에 사용한 행".to_string(),
            "반올림".to_string(),
        ]
        .map(|name| TypedExportColumn {
            name,
            data_type: "text".into(),
            numeric: false,
            encoding: None,
        });
        let mut output = ExportFile::create_typed(
            destination,
            ExportFormat::Csv {
                include_header: true,
                spreadsheet_safe: true,
            },
            "stackport.chart",
            &columns,
        )?;
        for (index, (group, value, count, rounded)) in rows.iter().enumerate() {
            let count = count.to_string();
            output.write_typed_row(
                [
                    TypedExportValue::Text(group),
                    TypedExportValue::Number(value),
                    TypedExportValue::Number(&count),
                    TypedExportValue::Text(if *rounded { "예" } else { "아니요" }),
                ],
                &columns,
                index as u64,
            )?;
        }
        output.finish()?.publish(rows.len() as u64)
    }
}

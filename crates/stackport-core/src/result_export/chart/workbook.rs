//! A single worksheet of chart aggregates. Only the fixed package below is
//! emitted. All user strings go into inline text cells, never XML attributes,
//! formulas, hyperlinks, package paths or relationships.

use super::{ColumnMask, ExportReport, TypedExportValue, INVALID};
use crate::{column_mask::MASKED, local_file::NewFile, result_export::formula_prefix, Result};
use std::{fmt::Write as _, fs::File, io::Write as _};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

const PARTS: [(&str, &str); 5] = [
    (
        "[Content_Types].xml",
        r#"<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
    ),
    (
        "_rels/.rels",
        r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
    ),
    (
        "xl/workbook.xml",
        r#"<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <bookViews><workbookView activeTab="0"/></bookViews>
  <sheets><sheet name="차트 데이터" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
    ),
    (
        "xl/_rels/workbook.xml.rels",
        r#"<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>"#,
    ),
    (
        "xl/styles.xml",
        r#"<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font><sz val="11"/><name val="맑은 고딕"/></font>
    <font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="맑은 고딕"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF145C54"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="2">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center"/></xf>
  </cellXfs>
  <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>
</styleSheet>"#,
    ),
];

const WRITE_ERROR: &str = "XLSX 파일에 기록할 수 없습니다.";

pub(super) struct Workbook {
    zip: ZipWriter<File>,
    staged: NewFile,
    range: String,
    masked: Vec<bool>,
    report: ExportReport,
}

impl Workbook {
    pub(super) fn create(destination: &str, headers: &[String], rows: usize) -> Result<Self> {
        // All chart layouts currently have 2 to 12 columns.
        if !(1..=26).contains(&headers.len()) {
            return Err(INVALID.into());
        }
        let last = char::from(b'A' + headers.len() as u8 - 1);
        let range = format!("A1:{last}{}", rows + 1);
        let staged = NewFile::stage(destination, Some("xlsx"), ".stackport-xlsx-")?;
        let mut zip = ZipWriter::new(staged.writer()?);
        let options = SimpleFileOptions::default()
            .compression_method(CompressionMethod::Deflated)
            .unix_permissions(0o600);
        for (name, contents) in PARTS {
            zip.start_file(name, options).map_err(|_| WRITE_ERROR)?;
            zip.write_all(contents.as_bytes())
                .map_err(|_| WRITE_ERROR)?;
        }
        zip.start_file("xl/worksheets/sheet1.xml", options)
            .map_err(|_| WRITE_ERROR)?;
        let mut start = format!(
            r#"<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="{range}"/>
  <sheetViews><sheetView workbookViewId="0">
    <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>
    <selection pane="bottomLeft" activeCell="A2" sqref="A2"/>
  </sheetView></sheetViews>
  <cols>"#
        );
        for (index, name) in headers.iter().enumerate() {
            let col = index + 1;
            let width = name
                .chars()
                .map(|c| if c.is_ascii() { 1 } else { 2 })
                .sum::<usize>();
            let width = (width + 6).clamp(if index == 0 { 26 } else { 18 }, 52);
            write!(
                start,
                r#"<col min="{col}" max="{col}" width="{width}" customWidth="1"/>"#
            )
            .unwrap();
        }
        start.push_str("</cols><sheetData>");
        zip.write_all(start.as_bytes()).map_err(|_| WRITE_ERROR)?;
        let mask = ColumnMask::current();
        let mut book = Self {
            zip,
            staged,
            range,
            masked: headers.iter().map(|name| mask.matches(name)).collect(),
            report: ExportReport {
                format: "XLSX",
                path: destination.trim().into(),
                rows: rows as u64,
                size_bytes: 0,
                protected_fields: 0,
                masked_fields: 0,
                audit_warning: None,
            },
        };
        book.write_row(1, headers.iter().map(|s| TypedExportValue::Text(s)))?;
        Ok(book)
    }

    pub(super) fn write_row<'a>(
        &mut self,
        row: usize,
        values: impl IntoIterator<Item = TypedExportValue<'a>>,
    ) -> Result<()> {
        use TypedExportValue::{Number, Text};
        let header = row == 1;
        let mut xml = if header {
            r#"<row r="1" ht="24" customHeight="1">"#.to_owned()
        } else {
            format!(r#"<row r="{row}">"#)
        };
        let mut cells = values.into_iter();
        for (index, masked) in self.masked.iter().enumerate() {
            let cell = cells.next().ok_or(INVALID)?;
            let col = char::from(b'A' + index as u8);
            write!(xml, r#"<c r="{col}{row}""#).unwrap();
            if header {
                xml.push_str(r#" s="1""#);
            }
            let cell = if !header && *masked {
                self.report.masked_fields += 1;
                Text(MASKED)
            } else {
                cell
            };
            match cell {
                Number(raw) if excel_number(raw) => {
                    write!(xml, r#" t="n"><v>{raw}</v></c>"#).unwrap();
                }
                Text(value) | Number(value) => {
                    if matches!(cell, Text(_)) && formula_prefix(value) {
                        self.report.protected_fields += 1;
                    }
                    xml.push_str(r#" t="inlineStr"><is><t xml:space="preserve">"#);
                    append_text(&mut xml, value)?;
                    xml.push_str("</t></is></c>");
                }
                _ => return Err(INVALID.into()),
            }
        }
        if cells.next().is_some() {
            return Err(INVALID.into());
        }
        xml.push_str("</row>");
        self.zip
            .write_all(xml.as_bytes())
            .map_err(|_| WRITE_ERROR.into())
    }

    pub(super) fn publish(mut self) -> Result<ExportReport> {
        write!(
            self.zip,
            r#"</sheetData><autoFilter ref="{}"/></worksheet>"#,
            self.range
        )
        .map_err(|_| WRITE_ERROR)?;
        let file = self.zip.finish().map_err(|_| WRITE_ERROR)?;
        self.report.size_bytes = file.metadata().map_err(|_| WRITE_ERROR)?.len();
        drop(file);
        self.staged.publish()?;
        Ok(self.report)
    }
}

// The shared chart validation only emits plain decimal literals. Keep longer
// values verbatim in text cells instead of letting Excel round at 15 digits.
fn excel_number(value: &str) -> bool {
    super::decimal(value) && value.bytes().filter(u8::is_ascii_digit).count() <= 15
}

fn append_text(xml: &mut String, value: &str) -> Result<()> {
    if value.encode_utf16().count() > 32_767 {
        return Err("Excel 셀에 저장할 수 있는 32,767자를 초과했습니다.".into());
    }
    for (i, c) in value.char_indices() {
        match c {
            '&' => xml.push_str("&amp;"),
            '<' => xml.push_str("&lt;"),
            '>' => xml.push_str("&gt;"),
            // SpreadsheetML decodes _xHHHH_ sequences, even in plain text.
            '_' if value.as_bytes()[i..].get(..7).is_some_and(|s| {
                matches!(s[1], b'x' | b'X')
                    && s[2..6].iter().all(u8::is_ascii_hexdigit)
                    && s[6] == b'_'
            }) =>
            {
                xml.push_str("_x005F_")
            }
            '\0'..='\u{8}' | '\u{b}'..='\u{1f}' | '\u{fffe}' | '\u{ffff}' => {
                write!(xml, "_x{:04X}_", c as u32).unwrap()
            }
            _ => xml.push(c),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_plain_bounded_numbers_are_written_as_raw_xml() {
        for valid in ["0", "-1.025", "123456789012345", "123456789012.345"] {
            assert!(excel_number(valid));
        }
        for invalid in [
            "1234567890123456",
            "-0.1234567890123456",
            "=A1",
            "3</v>",
            "1e9",
            "NaN",
        ] {
            assert!(!excel_number(invalid));
        }
    }

    #[test]
    fn spreadsheet_escapes_cannot_change_literal_text() {
        let mut xml = String::new();
        append_text(
            &mut xml,
            "😀_x0041_ _x005F_ _xAbCd_ _x01GG_ <&>\r\n\t\u{1}\u{b}\u{1f}\u{fffe}\u{ffff}",
        )
        .unwrap();
        assert_eq!(xml, "😀_x005F_x0041_ _x005F_x005F_ _x005F_xAbCd_ _x01GG_ &lt;&amp;&gt;_x000D_\n\t_x0001__x000B__x001F__xFFFE__xFFFF_");
        assert!(append_text(&mut xml, &"A".repeat(32_767)).is_ok());
        assert!(append_text(&mut xml, &"A".repeat(32_768)).is_err());
    }
}

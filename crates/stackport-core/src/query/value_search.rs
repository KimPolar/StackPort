//! Search unformatted values on one read-only SQLite snapshot. A query for a
//! table reads each row once, even when many columns are searchable.

use super::{configure_query, QueryFailure, QUERY_TIMEOUT};
use crate::{
    data_search::{
        DataSearchHit, DataSearchInput, DataSearchKey, DataSearchReport, MAX_COLUMNS, MAX_HITS,
        MAX_KEY_CHARS, MAX_TABLES, PREVIEW_CHARS,
    },
    db_error, open_schema_db, quote_identifier, Result, Store,
};
use regex::{Regex, RegexBuilder};
use rusqlite::{limits::Limit, types::ValueRef, Connection, Row};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

const MAX_CELL_BYTES: usize = 1024 * 1024;
const MAX_ROW_BYTES: usize = 16 * 1024 * 1024;

fn interrupted(reason: QueryFailure) -> String {
    match reason {
        QueryFailure::Cancelled => "검색을 중단했습니다.".into(),
        QueryFailure::TimedOut => {
            "데이터 검색이 10초를 초과했습니다. 테이블이나 열 이름으로 범위를 줄이세요.".into()
        }
        _ => "데이터를 검색할 수 없습니다.".into(),
    }
}

impl Store {
    pub fn search_sqlite_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        let guard = self.queries.claim(request)?;
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let check = || guard.control.check_deadline(deadline).map_err(interrupted);
        check()?;
        input.validate()?;
        if input.schema.as_deref().is_some_and(|name| name != "main") {
            return Err("현재 SQLite 파일의 main 데이터베이스만 검색할 수 있습니다.".into());
        }
        // Escape input before compiling. This yields byte offsets in the original
        // string even when case folding changes the length of a Unicode scalar.
        let literal = regex::escape(&input.term);
        let pattern = if input.whole {
            format!(r"\A{literal}\z")
        } else {
            literal
        };
        let matcher = RegexBuilder::new(&pattern)
            .case_insensitive(!input.case_sensitive)
            .build()
            .map_err(|_| "찾을 값을 확인하세요.")?;
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        db.busy_timeout(Duration::from_millis(500))
            .map_err(db_error)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_ROW_BYTES as i32);
        configure_query(&db, &guard.control, deadline).map_err(interrupted)?;
        let mut report = DataSearchReport::default();
        let catalog = tables(&db, &input, &mut report);
        check()?;
        for name in catalog? {
            check()?;
            let start = report.hits.len();
            let result = scan_table(&db, &input, &name, &matcher, &mut report, &check);
            check()?;
            match result {
                Ok(Scan::Done) => report.scanned_tables += 1,
                Ok(Scan::NoColumns) => (),
                Ok(Scan::More) => {
                    report.scanned_tables += 1;
                    report.truncated = true;
                    break;
                }
                Err(_) => {
                    // Never mix a partially read table with complete findings.
                    report.hits.truncate(start);
                    report.skipped_tables += 1;
                }
            }
        }
        check()?;
        Ok(report)
    }
}

fn tables(
    db: &Connection,
    input: &DataSearchInput,
    report: &mut DataSearchReport,
) -> Result<Vec<String>> {
    // Direct PRAGMAs cannot be shadowed by tables named pragma_table_list
    // or pragma_table_xinfo. Keep only the first MAX_TABLES in NOCASE order.
    let mut stmt = db.prepare("PRAGMA main.table_list").map_err(db_error)?;
    let mut rows = stmt.query([]).map_err(db_error)?;
    let mut tables = BTreeMap::new();
    while let Some(row) = rows.next().map_err(db_error)? {
        if row.get::<_, String>("type").map_err(db_error)? != "table" {
            continue;
        }
        let name: String = row.get("name").map_err(db_error)?;
        if name.len() > 512 || name.contains('\0') {
            report.skipped_tables += 1;
            continue;
        }
        let order = name.to_ascii_lowercase();
        if order.starts_with("sqlite_") || !input.matches_table(&name) {
            continue;
        }
        tables.insert(order, name);
        if tables.len() > MAX_TABLES {
            tables.pop_last();
            report.truncated = true;
        }
    }
    Ok(tables.into_values().collect())
}

enum Scan {
    NoColumns,
    Done,
    More,
}

fn scan_table(
    db: &Connection,
    input: &DataSearchInput,
    name: &str,
    matcher: &Regex,
    report: &mut DataSearchReport,
    check: &impl Fn() -> Result<()>,
) -> Result<Scan> {
    let columns = Store::object_columns(db, name)?;
    let mut projection = Vec::new();
    let mut search = Vec::new();
    let mut keys = Vec::new();
    let mut complete = true;
    for info in &columns {
        let column = info.name.as_str();
        let pk = info.primary_key_position > 0;
        let wanted = input.matches_column(column);
        // Generated columns may evaluate expressions when read. They and virtual
        // tables are intentionally outside this scan of ordinary stored values.
        if info.hidden != 0 || column.len() > 512 || column.contains('\0')
            || crate::column_mask::ColumnMask::current().matches(column)
        {
            if wanted {
                report.skipped_columns += 1;
            }
            if pk {
                complete = false;
            }
            continue;
        }
        let index = projection.len();
        if pk {
            if keys.len() < 16 {
                keys.push((index, column));
            } else {
                complete = false;
            }
        }
        let include = wanted && search.len() < MAX_COLUMNS;
        if include {
            search.push((index, column));
        } else if wanted {
            report.skipped_columns += 1;
        }
        if include || (pk && complete) {
            projection.push(format!("t.{}", quote_identifier(column)));
        }
    }
    if search.is_empty() {
        return Ok(Scan::NoColumns);
    }
    if !complete {
        keys.clear();
    }
    // SQLite can inspect typeof and octet_length on a direct column without
    // fetching overflow pages. Real BLOBs become NULL, so an empty BLOB is an
    // unambiguous marker for oversized text. Never match a partial value.
    let limit = MAX_CELL_BYTES.min(MAX_ROW_BYTES / projection.len());
    for field in &mut projection {
        *field = format!(
            "CASE typeof({field}) WHEN 'blob' THEN NULL
             WHEN 'text' THEN CASE WHEN octet_length({field}) > {limit} THEN x'' ELSE {field} END
             ELSE {field} END"
        );
    }
    let sql = format!(
        "SELECT {} FROM main.{} AS t",
        projection.join(", "),
        quote_identifier(name)
    );
    let mut stmt = db.prepare(&sql).map_err(db_error)?;
    if !stmt.readonly() {
        return Err("읽기 전용 테이블만 검색할 수 있습니다.".into());
    }
    let mut rows = stmt.query([]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        check()?;
        for &(index, column) in &search {
            let cell = row.get_ref(index).map_err(db_error)?;
            if matches!(cell, ValueRef::Blob(_)) {
                report.oversized_cells += 1;
                report.truncated = true;
                continue;
            }
            let Some((_, value)) = scalar(cell) else {
                continue;
            };
            if value.len() > 4096 {
                check()?;
            }
            let Some(found) = matcher.find(&value) else {
                continue;
            };
            if report.hits.len() == MAX_HITS {
                return Ok(Scan::More);
            }
            report.hits.push(DataSearchHit {
                schema: "main".into(),
                table: name.into(),
                kind: "table".into(),
                column: column.into(),
                excerpt: excerpt(&value, found.start()),
                keys: row_keys(row, &keys).unwrap_or_default(),
                ..Default::default()
            });
        }
    }
    Ok(Scan::Done)
}

fn scalar(value: ValueRef<'_>) -> Option<(&'static str, Cow<'_, str>)> {
    match value {
        ValueRef::Text(bytes) => Some(("text", Cow::Borrowed(std::str::from_utf8(bytes).ok()?))),
        ValueRef::Integer(v) => Some(("integer", Cow::Owned(v.to_string()))),
        ValueRef::Real(v) if v.is_finite() => Some(("real", Cow::Owned(v.to_string()))),
        _ => None,
    }
}

fn row_keys(row: &Row<'_>, keys: &[(usize, &str)]) -> Option<Vec<DataSearchKey>> {
    keys.iter()
        .map(|&(index, column)| {
            let (kind, value) = scalar(row.get_ref(index).ok()?)?;
            if value.len() > 4 * MAX_KEY_CHARS
                || value.contains('\0')
                || value.chars().count() > MAX_KEY_CHARS
            {
                return None;
            }
            Some(DataSearchKey {
                column: column.into(),
                kind: kind.into(),
                value: value.into_owned(),
            })
        })
        .collect()
}

fn excerpt(value: &str, offset: usize) -> String {
    let start = value[..offset]
        .char_indices()
        .rev()
        .nth(23)
        .map_or(0, |(index, _)| index);
    let mut chars = value[start..].chars();
    let mut preview = String::new();
    if start > 0 {
        preview.push('…');
    }
    preview.extend(chars.by_ref().take(PREVIEW_CHARS - 2));
    if chars.next().is_some() {
        preview.push('…');
    }
    preview
}

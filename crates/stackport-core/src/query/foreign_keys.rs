//! Only the live child table declaration can select a parent and its key.
//! Resolve it again on the same read snapshot used for each page.
use super::{configure_query, QueryFailure, QUERY_TIMEOUT};
use crate::{
    db_error,
    foreign_key_picker::{
        label_rank, ForeignKeyInput, ForeignKeyPage, ForeignKeyReference, ForeignKeyRow,
        ForeignKeyValue, LABEL_CHARS, MAX_KEY_BYTES, MAX_LABELS, MAX_PARTS, PAGE_SIZE,
    },
    open_schema_db, quote_identifier, ColumnInfo, Result, Store,
};
use regex::RegexBuilder;
use rusqlite::{limits::Limit, types::ValueRef, Connection};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    path::Path,
    time::{Duration, Instant},
};

impl Store {
    pub fn sqlite_foreign_keys(&self, id: &str, table: &str) -> Result<Vec<ForeignKeyReference>> {
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        references(&db, table)
    }

    pub fn sqlite_foreign_key_page(
        &self,
        id: &str,
        table: &str,
        request: &str,
        input: ForeignKeyInput,
    ) -> Result<ForeignKeyPage> {
        let guard = self.queries.claim(request)?;
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let check = || guard.control.check_deadline(deadline).map_err(interrupted);
        check()?;
        input.validate()?;
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        db.busy_timeout(Duration::from_millis(500))
            .map_err(db_error)?;
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024);
        configure_query(&db, &guard.control, deadline).map_err(interrupted)?;
        let result = page(&db, table, &input, &check);
        check()?;
        guard.control.publishing().map_err(interrupted)?;
        result
    }
}

fn interrupted(reason: QueryFailure) -> String {
    match reason {
        QueryFailure::Cancelled => "참조 행 검색을 중단했습니다.".into(),
        QueryFailure::TimedOut => "참조 행 검색이 10초를 초과했습니다.".into(),
        _ => "참조 행을 검색할 수 없습니다.".into(),
    }
}

pub(super) fn valid_name(name: &str) -> bool {
    !name.is_empty() && name.len() <= 1024 && !name.contains('\0')
}

pub(super) fn ordinary_table(db: &Connection, name: &str) -> Result<Option<String>> {
    if !valid_name(name) || name.to_ascii_lowercase().starts_with("sqlite_") {
        return Ok(None);
    }
    // A user table can shadow pragma_table_list(...) and other table-valued
    // functions, so use direct PRAGMAs for all metadata, including indexes.
    let mut stmt = db
        .prepare(&format!(
            "PRAGMA main.table_list({})",
            quote_identifier(name)
        ))
        .map_err(db_error)?;
    let mut rows = stmt.query([]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        let actual: String = row.get("name").map_err(db_error)?;
        if actual.eq_ignore_ascii_case(name)
            && row.get::<_, String>("type").map_err(db_error)? == "table"
        {
            return Ok(Some(actual));
        }
    }
    Ok(None)
}

struct Part {
    sequence: usize,
    parent: String,
    from: String,
    to: Option<String>,
}

fn resolve_columns<'a>(
    columns: &[ColumnInfo],
    names: impl Iterator<Item = &'a str>,
) -> Option<Vec<String>> {
    let mut actual = Vec::new();
    for name in names {
        let column = columns
            .iter()
            .find(|c| c.hidden == 0 && c.name.eq_ignore_ascii_case(name))?;
        if !valid_name(&column.name) || actual.contains(&column.name) {
            return None;
        }
        actual.push(column.name.clone());
    }
    Some(actual)
}

fn references(db: &Connection, table: &str) -> Result<Vec<ForeignKeyReference>> {
    let Some(table) = ordinary_table(db, table)? else {
        return Ok(Vec::new());
    };
    table_references(db, &table, None)
}

// The caller has already resolved the ordinary child and optional parent on
// this read snapshot. Skip unrelated tables before looking up any columns.
pub(super) fn table_references(
    db: &Connection,
    table: &str,
    parent_filter: Option<&str>,
) -> Result<Vec<ForeignKeyReference>> {
    let mut stmt = db
        .prepare(&format!(
            "PRAGMA main.foreign_key_list({})",
            quote_identifier(table)
        ))
        .map_err(db_error)?;
    let mut rows = stmt.query([]).map_err(db_error)?;
    let mut groups = BTreeMap::<i64, Vec<Part>>::new();
    while let Some(row) = rows.next().map_err(db_error)? {
        let parent: String = row.get("table").map_err(db_error)?;
        if parent_filter.is_some_and(|name| !name.eq_ignore_ascii_case(&parent)) {
            continue;
        }
        let parts = groups.entry(row.get("id").map_err(db_error)?).or_default();
        // Keep one extra entry so an overly wide FK is rejected as a whole.
        if parts.len() <= MAX_PARTS {
            parts.push(Part {
                sequence: row.get("seq").map_err(db_error)?,
                parent,
                from: row.get("from").map_err(db_error)?,
                to: row.get("to").map_err(db_error)?,
            });
        }
    }
    if groups.is_empty() {
        return Ok(Vec::new());
    }
    let child = Store::object_columns(db, table)?;
    let mut result = Vec::new();
    for (id, mut parts) in groups {
        parts.sort_by_key(|p| p.sequence);
        if parts.len() > MAX_PARTS
            || parts
                .iter()
                .enumerate()
                .any(|(i, p)| i != p.sequence || p.parent != parts[0].parent)
        {
            continue;
        }
        let Some(columns) = resolve_columns(&child, parts.iter().map(|p| p.from.as_str())) else {
            continue;
        };
        let table = match parent_filter {
            Some(name) => name.to_owned(),
            None => match ordinary_table(db, &parts[0].parent)? {
                Some(actual) => actual,
                None => continue,
            },
        };
        let parent = Store::object_columns(db, &table)?;
        let mut primary: Vec<_> = parent
            .iter()
            .filter(|c| c.primary_key_position > 0)
            .collect();
        primary.sort_by_key(|c| c.primary_key_position);
        let names: Vec<_> = if parts.iter().all(|p| p.to.is_none()) {
            primary.iter().map(|c| c.name.as_str()).collect()
        } else {
            parts.iter().filter_map(|p| p.to.as_deref()).collect()
        };
        if names.len() != columns.len() {
            continue;
        }
        let Some(target_columns) = resolve_columns(&parent, names.into_iter()) else {
            continue;
        };
        if crate::column_mask::ColumnMask::current()
            .any(columns.iter().chain(&target_columns).map(String::as_str))
        {
            continue;
        }
        let is_primary = primary.len() == target_columns.len()
            && primary.iter().all(|c| target_columns.contains(&c.name));
        if !is_primary && !has_unique_index(db, &table, &target_columns)? {
            continue;
        }
        result.push(ForeignKeyReference {
            id: id.to_string(),
            schema: "main".into(),
            table,
            columns,
            target_columns,
        });
    }
    Ok(result)
}

// Explicit REFERENCES can list a unique key in a different column order.
// Exclude partial indexes, expressions and auxiliary index columns.
fn has_unique_index(db: &Connection, table: &str, target: &[String]) -> Result<bool> {
    let mut indexes = db
        .prepare(&format!(
            "PRAGMA main.index_list({})",
            quote_identifier(table)
        ))
        .map_err(db_error)?;
    let mut rows = indexes.query([]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        if !row.get::<_, bool>("unique").map_err(db_error)?
            || row.get::<_, bool>("partial").map_err(db_error)?
        {
            continue;
        }
        let name: String = row.get("name").map_err(db_error)?;
        let mut info = db
            .prepare(&format!(
                "PRAGMA main.index_xinfo({})",
                quote_identifier(&name)
            ))
            .map_err(db_error)?;
        let mut fields = info.query([]).map_err(db_error)?;
        let mut names = Vec::new();
        while let Some(field) = fields.next().map_err(db_error)? {
            if field.get::<_, bool>("key").map_err(db_error)? {
                names.push(field.get::<_, Option<String>>("name").map_err(db_error)?);
            }
        }
        if names.len() == target.len()
            && target
                .iter()
                .all(|c| names.iter().flatten().any(|name| name == c))
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn label_columns(db: &Connection, fk: &ForeignKeyReference) -> Result<Vec<String>> {
    let mut labels = Vec::new();
    for column in Store::object_columns(db, &fk.table)? {
        if column.hidden != 0
            || !valid_name(&column.name)
            || fk.target_columns.contains(&column.name)
        {
            continue;
        }
        let Some(rank) = label_rank(&column.name) else {
            continue;
        };
        let ty = column.declared_type.to_ascii_uppercase();
        if ty.contains("BLOB") {
            continue;
        }
        let text = ty.contains("CHAR") || ty.contains("TEXT") || ty.contains("CLOB");
        labels.push((rank, !text, column.position, column.name));
    }
    labels.sort();
    Ok(labels
        .into_iter()
        .take(MAX_LABELS)
        .map(|(_, _, _, name)| name)
        .collect())
}

fn scalar(value: ValueRef<'_>) -> Option<(&'static str, Cow<'_, str>)> {
    match value {
        ValueRef::Text(bytes) if !bytes.contains(&0) => {
            Some(("text", Cow::Borrowed(std::str::from_utf8(bytes).ok()?)))
        }
        ValueRef::Integer(v) => Some(("integer", Cow::Owned(v.to_string()))),
        ValueRef::Real(v) if v.is_finite() => Some(("real", Cow::Owned(v.to_string()))),
        _ => None,
    }
}

fn excerpt(value: &str, offset: usize) -> String {
    let start = value[..offset]
        .char_indices()
        .rev()
        .nth(23)
        .map_or(0, |(i, _)| i);
    let mut result = String::new();
    if start > 0 {
        result.push('…');
    }
    let mut chars = value[start..].chars();
    result.extend(chars.by_ref().take(LABEL_CHARS - 2));
    if chars.next().is_some() {
        result.push('…');
    }
    result
}

fn page(
    db: &Connection,
    table: &str,
    input: &ForeignKeyInput,
    check: &impl Fn() -> Result<()>,
) -> Result<ForeignKeyPage> {
    let fk = references(db, table)?
        .into_iter()
        .find(|fk| *fk == input.reference)
        .ok_or("외래 키가 변경되었거나 사용할 수 없습니다. 편집 창을 다시 여세요.")?;
    let mut page = ForeignKeyPage {
        labels: label_columns(db, &fk)?,
        ..Default::default()
    };
    let key_count = fk.target_columns.len();
    let fields: Vec<_> = fk
        .target_columns
        .iter()
        .chain(&page.labels)
        .map(|c| format!("t.{}", quote_identifier(c)))
        .collect();
    let projection: Vec<_> = fields
        .iter()
        .enumerate()
        .map(|(i, field)| {
            // octet_length uses the database encoding. Allow UTF-16 storage,
            // then check the exact UTF-8 byte length before returning any key.
            let limit = if i < key_count {
                2 * MAX_KEY_BYTES
            } else {
                1024 * 1024
            };
            format!(
                "CASE typeof({field}) WHEN 'blob' THEN NULL
                 WHEN 'text' THEN CASE WHEN octet_length({field}) <= {limit} THEN {field} END
                 ELSE {field} END"
            )
        })
        .collect();
    let sql = format!(
        "SELECT {} FROM main.{} AS t ORDER BY {} LIMIT ?1 OFFSET ?2",
        projection.join(", "),
        quote_identifier(&fk.table),
        fields[..key_count].join(", ")
    );
    let mut stmt = db.prepare(&sql).map_err(db_error)?;
    if !stmt.readonly() {
        return Err("읽기 전용 테이블만 검색할 수 있습니다.".into());
    }
    // For literal search stream ordered rows until one page and its lookahead.
    // Unicode case folding and numeric text must match the displayed values.
    let matcher = RegexBuilder::new(&regex::escape(&input.term))
        .case_insensitive(true)
        .build()
        .map_err(|_| "참조 행 검색어를 확인하세요.")?;
    let offset = input.page as usize * PAGE_SIZE;
    let (limit, skip, mut remaining) = if input.term.is_empty() {
        (PAGE_SIZE as i64 + 1, offset as i64, 0)
    } else {
        (-1, 0, offset)
    };
    let mut rows = stmt.query([limit, skip]).map_err(db_error)?;
    while let Some(row) = rows.next().map_err(db_error)? {
        check()?;
        // Borrow text from SQLite until we know this row belongs to the page.
        let mut cells = Vec::with_capacity(fields.len());
        for i in 0..fields.len() {
            cells.push(scalar(row.get_ref(i).map_err(db_error)?));
        }
        if !input.term.is_empty()
            && !cells
                .iter()
                .flatten()
                .any(|(_, text)| matcher.is_match(text))
        {
            continue;
        }
        if remaining > 0 {
            remaining -= 1;
            continue;
        }
        if page.rows.len() + page.skipped == PAGE_SIZE {
            page.has_next = true;
            break;
        }
        let mut cells = cells.into_iter();
        let values = cells
            .by_ref()
            .take(key_count)
            .map(|cell| {
                let (kind, value) = cell?;
                let key = ForeignKeyValue {
                    kind: kind.into(),
                    value: value.into_owned(),
                };
                key.validate().ok()?;
                Some(key)
            })
            .collect::<Option<Vec<_>>>();
        let Some(values) = values else {
            page.skipped += 1;
            continue;
        };
        let labels = cells
            .map(|cell| {
                cell.map(|(_, text)| excerpt(&text, matcher.find(&text).map_or(0, |m| m.start())))
            })
            .collect();
        page.rows.push(ForeignKeyRow { values, labels });
    }
    Ok(page)
}

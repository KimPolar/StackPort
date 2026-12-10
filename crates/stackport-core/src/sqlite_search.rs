use crate::{db_error, open_schema_db, relational_object_search::ObjectKind, Result, Store};
use rusqlite::{params, ErrorCode};
use serde::{Deserialize, Serialize};
use sqlparser::{
    dialect::SQLiteDialect,
    tokenizer::{Token, Tokenizer, Whitespace},
};
use std::{
    path::Path,
    time::{Duration, Instant},
};

const PAGE_SIZE: usize = 100;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchField {
    Name,
    Column,
    Comment,
    Definition,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SqliteObjectSearch {
    schema: Option<String>,
    field: SearchField,
    kind: Option<ObjectKind>,
    term: String,
    page: u32,
}

#[derive(Serialize)]
struct SqliteSearchHit {
    name: String,
    kind: String,
    schema: &'static str,
}

#[derive(Serialize)]
pub struct SqliteObjectSearchPage {
    items: Vec<SqliteSearchHit>,
    has_next: bool,
    incomplete: bool,
}

impl Store {
    pub fn search_sqlite_objects(
        &self,
        id: &str,
        input: SqliteObjectSearch,
    ) -> Result<SqliteObjectSearchPage> {
        if input
            .schema
            .as_deref()
            .is_some_and(|schema| schema != "main")
        {
            return Err("SQLite 검색 범위를 확인하세요.".into());
        }
        if input.term.len() > 1024 || input.term.contains('\0') {
            return Err("SQLite 검색어는 1,024바이트 이하로 입력하세요.".into());
        }
        let term = input.term.trim().to_ascii_lowercase();
        let kind = match input.kind {
            None => None,
            Some(ObjectKind::Table) => Some("table"),
            Some(ObjectKind::View) => Some("view"),
            Some(ObjectKind::MaterializedView) => {
                return Err("SQLite 객체 종류를 확인하세요.".into())
            }
        };
        if term.is_empty() && (!matches!(input.field, SearchField::Name) || kind.is_none()) {
            return Err("검색어를 입력하세요.".into());
        }

        let start = Instant::now();
        let db = open_schema_db(Path::new(&self.profile(id)?.path))?;
        let (filter, read_comments) = match input.field {
            SearchField::Name => ("instr(lower(name), ?2) > 0", false),
            SearchField::Definition => ("instr(lower(sql), ?2) > 0", false),
            SearchField::Comment => ("instr(lower(sql), ?2) > 0", true),
            SearchField::Column => ("?2 IS NOT NULL", false),
        };
        let sql = format!(
            "SELECT name, type, CASE WHEN ?3 THEN sql END FROM main.sqlite_schema
             WHERE type IN ('table', 'view') AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE
               AND (?1 IS NULL OR type = ?1) AND {filter}
             ORDER BY name COLLATE NOCASE, name"
        );
        let mut candidates = db.prepare(&sql).map_err(db_error)?;
        let mut rows = candidates
            .query(params![kind, term, read_comments])
            .map_err(db_error)?;
        let mut columns = matches!(input.field, SearchField::Column).then(|| {
            db.prepare(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_xinfo(?1, 'main') WHERE instr(lower(name), ?2) > 0)",
            )
        }).transpose().map_err(db_error)?;
        let mut skip = u64::from(input.page) * PAGE_SIZE as u64;
        let mut items = Vec::new();
        let mut incomplete = false;

        while let Some(row) = rows.next().map_err(db_error)? {
            if start.elapsed() > Duration::from_secs(10) {
                return Err(
                    "SQLite 객체 검색 시간이 초과되었습니다. 검색 범위를 줄여 다시 시도하세요."
                        .into(),
                );
            }
            let name: String = row.get(0).map_err(db_error)?;
            if let Some(columns) = &mut columns {
                match columns.query_row(params![name, term], |row| row.get::<_, bool>(0)) {
                    Ok(true) => {}
                    Ok(false) => continue,
                    // A view can refer to a missing table or a virtual table to an unavailable module.
                    Err(error) if error.sqlite_error_code() == Some(ErrorCode::Unknown) => {
                        incomplete = true;
                        continue;
                    }
                    Err(error) => return Err(db_error(error)),
                }
            }
            if read_comments {
                let ddl: String = row.get(2).map_err(db_error)?;
                match matches_comment(&ddl, &term) {
                    Some(true) => {}
                    Some(false) => continue,
                    None => {
                        incomplete = true;
                        continue;
                    }
                }
            }
            if skip > 0 {
                skip -= 1;
                continue;
            }
            if items.len() == PAGE_SIZE {
                return Ok(SqliteObjectSearchPage {
                    items,
                    has_next: true,
                    incomplete,
                });
            }
            items.push(SqliteSearchHit {
                name,
                kind: row.get(1).map_err(db_error)?,
                schema: "main",
            });
        }
        Ok(SqliteObjectSearchPage {
            items,
            has_next: false,
            incomplete,
        })
    }
}

fn matches_comment(ddl: &str, term: &str) -> Option<bool> {
    let tokens = Tokenizer::new(&SQLiteDialect {}, ddl).tokenize().ok()?;
    Some(tokens.into_iter().any(|token| match token {
        Token::Whitespace(
            Whitespace::SingleLineComment { comment, .. } | Whitespace::MultiLineComment(comment),
        ) => comment.to_ascii_lowercase().contains(term),
        _ => false,
    }))
}

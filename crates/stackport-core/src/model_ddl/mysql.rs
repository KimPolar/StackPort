use super::{field_key, index_columns, name_part, tokenizer_error, DdlIndex, TableSpec};
use crate::{ModelEngine, Result};
use sqlparser::{
    ast::{
        ColumnOption, Ident, IndexColumn, IndexConstraint, IndexOption, IndexType,
        NullsDistinctOption, UniqueConstraint,
    },
    dialect::{Dialect, MySqlDialect},
    tokenizer::{Token, TokenWithSpan, Tokenizer, Whitespace},
};
use std::collections::HashMap;

#[derive(Debug)]
struct DumpLexer(MySqlDialect);

impl Dialect for DumpLexer {
    fn dialect(&self) -> std::any::TypeId {
        self.0.dialect()
    }
    fn is_identifier_start(&self, ch: char) -> bool {
        self.0.is_identifier_start(ch)
    }
    fn is_identifier_part(&self, ch: char) -> bool {
        self.0.is_identifier_part(ch)
    }
    fn is_delimited_identifier_start(&self, ch: char) -> bool {
        self.0.is_delimited_identifier_start(ch)
    }
    fn supports_string_literal_backslash_escape(&self) -> bool {
        self.0.supports_string_literal_backslash_escape()
    }
    fn ignores_wildcard_escapes(&self) -> bool {
        self.0.ignores_wildcard_escapes()
    }
    fn supports_numeric_prefix(&self) -> bool {
        self.0.supports_numeric_prefix()
    }
    fn requires_single_line_comment_whitespace(&self) -> bool {
        self.0.requires_single_line_comment_whitespace()
    }
    // Read the version condition before deciding how to treat its contents.
    fn supports_multiline_comment_hints(&self) -> bool {
        false
    }
}

pub(super) fn auto_increment(option: &ColumnOption) -> bool {
    matches!(option, ColumnOption::DialectSpecific(tokens)
        if matches!(tokens.as_slice(), [Token::Word(word)] if word.value.eq_ignore_ascii_case("AUTO_INCREMENT")))
}

fn supported_options(kind: Option<IndexType>, options: &[IndexOption]) -> bool {
    matches!(kind, None | Some(IndexType::BTree))
        && options
            .iter()
            .all(|option| matches!(option, IndexOption::Using(IndexType::BTree)))
}

pub(super) fn add_unique_index(
    table: &mut TableSpec,
    key: UniqueConstraint,
    engine: ModelEngine,
) -> Result<usize> {
    if !supported_options(key.index_type, &key.index_options)
        || key.nulls_distinct == NullsDistinctOption::NotDistinct
        || key.characteristics.is_some()
        || !key.include.is_empty()
    {
        return Ok(1);
    }
    add_index(
        table,
        key.index_name.as_ref().or(key.name.as_ref()),
        &key.columns,
        true,
        engine,
    )
}

pub(super) fn add_inline_index(
    table: &mut TableSpec,
    key: IndexConstraint,
    engine: ModelEngine,
) -> Result<usize> {
    if !supported_options(key.index_type, &key.index_options) {
        return Ok(1);
    }
    add_index(table, key.name.as_ref(), &key.columns, false, engine)
}

fn add_index(
    table: &mut TableSpec,
    name: Option<&Ident>,
    parts: &[IndexColumn],
    unique: bool,
    engine: ModelEngine,
) -> Result<usize> {
    let Some(columns) = index_columns(parts, engine) else {
        return Ok(1);
    };
    let exists = |name: &str| {
        table
            .indexes
            .iter()
            .any(|index| field_key(&index.name, engine) == field_key(name, engine))
    };
    let name = if let Some(name) = name {
        let name = name_part(name, engine);
        if exists(&name) {
            return Err("같은 인덱스가 여러 번 선언되었습니다.".into());
        }
        name
    } else {
        let base = &columns[0].column;
        if !exists(base) {
            base.clone()
        } else {
            (2..=table.indexes.len() + 2)
                .map(|number| {
                    let suffix = format!("_{number}");
                    let prefix = base.chars().take(64 - suffix.len()).collect::<String>();
                    format!("{prefix}{suffix}")
                })
                .find(|name| !exists(name))
                .expect("one unused index name")
        }
    };
    table.indexes.push(DdlIndex {
        name,
        unique,
        columns,
        where_sql: None,
        include: Vec::new(),
    });
    Ok(0)
}

fn executable_comment(token: &Token) -> Option<&str> {
    let Token::Whitespace(Whitespace::MultiLineComment(text)) = token else {
        return None;
    };
    let body = text.strip_prefix('!').or_else(|| text.strip_prefix("M!"))?;
    Some(
        body.trim_start_matches(|value: char| value.is_ascii_digit())
            .trim_start(),
    )
}

pub(super) fn dump_tokens(source: &str) -> Result<(Vec<TokenWithSpan>, usize)> {
    let dialect = DumpLexer(MySqlDialect {});
    let mut tokens = Tokenizer::new(&dialect, source)
        .tokenize_with_location()
        .map_err(tokenizer_error)?;
    let mut views = HashMap::new();
    let mut skipped = 0;
    for statement in tokens.split(|token| token.token == Token::SemiColon) {
        if changes_quotes(statement) {
            return Err(
                "MySQL·MariaDB 표준 인용 설정으로 작성된 SQL DDL 파일을 선택하세요.".into(),
            );
        }
        let words: Vec<_> = statement
            .iter()
            .filter(|token| !matches!(token.token, Token::Whitespace(_)))
            .take(4)
            .collect();
        for token in statement {
            let Some(body) = executable_comment(&token.token) else {
                continue;
            };
            if body
                .split_ascii_whitespace()
                .next()
                .is_some_and(|word| word.eq_ignore_ascii_case("SET"))
                && body.to_ascii_uppercase().contains("SQL_MODE")
                && changes_quotes(
                    &Tokenizer::new(&dialect, body)
                        .tokenize_with_location()
                        .map_err(tokenizer_error)?,
                )
            {
                return Err(
                    "MySQL·MariaDB 표준 인용 설정으로 작성된 SQL DDL 파일을 선택하세요.".into(),
                );
            }
            let alters_shape = words
                .first()
                .is_some_and(|token| keyword(&token.token, "ALTER"))
                || words
                    .first()
                    .is_some_and(|token| keyword(&token.token, "CREATE"))
                    && words.iter().skip(1).any(|token| {
                        keyword(&token.token, "TABLE") || keyword(&token.token, "INDEX")
                    });
            let mut nested = body.split_ascii_whitespace();
            let starts_ddl = nested.next().is_some_and(|word| {
                ["CREATE", "ALTER", "DROP", "RENAME"]
                    .iter()
                    .any(|action| word.eq_ignore_ascii_case(action))
            });
            let defines_table = starts_ddl
                && nested.take(3).any(|word| {
                    word.eq_ignore_ascii_case("TABLE") || word.eq_ignore_ascii_case("INDEX")
                });
            if alters_shape || defines_table {
                return Err(format!("SQL DDL 파일의 {}행에 버전에 따라 달라지는 테이블 정의가 있습니다. 일반 CREATE TABLE 정의를 사용하세요.", token.span.start.line));
            }
            if words.is_empty() && !body.starts_with("\\-") {
                let mut view = body.split_ascii_whitespace();
                if view
                    .next()
                    .is_some_and(|word| word.eq_ignore_ascii_case("CREATE"))
                    && view
                        .next()
                        .is_some_and(|word| word.eq_ignore_ascii_case("VIEW"))
                {
                    // Both native dump clients put a temporary CREATE VIEW after DROP TABLE IF EXISTS.
                    let mut parsed = Tokenizer::new(&dialect, body)
                        .tokenize_with_location()
                        .map_err(tokenizer_error)?;
                    for part in &mut parsed {
                        part.span = token.span;
                    }
                    views.insert((token.span.start.line, token.span.start.column), parsed);
                } else {
                    skipped += 1;
                }
            }
        }
    }

    let raw_tokens = Tokenizer::new(&dialect, source)
        .with_unescape(false)
        .tokenize_with_location()
        .map_err(tokenizer_error)?;
    let mut comment_value = false;
    for (token, raw) in tokens.iter_mut().zip(raw_tokens) {
        if matches!(token.token, Token::Whitespace(_)) {
            continue;
        }
        if !comment_value
            && matches!(
                token.token,
                Token::SingleQuotedString(_)
                    | Token::DoubleQuotedString(_)
                    | Token::NationalStringLiteral(_)
            )
        {
            // Keep MySQL escapes in the SQL expressions returned by the AST formatter.
            token.token = raw.token;
        }
        comment_value = keyword(&token.token, "COMMENT");
    }
    let mut statements = Vec::with_capacity(tokens.len());
    for token in tokens {
        if let Some(view) = views.remove(&(token.span.start.line, token.span.start.column)) {
            statements.extend(view);
        } else {
            statements.push(token);
        }
    }
    Ok((statements, skipped))
}

fn keyword(token: &Token, spelling: &str) -> bool {
    matches!(token, Token::Word(word) if word.quote_style.is_none() && word.value.eq_ignore_ascii_case(spelling))
}

fn changes_quotes(tokens: &[TokenWithSpan]) -> bool {
    let mut words = tokens
        .iter()
        .map(|item| &item.token)
        .filter(|token| !matches!(token, Token::Whitespace(_)));
    if !words.next().is_some_and(|token| keyword(token, "SET")) {
        return false;
    }
    while let Some(token) = words.next() {
        if keyword(token, "sql_mode") && words.next() == Some(&Token::Eq) {
            if let Some(Token::SingleQuotedString(modes) | Token::DoubleQuotedString(modes)) =
                words.next()
            {
                if modes.split(',').any(|mode| {
                    matches!(
                        mode.trim().to_ascii_uppercase().as_str(),
                        "ANSI_QUOTES"
                            | "NO_BACKSLASH_ESCAPES"
                            | "ANSI"
                            | "ORACLE"
                            | "MSSQL"
                            | "DB2"
                            | "MAXDB"
                            | "POSTGRESQL"
                    )
                }) {
                    return true;
                }
            }
        }
    }
    false
}

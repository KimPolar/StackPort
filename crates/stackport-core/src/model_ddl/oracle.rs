use super::{
    add_column, add_constraint, bounded_default, column_mut, key_candidates, name_part,
    object_name, parser_error, Catalog, DdlName, TableSpec, STATEMENT_LIMIT, TABLE_LIMIT,
};
use crate::{
    model_ddl_export::{check_expression, engine_dialect, oracle_generation},
    oracle::{split_ddl, sql_plus_directive},
    schema_diagram::DiagramColumn,
    schema_model::DEFAULT_SQL_LIMIT,
    ModelEngine, Result,
};
use sqlparser::{
    ast::{ColumnDef, ColumnOption, Expr, TableConstraint, Value},
    parser::{Parser, ParserError},
    tokenizer::{Location, Token, TokenWithSpan, Tokenizer},
};

const ENGINE: ModelEngine = ModelEngine::Oracle;
const FINAL_DEFINITION: &str = "모델에 반영할 수 없는 Oracle 테이블 변경이 있습니다. 최종 테이블 정의가 담긴 SQL 파일을 선택하세요.";

pub(super) fn read(script: &str, catalog: &mut Catalog) -> Result<()> {
    let mut define = false;
    for entry in split_ddl(script, STATEMENT_LIMIT)? {
        if sql_plus_directive(entry.sql) {
            read_directive(entry.sql, entry.line, &mut define)?;
            catalog.ignored += 1;
            continue;
        }
        let tokens = Tokenizer::new(engine_dialect(ENGINE), entry.sql)
            .tokenize_with_location()
            .map_err(|error| {
                format!(
                    "Oracle DDL 파일의 {}행 {}열에서 구문을 읽을 수 없습니다.",
                    u64::from(entry.line - 1) + error.location.line,
                    error.location.column
                )
            })?;
        let tokens: Vec<_> = tokens
            .into_iter()
            .filter(|token| !matches!(token.token, Token::Whitespace(_)))
            .collect();
        if tokens.is_empty() {
            continue;
        }
        if (define && has_substitution(entry.sql)) || tokens.iter().any(|token| {
            matches!(&token.token, Token::Word(word) if word.quote_style.is_none() && word.value.contains('@'))
                || matches!(token.token, Token::Ampersand | Token::AtSign)
        }) {
            return Err(format!("Oracle DDL의 {}행에 치환 변수 또는 원격 객체가 있습니다. 이름과 값을 확정한 SQL 파일을 사용하세요.", entry.line));
        }
        let source = SqlSource::new(entry.sql, entry.line);
        read_statement(catalog, &source, &tokens)
            .map_err(|message| format!("Oracle DDL 파일 {}행. {message}", entry.line))?;
    }
    Ok(())
}

fn has_substitution(sql: &str) -> bool {
    sql.split('&').skip(1).any(|tail| {
        tail.as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
    })
}

fn read_directive(line: &str, number: u32, define: &mut bool) -> Result<()> {
    let mut parts = line.trim_end_matches(';').split_ascii_whitespace();
    let command = parts.next().unwrap_or("").to_ascii_uppercase();
    if command.starts_with('@') || matches!(command.as_str(), "START" | "CONNECT" | "CONN" | "HOST")
    {
        return Err(format!("Oracle DDL의 {number}행에 외부 파일 또는 세션을 여는 명령이 있습니다. 테이블 정의를 한 SQL 파일로 준비하세요."));
    }
    if command == "SET"
        && parts
            .next()
            .is_some_and(|word| word.eq_ignore_ascii_case("DEFINE"))
    {
        *define = match parts.next().map(str::to_ascii_uppercase).as_deref() {
            Some("OFF") => false,
            Some("ON") | None => true,
            _ => {
                return Err(format!(
                    "Oracle DDL의 {number}행에 사용자 지정 SQL*Plus 치환 문자가 있습니다."
                ))
            }
        };
    }
    Ok(())
}

fn read_statement(
    catalog: &mut Catalog,
    source: &SqlSource<'_>,
    tokens: &[TokenWithSpan],
) -> Result<()> {
    if keywords(tokens, 0, &["ALTER", "SESSION", "SET", "CURRENT_SCHEMA"]) {
        if !is_token(tokens, 4, Token::Eq) {
            return Err("CURRENT_SCHEMA에 스키마 이름 하나를 지정하세요.".into());
        }
        let schema = source.parse(&tokens[5..], Parser::parse_identifier)?;
        let schema = name_part(&schema, ENGINE);
        oracle_generation::validate_identifier(&schema, "CURRENT_SCHEMA")?;
        catalog.search_path = vec![schema];
    } else if keywords(tokens, 0, &["ALTER", "SESSION", "SET", "CONTAINER"]) {
        return Err("데이터베이스 컨테이너별로 Oracle DDL 파일을 가져오세요.".into());
    } else if keywords(tokens, 0, &["CREATE", "TABLE"]) {
        create_table(catalog, source, &tokens[2..])?;
    } else if keywords(tokens, 0, &["CREATE", "GLOBAL", "TEMPORARY", "TABLE"])
        || keywords(tokens, 0, &["CREATE", "PRIVATE", "TEMPORARY", "TABLE"])
    {
        catalog.omitted += 1;
        create_table(catalog, source, &tokens[4..])?;
    } else if keywords(tokens, 0, &["ALTER", "TABLE"]) {
        alter_table(catalog, source, &tokens[2..])?;
    } else if keywords(tokens, 0, &["COMMENT", "ON", "COLUMN"]) {
        comment_column(catalog, source, &tokens[3..])?;
    } else if keywords(tokens, 0, &["CREATE", "INDEX"])
        || keywords(tokens, 0, &["CREATE", "UNIQUE", "INDEX"])
    {
        create_index(catalog, source, tokens)?;
    } else if keywords(tokens, 0, &["CREATE", "BITMAP", "INDEX"]) {
        catalog.omitted += 1;
    } else if keywords(tokens, 0, &["DROP", "TABLE"])
        || keywords(tokens, 0, &["DROP", "INDEX"])
        || keywords(tokens, 0, &["DROP", "USER"])
        || keyword(tokens, 0, "RENAME")
    {
        return Err(FINAL_DEFINITION.into());
    } else {
        catalog.ignored += 1;
    }
    Ok(())
}

fn create_table(
    catalog: &mut Catalog,
    source: &SqlSource<'_>,
    tokens: &[TokenWithSpan],
) -> Result<()> {
    let (name, next) = source.name(tokens)?;
    if keyword(tokens, next, "AS") || keyword(tokens, next, "OF") {
        catalog.ignored += 1;
        return Ok(());
    }
    let name = in_scope(name, catalog);
    let key = table_key(&name, catalog);
    let end = group_end(tokens, next)?;
    let suffix = &tokens[end + 1..];
    if top_level(suffix).any(|index| keyword(suffix, index, "AS") && query_start(suffix, index + 1))
    {
        catalog.ignored += 1;
        return Ok(());
    }
    if !suffix.is_empty() {
        if !physical_table_option(suffix) {
            return Err("Oracle CREATE TABLE의 테이블 옵션을 분석할 수 없습니다.".into());
        }
        catalog.omitted += 1;
    }
    if catalog.by_name.contains_key(&key) {
        return Err("같은 Oracle 테이블이 여러 번 선언되었습니다.".into());
    }
    if catalog.tables.len() >= TABLE_LIMIT {
        return Err("DDL 파일에서 최대 512개 테이블을 가져올 수 있습니다.".into());
    }
    let mut table = TableSpec {
        name,
        columns: Vec::new(),
        foreign_keys: Vec::new(),
        primary_key_name: None,
        constraints: Vec::new(),
        indexes: Vec::new(),
        snowflake_hybrid: false,
    };
    catalog.omitted += add_definitions(
        source,
        &mut table,
        definitions(&tokens[next + 1..end])?,
        &catalog.search_path,
    )?;
    if table.columns.is_empty() {
        return Err("Oracle 테이블에서 가져올 열을 찾을 수 없습니다.".into());
    }
    catalog.by_name.insert(key, catalog.tables.len());
    catalog.tables.push(table);
    Ok(())
}

fn alter_table(
    catalog: &mut Catalog,
    source: &SqlSource<'_>,
    tokens: &[TokenWithSpan],
) -> Result<()> {
    let (name, next) = source.name(tokens)?;
    let Some(position) = catalog.by_name.get(&table_key(&name, catalog)).copied() else {
        catalog.ignored += 1;
        return Ok(());
    };
    let operation = &tokens[next..];
    let table = &mut catalog.tables[position];
    if keyword(operation, 0, "ADD") && !keyword(operation, 1, "PARTITION") {
        catalog.omitted += add_definitions(
            source,
            table,
            alter_definitions(&operation[1..])?,
            &catalog.search_path,
        )?;
    } else if keyword(operation, 0, "MODIFY") && !keyword(operation, 1, "CONSTRAINT") {
        for item in alter_definitions(&operation[1..])? {
            let change = source.column(item, false)?;
            let name = name_part(&change.definition.name, ENGINE);
            let column = column_mut(table, &name, ENGINE)
                .ok_or("MODIFY에 지정한 Oracle 열을 찾을 수 없습니다.")?;
            if let Some(data_type) = change.data_type {
                column.declared_type = data_type;
            }
            catalog.omitted += change.omitted;
            for option in change.definition.options {
                match option.option {
                    ColumnOption::Default(value) if column.identity.is_none() => {
                        catalog.omitted += set_default(column, &value)
                    }
                    ColumnOption::NotNull => column.not_null = true,
                    ColumnOption::Null
                        if column.identity.is_none() && column.primary_key_position == 0 =>
                    {
                        column.not_null = false
                    }
                    _ => return Err(FINAL_DEFINITION.into()),
                }
            }
            column.not_null |= change.default_on_null;
        }
    } else if physical_table_option(operation) || keywords(operation, 0, &["ADD", "PARTITION"]) {
        catalog.omitted += 1;
    } else {
        return Err(FINAL_DEFINITION.into());
    }
    Ok(())
}

fn add_definitions(
    source: &SqlSource<'_>,
    table: &mut TableSpec,
    items: Vec<&[TokenWithSpan]>,
    search: &[String],
) -> Result<usize> {
    let mut omitted = 0;
    let mut constraints = Vec::new();
    for item in items {
        if ["CONSTRAINT", "PRIMARY", "UNIQUE", "CHECK", "FOREIGN"]
            .iter()
            .any(|word| keyword(item, 0, word))
        {
            let (rule, extra) = source.constraint(item)?;
            omitted += extra;
            constraints.extend(rule);
            continue;
        }
        let column = source.column(item, true)?;
        let name = name_part(&column.definition.name, ENGINE);
        omitted += add_column(table, column.definition, false, search, ENGINE)? + column.omitted;
        let actual =
            column_mut(table, &name, ENGINE).ok_or("Oracle 열 정의를 확인할 수 없습니다.")?;
        actual.declared_type = column.data_type.ok_or("Oracle 열의 자료형을 명시하세요.")?;
        actual.not_null |= column.default_on_null;
    }
    for constraint in constraints {
        omitted += add_constraint(table, constraint, search, ENGINE)?;
    }
    Ok(omitted)
}

fn comment_column(
    catalog: &mut Catalog,
    source: &SqlSource<'_>,
    tokens: &[TokenWithSpan],
) -> Result<()> {
    let end = name_end(tokens, 0).ok_or("COMMENT ON COLUMN에 테이블과 열 이름을 지정하세요.")?;
    if end < 3 || !keyword(tokens, end, "IS") {
        return Err("COMMENT ON COLUMN에 테이블, 열과 주석을 지정하세요.".into());
    }
    let (table, _) = source.name(&tokens[..end - 2])?;
    let Some(position) = catalog.by_name.get(&table_key(&table, catalog)).copied() else {
        catalog.ignored += 1;
        return Ok(());
    };
    let name = source.parse(&tokens[end - 1..end], Parser::parse_identifier)?;
    let name = name_part(&name, ENGINE);
    let comment: Expr = source.parse(&tokens[end + 1..], Parser::parse_expr)?;
    let Expr::Value(comment) = comment else {
        return Err("Oracle 열 주석에 문자열 하나를 지정하세요.".into());
    };
    let comment = match comment.value {
        Value::SingleQuotedString(text) | Value::NationalStringLiteral(text) => Some(text),
        Value::QuoteDelimitedStringLiteral(text)
        | Value::NationalQuoteDelimitedStringLiteral(text) => Some(text.value),
        Value::Null => None,
        _ => return Err("Oracle 열 주석에 문자열 하나를 지정하세요.".into()),
    };
    let column = column_mut(&mut catalog.tables[position], &name, ENGINE)
        .ok_or("주석을 붙일 Oracle 열을 찾을 수 없습니다.")?;
    if comment
        .as_ref()
        .is_some_and(|value| value.len() > oracle_generation::COMMENT_BYTES || value.contains('\0'))
    {
        catalog.omitted += 1;
    } else {
        column.comment = comment.filter(|value| !value.is_empty());
    }
    Ok(())
}

fn create_index(
    catalog: &mut Catalog,
    source: &SqlSource<'_>,
    tokens: &[TokenWithSpan],
) -> Result<()> {
    let start = if keyword(tokens, 1, "UNIQUE") { 3 } else { 2 };
    let (index, index_end) = source.name(&tokens[start..])?;
    let on = start + index_end;
    if !keyword(tokens, on, "ON") {
        return Err("Oracle 인덱스가 참조하는 테이블을 지정하세요.".into());
    }
    let (owner, table_end) = source.name(&tokens[on + 1..])?;
    let end = group_end(tokens, on + 1 + table_end)?;
    let suffix = &tokens[end + 1..];
    let index_scope = in_scope(index, catalog);
    let table_scope = in_scope(owner, catalog);
    if index_scope.schema != table_scope.schema
        || top_level(suffix).any(|index| {
            [
                "INVISIBLE",
                "UNUSABLE",
                "REVERSE",
                "LOCAL",
                "GLOBAL",
                "INDEXTYPE",
                "WHERE",
            ]
            .iter()
            .any(|word| keyword(suffix, index, word))
        })
    {
        catalog.omitted += 1;
        return Ok(());
    }
    if !suffix.is_empty() {
        if !physical_index_option(suffix) {
            return Err("Oracle CREATE INDEX의 인덱스 옵션을 분석할 수 없습니다.".into());
        }
        catalog.omitted += 1;
    }
    let statement = source.parse(&tokens[..=end], Parser::parse_statement)?;
    catalog.read(statement)
}

fn in_scope(mut name: DdlName, catalog: &Catalog) -> DdlName {
    if name.schema.is_none() && !catalog.search_path[0].is_empty() {
        name.schema = Some(catalog.search_path[0].clone());
    }
    name
}

fn table_key(name: &DdlName, catalog: &Catalog) -> (String, String) {
    key_candidates(name, &catalog.search_path, ENGINE).remove(0)
}

pub(super) fn set_default(column: &mut DiagramColumn, expression: &Expr) -> usize {
    let value = bounded_default(expression);
    if value.chars().count() > DEFAULT_SQL_LIMIT {
        column.default_sql = Some(value);
        return 0;
    }
    column.default_sql = check_expression(&value, ENGINE, engine_dialect(ENGINE));
    usize::from(column.default_sql.is_none())
}

struct SqlSource<'a> {
    text: &'a str,
    line: u32,
    line_offsets: Vec<usize>,
}

struct Column {
    definition: ColumnDef,
    data_type: Option<String>,
    omitted: usize,
    default_on_null: bool,
}

impl<'a> SqlSource<'a> {
    fn new(text: &'a str, line: u32) -> Self {
        let line_offsets = std::iter::once(0)
            .chain(text.match_indices('\n').map(|(offset, _)| offset + 1))
            .collect();
        Self {
            text,
            line,
            line_offsets,
        }
    }

    fn parse<T>(
        &self,
        tokens: &[TokenWithSpan],
        action: impl FnOnce(&mut Parser<'static>) -> std::result::Result<T, ParserError>,
    ) -> Result<T> {
        let mut parser = Parser::new(engine_dialect(ENGINE))
            .with_recursion_limit(48)
            .with_tokens_with_locations(tokens.to_vec());
        let item =
            action(&mut parser).map_err(|error| parser_error(error, Some(u64::from(self.line))))?;
        if parser.peek_token().token != Token::EOF {
            return Err("Oracle SQL 정의에 읽을 수 없는 추가 구문이 있습니다.".into());
        }
        Ok(item)
    }

    fn name(&self, tokens: &[TokenWithSpan]) -> Result<(DdlName, usize)> {
        let end = name_end(tokens, 0).ok_or("Oracle 객체 이름을 지정하세요.")?;
        let name = object_name(
            &self.parse(&tokens[..end], |parser| parser.parse_object_name(false))?,
            ENGINE,
        )?;
        oracle_generation::validate_identifier(&name.name, "DDL")?;
        if let Some(schema) = &name.schema {
            oracle_generation::validate_identifier(schema, "DDL 스키마")?;
        }
        Ok((name, end))
    }

    fn text(&self, tokens: &[TokenWithSpan]) -> Result<&'a str> {
        let offset = |location: Location| -> Option<usize> {
            let line = *self
                .line_offsets
                .get(usize::try_from(location.line.checked_sub(1)?).ok()?)?;
            let column = usize::try_from(location.column.checked_sub(1)?).ok()?;
            let position = self.text[line..]
                .char_indices()
                .map(|(index, _)| index)
                .chain(std::iter::once(self.text.len() - line))
                .nth(column)?;
            Some(line + position)
        };
        let start = tokens.first().and_then(|token| offset(token.span.start));
        let end = tokens.last().and_then(|token| offset(token.span.end));
        start
            .zip(end)
            .and_then(|(start, end)| self.text.get(start..end))
            .ok_or_else(|| "Oracle SQL 자료형의 원문을 읽을 수 없습니다.".into())
    }

    fn column(&self, tokens: &[TokenWithSpan], needs_type: bool) -> Result<Column> {
        let Some(first) = tokens
            .first()
            .filter(|token| matches!(token.token, Token::Word(_)))
        else {
            return Err("Oracle 열 이름을 지정하세요.".into());
        };
        let end = top_level(&tokens[1..])
            .map(|index| index + 1)
            .find(|&index| column_option(tokens, index))
            .unwrap_or(tokens.len());
        let data_type = if end == 1 {
            if needs_type {
                return Err("Oracle 열의 자료형을 명시한 테이블 정의를 선택하세요.".into());
            }
            None
        } else {
            let raw = self.text(&tokens[1..end])?.replace(['\r', '\n', '\t'], " ");
            if !oracle_generation::valid_type(&raw, engine_dialect(ENGINE)) {
                return Err(format!("Oracle 열의 자료형을 확인하세요. {raw}"));
            }
            Some(raw)
        };
        // The generic AST re-renders VARCHAR2 length semantics and Oracle-specific type arguments.
        // Parse the column options with a placeholder and retain the original checked type above.
        let mut parser_tokens = vec![
            first.clone(),
            TokenWithSpan {
                token: Token::make_word("NUMBER", None),
                span: first.span,
            },
        ];
        let options = &tokens[end..];
        let mut index = 0;
        let mut omitted = 0;
        let mut default_on_null = false;
        while index < options.len() {
            if is_token(options, index, Token::LParen) {
                let end = group_end(options, index)?;
                parser_tokens.extend_from_slice(&options[index..=end]);
                index = end + 1;
                continue;
            }
            if keywords(options, index, &["DEFAULT", "ON", "NULL"]) {
                parser_tokens.push(options[index].clone());
                omitted += 1;
                default_on_null = true;
                index += 3;
                continue;
            }
            if keyword(options, index, "IDENTITY") && index > 0 && keyword(options, index - 1, "AS")
            {
                parser_tokens.push(options[index].clone());
                index += 1;
                if is_token(options, index, Token::LParen) {
                    index = group_end(options, index)? + 1;
                    omitted += 1;
                } else if identity_sequence_option(options, index) {
                    omitted += 1;
                    while index < options.len() && !column_option(options, index) {
                        index += 1;
                    }
                }
                continue;
            }
            if ["DISABLE", "NOVALIDATE", "DEFERRABLE"]
                .iter()
                .any(|word| keyword(options, index, word))
            {
                return Err("Oracle 열에 비활성·미검증 또는 지연 제약이 있습니다. 테이블 수준에 제약을 선언한 구조 파일을 선택하세요.".into());
            }
            if keywords(options, index, &["NOT", "DEFERRABLE"])
                || keywords(options, index, &["INITIALLY", "IMMEDIATE"])
            {
                index += 2;
                continue;
            }
            if keyword(options, index, "INITIALLY") {
                return Err("Oracle 열의 지연 제약 조건을 확인하세요.".into());
            }
            if keyword(options, index, "ENABLE") || keyword(options, index, "VALIDATE") {
                index += 1;
                continue;
            }
            if ["INVISIBLE", "VISIBLE"]
                .iter()
                .any(|word| keyword(options, index, word))
            {
                omitted += 1;
                index += 1;
                continue;
            }
            parser_tokens.push(options[index].clone());
            index += 1;
        }
        let definition = self.parse(&parser_tokens, Parser::parse_column_def)?;
        let name = name_part(&definition.name, ENGINE);
        oracle_generation::validate_identifier(&name, "DDL 열")?;
        if name == "ROWID" {
            return Err("대문자 ROWID를 Oracle 열 이름으로 사용할 수 없습니다.".into());
        }
        Ok(Column {
            definition,
            data_type,
            omitted,
            default_on_null,
        })
    }

    fn constraint(&self, tokens: &[TokenWithSpan]) -> Result<(Option<TableConstraint>, usize)> {
        if top_level(tokens).any(|index| {
            ["DISABLE", "NOVALIDATE"]
                .iter()
                .any(|word| keyword(tokens, index, word))
                || keywords(tokens, index, &["INITIALLY", "DEFERRED"])
                || keyword(tokens, index, "DEFERRABLE")
                    && (index == 0 || !keyword(tokens, index - 1, "NOT"))
        }) {
            return Ok((None, 1));
        }
        let options = top_level(tokens)
            .find(|&index| {
                [
                    "ENABLE",
                    "VALIDATE",
                    "RELY",
                    "NORELY",
                    "INITIALLY",
                    "DEFERRABLE",
                ]
                .iter()
                .any(|word| keyword(tokens, index, word))
                    || keywords(tokens, index, &["USING", "INDEX"])
                    || keywords(tokens, index, &["NOT", "DEFERRABLE"])
            })
            .unwrap_or(tokens.len());
        let extra = usize::from(top_level(tokens).any(|index| {
            keywords(tokens, index, &["USING", "INDEX"]) || keyword(tokens, index, "RELY")
        }));
        let rule = self
            .parse(&tokens[..options], Parser::parse_optional_table_constraint)?
            .ok_or("Oracle 테이블 제약 조건을 분석할 수 없습니다.")?;
        Ok((Some(rule), extra))
    }
}

fn identity_sequence_option(tokens: &[TokenWithSpan], index: usize) -> bool {
    [
        "START",
        "INCREMENT",
        "MAXVALUE",
        "MINVALUE",
        "NOMINVALUE",
        "NOMAXVALUE",
        "CYCLE",
        "NOCYCLE",
        "CACHE",
        "NOCACHE",
        "ORDER",
        "NOORDER",
        "KEEP",
        "NOKEEP",
        "SCALE",
        "NOSCALE",
    ]
    .iter()
    .any(|word| keyword(tokens, index, word))
}

fn query_start(tokens: &[TokenWithSpan], start: usize) -> bool {
    let first = if is_token(tokens, start, Token::LParen) {
        start + 1
    } else {
        start
    };
    keyword(tokens, first, "SELECT") || keyword(tokens, first, "WITH")
}

fn physical_table_option(tokens: &[TokenWithSpan]) -> bool {
    [
        "SEGMENT",
        "TABLESPACE",
        "STORAGE",
        "PCTFREE",
        "PCTUSED",
        "PCTINCREASE",
        "INITRANS",
        "MAXTRANS",
        "LOGGING",
        "NOLOGGING",
        "COMPRESS",
        "NOCOMPRESS",
        "PARTITION",
        "ORGANIZATION",
        "LOB",
        "VARRAY",
        "PARALLEL",
        "NOPARALLEL",
        "ROWDEPENDENCIES",
        "NOROWDEPENDENCIES",
        "MONITORING",
        "NOMONITORING",
        "ON",
        "INMEMORY",
        "NO",
        "CLUSTER",
        "MOVE",
        "ALLOCATE",
        "DEALLOCATE",
    ]
    .iter()
    .any(|word| keyword(tokens, 0, word))
        || keywords(tokens, 0, &["DEFAULT", "COLLATION"])
        || keywords(tokens, 1, &["ROW", "MOVEMENT"])
}

fn physical_index_option(tokens: &[TokenWithSpan]) -> bool {
    physical_table_option(tokens)
        || keywords(tokens, 0, &["COMPUTE", "STATISTICS"])
        || keywords(tokens, 0, &["ONLINE"])
}

fn column_option(tokens: &[TokenWithSpan], index: usize) -> bool {
    [
        "DEFAULT",
        "GENERATED",
        "AS",
        "CONSTRAINT",
        "NOT",
        "NULL",
        "PRIMARY",
        "UNIQUE",
        "CHECK",
        "REFERENCES",
        "COLLATE",
        "ENABLE",
        "DISABLE",
        "VISIBLE",
        "INVISIBLE",
        "ENCRYPT",
    ]
    .iter()
    .any(|word| keyword(tokens, index, word))
}

fn alter_definitions(tokens: &[TokenWithSpan]) -> Result<Vec<&[TokenWithSpan]>> {
    if is_token(tokens, 0, Token::LParen) {
        let end = group_end(tokens, 0)?;
        if end + 1 != tokens.len() {
            return Err(FINAL_DEFINITION.into());
        }
        definitions(&tokens[1..end])
    } else {
        definitions(tokens)
    }
}

fn definitions(tokens: &[TokenWithSpan]) -> Result<Vec<&[TokenWithSpan]>> {
    let mut start = 0;
    let mut parts = Vec::new();
    for end in top_level(tokens)
        .filter(|&index| is_token(tokens, index, Token::Comma))
        .chain(std::iter::once(tokens.len()))
    {
        if end == start {
            return Err("Oracle DDL의 열 또는 제약 정의를 확인하세요.".into());
        }
        parts.push(&tokens[start..end]);
        start = end + 1;
    }
    Ok(parts)
}

fn name_end(tokens: &[TokenWithSpan], start: usize) -> Option<usize> {
    let word = |index| {
        matches!(
            tokens.get(index).map(|token: &TokenWithSpan| &token.token),
            Some(Token::Word(_))
        )
    };
    if !word(start) {
        return None;
    }
    let mut end = start + 1;
    while is_token(tokens, end, Token::Period) {
        if !word(end + 1) {
            return None;
        }
        end += 2;
    }
    Some(end)
}

fn group_end(tokens: &[TokenWithSpan], start: usize) -> Result<usize> {
    if !is_token(tokens, start, Token::LParen) {
        return Err("Oracle DDL에서 괄호로 묶은 열 정의를 찾을 수 없습니다.".into());
    }
    let inside = &tokens[start + 1..];
    top_level(inside)
        .find(|&index| is_token(inside, index, Token::RParen))
        .map(|position| start + position + 1)
        .ok_or_else(|| "Oracle DDL에서 닫히지 않은 괄호를 발견했습니다.".into())
}

fn top_level(tokens: &[TokenWithSpan]) -> impl Iterator<Item = usize> + '_ {
    let mut depth = 0usize;
    tokens.iter().enumerate().filter_map(move |(index, item)| {
        let outside = depth == 0;
        match item.token {
            Token::LParen => depth += 1,
            Token::RParen => depth = depth.saturating_sub(1),
            _ => {}
        }
        outside.then_some(index)
    })
}

fn keywords(tokens: &[TokenWithSpan], start: usize, words: &[&str]) -> bool {
    words
        .iter()
        .enumerate()
        .all(|(index, word)| keyword(tokens, start + index, word))
}

fn keyword(tokens: &[TokenWithSpan], index: usize, expected: &str) -> bool {
    matches!(tokens.get(index).map(|token| &token.token), Some(Token::Word(word))
        if word.quote_style.is_none() && word.value.eq_ignore_ascii_case(expected))
}

fn is_token(tokens: &[TokenWithSpan], index: usize, expected: Token) -> bool {
    tokens
        .get(index)
        .is_some_and(|token| token.token == expected)
}

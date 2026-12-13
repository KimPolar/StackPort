use super::{
    bounded_default, column_mut, key_candidates, object_name, parser_error, tokenizer_error,
    Catalog, DdlName, STATEMENT_LIMIT,
};
use crate::{
    model_ddl_export::{check_expression, engine_dialect, sql_server_model_exported_body},
    schema_diagram::DiagramColumn,
    schema_model::{ModelIdentity, COLUMN_COMMENT_LIMIT, DEFAULT_SQL_LIMIT},
    sql_server::split_tsql_batches,
    ModelEngine, Result,
};
use sqlparser::{
    ast::{DataType, Expr, IdentityPropertyFormatKind, IdentityPropertyKind, Statement, Use},
    parser::Parser,
    tokenizer::{Token, TokenWithSpan, Tokenizer},
};

const ENGINE: ModelEngine = ModelEngine::SqlServer;

pub(super) fn declared_type(data_type: &DataType) -> String {
    if let DataType::Custom(name, arguments) = data_type {
        if let [part] = name.0.as_slice() {
            if let Some(name) = part.as_ident() {
                // SSMS brackets native names and their type parameters separately.
                let simple = name.value.to_ascii_lowercase();
                if matches!(
                    simple.as_str(),
                    "bigint"
                        | "binary"
                        | "bit"
                        | "char"
                        | "date"
                        | "datetime"
                        | "datetime2"
                        | "datetimeoffset"
                        | "decimal"
                        | "float"
                        | "int"
                        | "money"
                        | "nchar"
                        | "numeric"
                        | "nvarchar"
                        | "real"
                        | "smalldatetime"
                        | "smallint"
                        | "smallmoney"
                        | "time"
                        | "tinyint"
                        | "varbinary"
                        | "varchar"
                ) {
                    return if arguments.is_empty() {
                        simple
                    } else {
                        format!("{simple}({})", arguments.join(", "))
                    };
                }
            }
        }
    }
    data_type.to_string()
}

pub(super) fn apply_identity(column: &mut DiagramColumn, identity: IdentityPropertyKind) -> usize {
    let IdentityPropertyKind::Identity(identity) = identity else {
        return 1;
    };
    let standard = match identity.parameters {
        None => true,
        Some(IdentityPropertyFormatKind::FunctionCall(args)) => {
            args.seed.to_string().parse::<i64>() == Ok(1)
                && args.increment.to_string().parse::<i64>() == Ok(1)
        }
        _ => false,
    };
    column.not_null = true;
    if standard && identity.order.is_none() {
        column.identity = Some(ModelIdentity::ByDefault);
        0
    } else {
        column.has_unmodeled_options = Some(true);
        1
    }
}

pub(super) fn set_default(column: &mut DiagramColumn, expression: &Expr, named: bool) -> usize {
    let value = bounded_default(expression);
    if value.chars().count() > DEFAULT_SQL_LIMIT
        || check_expression(&value, ENGINE, engine_dialect(ENGINE)).is_none()
    {
        column.has_unmodeled_options = Some(true);
        return 1;
    }
    column.default_sql = Some(value);
    usize::from(named)
}

fn lex(source: &str, first_line: u32) -> Result<Vec<TokenWithSpan>> {
    let mut tokens = Tokenizer::new(engine_dialect(ENGINE), source)
        .tokenize_with_location()
        .map_err(|mut error| {
            error.location.line += u64::from(first_line - 1);
            tokenizer_error(error)
        })?;
    tokens.retain(|token| !matches!(token.token, Token::Whitespace(_)));
    for token in &mut tokens {
        token.span.start.line += u64::from(first_line - 1);
        token.span.end.line += u64::from(first_line - 1);
    }
    Ok(tokens)
}

fn parser(mut tokens: Vec<TokenWithSpan>) -> Parser<'static> {
    for token in &mut tokens {
        // sqlparser reads escaped brackets but its AST formatter emits the identifier verbatim.
        if let Token::Word(word) = &mut token.token {
            if word.quote_style == Some('[') {
                word.value = word.value.replace(']', "]]");
            }
        }
    }
    Parser::new(engine_dialect(ENGINE))
        .with_recursion_limit(48)
        .with_tokens_with_locations(tokens)
}

fn word(tokens: &[TokenWithSpan], index: usize) -> Option<&str> {
    match &tokens.get(index)?.token {
        Token::Word(word) => Some(&word.value),
        _ => None,
    }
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

fn literal(token: &TokenWithSpan) -> Option<&str> {
    match &token.token {
        Token::NationalStringLiteral(value) | Token::SingleQuotedString(value) => Some(value),
        _ => None,
    }
}

fn after_name(tokens: &[TokenWithSpan], start: usize) -> Option<usize> {
    word(tokens, start)?;
    let mut next = start + 1;
    while is_token(tokens, next, Token::Period) {
        word(tokens, next + 1)?;
        next += 2;
    }
    Some(next)
}

fn top_level(tokens: &[TokenWithSpan]) -> impl Iterator<Item = usize> + '_ {
    let mut depth = 0usize;
    tokens.iter().enumerate().filter_map(move |(index, token)| {
        let outside = depth == 0;
        match token.token {
            Token::LParen => depth += 1,
            Token::RParen => depth = depth.saturating_sub(1),
            _ => {}
        }
        outside.then_some(index)
    })
}

fn after_group(tokens: &[TokenWithSpan], start: usize) -> Option<usize> {
    if !is_token(tokens, start, Token::LParen) {
        return None;
    }
    let end = top_level(&tokens[start + 1..])
        .find(|offset| is_token(tokens, start + 1 + offset, Token::RParen))?;
    Some(start + end + 2)
}

fn drop_storage(tokens: &[TokenWithSpan], mut start: usize, removed: &mut [bool]) -> usize {
    let mut omitted = 0;
    loop {
        let end = if keyword(tokens, start, "WITH") {
            after_group(tokens, start + 1)
        } else if ["ON", "TEXTIMAGE_ON", "FILESTREAM_ON"]
            .iter()
            .any(|name| keyword(tokens, start, name))
        {
            after_name(tokens, start + 1).map(|name| after_group(tokens, name).unwrap_or(name))
        } else {
            None
        };
        let Some(end) = end else { break };
        removed[start..end].fill(true);
        omitted += 1;
        start = end;
    }
    omitted
}

fn drop_key_options(tokens: &[TokenWithSpan], removed: &mut [bool]) -> usize {
    let constraint = if keyword(tokens, 0, "CONSTRAINT") && word(tokens, 1).is_some() {
        2
    } else {
        0
    };
    let index_style =
        if keyword(tokens, constraint, "PRIMARY") && keyword(tokens, constraint + 1, "KEY") {
            constraint + 2
        } else if keyword(tokens, constraint, "UNIQUE") {
            constraint + 1
        } else {
            return 0;
        };
    let clustered =
        keyword(tokens, index_style, "CLUSTERED") || keyword(tokens, index_style, "NONCLUSTERED");
    if clustered {
        removed[index_style] = true;
    }
    let after = after_group(tokens, index_style + usize::from(clustered));
    usize::from(clustered) + after.map_or(0, |start| drop_storage(tokens, start, removed))
}

fn normalize(tokens: &[TokenWithSpan], omitted: &mut usize) -> Vec<TokenWithSpan> {
    let mut removed = vec![false; tokens.len()];
    if keyword(tokens, 0, "CREATE") && keyword(tokens, 1, "TABLE") {
        if let Some(open) = after_name(tokens, 2) {
            if let Some(end) = after_group(tokens, open) {
                let fields = &tokens[open + 1..end - 1];
                let mut left = 0;
                for right in top_level(fields)
                    .filter(|&index| is_token(fields, index, Token::Comma))
                    .chain([fields.len()])
                {
                    let field = &fields[left..right];
                    let markers = &mut removed[open + 1 + left..open + 1 + right];
                    *omitted += drop_key_options(field, markers);
                    if let Some(start) = top_level(field).find(|&index| {
                        keyword(field, index, "NOT")
                            && keyword(field, index + 1, "FOR")
                            && keyword(field, index + 2, "REPLICATION")
                    }) {
                        markers[start..start + 3].fill(true);
                        *omitted += 1;
                    }
                    left = right + 1;
                }
                *omitted += drop_storage(tokens, end, &mut removed);
            }
        }
    }
    if keyword(tokens, 0, "CREATE") {
        let style = 1 + usize::from(keyword(tokens, 1, "UNIQUE"));
        let clustered = keyword(tokens, style, "CLUSTERED");
        let explicit_style = clustered || keyword(tokens, style, "NONCLUSTERED");
        let index = style + usize::from(explicit_style);
        if keyword(tokens, index, "INDEX") && keyword(tokens, index + 2, "ON") {
            if explicit_style {
                removed[style] = true;
            }
            *omitted += usize::from(clustered);
            if let Some(end) =
                after_name(tokens, index + 3).and_then(|open| after_group(tokens, open))
            {
                if let Some(options) =
                    top_level(&tokens[end..])
                        .map(|index| end + index)
                        .find(|&index| {
                            keyword(tokens, index, "WITH")
                                || keyword(tokens, index, "ON")
                                || keyword(tokens, index, "FILESTREAM_ON")
                        })
                {
                    *omitted += drop_storage(tokens, options, &mut removed);
                }
            }
        }
    }
    if keyword(tokens, 0, "ALTER") && keyword(tokens, 1, "TABLE") {
        if let Some(mut next) = after_name(tokens, 2) {
            if keyword(tokens, next, "WITH")
                && (keyword(tokens, next + 1, "CHECK") || keyword(tokens, next + 1, "NOCHECK"))
            {
                *omitted += usize::from(keyword(tokens, next + 1, "NOCHECK"));
                removed[next..next + 2].fill(true);
                next += 2;
            }
            if keyword(tokens, next, "ADD") {
                *omitted += drop_key_options(&tokens[next + 1..], &mut removed[next + 1..]);
            }
        }
    }
    tokens
        .iter()
        .zip(removed)
        .filter_map(|(token, remove)| (!remove).then(|| token.clone()))
        .collect()
}

fn position(catalog: &Catalog, name: &DdlName) -> Option<usize> {
    key_candidates(name, &catalog.search_path, ENGINE)
        .into_iter()
        .find_map(|key| catalog.by_name.get(&key).copied())
}

fn alter_default(tokens: &[TokenWithSpan], catalog: &mut Catalog) -> Result<bool> {
    if !keyword(tokens, 0, "ALTER") || !keyword(tokens, 1, "TABLE") {
        return Ok(false);
    }
    let Some(after_table) = after_name(tokens, 2) else {
        return Ok(false);
    };
    if keyword(tokens, after_table, "CHECK") && keyword(tokens, after_table + 1, "CONSTRAINT") {
        return Ok(true);
    }
    let constraint = after_table + 1;
    let named = keyword(tokens, constraint, "CONSTRAINT") && word(tokens, constraint + 1).is_some();
    let default = constraint + if named { 2 } else { 0 };
    if !keyword(tokens, after_table, "ADD") || !keyword(tokens, default, "DEFAULT") {
        return Ok(false);
    }
    let Some(for_column) = top_level(&tokens[default + 1..])
        .map(|index| default + 1 + index)
        .find(|&index| keyword(tokens, index, "FOR"))
    else {
        return Ok(false);
    };
    let Some(column) = word(tokens, for_column + 1).filter(|_| for_column + 2 == tokens.len())
    else {
        return Ok(false);
    };
    let line = Some(tokens[0].span.start.line);
    let name = parser(tokens[2..after_table].to_vec())
        .parse_object_name(false)
        .map_err(|error| parser_error(error, line))?;
    let Some(position) = position(catalog, &object_name(&name, ENGINE)?) else {
        catalog.ignored += 1;
        return Ok(true);
    };
    let mut value = parser(tokens[default + 1..for_column].to_vec());
    let expression = value
        .parse_expr()
        .map_err(|error| parser_error(error, line))?;
    value
        .expect_token(&Token::EOF)
        .map_err(|error| parser_error(error, line))?;
    let column = column_mut(&mut catalog.tables[position], column, ENGINE)
        .ok_or("SQL Server DEFAULT 제약에 지정한 열을 찾을 수 없습니다.")?;
    if column.default_sql.is_some() {
        return Err("같은 열에 DEFAULT 제약이 여러 번 선언되었습니다.".into());
    }
    catalog.omitted += set_default(column, &expression, named);
    Ok(true)
}

fn exec_args(tokens: &[TokenWithSpan], procedure: &str) -> Option<usize> {
    if !keyword(tokens, 0, "EXEC") && !keyword(tokens, 0, "EXECUTE") {
        return None;
    }
    match after_name(tokens, 1)? {
        2 if word(tokens, 1)?.eq_ignore_ascii_case(procedure) => Some(2),
        4 if word(tokens, 1)?.eq_ignore_ascii_case("sys")
            && word(tokens, 3)?.eq_ignore_ascii_case(procedure) =>
        {
            Some(4)
        }
        _ => None,
    }
}

fn column_comment(tokens: &[TokenWithSpan], catalog: &mut Catalog) -> Option<()> {
    let start = exec_args(tokens, "sp_addextendedproperty")?;
    let names = [
        "@name",
        "@value",
        "@level0type",
        "@level0name",
        "@level1type",
        "@level1name",
        "@level2type",
        "@level2name",
    ];
    let mut args = [None; 8];
    for (index, part) in tokens[start..]
        .split(|token| token.token == Token::Comma)
        .enumerate()
    {
        let (slot, value) = match part {
            [value] => (index, literal(value)?),
            [name, equals, value]
                if equals.token == Token::Eq && matches!(&name.token, Token::Word(_)) =>
            {
                let name = word(part, 0)?;
                (
                    names
                        .iter()
                        .position(|key| key.eq_ignore_ascii_case(name))?,
                    literal(value)?,
                )
            }
            _ => return None,
        };
        if args.get_mut(slot)?.replace(value).is_some() {
            return None;
        }
    }
    let [Some(kind), Some(comment), Some(schema_type), Some(schema), Some(table_type), Some(table), Some(column_type), Some(column)] =
        args
    else {
        return None;
    };
    if !kind.eq_ignore_ascii_case("MS_Description")
        || !schema_type.eq_ignore_ascii_case("SCHEMA")
        || !table_type.eq_ignore_ascii_case("TABLE")
        || !column_type.eq_ignore_ascii_case("COLUMN")
    {
        return None;
    }
    let name = DdlName {
        schema: Some(schema.into()),
        name: table.into(),
    };
    let column = match position(catalog, &name)
        .and_then(|index| column_mut(&mut catalog.tables[index], column, ENGINE))
    {
        Some(column) => column,
        None => {
            catalog.ignored += 1;
            return Some(());
        }
    };
    if comment.chars().count() > COLUMN_COMMENT_LIMIT
        || comment.encode_utf16().count() > 3_750
        || comment.contains('\0')
    {
        catalog.omitted += 1;
    } else {
        column.comment = Some(comment.into());
    }
    Some(())
}

struct Import<'a> {
    catalog: &'a mut Catalog,
    statements: usize,
    database: Option<DdlName>,
}

impl Import<'_> {
    fn count(&mut self) -> Result<()> {
        self.statements += 1;
        if self.statements > STATEMENT_LIMIT {
            return Err("DDL 파일은 최대 4,096개 SQL 문장까지 분석할 수 있습니다.".into());
        }
        Ok(())
    }

    fn batch(&mut self, text: &str, first_line: u32, generated: bool) -> Result<()> {
        let tokens = lex(text, first_line)?;
        let object_kind = if keyword(&tokens, 1, "OR") && keyword(&tokens, 2, "ALTER") {
            3
        } else {
            1
        };
        if (keyword(&tokens, 0, "CREATE") || keyword(&tokens, 0, "ALTER"))
            && ["PROC", "PROCEDURE", "FUNCTION", "TRIGGER"]
                .iter()
                .any(|name| keyword(&tokens, object_kind, name))
        {
            self.count()?;
            self.catalog.ignored += 1;
            return Ok(());
        }
        for statement in tokens
            .split(|token| token.token == Token::SemiColon)
            .filter(|tokens| !tokens.is_empty())
        {
            self.count()?;
            self.statement(statement, generated)?;
        }
        Ok(())
    }

    fn statement(&mut self, tokens: &[TokenWithSpan], generated: bool) -> Result<()> {
        if generated {
            let schema = keyword(tokens, 0, "IF")
                && keyword(tokens, 1, "SCHEMA_ID")
                && is_token(tokens, 2, Token::LParen)
                && tokens.get(3).and_then(literal).is_some()
                && is_token(tokens, 4, Token::RParen)
                && keyword(tokens, 5, "IS")
                && keyword(tokens, 6, "NULL");
            let exec = if schema { &tokens[7..] } else { tokens };
            if let Some(start) = exec_args(exec, "sp_executesql") {
                if exec.len() == start + 1 {
                    if let Some(sql) = literal(&exec[start]) {
                        return self.batch(sql, exec[start].span.start.line as u32, false);
                    }
                }
            }
        }
        if column_comment(tokens, self.catalog).is_some() || alter_default(tokens, self.catalog)? {
            return Ok(());
        }
        if ["IF", "WHILE", "BEGIN", "END", "ELSE"]
            .iter()
            .any(|name| keyword(tokens, 0, name))
        {
            return Err("조건이나 반복문으로 테이블 정의를 바꾸는 SQL은 최종 CREATE TABLE 정의로 가져오세요.".into());
        }
        let last_line = tokens.last().map(|token| token.span.end.line);
        let tokens = normalize(tokens, &mut self.catalog.omitted);
        for statement in parser(tokens)
            .parse_statements()
            .map_err(|error| parser_error(error, last_line))?
        {
            if let Statement::Use(Use::Database(database) | Use::Object(database)) = statement {
                let database = object_name(&database, ENGINE)?;
                if database.schema.is_some()
                    || (!self.catalog.tables.is_empty()
                        && self
                            .database
                            .as_ref()
                            .is_none_or(|previous| previous.name != database.name))
                {
                    return Err("SQL Server DDL 파일 하나에는 같은 데이터베이스의 테이블 정의를 담아 주세요.".into());
                }
                self.database = Some(database);
            } else {
                self.catalog.read(statement)?;
            }
        }
        Ok(())
    }
}

pub(super) fn read(text: &str, catalog: &mut Catalog) -> Result<()> {
    let exported = sql_server_model_exported_body(text);
    let (text, first_line) = exported.unwrap_or((text, 1));
    let mut import = Import {
        catalog,
        statements: 0,
        database: None,
    };
    for batch in split_tsql_batches(text, first_line)? {
        if batch.repeat != 1 {
            return Err("SQL Server 모델용 DDL 파일의 GO는 반복 횟수 1로 지정하세요.".into());
        }
        import.batch(batch.sql, batch.first_line, exported.is_some())?;
    }
    Ok(())
}

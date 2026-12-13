use super::{
    add_column, add_constraint, column_mut, index_columns, key_candidates, name_part, object_name,
    parser_error, Catalog, DdlConstraint, DdlIndex, DdlIndexColumn, TableSpec, STATEMENT_LIMIT,
    TABLE_LIMIT,
};
use crate::{
    schema_model::{ModelIdentity, SnowflakeIdentity, COLUMN_COMMENT_LIMIT, DEFAULT_SQL_LIMIT},
    snowflake::valid_identifier,
    ModelEngine, Result,
};
use sqlparser::{
    ast::{
        AlterTableOperation, CheckConstraint, ColumnDef, ColumnOption, CommentObject, CreateTable,
        CreateTableOptions, Ident, IdentityPropertyFormatKind, IdentityPropertyKind,
        IdentityPropertyOrder, ObjectName, Statement, TableConstraint,
    },
    keywords::Keyword,
    parser::{Parser, ParserError},
    tokenizer::{Token, TokenWithSpan},
};
use std::collections::{BTreeSet, VecDeque};

mod syntax;
use syntax::{
    definitions, group_end, keyword, line, name_prefix, parse, starts, top_level, Source, Tokens,
};

const ENGINE: ModelEngine = ModelEngine::Snowflake;
const FINAL_DEFINITION: &str = "모델에 반영할 수 없는 Snowflake 구조 변경이 있습니다. 최종 테이블 정의가 담긴 SQL 파일을 선택하세요.";
const ONE_DATABASE: &str = "Snowflake 물리 모델에 가져올 SQL을 데이터베이스별로 나누세요.";

pub(super) fn read(text: &str, catalog: &mut Catalog) -> Result<()> {
    let source = Source::new(text);
    let tokens = source.tokens()?;
    let mut file = DdlFile {
        source,
        database: None,
    };
    let statements = tokens
        .split(|token| token.token == Token::SemiColon)
        .filter(|part| !part.is_empty());
    for (index, statement) in statements.enumerate() {
        if index >= STATEMENT_LIMIT {
            return Err("DDL 파일은 최대 4,096개 SQL 문장까지 분석할 수 있습니다.".into());
        }
        file.statement(catalog, statement).map_err(|error| {
            format!(
                "Snowflake DDL 파일 {}행. {error}",
                line(statement).unwrap_or(1)
            )
        })?;
    }
    Ok(())
}

struct DdlFile<'a> {
    source: Source<'a>,
    database: Option<String>,
}

impl DdlFile<'_> {
    fn database(&mut self, identifier: String) -> Result<()> {
        if self
            .database
            .as_ref()
            .is_some_and(|database| database != &identifier)
        {
            return Err(ONE_DATABASE.into());
        }
        self.database = Some(identifier);
        Ok(())
    }

    fn normalize_name(&mut self, name: &mut ObjectName) -> Result<()> {
        for part in &name.0 {
            identifier(
                part.as_ident()
                    .ok_or("Snowflake 객체의 고정 식별자를 사용하세요.")?,
            )?;
        }
        if let [database, _, _] = name.0.as_slice() {
            self.database(identifier(
                database.as_ident().expect("identifier checked"),
            )?)?;
            name.0.remove(0);
        }
        Ok(())
    }

    fn scope(
        &mut self,
        catalog: &mut Catalog,
        ObjectName(parts): ObjectName,
        schema: bool,
    ) -> Result<()> {
        let parts = parts
            .iter()
            .map(|part| {
                identifier(
                    part.as_ident()
                        .ok_or("고정된 Snowflake 스키마 또는 데이터베이스 이름을 사용하세요.")?,
                )
            })
            .collect::<Result<Vec<_>>>()?;
        let schema = match (schema, parts.as_slice()) {
            (true, [schema]) => schema.clone(),
            (true, [db, schema]) => {
                self.database(db.clone())?;
                schema.clone()
            }
            (false, [db]) => {
                self.database(db.clone())?;
                "PUBLIC".into()
            }
            _ => {
                return Err(
                    "Snowflake USE 범위에 사용할 데이터베이스 또는 스키마 이름을 확인하세요."
                        .into(),
                )
            }
        };
        catalog.search_path = vec![schema];
        Ok(())
    }

    fn statement(&mut self, catalog: &mut Catalog, tokens: Tokens<'_>) -> Result<()> {
        if starts(tokens, &["USE"])
            && !["ROLE", "SECONDARY", "WAREHOUSE"]
                .iter()
                .any(|word| keyword(tokens.get(1), word))
        {
            let explicit_schema = keyword(tokens.get(1), "SCHEMA");
            let explicit_database = keyword(tokens.get(1), "DATABASE");
            let offset = if explicit_schema || explicit_database {
                2
            } else {
                1
            };
            let name = parse(&tokens[offset..], |parser| parser.parse_object_name(false))?;
            let schema = explicit_schema || !explicit_database && name.0.len() == 2;
            return self.scope(catalog, name, schema);
        }
        if starts(tokens, &["ALTER", "TABLE"]) {
            return self.alter_table(catalog, tokens);
        }
        if starts(tokens, &["DROP", "INDEX"]) {
            return self.drop_index(catalog, &tokens[2..]);
        }
        if (starts(tokens, &["ALTER", "SCHEMA"]) || starts(tokens, &["ALTER", "DATABASE"]))
            && top_level(tokens)?.into_iter().any(|index| {
                ["RENAME", "SWAP"]
                    .iter()
                    .any(|word| keyword(tokens.get(index), word))
            })
        {
            return Err(FINAL_DEFINITION.into());
        }
        if starts(tokens, &["COMMENT", "ON", "COLUMN"]) {
            return self.comment_column(catalog, tokens);
        }
        if starts(tokens, &["ALTER", "SESSION"])
            && tokens
                .iter()
                .any(|token| keyword(Some(token), "QUOTED_IDENTIFIERS_IGNORE_CASE"))
        {
            if tokens.len() == 6
                && starts(
                    tokens,
                    &["ALTER", "SESSION", "SET", "QUOTED_IDENTIFIERS_IGNORE_CASE"],
                )
                && tokens[4].token == Token::Eq
                && keyword(tokens.get(5), "FALSE")
            {
                return Ok(());
            }
            return Err("따옴표 식별자의 대소문자 규칙이 바뀌는 SQL은 스키마 정의만 있는 파일로 가져오세요.".into());
        }
        if ["DROP", "UNDROP", "RENAME"]
            .iter()
            .any(|word| keyword(tokens.first(), word))
            && tokens.iter().skip(1).take(2).any(|token| {
                ["TABLE", "DATABASE", "SCHEMA", "INDEX"]
                    .iter()
                    .any(|word| keyword(Some(token), word))
            })
        {
            return Err(FINAL_DEFINITION.into());
        }
        if ["DECLARE", "END", "IF", "FOR", "WHILE", "LOOP", "REPEAT"]
            .iter()
            .any(|word| keyword(tokens.first(), word))
            || (starts(tokens, &["BEGIN"])
                && tokens.len() > 1
                && !starts(tokens, &["BEGIN", "TRANSACTION"])
                && !starts(tokens, &["BEGIN", "WORK"]))
        {
            return Err(
                "Snowflake 스크립팅 블록의 테이블 정의를 일반 DDL 문장으로 준비하세요.".into(),
            );
        }
        if starts(tokens, &["CREATE"]) {
            let replace = starts(&tokens[1..], &["OR", "REPLACE"]);
            let kind = if replace { 3 } else { 1 };
            let tail = &tokens[kind..];
            if starts(tail, &["OR", "ALTER", "TABLE"]) {
                return Err(FINAL_DEFINITION.into());
            }
            if starts(tail, &["INDEX"]) {
                return self.create_index(catalog, &tail[1..], replace);
            }
            if starts(tail, &["SCHEMA"]) {
                let (name, consumed) = table_name_prefix(&tail[1..])?;
                self.scope(catalog, name, true)?;
                if replace
                    && catalog.tables.iter().any(|table| {
                        table.name.schema.as_deref()
                            == catalog.search_path.first().map(String::as_str)
                    })
                {
                    return Err(FINAL_DEFINITION.into());
                }
                catalog.omitted += usize::from(1 + consumed < tail.len());
                return Ok(());
            }
            if starts(tail, &["DATABASE"]) {
                if replace && !catalog.tables.is_empty() {
                    return Err(FINAL_DEFINITION.into());
                }
                let Statement::CreateDatabase { db_name, .. } =
                    parse(tokens, Parser::parse_statement)?
                else {
                    return Err("Snowflake 데이터베이스 이름을 읽을 수 없습니다.".into());
                };
                let [part] = db_name.0.as_slice() else {
                    return Err(ONE_DATABASE.into());
                };
                self.database(identifier(part.as_ident().ok_or(ONE_DATABASE)?)?)?;
                catalog.search_path = vec!["PUBLIC".into()];
                return Ok(());
            }
            if let Some(table) = tail
                .iter()
                .take(4)
                .position(|token| keyword(Some(token), "TABLE"))
            {
                let modifiers = &tail[..table];
                if modifiers.iter().all(|token| {
                    [
                        "HYBRID",
                        "TRANSIENT",
                        "TEMP",
                        "TEMPORARY",
                        "LOCAL",
                        "GLOBAL",
                        "VOLATILE",
                    ]
                    .iter()
                    .any(|word| keyword(Some(token), word))
                }) {
                    let hybrid = starts(modifiers, &["HYBRID"]);
                    return self.create_table(catalog, tokens, kind, kind + table, hybrid);
                }
                if modifiers.iter().any(|token| {
                    ["DYNAMIC", "ICEBERG", "EXTERNAL", "EVENT", "INTERACTIVE"]
                        .iter()
                        .any(|word| keyword(Some(token), word))
                }) {
                    let mut name = table_name_prefix(&tail[table + 1..])?.0;
                    self.normalize_name(&mut name)?;
                    let name = object_name(&name, ENGINE)?;
                    if catalog
                        .by_name
                        .contains_key(&key_candidates(&name, &catalog.search_path, ENGINE)[0])
                    {
                        return Err(FINAL_DEFINITION.into());
                    }
                    catalog.ignored += 1;
                    return Ok(());
                }
            }
        }
        catalog.ignored += 1;
        Ok(())
    }

    fn create_table(
        &mut self,
        catalog: &mut Catalog,
        tokens: Tokens<'_>,
        kind: usize,
        table_word: usize,
        hybrid: bool,
    ) -> Result<()> {
        let (mut name, consumed) = table_name_prefix(&tokens[table_word + 1..])?;
        self.normalize_name(&mut name)?;
        let mut name = object_name(&name, ENGINE)?;
        name.schema
            .get_or_insert_with(|| catalog.search_path[0].clone());
        let key = key_candidates(&name, &catalog.search_path, ENGINE).remove(0);
        let mut body = table_word + 1 + consumed;
        if starts(&tokens[body..], &["COPY", "GRANTS"]) {
            body += 2;
        }
        if tokens
            .get(body)
            .is_none_or(|token| token.token != Token::LParen)
        {
            if ["AS", "LIKE", "CLONE"]
                .iter()
                .any(|word| keyword(tokens.get(body), word))
                && !catalog.by_name.contains_key(&key)
            {
                catalog.ignored += 1;
                return Ok(());
            }
            return Err(FINAL_DEFINITION.into());
        }
        let end = body + group_end(&tokens[body..])?;
        let mut normalized = Vec::new();
        normalized.extend_from_slice(&tokens[..if hybrid { kind } else { table_word }]);
        normalized.extend_from_slice(&tokens[table_word..=body]);
        let mut indexes = Vec::new();
        let mut raw_columns = VecDeque::new();
        let mut raw_constraints = VecDeque::new();
        let mut omitted = 0;
        for part in definitions(&tokens[body + 1..end])? {
            if hybrid && starts(part, &["INDEX"]) {
                if let Ok(index) = inline_index(&part[1..]) {
                    indexes.push(index);
                    continue;
                }
            }
            let constraint = is_constraint(part);
            let part = if constraint {
                trim_constraint_options(part, &mut omitted)
            } else {
                part
            };
            if !(raw_columns.is_empty() && raw_constraints.is_empty()) {
                normalized.push(TokenWithSpan::wrap(Token::Comma));
            }
            normalized.extend_from_slice(part);
            if constraint {
                raw_constraints.push_back(part);
            } else {
                raw_columns.push_back(part);
            }
        }
        normalized.extend_from_slice(&tokens[end..]);
        let Statement::CreateTable(table) = parse(&normalized, Parser::parse_statement)? else {
            return Err("Snowflake CREATE TABLE의 열 정의를 읽을 수 없습니다.".into());
        };
        if table.query.is_some() || table.like.is_some() || table.clone.is_some() {
            if catalog.by_name.contains_key(&key) {
                return Err(FINAL_DEFINITION.into());
            }
            catalog.ignored += 1;
            return Ok(());
        }
        if catalog.by_name.contains_key(&key) {
            return if table.if_not_exists {
                Ok(())
            } else {
                Err(FINAL_DEFINITION.into())
            };
        }
        if catalog.tables.len() >= TABLE_LIMIT {
            return Err("DDL 파일에서 최대 512개 테이블을 가져올 수 있습니다.".into());
        }
        if table.columns.len() != raw_columns.len()
            || table.constraints.len() != raw_constraints.len()
            || table.columns.is_empty()
        {
            return Err("Snowflake 테이블에서 확정된 열과 제약 정의를 찾을 수 없습니다.".into());
        }
        omitted += table_options(&table);
        let mut spec = TableSpec {
            name,
            snowflake_hybrid: hybrid,
            columns: Vec::new(),
            foreign_keys: Vec::new(),
            primary_key_name: None,
            constraints: Vec::new(),
            indexes: Vec::new(),
        };
        for (column, raw) in table.columns.into_iter().zip(raw_columns) {
            omitted += self.column(&mut spec, column, raw, false, &catalog.search_path)?;
        }
        for (constraint, raw) in table.constraints.into_iter().zip(raw_constraints) {
            omitted += self.constraint(&mut spec, constraint, raw, &catalog.search_path)?;
        }
        for index in indexes {
            insert_index(&mut spec, index, false, false)?;
        }
        if hybrid
            && !spec
                .columns
                .iter()
                .any(|column| column.primary_key_position > 0)
        {
            return Err("Snowflake 하이브리드 테이블을 가져오려면 기본 키를 정의하세요.".into());
        }
        catalog.omitted += omitted;
        catalog.by_name.insert(key, catalog.tables.len());
        catalog.tables.push(spec);
        Ok(())
    }

    fn column(
        &mut self,
        table: &mut TableSpec,
        mut definition: ColumnDef,
        tokens: Tokens<'_>,
        if_not_exists: bool,
        search: &[String],
    ) -> Result<usize> {
        let name = identifier(&definition.name)?;
        if if_not_exists && column_mut(table, &name, ENGINE).is_some() {
            return Ok(0);
        }
        let mut omitted = 0;
        let mut default = None;
        let mut comment = None;
        let mut identity = None;
        let mut checks = Vec::new();
        let mut remaining = Vec::new();
        for option in definition.options {
            match option.option {
                ColumnOption::Default(_) => default = Some(self.default(tokens)?),
                ColumnOption::Comment(value) => comment = Some(value),
                ColumnOption::Identity(value) => identity = Some(identity_options(value)?),
                ColumnOption::Check(mut rule) => {
                    rule.name = option.name.or(rule.name);
                    checks.push(rule);
                }
                ColumnOption::ForeignKey(mut key) => {
                    self.normalize_name(&mut key.foreign_table)?;
                    remaining.push(sqlparser::ast::ColumnOptionDef {
                        name: option.name,
                        option: ColumnOption::ForeignKey(key),
                    });
                }
                ColumnOption::Unique(mut key) => {
                    omitted += usize::from(key.characteristics.take().is_some());
                    remaining.push(sqlparser::ast::ColumnOptionDef {
                        name: option.name,
                        option: ColumnOption::Unique(key),
                    });
                }
                _ => remaining.push(option),
            }
        }
        if identity.is_some() && default.is_some() {
            return Err("Snowflake 열에 기본값과 자동 증가를 함께 지정할 수 없습니다.".into());
        }
        definition.options = remaining;
        omitted += add_column(table, definition, if_not_exists, search, ENGINE)?;
        let column = table.columns.last_mut().expect("column inserted");
        column.default_sql = default;
        if let Some(value) = comment {
            if value.contains('\0') || value.chars().count() > COLUMN_COMMENT_LIMIT {
                omitted += 1;
            } else {
                column.comment = Some(value);
            }
        }
        if let Some(options) = identity {
            column.identity = Some(ModelIdentity::ByDefault);
            column.snowflake_identity = options;
        }
        let expressions = self.checks(tokens)?;
        if expressions.len() != checks.len() {
            return Err("Snowflake CHECK 조건을 찾을 수 없습니다.".into());
        }
        for (rule, expression) in checks.into_iter().zip(expressions) {
            omitted += add_check(table, rule, expression)?;
        }
        Ok(omitted)
    }

    fn constraint(
        &mut self,
        table: &mut TableSpec,
        mut constraint: TableConstraint,
        tokens: Tokens<'_>,
        search: &[String],
    ) -> Result<usize> {
        let mut omitted = 0;
        match &mut constraint {
            TableConstraint::ForeignKey(key) => self.normalize_name(&mut key.foreign_table)?,
            TableConstraint::Unique(key) => {
                omitted += usize::from(key.characteristics.take().is_some())
            }
            _ => {}
        }
        if let TableConstraint::Check(rule) = constraint {
            let mut expressions = self.checks(tokens)?;
            let expression = expressions
                .pop()
                .filter(|_| expressions.is_empty())
                .ok_or("Snowflake CHECK 조건을 찾을 수 없습니다.")?;
            return add_check(table, rule, expression);
        }
        Ok(omitted + add_constraint(table, constraint, search, ENGINE)?)
    }

    fn default(&self, tokens: Tokens<'_>) -> Result<String> {
        let start = top_level(tokens)?
            .into_iter()
            .find(|index| keyword(tokens.get(*index), "DEFAULT"))
            .ok_or("Snowflake DEFAULT 표현식을 찾을 수 없습니다.")?;
        if start + 1 == tokens.len() {
            return Err("Snowflake DEFAULT 표현식을 입력하세요.".into());
        }
        self.source
            .expression(&tokens[start + 1..])
            .map(|text| text.chars().take(DEFAULT_SQL_LIMIT + 1).collect())
    }

    fn checks(&self, tokens: Tokens<'_>) -> Result<Vec<String>> {
        top_level(tokens)?
            .into_iter()
            .filter(|index| {
                keyword(tokens.get(*index), "CHECK")
                    && tokens
                        .get(index + 1)
                        .is_some_and(|token| token.token == Token::LParen)
            })
            .map(|index| {
                let group = &tokens[index + 1..];
                let end = group_end(group)?;
                self.source.expression(&group[1..end])
            })
            .collect()
    }

    fn alter_table(&mut self, catalog: &mut Catalog, tokens: Tokens<'_>) -> Result<()> {
        let header = if starts(tokens, &["ALTER", "TABLE", "IF", "EXISTS"]) {
            4
        } else {
            2
        };
        let (mut name, consumed) = name_prefix(&tokens[header..])?;
        self.normalize_name(&mut name)?;
        let name = object_name(&name, ENGINE)?;
        let key = key_candidates(&name, &catalog.search_path, ENGINE).remove(0);
        let Some(&position) = catalog.by_name.get(&key) else {
            catalog.ignored += 1;
            return Ok(());
        };
        let operations = &tokens[header + consumed..];
        let table = &mut catalog.tables[position];
        if starts(operations, &["ALTER"]) || starts(operations, &["MODIFY"]) {
            catalog.omitted += self.modify_columns(table, &operations[1..])?;
            return Ok(());
        }
        let parts = definitions(operations)?;
        if parts.is_empty() {
            return Err(FINAL_DEFINITION.into());
        }
        for part in parts {
            let mut omitted = 0;
            let normalized = if starts(part, &["ADD"]) && is_constraint(&part[1..]) {
                trim_constraint_options(part, &mut omitted)
            } else {
                part
            };
            let operation = parse(normalized, Parser::parse_alter_table_operation)?;
            omitted += match operation {
                AlterTableOperation::AddConstraint {
                    constraint,
                    not_valid,
                } => {
                    usize::from(not_valid)
                        + self.constraint(table, constraint, part, &catalog.search_path)?
                }
                AlterTableOperation::AddColumn {
                    column_def,
                    if_not_exists,
                    column_position: None,
                    ..
                } => self.column(table, column_def, part, if_not_exists, &catalog.search_path)?,
                _ => return Err(FINAL_DEFINITION.into()),
            };
            catalog.omitted += omitted;
        }
        Ok(())
    }

    fn modify_columns(&self, table: &mut TableSpec, mut operations: Tokens<'_>) -> Result<usize> {
        if operations
            .first()
            .is_some_and(|token| token.token == Token::LParen)
        {
            let end = group_end(operations)?;
            if end + 1 != operations.len() {
                return Err(FINAL_DEFINITION.into());
            }
            operations = &operations[1..end];
        }
        let parts = definitions(operations)?;
        if parts.is_empty() {
            return Err(FINAL_DEFINITION.into());
        }
        let mut omitted = 0;
        for part in parts {
            let offset = usize::from(starts(part, &["COLUMN"]));
            let ident_tokens = part.get(offset..offset + 1).ok_or(FINAL_DEFINITION)?;
            let name = identifier(&parse(ident_tokens, Parser::parse_identifier)?)?;
            let column = column_mut(table, &name, ENGINE)
                .ok_or("ALTER TABLE에 지정한 Snowflake 열을 찾을 수 없습니다.")?;
            let option = &part[offset + 1..];
            match option.len() {
                2 if starts(option, &["NOT", "NULL"]) => column.not_null = true,
                3 if starts(option, &["SET", "NOT", "NULL"]) => column.not_null = true,
                3 if starts(option, &["DROP", "NOT", "NULL"]) => column.not_null = false,
                2 if starts(option, &["DROP", "DEFAULT"]) && column.identity.is_none() => {
                    column.default_sql = None
                }
                2 if starts(option, &["UNSET", "COMMENT"]) => column.comment = None,
                _ if starts(option, &["SET", "DEFAULT"]) && column.identity.is_none() => {
                    let sequence = parse(&option[2..], |parser| parser.parse_object_name(false))?;
                    if sequence.0.len() < 2
                        || !sequence
                            .0
                            .last()
                            .and_then(|part| part.as_ident())
                            .is_some_and(|part| {
                                part.quote_style.is_none()
                                    && part.value.eq_ignore_ascii_case("NEXTVAL")
                            })
                    {
                        return Err(FINAL_DEFINITION.into());
                    }
                    column.default_sql = Some(self.default(option)?);
                }
                _ if starts(option, &["COMMENT"]) => {
                    let comment = parse(&option[1..], Parser::parse_literal_string)?;
                    if comment.contains('\0') || comment.chars().count() > COLUMN_COMMENT_LIMIT {
                        column.comment = None;
                        omitted += 1;
                    } else {
                        column.comment = Some(comment);
                    }
                }
                _ => {
                    let offset = if starts(option, &["SET", "DATA", "TYPE"]) {
                        3
                    } else if starts(option, &["TYPE"]) {
                        1
                    } else if ["SET", "UNSET", "DROP", "RENAME"]
                        .iter()
                        .any(|word| keyword(option.first(), word))
                    {
                        return Err(FINAL_DEFINITION.into());
                    } else {
                        0
                    };
                    column.declared_type =
                        parse(&option[offset..], Parser::parse_data_type)?.to_string();
                }
            }
        }
        Ok(omitted)
    }

    fn comment_column(&mut self, catalog: &mut Catalog, tokens: Tokens<'_>) -> Result<()> {
        let Statement::Comment {
            object_type: CommentObject::Column,
            object_name: mut name,
            comment,
            if_exists,
        } = parse(tokens, Parser::parse_statement)?
        else {
            return Err(FINAL_DEFINITION.into());
        };
        let column = name
            .0
            .pop()
            .ok_or("Snowflake 주석의 열 이름을 확인하세요.")?;
        let column = identifier(
            column
                .as_ident()
                .ok_or("Snowflake 주석의 열 이름을 확인하세요.")?,
        )?;
        self.normalize_name(&mut name)?;
        let name = object_name(&name, ENGINE)?;
        let Some(&index) = catalog
            .by_name
            .get(&key_candidates(&name, &catalog.search_path, ENGINE)[0])
        else {
            catalog.ignored += 1;
            return Ok(());
        };
        let Some(column) = column_mut(&mut catalog.tables[index], &column, ENGINE) else {
            return if if_exists {
                Ok(())
            } else {
                Err("Snowflake 주석에 지정한 열을 찾을 수 없습니다.".into())
            };
        };
        if comment.as_ref().is_some_and(|value| {
            value.contains('\0') || value.chars().count() > COLUMN_COMMENT_LIMIT
        }) {
            column.comment = None;
            catalog.omitted += 1;
        } else {
            column.comment = comment;
        }
        Ok(())
    }

    fn create_index(
        &mut self,
        catalog: &mut Catalog,
        tokens: Tokens<'_>,
        replace: bool,
    ) -> Result<()> {
        let mut index = parse(tokens, |parser| parser.parse_create_index(false))?;
        self.normalize_name(&mut index.table_name)?;
        let table = object_name(&index.table_name, ENGINE)?;
        let Some(&position) = catalog
            .by_name
            .get(&key_candidates(&table, &catalog.search_path, ENGINE)[0])
        else {
            catalog.ignored += 1;
            return Ok(());
        };
        let table = &mut catalog.tables[position];
        if !table.snowflake_hybrid {
            catalog.omitted += 1;
            return Ok(());
        }
        let name = index
            .name
            .as_ref()
            .and_then(|name| match name.0.as_slice() {
                [part] => part.as_ident(),
                _ => None,
            })
            .ok_or("Snowflake 보조 인덱스에 테이블 안에서 고유한 이름을 지정하세요.")?;
        let name = identifier(name)?;
        let Some(columns) = index_columns(&index.columns, ENGINE) else {
            return Err(FINAL_DEFINITION.into());
        };
        if columns.iter().any(|column| column.descending)
            || index.predicate.is_some()
            || index.using.is_some()
        {
            return Err("Snowflake 보조 인덱스의 열 또는 INCLUDE 정의를 확인하세요.".into());
        }
        let include = index
            .include
            .iter()
            .map(identifier)
            .collect::<Result<_>>()?;
        insert_index(
            table,
            DdlIndex {
                name,
                columns,
                include,
                unique: false,
                where_sql: None,
            },
            index.if_not_exists,
            replace,
        )
    }

    fn drop_index(&mut self, catalog: &mut Catalog, tokens: Tokens<'_>) -> Result<()> {
        let if_exists = starts(tokens, &["IF", "EXISTS"]);
        let offset = if if_exists { 2 } else { 0 };
        let mut name = parse(&tokens[offset..], |parser| parser.parse_object_name(false))?;
        let index = name.0.pop().ok_or(FINAL_DEFINITION)?;
        let index = identifier(index.as_ident().ok_or(FINAL_DEFINITION)?)?;
        self.normalize_name(&mut name)?;
        let name = object_name(&name, ENGINE)?;
        let Some(&table) = catalog
            .by_name
            .get(&key_candidates(&name, &catalog.search_path, ENGINE)[0])
        else {
            catalog.ignored += 1;
            return Ok(());
        };
        let indexes = &mut catalog.tables[table].indexes;
        if let Some(position) = indexes.iter().position(|part| part.name == index) {
            indexes.remove(position);
        } else if !if_exists {
            return Err(FINAL_DEFINITION.into());
        }
        Ok(())
    }
}

fn identifier(ident: &Ident) -> Result<String> {
    let value = name_part(ident, ENGINE);
    if !valid_identifier(&value) || ident.quote_style.is_some_and(|quote| quote != '"') {
        return Err("Snowflake 식별자를 255자 이내의 이름으로 입력하세요.".into());
    }
    Ok(value)
}

fn table_name_prefix(tokens: Tokens<'_>) -> Result<(ObjectName, usize)> {
    let offset = if starts(tokens, &["IF", "NOT", "EXISTS"]) {
        3
    } else {
        0
    };
    let (name, consumed) = name_prefix(&tokens[offset..])?;
    Ok((name, offset + consumed))
}

fn is_constraint(tokens: Tokens<'_>) -> bool {
    starts(tokens, &["CONSTRAINT"])
        || starts(tokens, &["PRIMARY", "KEY"])
        || starts(tokens, &["FOREIGN", "KEY"])
        || ["UNIQUE", "CHECK"].iter().any(|word| {
            keyword(tokens.first(), word)
                && tokens
                    .get(1)
                    .is_some_and(|token| token.token == Token::LParen)
        })
}

fn trim_constraint_options<'a>(mut tokens: Tokens<'a>, omitted: &mut usize) -> Tokens<'a> {
    let mut original = tokens.len();
    if original >= 2
        && keyword(tokens.get(original - 2), "COMMENT")
        && matches!(tokens[original - 1].token, Token::SingleQuotedString(_))
    {
        tokens = &tokens[..original - 2];
        *omitted += 1;
        original -= 2;
    }
    while original > 0
        && [
            "RELY",
            "NORELY",
            "ENABLE",
            "DISABLE",
            "VALIDATE",
            "NOVALIDATE",
        ]
        .iter()
        .any(|word| keyword(tokens.get(original - 1), word))
    {
        original -= 1;
        *omitted += 1;
    }
    &tokens[..original]
}

fn table_options(table: &CreateTable) -> usize {
    [
        table.temporary || table.transient || table.volatile,
        table.copy_grants,
        table.cluster_by.is_some(),
        table.enable_schema_evolution.is_some(),
        table.change_tracking.is_some(),
        table.data_retention_time_in_days.is_some(),
        table.max_data_extension_time_in_days.is_some(),
        table.default_ddl_collation.is_some(),
        table.with_row_access_policy.is_some(),
        table.with_aggregation_policy.is_some(),
        table.with_storage_lifecycle_policy.is_some(),
        table.with_tags.is_some(),
    ]
    .into_iter()
    .filter(|present| *present)
    .count()
        + match &table.table_options {
            CreateTableOptions::None => 0,
            CreateTableOptions::Plain(options) => options.len(),
            _ => 1,
        }
}

fn identity_options(value: IdentityPropertyKind) -> Result<Option<SnowflakeIdentity>> {
    let (IdentityPropertyKind::Identity(property) | IdentityPropertyKind::Autoincrement(property)) =
        value;
    if property.parameters.is_none() && property.order.is_none() {
        return Ok(None);
    }
    let (start, increment) = match property.parameters {
        Some(
            IdentityPropertyFormatKind::FunctionCall(values)
            | IdentityPropertyFormatKind::StartAndIncrement(values),
        ) => (values.seed.to_string(), values.increment.to_string()),
        None => ("1".into(), "1".into()),
    };
    let options = SnowflakeIdentity {
        start,
        increment,
        ordered: property
            .order
            .map(|order| order == IdentityPropertyOrder::Order),
    };
    if options.numbers().is_none() {
        return Err("Snowflake 자동 증가의 시작값과 0이 아닌 증가값을 확인하세요.".into());
    }
    Ok(Some(options))
}

fn add_check(table: &mut TableSpec, rule: CheckConstraint, expression: String) -> Result<usize> {
    if rule.no_inherit
        || rule.enforced == Some(false)
        || expression.chars().count() > DEFAULT_SQL_LIMIT
        || expression.contains('\0')
    {
        return Ok(1);
    }
    table.constraints.push(DdlConstraint::Check {
        name: rule.name.as_ref().map(identifier).transpose()?,
        expression,
    });
    Ok(0)
}

fn inline_index(tokens: Tokens<'_>) -> Result<DdlIndex> {
    let (name, columns, include) = parse(tokens, |parser| {
        let name = parser.parse_identifier()?;
        let list = |parser: &mut Parser<'_>| -> std::result::Result<Vec<Ident>, ParserError> {
            parser.expect_token(&Token::LParen)?;
            let columns = parser.parse_comma_separated(Parser::parse_identifier)?;
            parser.expect_token(&Token::RParen)?;
            Ok(columns)
        };
        let columns = list(parser)?;
        let include = if parser.parse_keyword(Keyword::INCLUDE) {
            list(parser)?
        } else {
            Vec::new()
        };
        Ok((name, columns, include))
    })?;
    Ok(DdlIndex {
        name: identifier(&name)?,
        columns: columns
            .iter()
            .map(|name| {
                Ok(DdlIndexColumn {
                    column: identifier(name)?,
                    descending: false,
                })
            })
            .collect::<Result<_>>()?,
        include: include.iter().map(identifier).collect::<Result<_>>()?,
        unique: false,
        where_sql: None,
    })
}

fn insert_index(
    table: &mut TableSpec,
    index: DdlIndex,
    if_not_exists: bool,
    replace: bool,
) -> Result<()> {
    let existing = table
        .indexes
        .iter()
        .position(|prior| prior.name == index.name);
    if existing.is_some() && if_not_exists {
        return Ok(());
    }
    let mut fields = BTreeSet::new();
    if index
        .columns
        .iter()
        .map(|part| &part.column)
        .chain(&index.include)
        .any(|name| {
            !fields.insert(name) || !table.columns.iter().any(|column| &column.name == name)
        })
    {
        return Err(
            "Snowflake 인덱스의 키 열과 INCLUDE 열에 서로 다른 기존 열을 지정하세요.".into(),
        );
    }
    if table
        .indexes
        .iter()
        .enumerate()
        .any(|(position, prior)| Some(position) != existing && prior.columns == index.columns)
    {
        return Err(
            "Snowflake 테이블의 보조 인덱스에 같은 열 순서가 여러 번 지정되었습니다.".into(),
        );
    }
    match (existing, replace) {
        (None, _) => table.indexes.push(index),
        (Some(position), true) => table.indexes[position] = index,
        (Some(_), false) => return Err("같은 Snowflake 인덱스가 여러 번 선언되었습니다.".into()),
    }
    Ok(())
}

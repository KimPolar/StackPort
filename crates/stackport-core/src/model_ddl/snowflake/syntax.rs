use super::{parser_error, ENGINE};
use crate::{model_ddl::tokenizer_error, model_ddl_export::engine_dialect, Result};
use sqlparser::{
    ast::ObjectName,
    parser::{Parser, ParserError},
    tokenizer::{Location, Token, TokenWithSpan, Tokenizer},
};

pub(super) type Tokens<'a> = &'a [TokenWithSpan];

pub(super) struct Source<'a> {
    text: &'a str,
    lines: Vec<usize>,
}

impl<'a> Source<'a> {
    pub(super) fn new(text: &'a str) -> Self {
        let lines = std::iter::once(0)
            .chain(text.match_indices('\n').map(|(offset, _)| offset + 1))
            .collect();
        Self { text, lines }
    }

    pub(super) fn tokens(&self) -> Result<Vec<TokenWithSpan>> {
        Tokenizer::new(engine_dialect(ENGINE), self.text)
            .tokenize_with_location()
            .map(|tokens| {
                tokens
                    .into_iter()
                    .filter(|token| !matches!(token.token, Token::Whitespace(_)))
                    .collect()
            })
            .map_err(tokenizer_error)
    }

    fn offset(&self, location: Location) -> Option<usize> {
        let line = usize::try_from(location.line.checked_sub(1)?).ok()?;
        let start = *self.lines.get(line)?;
        let end = self.lines.get(line + 1).copied().unwrap_or(self.text.len());
        let column = usize::try_from(location.column.checked_sub(1)?).ok()?;
        let text = &self.text[start..end];
        let offset = text
            .char_indices()
            .map(|(offset, _)| offset)
            .chain(std::iter::once(text.len()))
            .nth(column)?;
        Some(start + offset)
    }

    pub(super) fn expression(&self, tokens: Tokens<'_>) -> Result<String> {
        let mut parser = parser(tokens);
        parser
            .parse_expr()
            .map_err(|error| parser_error(error, line(tokens)))?;
        let first = tokens
            .first()
            .and_then(|token| self.offset(token.span.start));
        let last = self.offset(parser.get_current_token().span.end);
        first
            .zip(last)
            .and_then(|(start, end)| self.text.get(start..end))
            .map(str::to_owned)
            .ok_or_else(|| "Snowflake SQL 표현식의 원문을 읽을 수 없습니다.".into())
    }
}

pub(super) fn line(tokens: Tokens<'_>) -> Option<u64> {
    tokens.first().map(|token| token.span.start.line)
}

fn parser(tokens: Tokens<'_>) -> Parser<'static> {
    Parser::new(engine_dialect(ENGINE))
        .with_recursion_limit(48)
        .with_tokens_with_locations(tokens.to_vec())
}

pub(super) fn parse<T>(
    tokens: Tokens<'_>,
    action: impl FnOnce(&mut Parser<'static>) -> std::result::Result<T, ParserError>,
) -> Result<T> {
    let mut parser = parser(tokens);
    let value = action(&mut parser).map_err(|error| parser_error(error, line(tokens)))?;
    if parser.peek_token().token == Token::EOF {
        Ok(value)
    } else {
        Err("Snowflake SQL 정의에 읽을 수 없는 추가 구문이 있습니다.".into())
    }
}

pub(super) fn name_prefix(tokens: Tokens<'_>) -> Result<(ObjectName, usize)> {
    let mut parser = parser(tokens);
    let name = parser
        .parse_object_name(false)
        .map_err(|error| parser_error(error, line(tokens)))?;
    let next = parser.peek_token();
    let consumed = if next.token == Token::EOF {
        tokens.len()
    } else {
        tokens
            .iter()
            .position(|token| token.span == next.span)
            .ok_or("Snowflake SQL의 객체 이름 뒤 구문을 읽을 수 없습니다.")?
    };
    Ok((name, consumed))
}

pub(super) fn keyword(token: Option<&TokenWithSpan>, word: &str) -> bool {
    matches!(token.map(|token| &token.token), Some(Token::Word(value)) if value.quote_style.is_none() && value.value.eq_ignore_ascii_case(word))
}

pub(super) fn starts(tokens: Tokens<'_>, words: &[&str]) -> bool {
    words
        .iter()
        .enumerate()
        .all(|(index, word)| keyword(tokens.get(index), word))
}

fn advance(groups: &mut Vec<Token>, token: &Token) -> Result<()> {
    match token {
        Token::LParen => groups.push(Token::RParen),
        Token::LBracket => groups.push(Token::RBracket),
        Token::LBrace => groups.push(Token::RBrace),
        Token::RParen | Token::RBracket | Token::RBrace if groups.pop().as_ref() != Some(token) => {
            return Err("Snowflake SQL의 괄호 또는 배열 범위를 확인하세요.".into());
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn group_end(tokens: Tokens<'_>) -> Result<usize> {
    if tokens
        .first()
        .is_none_or(|token| token.token != Token::LParen)
    {
        return Err("Snowflake SQL에 괄호로 묶은 열 또는 조건 정의가 필요합니다.".into());
    }
    let mut groups = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        advance(&mut groups, &token.token)?;
        if groups.is_empty() {
            return Ok(index);
        }
    }
    Err("Snowflake SQL의 닫는 괄호를 확인하세요.".into())
}

pub(super) fn top_level(tokens: Tokens<'_>) -> Result<Vec<usize>> {
    let mut groups = Vec::new();
    let mut positions = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if groups.is_empty() {
            positions.push(index);
        }
        advance(&mut groups, &token.token)?;
    }
    if !groups.is_empty() {
        return Err("Snowflake SQL의 닫는 괄호를 확인하세요.".into());
    }
    Ok(positions)
}

pub(super) fn definitions(tokens: Tokens<'_>) -> Result<Vec<Tokens<'_>>> {
    let mut result = Vec::new();
    let mut start = 0;
    for position in top_level(tokens)?
        .into_iter()
        .filter(|index| tokens[*index].token == Token::Comma)
    {
        if position == start {
            return Err("Snowflake SQL의 빈 열 또는 제약 정의를 확인하세요.".into());
        }
        result.push(&tokens[start..position]);
        start = position + 1;
    }
    if start < tokens.len() {
        result.push(&tokens[start..]);
    }
    Ok(result)
}

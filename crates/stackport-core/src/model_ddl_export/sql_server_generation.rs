use super::{check_expression, fragment};
use crate::{
    schema_model::{ModelColumn, ModelEntity},
    sql_file::validate_definition,
    sql_server::{quoted_identifier as ident, valid_identifier},
    ModelDefinition, ModelEngine, Result,
};
use sqlparser::{
    dialect::Dialect,
    parser::Parser,
    tokenizer::{Token, Tokenizer, Whitespace},
};
use std::collections::{HashMap, HashSet};

pub(super) fn qualified_table(entity: &ModelEntity) -> Result<(&str, String)> {
    let schema = entity.schema.as_deref().unwrap_or("dbo");
    let table = format!("{}.{}", ident(schema), ident(&entity.name));
    if !valid_identifier(schema) || !valid_identifier(&entity.name) || entity.name.starts_with('#')
    {
        return Err(format!(
            "{table}에 SQL Server 스키마와 일반 테이블 이름을 각각 128자 이내로 입력하세요."
        ));
    }
    Ok((schema, table))
}

pub(super) fn column(column: &ModelColumn, table: &str, dialect: &dyn Dialect) -> Result<String> {
    let name = ident(&column.name);
    let label = format!("{table}.{name}");
    if !valid_identifier(&column.name) {
        return Err(format!(
            "{label}의 SQL Server 열 이름을 128자 이내로 입력하세요."
        ));
    }
    let declared = column.data_type.trim();
    let tokens = Tokenizer::new(dialect, declared).tokenize().ok();
    if tokens.as_ref().is_none_or(|tokens| {
        tokens.iter().any(|token| {
            matches!(
                token,
                Token::SemiColon
                    | Token::Whitespace(
                        Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)
                    )
            )
        })
    }) || fragment(dialect, declared, Parser::parse_data_type).is_none()
    {
        return Err(format!("{label}에 SQL Server 자료형 하나를 입력하세요."));
    }

    let identity = if column.identity.is_some() {
        " IDENTITY(1, 1)"
    } else {
        ""
    };
    let nullable = if column.required || column.primary_key || column.identity.is_some() {
        "NOT NULL"
    } else {
        "NULL"
    };
    let mut definition = format!("{name} {declared}{identity} {nullable}");
    if let Some(default) = &column.default_sql {
        let default = check_expression(default, ModelEngine::SqlServer, dialect)
            .ok_or_else(|| format!("{label}의 SQL Server 기본값 표현식을 확인하세요."))?;
        definition.push_str(&format!(" DEFAULT ({default})"));
    }
    Ok(definition)
}

pub(super) fn claim_object<'a>(
    seen: &mut HashSet<(&'a str, String)>,
    schema: &'a str,
    name: &str,
) -> Result<()> {
    if !seen.insert((schema, name.into())) {
        return Err(format!(
            "SQL Server 스키마에서 {}.{} 이름이 중복됩니다.",
            ident(schema),
            ident(name)
        ));
    }
    Ok(())
}

pub(super) fn validate_foreign_key(
    label: &str,
    columns: &[&ModelColumn],
    actions: [&Option<String>; 2],
) -> Result<()> {
    for action in actions.into_iter().flatten() {
        let missing = columns
            .iter()
            .filter(|column| {
                let required = column.required || column.primary_key || column.identity.is_some();
                required
                    && (action == "SET NULL"
                        || action == "SET DEFAULT" && column.default_sql.is_none())
            })
            .map(|column| ident(&column.name))
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            return Err(format!(
                "{label} 외래 키의 {action} 동작에 필요한 NULL 허용 여부나 기본값을 확인하세요. {}",
                missing.join(", ")
            ));
        }
    }
    Ok(())
}

pub(super) fn literal(value: &str) -> String {
    format!("N'{}'", value.replace('\'', "''"))
}

pub(super) fn execute(statement: &str) -> String {
    format!("EXEC sys.sp_executesql {};", literal(statement))
}

pub(super) fn create_schema(schema: &str) -> String {
    format!(
        "IF SCHEMA_ID({}) IS NULL\n    {}",
        literal(schema),
        execute(&format!("CREATE SCHEMA {};", ident(schema)))
    )
}

pub(super) fn filtered_index(statement: &str) -> String {
    let sql = format!("SET ANSI_NULLS ON;\nSET ANSI_PADDING ON;\nSET ANSI_WARNINGS ON;\nSET ARITHABORT ON;\nSET CONCAT_NULL_YIELDS_NULL ON;\nSET QUOTED_IDENTIFIER ON;\nSET NUMERIC_ROUNDABORT OFF;\n{statement}");
    execute(&sql)
}

pub(super) fn cascade_risk(model: &ModelDefinition) -> bool {
    for deletion in [true, false] {
        let mut paths = HashMap::<_, Vec<_>>::new();
        for relation in &model.relationships {
            let action = if deletion {
                &relation.on_delete
            } else {
                &relation.on_update
            };
            if matches!(
                action.as_deref(),
                Some("CASCADE" | "SET NULL" | "SET DEFAULT")
            ) {
                paths
                    .entry(relation.target)
                    .or_default()
                    .push(relation.source);
            }
        }
        for &root in paths.keys() {
            let mut visited = HashSet::new();
            let mut pending = vec![root];
            while let Some(table) = pending.pop() {
                if !visited.insert(table) {
                    return true;
                }
                pending.extend(paths.get(&table).into_iter().flatten().copied());
            }
        }
    }
    false
}

pub(super) fn column_comment(
    schema: &str,
    table: &str,
    column: &str,
    comment: &str,
) -> Result<String> {
    if comment.encode_utf16().count() > 3_750 {
        return Err(format!(
            "{}.{}.{}의 SQL Server 열 주석은 UTF-16 3,750개 이내로 입력하세요.",
            ident(schema),
            ident(table),
            ident(column)
        ));
    }
    Ok(format!("EXEC sys.sp_addextendedproperty @name=N'MS_Description', @value={},\n    @level0type=N'SCHEMA', @level0name={}, @level1type=N'TABLE', @level1name={},\n    @level2type=N'COLUMN', @level2name={};",
        literal(comment), literal(schema), literal(table), literal(column)))
}

const SCRIPT_BEGIN: &str = "IF @@TRANCOUNT <> 0
    THROW 50000, N'모델을 생성하기 전에 열린 트랜잭션을 끝내세요.', 1;

DECLARE @stackport_implicit_transactions int = @@OPTIONS & 2;
SET IMPLICIT_TRANSACTIONS OFF;

BEGIN TRY
    BEGIN TRANSACTION;";
const SCRIPT_END: &str = "    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;
    IF @stackport_implicit_transactions = 2 SET IMPLICIT_TRANSACTIONS ON;
    THROW;
END CATCH;

IF @stackport_implicit_transactions = 2 SET IMPLICIT_TRANSACTIONS ON;
";
pub(crate) fn exported_body(script: &str) -> Option<(&str, u32)> {
    let script = script.trim_end();
    let first_line = SCRIPT_BEGIN.lines().count() as u32;
    if let Some(body) = script
        .strip_prefix(SCRIPT_BEGIN)
        .and_then(|body| body.strip_suffix(SCRIPT_END.trim_end()))
    {
        return Some((body, first_line));
    }
    script
        .strip_prefix(&SCRIPT_BEGIN.replace('\n', "\r\n"))
        .and_then(|body| body.strip_suffix(&SCRIPT_END.trim_end().replace('\n', "\r\n")))
        .map(|body| (body, first_line))
}

pub(super) fn script(statements: impl IntoIterator<Item = String>) -> Result<String> {
    let sql = std::iter::once(SCRIPT_BEGIN.to_owned())
        .chain(statements)
        .chain(std::iter::once(SCRIPT_END.to_owned()))
        .collect::<Vec<_>>()
        .join("\n\n");
    validate_definition(&sql)?;
    Ok(sql)
}

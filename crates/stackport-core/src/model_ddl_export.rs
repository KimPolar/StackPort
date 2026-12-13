use crate::{
    model_naming::POSTGRES_IDENTIFIER_BYTES,
    schema_model::{ModelCardinality, ModelColumn, ModelEntity, ModelIdentity, ModelRelation, ModelTableConstraint},
    sql_file::validate_definition,
    ModelDefinition, ModelEngine, Result,
};
use serde::{Deserialize, Serialize};
use sqlparser::{
    dialect::{Dialect, MySqlDialect, PostgreSqlDialect, SQLiteDialect},
    parser::Parser,
    tokenizer::{Token, Tokenizer, Whitespace},
};
use std::collections::{BTreeSet, HashMap, HashSet};
use uuid::Uuid;

mod mysql_generation;
pub(crate) mod oracle_generation;
mod oracle_changes;
pub(crate) use oracle_changes::{oracle_change_plan, OracleChangePlan, OracleColumnShape, OracleDdlEffect, OracleDdlStep};
mod sql_server_generation;
mod snowflake_generation;
pub(crate) mod sql_server_changes;
pub(crate) use sql_server_generation::exported_body as sql_server_model_exported_body;
pub(crate) use mysql_generation::MYSQL_MODEL_MODE;
mod created_constraints;
pub(crate) use created_constraints::{constraints_match, CreatedConstraint, ConstraintKind};
mod identity;
mod indexes;
pub(crate) use indexes::CreatedIndex;

#[derive(Serialize)]
pub struct ModelDdlPreview {
    sql: String,
    schemas: usize,
    tables: Vec<String>,
    foreign_keys: Vec<DdlDependency>,
    warnings: Vec<String>,
}

impl ModelDdlPreview {
    pub(crate) fn warnings(&self) -> &[String] {
        &self.warnings
    }
}

#[derive(Serialize)]
struct DdlDependency {
    source: String,
    target: String,
    source_columns: Vec<String>,
    target_columns: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "operation", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModelDdlChange {
    AddColumn { entity: Uuid, column: Uuid },
    ChangeDefault { entity: Uuid, column: Uuid },
    CreateTable { entity: Uuid },
    SetIndex { entity: Uuid, index: Uuid, replace: bool },
    DropIndex { entity: Uuid, name: String },
}

pub(crate) struct ModelDdlStep {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) column: String,
    pub(crate) clause: String,
    pub(crate) operation: ModelDdlOperation,
}

impl ModelDdlStep {
    pub(crate) fn sql(&self, engine: ModelEngine) -> String {
        let table = quoted_for(&self.table, engine);
        let name = if self.schema.is_empty() { table } else { format!("{}.{table}", quoted_for(&self.schema, engine)) };
        format!("ALTER TABLE {name} {};", self.clause)
    }
}

pub(crate) enum ModelDdlOperation {
    AddColumn,
    ChangeDefault { present: bool },
}

struct Table<'a> {
    name: String,
    schema: &'a str,
    columns: HashMap<Uuid, &'a ModelColumn>,
    primary: Vec<&'a ModelColumn>,
    keys: Vec<Vec<Uuid>>,
    definitions: Vec<String>,
    indexes: Vec<CreatedIndex>,
}

pub(crate) fn same_key_columns(key: &[Uuid], columns: &[Uuid]) -> bool {
    key.len() == columns.len() && columns.iter().all(|column| key.contains(column))
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(crate) fn quoted_for(name: &str, engine: ModelEngine) -> String {
    if engine.mysql_family() { crate::mysql::quoted(name) }
    else if engine == ModelEngine::SqlServer { crate::sql_server::quoted_identifier(name) }
    else { quoted(name) }
}

fn constraint_prefix(name: Option<&str>, engine: ModelEngine, table: &str) -> Result<String> {
    let Some(name) = name else {
        return Ok(String::new());
    };
    if engine == ModelEngine::Postgres && name.len() > POSTGRES_IDENTIFIER_BYTES {
        return Err(format!("{table}의 키 이름은 PostgreSQL에서 {POSTGRES_IDENTIFIER_BYTES}바이트까지 사용할 수 있습니다. {}", quoted(name)));
    }
    if engine.mysql_family() && name.chars().count() > 64 {
        return Err(format!("{table}의 제약 조건 이름은 64자까지 사용할 수 있습니다. {}", quoted_for(name, engine)));
    }
    if engine == ModelEngine::SqlServer && !crate::sql_server::valid_identifier(name) {
        return Err(format!("{table}의 SQL Server 제약 조건 이름을 128자 이내로 입력하세요."));
    }
    if engine == ModelEngine::Oracle {
        oracle_generation::validate_identifier(name, table)?;
    }
    if engine == ModelEngine::Snowflake {
        snowflake_generation::identifier(name, table)?;
    }
    Ok(format!("CONSTRAINT {} ", quoted_for(name, engine)))
}

fn names<'a>(columns: impl IntoIterator<Item = &'a ModelColumn>, engine: ModelEngine) -> String {
    columns
        .into_iter()
        .map(|column| quoted_for(&column.name, engine))
        .collect::<Vec<_>>()
        .join(", ")
}

pub(crate) fn fragment<'a, T>(
    dialect: &'a dyn Dialect,
    text: &str,
    parse: impl FnOnce(&mut Parser<'a>) -> std::result::Result<T, sqlparser::parser::ParserError>,
) -> Option<T> {
    let mut parser = Parser::new(dialect)
        .with_recursion_limit(48)
        .try_with_sql(text)
        .ok()?;
    let value = parse(&mut parser).ok()?;
    (parser.peek_token().token == Token::EOF).then_some(value)
}

fn column_sql(
    column: &ModelColumn,
    table: &str,
    engine: ModelEngine,
    dialect: &dyn Dialect,
    adding_to_existing: bool,
) -> Result<String> {
    if engine.mysql_family() {
        return mysql_generation::column(column, table, engine, dialect);
    }
    if engine == ModelEngine::SqlServer {
        return sql_server_generation::column(column, table, dialect);
    }
    if engine == ModelEngine::Oracle {
        return oracle_generation::column(column, table, dialect);
    }
    if engine == ModelEngine::Snowflake {
        return snowflake_generation::column(column, table, dialect);
    }
    if engine == ModelEngine::Postgres && column.name.len() > 63 {
        return Err(format!(
            "{table}.{}의 이름은 PostgreSQL에서 63바이트까지 사용할 수 있습니다.",
            quoted(&column.name)
        ));
    }
    let mut sql = quoted(&column.name);
    let declared = column.data_type.trim();
    if !declared.is_empty() || engine == ModelEngine::Postgres {
        let data_type = fragment(dialect, declared, Parser::parse_data_type)
            .ok_or_else(|| format!("{table}.{sql}에 대상 엔진의 자료형을 입력하세요."))?;
        let data_type = data_type.to_string();
        if adding_to_existing
            && engine == ModelEngine::Postgres
            && matches!(
                data_type.trim_matches('"').to_ascii_uppercase().as_str(),
                "SERIAL" | "SMALLSERIAL" | "BIGSERIAL" | "SERIAL2" | "SERIAL4" | "SERIAL8"
            )
        {
            return Err(
                "기존 테이블에 열을 추가할 때는 자동 증가를 설정하지 않은 자료형을 선택하세요."
                    .into(),
            );
        }
        sql.push(' ');
        sql.push_str(&data_type);
    }
    if column.required || column.identity.is_some() {
        sql.push_str(" NOT NULL");
    }
    if let Some(identity) = column.identity.filter(|_| engine == ModelEngine::Postgres) {
        sql.push_str(match identity {
            ModelIdentity::ByDefault => " GENERATED BY DEFAULT AS IDENTITY",
            ModelIdentity::Always => " GENERATED ALWAYS AS IDENTITY",
        });
    }
    if let Some(default) = &column.default_sql {
        sql.push_str(&format!(
            " DEFAULT {}",
            default_sql(dialect, column, table, default)?
        ));
    }
    Ok(sql)
}

fn qualified_table(entity: &ModelEntity, engine: ModelEngine) -> Result<(&str, String)> {
    let schema = match engine {
        ModelEngine::Postgres => {
            let schema = entity.schema.as_deref().unwrap_or("public");
            if schema.len() > 63 || entity.name.len() > 63 {
                return Err(format!("{}.{}의 스키마와 테이블 이름은 PostgreSQL에서 각각 63바이트까지 사용할 수 있습니다.", quoted(schema), quoted(&entity.name)));
            }
            schema
        }
        ModelEngine::Sqlite => match entity.schema.as_deref() {
            None => "main",
            Some(schema) if schema.eq_ignore_ascii_case("main") => "main",
            Some(schema) if schema.eq_ignore_ascii_case("temp") => "temp",
            Some(schema) => {
                return Err(format!(
                    "{}.{}의 SQLite 스키마는 main 또는 temp로 지정하세요.",
                    quoted(schema),
                    quoted(&entity.name)
                ))
            }
        },
        ModelEngine::Mysql | ModelEngine::MariaDb => return mysql_generation::qualified_table(entity, engine),
        ModelEngine::SqlServer => return sql_server_generation::qualified_table(entity),
        ModelEngine::Oracle => return oracle_generation::qualified_table(entity),
        ModelEngine::Snowflake => return snowflake_generation::qualified_table(entity),
    };
    Ok((
        schema,
        format!("{}.{}", quoted(schema), quoted(&entity.name)),
    ))
}

fn table_metadata(entity: &ModelEntity, engine: ModelEngine) -> Result<Table<'_>> {
    let (schema, name) = qualified_table(entity, engine)?;
    let columns = entity
        .columns
        .iter()
        .map(|column| (column.id, column))
        .collect();
    let mut primary: Vec<_> = entity
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .collect();
    primary.sort_by_key(|column| column.primary_key_position.unwrap_or(u32::MAX));
    let primary_key = (!primary.is_empty()).then(|| primary.iter().map(|column| column.id).collect());
    let unique = entity.constraints.iter().filter_map(|constraint| match constraint {
        ModelTableConstraint::Unique { columns, .. } => Some(columns.clone()),
        ModelTableConstraint::Check { .. } => None,
    });
    let unique_indexes = entity.indexes.iter().filter(|index| !matches!(engine, ModelEngine::Oracle | ModelEngine::Snowflake)
        && index.unique && index.where_sql.is_none())
        .map(|index| index.columns.iter().map(|part| part.column).collect());
    let keys = primary_key.into_iter().chain(unique).chain(unique_indexes).collect();
    Ok(Table { name, schema, columns, primary, keys, definitions: Vec::new(), indexes: Vec::new() })
}

fn create_table<'a>(entity: &'a ModelEntity, engine: ModelEngine, dialect: &dyn Dialect) -> Result<Table<'a>> {
    let mut table = table_metadata(entity, engine)?;
    if entity.columns.is_empty() {
        return Err(format!("{}에 열을 추가하세요.", table.name));
    }
    if engine == ModelEngine::Snowflake && entity.snowflake_hybrid && table.primary.is_empty() {
        return Err(format!("{}의 Snowflake 하이브리드 테이블에 기본 키를 지정하세요.", table.name));
    }
    identity::validate(entity, &table, engine, dialect)?;
    let inline_primary = engine == ModelEngine::Sqlite && table.primary.first().is_some_and(|column| column.identity.is_some());
    let prefix = if engine.mysql_family() { String::new() }
        else { constraint_prefix(entity.primary_key_name.as_deref(), engine, &table.name)? };
    table.definitions = entity.columns.iter()
        .map(|column| {
            let sql = column_sql(column, &table.name, engine, dialect, false)?;
            if inline_primary && column.identity.is_some() {
                Ok(format!("{sql} {prefix}PRIMARY KEY AUTOINCREMENT"))
            } else {
                Ok(sql)
            }
        })
        .collect::<Result<Vec<_>>>()?;
    if !inline_primary && !table.primary.is_empty() {
        table.definitions.push(format!(
            "{prefix}PRIMARY KEY ({})",
            names(table.primary.iter().copied(), engine)
        ));
    }
    for constraint in &entity.constraints {
        let prefix = constraint_prefix(constraint.name(), engine, &table.name)?;
        let definition = match constraint {
            ModelTableConstraint::Unique { name, columns, .. } => {
                let columns = names(columns.iter().map(|id| table.columns[id]), engine);
                if engine.mysql_family() {
                    let index = name.as_ref().map_or_else(String::new, |name| format!("{} ", quoted_for(name, engine)));
                    format!("UNIQUE KEY {index}({columns})")
                } else {
                    format!("{prefix}UNIQUE ({columns})")
                }
            }
            ModelTableConstraint::Check { expression, .. } => {
                let sql = check_expression(expression, engine, dialect)
                    .ok_or_else(|| format!("{}의 CHECK 조건에 대상 엔진의 SQL 표현식 하나를 입력하세요.", table.name))?;
                let enforcement = if engine == ModelEngine::Mysql { " ENFORCED" } else { "" };
                format!("{prefix}CHECK ({sql}){enforcement}")
            }
        };
        table.definitions.push(definition);
    }
    table.indexes = indexes::build(entity, &table, engine, dialect, entity.indexes.iter())?;
    if engine.mysql_family() || engine == ModelEngine::Snowflake {
        table.definitions.extend(table.indexes.iter().map(|index| index.sql.clone()));
    }
    Ok(table)
}

pub(crate) fn check_expression(value: &str, engine: ModelEngine, dialect: &dyn Dialect) -> Option<String> {
    let value = value.trim();
    let tokens = Tokenizer::new(dialect, value).tokenize().ok()?;
    if tokens.iter().any(|token| match token {
        Token::SemiColon | Token::Backslash | Token::Placeholder(_) => true,
        Token::Whitespace(Whitespace::SingleLineComment { .. } | Whitespace::MultiLineComment(_)) => true,
        Token::Word(word) => word.quote_style.is_none() && word.value.eq_ignore_ascii_case("SELECT"),
        _ => false,
    }) {
        return None;
    }
    let expression = fragment(dialect, value, Parser::parse_expr)?;
    Some(if engine.mysql_family() || matches!(engine, ModelEngine::SqlServer | ModelEngine::Oracle | ModelEngine::Snowflake) {
        value.to_owned()
    } else { expression.to_string() })
}

fn default_sql(
    dialect: &dyn Dialect,
    column: &ModelColumn,
    table: &str,
    default: &str,
) -> Result<String> {
    let value = fragment(dialect, default, Parser::parse_expr).ok_or_else(|| {
        format!(
            "{table}.{}의 기본값 표현식을 확인하세요.",
            quoted(&column.name)
        )
    })?;
    Ok(format!("({value})"))
}

pub(crate) fn engine_dialect(engine: ModelEngine) -> &'static dyn Dialect {
    match engine {
        ModelEngine::Sqlite => &SQLiteDialect {},
        ModelEngine::Postgres => &PostgreSqlDialect {},
        ModelEngine::Mysql | ModelEngine::MariaDb => &MySqlDialect {},
        ModelEngine::SqlServer => &sqlparser::dialect::MsSqlDialect {},
        ModelEngine::Oracle => &sqlparser::dialect::OracleDialect {},
        ModelEngine::Snowflake => &sqlparser::dialect::SnowflakeDialect {},
    }
}

fn sql_server_change_error() -> String {
    "SQL Server 변경 DDL은 현재 연결의 스키마와 비교한 뒤 준비하세요.".into()
}

fn transaction_sql(
    engine: ModelEngine,
    statements: impl IntoIterator<Item = String>,
) -> Result<String> {
    let begin = match engine {
        ModelEngine::Sqlite => "PRAGMA foreign_keys = ON;\nBEGIN;",
        ModelEngine::Postgres => "BEGIN;",
        ModelEngine::Mysql | ModelEngine::MariaDb => return Err("모델 DDL 출력은 SQLite와 PostgreSQL에서 지원합니다.".into()),
        ModelEngine::SqlServer => return sql_server_generation::script(statements),
        ModelEngine::Oracle => return oracle_generation::script(statements),
        ModelEngine::Snowflake => {
            let sql = statements.into_iter().collect::<Vec<_>>().join("\n\n");
            validate_definition(&sql)?;
            return Ok(format!("{sql}\n"));
        }
    };
    let sql = std::iter::once(begin.to_owned())
        .chain(statements)
        .chain(std::iter::once("COMMIT;\n".into()))
        .collect::<Vec<_>>()
        .join("\n\n");
    validate_definition(&sql)?;
    Ok(sql)
}

pub fn preview_schema_model_changes(
    document: &ModelDefinition,
    engine: ModelEngine,
    changes: &[ModelDdlChange],
) -> Result<String> {
    if engine == ModelEngine::SqlServer { return Err(sql_server_change_error()); }
    if engine == ModelEngine::Oracle { return Err("Oracle 연결과 모델을 비교한 뒤 변경 DDL을 미리보세요.".into()); }
    if engine == ModelEngine::Snowflake { return Err("Snowflake 모델의 변경 DDL 미리보기를 아직 지원하지 않습니다.".into()); }
    if engine == ModelEngine::Sqlite {
        let (tables, columns, changes) = sqlite_model_steps(document, changes)?;
        return transaction_sql(engine, tables.into_iter().flat_map(|table| std::iter::once(table.sql)
            .chain(table.indexes.into_iter().map(|index| index.sql)))
            .chain(columns.into_iter().map(|step| step.sql(engine)))
            .chain(changes.into_iter().flat_map(|change| change.drop_sql().into_iter().chain(change.create.map(|index| index.sql)))));
    }
    if changes.iter().any(|change| matches!(change, ModelDdlChange::CreateTable { .. } | ModelDdlChange::SetIndex { .. } | ModelDdlChange::DropIndex { .. })) {
        match engine {
            ModelEngine::Sqlite => unreachable!("SQLite handled above"),
            ModelEngine::SqlServer => return Err(sql_server_change_error()),
            ModelEngine::Oracle => unreachable!("Oracle handled above"),
            ModelEngine::Snowflake => unreachable!("Snowflake handled above"),
            ModelEngine::Postgres => {
                let (tables, columns, indexes) = postgres_model_steps(document, changes)?;
                return transaction_sql(engine, tables.iter().map(|table| table.sql.clone())
                    .chain(columns.into_iter().map(|step| step.sql(engine)))
                    .chain(indexes.iter().flat_map(ModelIndexChange::statements))
                    .chain(tables.iter().flat_map(|table| &table.indexes).map(|index| index.sql.clone()))
                    .chain(tables.iter().flat_map(PostgresModelCreate::finish_sql).map(str::to_owned)));
            }
            ModelEngine::Mysql | ModelEngine::MariaDb => {
                let (tables, alterations) = mysql_model_steps(document, engine, changes)?;
                return mysql_model_script(&tables, alterations.iter().flat_map(|change| change.script(engine)),
                    alterations.iter().any(|change| !change.indexes.is_empty()));
            }
        }
    }
    let steps = model_ddl_steps(document, engine, changes)?;
    let statements = steps.into_iter().map(|step| step.sql(engine));
    if engine.mysql_family() {
        return mysql_change_script(statements);
    }
    transaction_sql(engine, statements)
}

pub(crate) fn mysql_change_script(statements: impl IntoIterator<Item = String>) -> Result<String> {
    let statements = std::iter::once("-- DDL statements commit independently.".into()).chain(statements).collect();
    mysql_generation::script(statements, &mut Vec::new())
}

pub(crate) fn model_ddl_steps(
    document: &ModelDefinition,
    engine: ModelEngine,
    changes: &[ModelDdlChange],
) -> Result<Vec<ModelDdlStep>> {
    document.encode(false)?;
    if document.engine.is_some_and(|source| source != engine)
        || changes.is_empty()
        || changes.len() > 30_000
    {
        return Err("대상 엔진과 변경 항목을 확인하세요.".into());
    }
    let dialect = engine_dialect(engine);
    let entities: HashMap<_, _> = document
        .entities
        .iter()
        .map(|entity| (entity.id, entity))
        .collect();
    let relationship_fields: HashSet<_> = document
        .relationships
        .iter()
        .flat_map(|relation| {
            relation.fields.iter().flat_map(move |pair| {
                [
                    (relation.source, pair.source),
                    (relation.target, pair.target),
                ]
            })
        })
        .collect();
    let mut seen = HashSet::new();
    let mut statements = Vec::with_capacity(changes.len());
    let mut tables = HashMap::new();
    for change in changes {
        let (entity_id, column_id, add) = match *change {
            ModelDdlChange::AddColumn { entity, column } => (entity, column, true),
            ModelDdlChange::ChangeDefault { entity, column } => (entity, column, false),
            ModelDdlChange::CreateTable { .. } => return Err("새 테이블은 테이블 생성 변경으로 준비하세요.".into()),
            ModelDdlChange::SetIndex { .. } | ModelDdlChange::DropIndex { .. } => return Err("인덱스 작업은 인덱스 변경으로 준비하세요.".into()),
        };
        if !seen.insert((entity_id, column_id)) {
            return Err("같은 열을 한 번만 선택하세요.".into());
        }
        let entity = entities
            .get(&entity_id)
            .ok_or("변경할 테이블을 찾을 수 없습니다.")?;
        let (schema, name, columns) = match tables.entry(entity_id) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                let (schema, name) = qualified_table(entity, engine)?;
                entry.insert((
                    schema,
                    name,
                    entity
                        .columns
                        .iter()
                        .map(|column| (column.id, column))
                        .collect::<HashMap<_, _>>(),
                ))
            }
        };
        let column = columns
            .get(&column_id)
            .ok_or("변경할 열을 찾을 수 없습니다.")?;
        let (clause, operation) = if add {
            if column.required
                || column.primary_key
                || column.identity.is_some()
                || column.default_sql.is_some()
                || column.comment.is_some()
                || relationship_fields.contains(&(entity_id, column_id))
            {
                return Err("기본값과 키 제약이 없고 NULL을 허용하는 열을 선택하세요.".into());
            }
            let definition = column_sql(column, name, engine, dialect, true)?;
            let clause = match engine {
                ModelEngine::Oracle => format!("ADD ({definition})"),
                ModelEngine::SqlServer => format!("ADD {definition}"),
                _ => format!("ADD COLUMN {definition}"),
            };
            (clause, ModelDdlOperation::AddColumn)
        } else {
            if column.identity.is_some() {
                return Err("자동 증가 열의 기본값은 별도로 변경할 수 없습니다.".into());
            }
            if engine == ModelEngine::Sqlite {
                return Err("기본값 변경 SQL은 PostgreSQL·MySQL·MariaDB에서 사용할 수 있습니다.".into());
            }
            if engine == ModelEngine::Postgres && column.name.len() > 63 {
                return Err(format!(
                    "{name}.{}의 이름은 PostgreSQL에서 63바이트까지 사용할 수 있습니다.",
                    quoted(&column.name)
                ));
            }
            let column_name = if engine.mysql_family() { mysql_generation::column_name(column, name, engine)? } else { quoted(&column.name) };
            if engine == ModelEngine::Oracle {
                oracle_generation::validate_identifier(&column.name, name)?;
                let value = match &column.default_sql {
                    Some(value) => check_expression(value, engine, dialect)
                        .ok_or_else(|| format!("{name}.{column_name}의 Oracle 기본값 표현식을 확인하세요."))?,
                    None => "NULL".into(),
                };
                statements.push(ModelDdlStep {
                    schema: (*schema).into(), table: entity.name.clone(), column: column.name.clone(),
                    clause: format!("MODIFY ({column_name} DEFAULT {value})"),
                    operation: ModelDdlOperation::ChangeDefault { present: !value.eq_ignore_ascii_case("NULL") },
                });
                continue;
            }
            let (update, present) = if let Some(value) = &column.default_sql {
                let (expression, present) = if engine.mysql_family() { mysql_generation::default_value(column, name, engine, dialect, value)? }
                    else {
                        let expression = default_sql(dialect, column, name, value)?;
                        let present = !expression.eq_ignore_ascii_case("(NULL)");
                        (expression, present)
                    };
                (format!("SET DEFAULT {expression}"), present)
            } else {
                ("DROP DEFAULT".into(), false)
            };
            (
                format!("ALTER COLUMN {column_name} {update}"),
                ModelDdlOperation::ChangeDefault { present },
            )
        };
        statements.push(ModelDdlStep {
            schema: (*schema).into(),
            table: entity.name.clone(),
            column: column.name.clone(),
            clause,
            operation,
        });
    }
    Ok(statements)
}

pub(crate) struct SqliteModelCreate {
    pub(crate) table: String,
    pub(crate) sql: String,
    pub(crate) references: BTreeSet<String>,
    pub(crate) indexes: Vec<CreatedIndex>,
}

pub(crate) struct ModelIndexChange {
    pub(crate) schema: String,
    pub(crate) table: String,
    pub(crate) name: String,
    pub(crate) drop: bool,
    pub(crate) create: Option<CreatedIndex>,
}

impl ModelIndexChange {
    pub(crate) fn drop_sql(&self) -> Option<String> {
        self.drop.then(|| format!("DROP INDEX {}.{};", quoted(&self.schema), quoted(&self.name)))
    }

    pub(crate) fn statements(&self) -> impl Iterator<Item = String> + '_ {
        self.drop_sql().into_iter().chain(self.create.iter().map(|index| index.sql.clone()))
    }

    fn mysql_clauses(&self) -> impl Iterator<Item = String> + '_ {
        self.drop.then(|| format!("DROP INDEX {}", crate::mysql::quoted(&self.name)))
            .into_iter().chain(self.create.iter().map(|index| format!("ADD {}", index.sql)))
    }
}

pub(crate) fn sqlite_model_steps(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
) -> Result<(Vec<SqliteModelCreate>, Vec<ModelDdlStep>, Vec<ModelIndexChange>)> {
    let engine = ModelEngine::Sqlite;
    if changes.is_empty() || changes.len() > 30_000 {
        return Err("대상 엔진과 변경 항목을 확인하세요.".into());
    }
    let (index_requests, table_requests) = partition_index_requests(changes);
    let (selected, columns) = split_model_changes(document, &table_requests, engine)?;
    let entities: HashMap<_, _> = document.entities.iter().map(|entity| (entity.id, entity)).collect();
    let mut names = HashSet::new();
    let mut tables = Vec::with_capacity(selected.len());
    let new_entities: HashSet<_> = selected.iter().map(|entity| entity.id).collect();
    for entity in selected {
        let mut table = create_table(entity, engine, engine_dialect(engine))?;
        let name = entity.name.to_ascii_lowercase();
        if table.schema != "main" || name.starts_with("sqlite_") {
            return Err(format!("{}은 SQLite 기본 스키마에 만들 수 없는 이름입니다.", table.name));
        }
        indexes::claim_namespace(&mut names, table.schema, entity, engine)?;
        for (column, definition) in entity.columns.iter().zip(&mut table.definitions) {
            if let Some(comment) = &column.comment {
                let lines = comment.replace("\r\n", "\n").replace('\r', "\n");
                let lines = lines.split('\n').map(|line| format!("-- {line}\n  ")).collect::<String>();
                definition.insert_str(0, &lines);
            }
        }
        let mut references = BTreeSet::new();
        for relation in document.relationships.iter().filter(|relation| relation.source == entity.id) {
            let target_entity = entities[&relation.target];
            let target = table_metadata(target_entity, engine)?;
            let (from, to) = foreign_key_columns(&table, &target, relation, engine)?;
            let definition = foreign_key_sql(&table, &quoted(&target_entity.name), relation, &from, &to, engine)?;
            table.definitions.push(definition);
            references.insert(target_entity.name.clone());
        }
        tables.push(SqliteModelCreate { table: entity.name.clone(), sql: create_table_sql(&table, ""), references, indexes: table.indexes });
    }
    let indexes = compile_index_changes(engine, index_requests, &entities, &new_entities, &mut names)?;
    Ok((tables, columns, indexes))
}

fn partition_index_requests(changes: &[ModelDdlChange]) -> (Vec<ModelDdlChange>, Vec<ModelDdlChange>) {
    changes.iter().cloned().partition(|change|
        matches!(change, ModelDdlChange::SetIndex { .. } | ModelDdlChange::DropIndex { .. }))
}

fn compile_index_changes<'a>(
    engine: ModelEngine,
    index_requests: Vec<ModelDdlChange>,
    entities: &HashMap<Uuid, &'a ModelEntity>,
    new_entities: &HashSet<Uuid>,
    names: &mut HashSet<(&'a str, String)>,
) -> Result<Vec<ModelIndexChange>> {
    let key = |name: &str| match engine {
        ModelEngine::Sqlite => name.to_ascii_lowercase(),
        ModelEngine::Postgres | ModelEngine::Oracle | ModelEngine::Snowflake => name.to_owned(),
        _ => name.to_lowercase(),
    };
    let mut mysql_names = HashSet::new();
    let mut indexes = Vec::with_capacity(index_requests.len());
    for request in index_requests {
        let (entity, desired, replace, dropped) = match request {
            ModelDdlChange::SetIndex { entity, index, replace } => (entity, Some(index), replace, None),
            ModelDdlChange::DropIndex { entity, name } => (entity, None, true, Some(name)),
            _ => unreachable!("partitioned index change"),
        };
        let entity = entities.get(&entity).filter(|entity| !new_entities.contains(&entity.id))
            .ok_or("인덱스를 변경할 기존 테이블을 선택하세요.")?;
        let table = table_metadata(entity, engine)?;
        if engine == ModelEngine::Sqlite && table.schema != "main" {
            return Err("SQLite 기본 스키마의 인덱스를 선택하세요.".into());
        }
        if engine == ModelEngine::Postgres && (table.schema.starts_with("pg_") || table.schema == "information_schema") {
            return Err("PostgreSQL 사용자 스키마의 인덱스를 선택하세요.".into());
        }
        let create = if let Some(id) = desired {
            let index = entity.indexes.iter().find(|index| index.id == id).ok_or("모델 인덱스를 찾을 수 없습니다.")?;
            indexes::build(entity, &table, engine, engine_dialect(engine), std::iter::once(index))?.pop()
        } else { None };
        let name = if let Some(name) = dropped {
            if name.trim().is_empty() || name.chars().count() > 256 || name.chars().any(char::is_control)
                || (engine == ModelEngine::Sqlite && name.to_ascii_lowercase().starts_with("sqlite_"))
                || (engine == ModelEngine::Postgres && name.len() > POSTGRES_IDENTIFIER_BYTES)
                || (engine.mysql_family() && (name.chars().count() > 64 || name.ends_with(' ') || name.eq_ignore_ascii_case("PRIMARY")))
                || entity.indexes.iter().any(|index| key(&index.name) == key(&name)) {
                return Err("모델에서 제거한 사용자 인덱스를 선택하세요.".into());
            }
            name
        } else { create.as_ref().expect("selected index compiled").name.clone() };
        let claimed = if engine.mysql_family() {
            mysql_names.insert((table.schema, entity.name.as_str(), key(&name)))
        } else {
            names.insert((table.schema, key(&name)))
        };
        if !claimed {
            return Err(format!("{name} 인덱스 작업을 한 번만 선택하세요."));
        }
        indexes.push(ModelIndexChange { schema: table.schema.into(), table: entity.name.clone(), name, drop: replace, create });
    }
    Ok(indexes)
}

fn split_model_changes<'a>(
    document: &'a ModelDefinition,
    changes: &[ModelDdlChange],
    engine: ModelEngine,
) -> Result<(Vec<&'a ModelEntity>, Vec<ModelDdlStep>)> {
    let mut requested = HashSet::new();
    let mut alterations = Vec::new();
    for change in changes {
        match *change {
            ModelDdlChange::CreateTable { entity } => {
                if !requested.insert(entity) {
                    return Err("같은 테이블을 한 번만 선택하세요.".into());
                }
            }
            _ => alterations.push(change.clone()),
        }
    }
    let columns = if alterations.is_empty() {
        document.encode(false)?;
        if document.engine.is_some_and(|source| source != engine) {
            return Err("대상 엔진과 변경 항목을 확인하세요.".into());
        }
        Vec::new()
    } else {
        model_ddl_steps(document, engine, &alterations)?
    };
    let selected: Vec<_> = document.entities.iter().filter(|entity| requested.contains(&entity.id)).collect();
    if selected.len() != requested.len() {
        return Err("생성할 테이블을 찾을 수 없습니다.".into());
    }
    Ok((selected, columns))
}

mod postgres_creation;
pub(crate) use postgres_creation::{postgres_model_steps, PostgresModelCreate};
mod mysql_creation;
pub(crate) use mysql_creation::{mysql_model_script, mysql_model_steps, MysqlModelAlter, MysqlModelCreate};

fn foreign_key_columns<'a>(
    source: &Table<'a>,
    target: &Table<'a>,
    relation: &ModelRelation,
    engine: ModelEngine,
) -> Result<(Vec<&'a ModelColumn>, Vec<&'a ModelColumn>)> {
    let label = format!("{} → {}", source.name, target.name);
    if relation.fields.is_empty() {
        return Err(format!("{label} 관계의 외래 키 열을 연결하세요."));
    }
    if engine == ModelEngine::Sqlite && source.schema != target.schema {
        return Err(format!("{label} 관계의 두 테이블을 같은 SQLite 스키마에 두세요."));
    }
    let target_columns: Vec<_> = relation.fields.iter().map(|pair| pair.target).collect();
    let mut candidates = target.keys.iter().filter(|key| same_key_columns(key, &target_columns));
    let key = candidates.clone().find(|key| **key == target_columns).or_else(|| candidates.next())
        .ok_or_else(|| format!("{label} 관계가 대상 테이블의 전체 기본 키 또는 UNIQUE 키를 참조하도록 열을 연결하세요."))?;
    let mut pairs: Vec<_> = relation.fields.iter().collect();
    if engine.mysql_family() || matches!(engine, ModelEngine::SqlServer | ModelEngine::Oracle | ModelEngine::Snowflake) {
        // These engines require the referenced columns in key order.
        pairs.sort_by_key(|pair| key.iter().position(|column| *column == pair.target));
    }
    let from = pairs.iter().map(|pair| source.columns[&pair.source]).collect();
    let to = pairs.iter().map(|pair| target.columns[&pair.target]).collect();
    Ok((from, to))
}

fn foreign_key_sql(
    source: &Table<'_>,
    target: &str,
    relation: &ModelRelation,
    from: &[&ModelColumn],
    to: &[&ModelColumn],
    engine: ModelEngine,
) -> Result<String> {
    let prefix = constraint_prefix(relation.name.as_deref(), engine, &source.name)?;
    let mut sql = format!(
        "{prefix}FOREIGN KEY ({}) REFERENCES {target} ({})",
        names(from.iter().copied(), engine),
        names(to.iter().copied(), engine),
    );
    for (operation, action) in [("DELETE", relation.on_delete.as_deref()), ("UPDATE", relation.on_update.as_deref())] {
        if let Some(action) = action {
            if engine == ModelEngine::Oracle && matches!(action, "NO ACTION" | "RESTRICT") {
                continue;
            }
            let action = if engine == ModelEngine::SqlServer && action == "RESTRICT" { "NO ACTION" } else { action };
            sql.push_str(&format!(" ON {operation} {action}"));
        }
    }
    Ok(sql)
}

fn create_table_sql(table: &Table<'_>, options: &str) -> String {
    format!("CREATE TABLE {} (\n  {}\n){options};", table.name, table.definitions.join(",\n  "))
}

pub fn preview_schema_model_ddl(
    document: &ModelDefinition,
    engine: ModelEngine,
) -> Result<ModelDdlPreview> {
    document.encode(false)?;
    if document.engine.is_some_and(|source| source != engine) {
        return Err("모델의 원본 DB 엔진을 선택하세요.".into());
    }
    if document.entities.is_empty() {
        return Err("모델에 엔터티를 추가하세요.".into());
    }

    let dialect = engine_dialect(engine);
    let mut tables = document
        .entities
        .iter()
        .map(|entity| create_table(entity, engine, dialect))
        .collect::<Result<Vec<_>>>()?;
    let mut seen = HashSet::new();
    let mut oracle_namespace = oracle_generation::Namespace::default();
    let mut schemas = BTreeSet::new();
    for (entity, table) in document.entities.iter().zip(&tables) {
        if engine == ModelEngine::SqlServer {
            let names = std::iter::once(entity.name.as_str()).chain(entity.primary_key_name.as_deref())
                .chain(entity.constraints.iter().filter_map(ModelTableConstraint::name));
            for name in names { sql_server_generation::claim_object(&mut seen, table.schema, name)?; }
        } else if engine == ModelEngine::Oracle {
            oracle_namespace.table(entity, table)?;
        } else if engine == ModelEngine::Snowflake {
            if !seen.insert((table.schema, entity.name.clone())) {
                return Err(format!("출력 스키마에서 {} 이름이 중복됩니다.", table.name));
            }
        } else if !engine.mysql_family() {
            indexes::claim_namespace(&mut seen, table.schema, entity, engine)?;
        } else if !seen.insert((table.schema, entity.name.clone())) {
            return Err(format!("출력 스키마에서 {} 이름이 중복됩니다.", table.name));
        }
        if engine == ModelEngine::Postgres && table.schema != "public" {
            schemas.insert(table.schema);
        }
        if engine.mysql_family() && !table.schema.is_empty() {
            schemas.insert(table.schema);
        }
        if engine == ModelEngine::SqlServer && table.schema != "dbo" {
            schemas.insert(table.schema);
        }
        if engine == ModelEngine::Snowflake && !table.schema.is_empty() {
            schemas.insert(table.schema);
        }
    }
    let indexes: HashMap<_, _> = document
        .entities
        .iter()
        .enumerate()
        .map(|(index, entity)| (entity.id, index))
        .collect();
    let snowflake_order = (engine == ModelEngine::Snowflake).then(|| {
        let dependencies: Vec<_> = document.relationships.iter()
            .map(|relation| (indexes[&relation.source], indexes[&relation.target])).collect();
        snowflake_generation::creation_order(&dependencies, tables.len())
    });
    let mut alter = Vec::new();
    let mut foreign_keys = Vec::new();
    let mut unmapped_cardinality = 0;
    let mut inconsistent_actions = 0;
    let mut mysql_keys = HashSet::new();
    let mut duplicate_maria_keys = false;
    let mut restrict_actions = false;
    for relation in &document.relationships {
        let source_index = indexes[&relation.source];
        let target_index = indexes[&relation.target];
        let source = &tables[source_index];
        let target = &tables[target_index];
        let label = format!("{} → {}", source.name, target.name);
        if engine == ModelEngine::Snowflake {
            snowflake_generation::validate_foreign_key(&label, &document.entities[source_index], &document.entities[target_index], relation)?;
        }
        let (from, to) = foreign_key_columns(source, target, relation, engine)?;
        let source_columns: Vec<_> = from.iter().map(|column| column.id).collect();
        let unique_source = source.keys.iter().any(|key| same_key_columns(key, &source_columns));
        if !matches!(
            (relation.cardinality, unique_source),
            (ModelCardinality::OneToOne, true) | (ModelCardinality::ManyToOne, false)
        ) {
            unmapped_cardinality += 1;
        }
        let actions = [&relation.on_delete, &relation.on_update];
        if engine == ModelEngine::SqlServer {
            sql_server_generation::validate_foreign_key(&label, &from, actions)?;
            if let Some(name) = &relation.name { sql_server_generation::claim_object(&mut seen, source.schema, name)?; }
            restrict_actions |= actions.into_iter().flatten().any(|action| action == "RESTRICT");
        }
        if engine == ModelEngine::Oracle {
            oracle_generation::validate_foreign_key(&label, relation, &from)?;
            if let Some(name) = &relation.name {
                oracle_namespace.constraint(source.schema, name)?;
            }
        }
        if engine.mysql_family() {
            mysql_generation::validate_foreign_key(engine, &label, &from, actions)?;
            if let Some(name) = &relation.name {
                if !mysql_keys.insert((source.schema, name.to_lowercase())) {
                    if engine == ModelEngine::Mysql {
                        return Err(format!("같은 데이터베이스에 외래 키 이름이 중복됩니다. {}", quoted_for(name, engine)));
                    }
                    duplicate_maria_keys = true;
                }
            }
        }
        if actions
            .into_iter()
            .flatten()
            .any(|action| action == "SET NULL")
            && from.iter().any(|column| {
                column.required || column.primary_key && engine == ModelEngine::Postgres
            })
        {
            inconsistent_actions += 1;
        }
        let target_name = if engine != ModelEngine::Sqlite {
            target.name.clone()
        } else {
            quoted(&document.entities[indexes[&relation.target]].name)
        };
        let definition = foreign_key_sql(source, &target_name, relation, &from, &to, engine)?;
        foreign_keys.push(DdlDependency {
            source: source.name.clone(),
            target: target.name.clone(),
            source_columns: from.iter().map(|column| column.name.clone()).collect(),
            target_columns: to.iter().map(|column| column.name.clone()).collect(),
        });
        let inline = engine == ModelEngine::Sqlite || snowflake_order.as_ref().is_some_and(|(_, ranks)|
            ranks[target_index] <= ranks[source_index]);
        if !inline {
            let statement = format!("ALTER TABLE {} ADD {definition};", source.name);
            alter.push(if engine == ModelEngine::SqlServer { sql_server_generation::execute(&statement) } else { statement });
        } else {
            tables[source_index].definitions.push(definition);
        }
    }

    let mut warnings = Vec::new();
    if unmapped_cardinality > 0 {
        warnings.push(format!("관계 {unmapped_cardinality}개의 카디널리티를 현재 키 구성으로 보장할 수 없습니다. SQL에는 연결된 열의 외래 키를 출력합니다."));
    }
    if inconsistent_actions > 0 {
        warnings.push(format!("외래 키 {inconsistent_actions}개의 SET NULL 동작이 필수 열에 적용되면 실패할 수 있습니다."));
    }
    if engine == ModelEngine::Sqlite && tables.iter().any(|table| table.schema == "temp") {
        warnings.push("temp 스키마에 생성되는 테이블은 SQLite 연결을 닫으면 사라집니다.".into());
    }
    if engine.mysql_family() {
        mysql_generation::warnings(document, &tables, duplicate_maria_keys, &mut warnings);
    }
    if engine == ModelEngine::SqlServer && restrict_actions {
        warnings.push("SQL Server에서 RESTRICT 동작은 NO ACTION으로 출력합니다.".into());
    }
    if engine == ModelEngine::SqlServer && sql_server_generation::cascade_risk(document) {
        warnings.push("SQL Server에서 연쇄 삭제·갱신이 순환하거나 같은 테이블에 여러 경로로 도달할 수 있습니다. 외래 키 동작을 확인하세요.".into());
    }
    if engine == ModelEngine::Oracle {
        oracle_generation::warnings(document, dialect, &mut warnings);
    }
    if engine == ModelEngine::Snowflake {
        if document.entities.iter().any(|entity| !entity.snowflake_hybrid) {
            warnings.push("Snowflake 표준 테이블의 기본 키, UNIQUE 및 외래 키는 선언 전용입니다.".into());
        }
        if !alter.is_empty() {
            warnings.push("순환 참조의 외래 키는 테이블 생성 후 추가합니다. 같은 하이브리드 테이블에 외래 키를 여러 개 추가할 때는 앞선 인덱스 빌드가 끝난 뒤 실행하세요.".into());
        }
    }
    let mut statements = Vec::new();
    statements.extend(schemas.iter().map(|schema| match engine {
        ModelEngine::Mysql | ModelEngine::MariaDb => format!("CREATE DATABASE IF NOT EXISTS {} CHARACTER SET utf8mb4;", quoted_for(schema, engine)),
        ModelEngine::SqlServer => sql_server_generation::create_schema(schema),
        _ => format!("CREATE SCHEMA IF NOT EXISTS {};", quoted(schema)),
    }));
    let table_options = if engine.mysql_family() { " ENGINE=InnoDB DEFAULT CHARACTER SET=utf8mb4" } else { "" };
    let order = snowflake_order.map_or_else(|| (0..tables.len()).collect(), |(order, _)| order);
    statements.extend(order.into_iter().map(|index| {
        let table = &tables[index];
        if engine == ModelEngine::Snowflake && document.entities[index].snowflake_hybrid {
            return format!("CREATE HYBRID TABLE {} (\n  {}\n);", table.name, table.definitions.join(",\n  "));
        }
        let statement = create_table_sql(table, table_options);
        if engine == ModelEngine::SqlServer { sql_server_generation::execute(&statement) } else { statement }
    }));
    if !engine.mysql_family() && engine != ModelEngine::Snowflake {
        statements.extend(tables.iter().flat_map(|table| &table.indexes).map(|index| index.sql.clone()));
    }
    statements.extend(alter);
    for (entity, table) in document.entities.iter().zip(&tables) {
        for column in &entity.columns {
            let Some(comment) = &column.comment else { continue };
            let name = format!("{}.{}", table.name, quoted(&column.name));
            match engine {
                ModelEngine::Postgres => {
                    statements.push(postgres_creation::column_comment(&name, comment));
                }
                ModelEngine::Sqlite => {
                    let text = comment.replace("\r\n", "\n").replace('\r', "\n");
                    let lines = text.split('\n').map(|line| format!("-- {line}")).collect::<Vec<_>>();
                    statements.push(format!("-- {name}\n{}", lines.join("\n")));
                }
                ModelEngine::SqlServer => statements.push(sql_server_generation::column_comment(table.schema, &entity.name, &column.name, comment)?),
                ModelEngine::Oracle => statements.push(oracle_generation::column_comment(&name, comment)?),
                ModelEngine::Mysql | ModelEngine::MariaDb | ModelEngine::Snowflake => {}
            }
        }
    }
    let sql = if engine.mysql_family() { mysql_generation::script(statements, &mut warnings)? } else { transaction_sql(engine, statements)? };
    Ok(ModelDdlPreview {
        sql,
        schemas: schemas.len(),
        tables: tables.into_iter().map(|table| table.name).collect(),
        foreign_keys,
        warnings,
    })
}

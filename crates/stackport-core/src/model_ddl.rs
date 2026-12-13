use crate::{
    model_ddl_export::{check_expression, engine_dialect},
    open_sql_file_with_encoding,
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::ModelIdentity,
    ForeignKeyInfo, ModelEngine, Result, SqlFileEncoding,
};
use serde::Serialize;
use sqlparser::{
    ast::{
        AlterColumnOperation, AlterTableOperation, ColumnDef, ColumnOption, Expr,
        CheckConstraint, CreateIndex, CreateTableOptions, ForeignKeyConstraint, GeneratedAs, Ident, IndexColumn, IndexType, NullsDistinctOption, ObjectName, ObjectType,
        OrderBySort, PrimaryKeyConstraint, Set, Statement, TableConstraint, UniqueConstraint, Use, Value,
    },
    dialect::SQLiteDialect,
    parser::Parser,
    tokenizer::{Token, TokenWithSpan, Tokenizer, TokenizerError},
};
use std::collections::{HashMap, HashSet};

mod mysql;
mod oracle;
mod snowflake;
mod sql_server;

const TABLE_LIMIT: usize = 512;
const FIELD_LIMIT: usize = 30_000;
const STATEMENT_LIMIT: usize = 4_096;

#[derive(Serialize)]
pub struct DdlModelSnapshot {
    tables: Vec<DdlTable>,
    ignored_statements: usize,
    omitted_options: usize,
}

#[derive(Serialize)]
struct DdlTable {
    #[serde(flatten)]
    diagram: DiagramTable,
    source: DdlName,
    label: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    snowflake_hybrid: bool,
}

#[derive(Serialize)]
struct DdlName {
    #[serde(skip_serializing_if = "Option::is_none")]
    schema: Option<String>,
    name: String,
}

type NameKey = (String, String);

struct TableSpec {
    name: DdlName,
    columns: Vec<DiagramColumn>,
    foreign_keys: Vec<ForeignKeySpec>,
    primary_key_name: Option<String>,
    constraints: Vec<DdlConstraint>,
    indexes: Vec<DdlIndex>,
    snowflake_hybrid: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct DdlIndex {
    pub(crate) name: String,
    pub(crate) unique: bool,
    pub(crate) columns: Vec<DdlIndexColumn>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) where_sql: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) include: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct DdlIndexColumn {
    pub(crate) column: String,
    pub(crate) descending: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum DdlConstraint {
    Unique {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        columns: Vec<String>,
    },
    Check {
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        expression: String,
    },
}

struct ForeignKeySpec {
    name: Option<String>,
    columns: Vec<String>,
    targets: Vec<NameKey>,
    referred_columns: Vec<String>,
    on_delete: String,
    on_update: String,
}

struct Catalog {
    engine: ModelEngine,
    search_path: Vec<String>,
    by_name: HashMap<NameKey, usize>,
    tables: Vec<TableSpec>,
    pending_creates: HashSet<NameKey>,
    ignored: usize,
    omitted: usize,
}

impl DdlName {
    fn label(&self, engine: ModelEngine) -> String {
        if engine == ModelEngine::SqlServer {
            return format!("{}.{}",
                crate::sql_server::quoted_identifier(self.schema.as_deref().unwrap_or("dbo")),
                crate::sql_server::quoted_identifier(&self.name));
        }
        if engine == ModelEngine::Oracle {
            return self.schema.as_ref().map_or_else(
                || crate::model_ddl_export::quoted_for(&self.name, engine),
                |schema| format!("{}.{}", crate::model_ddl_export::quoted_for(schema, engine), crate::model_ddl_export::quoted_for(&self.name, engine)),
            );
        }
        if engine == ModelEngine::Sqlite
            && self
                .schema
                .as_deref()
                .is_none_or(|schema| schema.eq_ignore_ascii_case("main"))
        {
            return self.name.clone();
        }
        fn quote(value: &str) -> String {
            let mut bytes = value.bytes();
            if bytes
                .next()
                .is_some_and(|byte| byte.is_ascii_lowercase() || byte == b'_')
                && bytes.all(|byte| {
                    byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || matches!(byte, b'_' | b'$')
                })
            {
                value.into()
            } else {
                format!("\"{}\"", value.replace('"', "\"\""))
            }
        }
        self.schema.as_ref().map_or_else(
            || quote(&self.name),
            |schema| format!("{}.{}", quote(schema), quote(&self.name)),
        )
    }
}

fn name_part(ident: &Ident, engine: ModelEngine) -> String {
    if engine == ModelEngine::Postgres && ident.quote_style.is_none() {
        ident.value.to_ascii_lowercase()
    } else if engine == ModelEngine::Oracle && ident.quote_style.is_none() {
        ident.value.to_uppercase()
    } else if engine == ModelEngine::Snowflake && ident.quote_style.is_none() {
        ident.value.to_ascii_uppercase()
    } else if engine == ModelEngine::SqlServer && ident.quote_style == Some('[') {
        ident.value.replace("]]", "]")
    } else {
        ident.value.clone()
    }
}

fn key_part(value: &str, engine: ModelEngine) -> String {
    if engine == ModelEngine::Sqlite {
        value.to_ascii_lowercase()
    } else {
        value.into()
    }
}

fn field_key(value: &str, engine: ModelEngine) -> String {
    if engine.mysql_family() { value.to_lowercase() } else { key_part(value, engine) }
}

fn key_candidates(name: &DdlName, search: &[String], engine: ModelEngine) -> Vec<NameKey> {
    let name_key = key_part(&name.name, engine);
    if let Some(schema) = &name.schema {
        vec![(key_part(schema, engine), name_key)]
    } else {
        search
            .iter()
            .map(|schema| (key_part(schema, engine), name_key.clone()))
            .collect()
    }
}

fn object_name(name: &ObjectName, engine: ModelEngine) -> Result<DdlName> {
    let parts = name
        .0
        .iter()
        .map(|part| {
            part.as_ident()
                .map(|ident| name_part(ident, engine))
                .ok_or("고정된 이름으로 선언한 테이블을 선택하세요.")
        })
        .collect::<std::result::Result<Vec<_>, _>>()?;
    match parts.as_slice() {
        [name] => Ok(DdlName {
            schema: None,
            name: name.clone(),
        }),
        [schema, name] => Ok(DdlName {
            schema: Some(schema.clone()),
            name: name.clone(),
        }),
        _ => Err("스키마와 테이블 두 부분까지의 이름을 사용할 수 있습니다.".into()),
    }
}

fn column_mut<'a>(
    table: &'a mut TableSpec,
    name: &str,
    engine: ModelEngine,
) -> Option<&'a mut DiagramColumn> {
    let name = field_key(name, engine);
    table
        .columns
        .iter_mut()
        .find(|column| field_key(&column.name, engine) == name)
}

fn assign_primary(table: &mut TableSpec, names: Vec<String>, engine: ModelEngine) -> Result<()> {
    if names.is_empty()
        || table
            .columns
            .iter()
            .any(|column| column.primary_key_position != 0)
    {
        return Err(
            "기본 키 선언을 확인하세요. 한 테이블에는 기본 키를 하나 지정할 수 있습니다.".into(),
        );
    }
    for (index, name) in names.iter().enumerate() {
        let column =
            column_mut(table, name, engine).ok_or("기본 키에 해당하는 열을 찾을 수 없습니다.")?;
        if column.primary_key_position != 0 {
            return Err("기본 키에 동일한 열이 여러 번 지정되었습니다.".into());
        }
        column.primary_key_position = (index + 1) as i64;
        if !matches!(engine, ModelEngine::Sqlite | ModelEngine::Snowflake) {
            column.not_null = true;
        }
    }
    Ok(())
}

fn primary_columns(key: &PrimaryKeyConstraint, engine: ModelEngine) -> Result<Vec<String>> {
    key.columns
        .iter()
        .map(|column| match &column.column.expr {
            Expr::Identifier(ident) => Ok(name_part(ident, engine)),
            _ => Err("열 이름으로 선언한 기본 키를 가져올 수 있습니다.".into()),
        })
        .collect()
}

fn bounded_default(value: &Expr) -> String {
    value
        .to_string()
        .chars()
        .take(crate::schema_model::DEFAULT_SQL_LIMIT + 1)
        .collect()
}

fn foreign_key(
    key: ForeignKeyConstraint,
    columns: Vec<String>,
    table: &DdlName,
    search: &[String],
    engine: ModelEngine,
) -> Result<ForeignKeySpec> {
    if columns.is_empty()
        || (!key.referred_columns.is_empty() && key.referred_columns.len() != columns.len())
    {
        return Err("외래 키의 양쪽 열 수를 확인하세요.".into());
    }
    let target_scope = if engine == ModelEngine::Sqlite || engine.mysql_family() {
        table.schema.as_ref().map_or(search, std::slice::from_ref)
    } else {
        search
    };
    let targets = key_candidates(
        &object_name(&key.foreign_table, engine)?,
        target_scope,
        engine,
    );
    Ok(ForeignKeySpec {
        name: key.name.as_ref().map(|name| name_part(name, engine)),
        columns,
        targets,
        referred_columns: key
            .referred_columns
            .iter()
            .map(|column| name_part(column, engine))
            .collect(),
        on_delete: key
            .on_delete
            .map_or_else(|| "NO ACTION".into(), |action| action.to_string()),
        on_update: key
            .on_update
            .map_or_else(|| "NO ACTION".into(), |action| action.to_string()),
    })
}

fn add_constraint(
    table: &mut TableSpec,
    constraint: TableConstraint,
    search: &[String],
    engine: ModelEngine,
) -> Result<usize> {
    match constraint {
        TableConstraint::PrimaryKey(key) => {
            let omitted = usize::from(
                key.characteristics.is_some()
                    || key.index_type.is_some()
                    || !key.index_options.is_empty()
                    || !key.include.is_empty()
                    || (engine.mysql_family() || engine == ModelEngine::SqlServer)
                        && key.columns.iter().any(|column| column.column.options.sort == Some(OrderBySort::Desc)),
            );
            assign_primary(table, primary_columns(&key, engine)?, engine)?;
            table.primary_key_name = key.name.as_ref().map(|name| name_part(name, engine));
            Ok(omitted)
        }
        TableConstraint::ForeignKey(key) => {
            let omitted = usize::from(key.match_kind.is_some() || key.characteristics.is_some());
            let columns = key
                .columns
                .iter()
                .map(|column| name_part(column, engine))
                .collect();
            table
                .foreign_keys
                .push(foreign_key(key, columns, &table.name, search, engine)?);
            Ok(omitted)
        }
        TableConstraint::Unique(key) if engine.mysql_family() => mysql::add_unique_index(table, key, engine),
        TableConstraint::Unique(key) => Ok(add_unique(table, key, None, engine)),
        TableConstraint::Check(rule) => Ok(add_check(table, rule, engine)),
        TableConstraint::Index(key) if engine.mysql_family() => mysql::add_inline_index(table, key, engine),
        _ => Ok(1),
    }
}

fn add_unique(table: &mut TableSpec, key: UniqueConstraint, column: Option<&str>, engine: ModelEngine) -> usize {
    let Some(rule) = decode_unique(&key, column, engine) else { return 1 };
    table.constraints.push(rule);
    usize::from(engine == ModelEngine::SqlServer && key.columns.iter().any(|column| column.column.options.sort == Some(OrderBySort::Desc)))
}

fn decode_unique(key: &UniqueConstraint, column: Option<&str>, engine: ModelEngine) -> Option<DdlConstraint> {
    if key.nulls_distinct == NullsDistinctOption::NotDistinct || key.characteristics.is_some()
        || key.index_type.is_some() || !key.index_options.is_empty() || !key.include.is_empty()
    {
        return None;
    }
    let columns = if let Some(column) = column {
        vec![column.to_owned()]
    } else {
        let columns = key.columns.iter().map(|column| match &column.column.expr {
            Expr::Identifier(ident) if column.operator_class.is_none() && column.column.with_fill.is_none()
                && (column.column.options == Default::default() || engine == ModelEngine::SqlServer
                    && column.column.options.nulls_first.is_none()
                    && matches!(column.column.options.sort, Some(OrderBySort::Asc | OrderBySort::Desc))) => Some(name_part(ident, engine)),
            _ => None,
        }).collect::<Option<Vec<_>>>();
        columns.filter(|columns| !columns.is_empty())?
    };
    Some(DdlConstraint::Unique {
        name: key.name.as_ref().or(key.index_name.as_ref()).map(|name| name_part(name, engine)),
        columns,
    })
}

pub(crate) fn sqlite_catalog_unique_constraints(sql: &str) -> Vec<DdlConstraint> {
    let engine = ModelEngine::Sqlite;
    if sql.len() > SQLITE_INDEX_SQL_LIMIT { return Vec::new(); }
    let Ok(mut parser) = Parser::new(engine_dialect(engine)).with_recursion_limit(48).try_with_sql(sql) else { return Vec::new() };
    let Ok(statements) = parser.parse_statements() else { return Vec::new() };
    let [Statement::CreateTable(table)] = statements.as_slice() else { return Vec::new() };
    let inline = table.columns.iter().flat_map(|column| column.options.iter().filter_map(|option| {
        let ColumnOption::Unique(key) = &option.option else { return None };
        let mut constraint = decode_unique(key, Some(&column.name.value), engine)?;
        if let DdlConstraint::Unique { name, .. } = &mut constraint {
            if let Some(label) = &option.name { *name = Some(name_part(label, engine)); }
        }
        Some(constraint)
    }));
    inline.chain(table.constraints.iter().filter_map(|item| {
        let TableConstraint::Unique(key) = item else { return None };
        decode_unique(key, None, engine)
    })).collect()
}

pub(crate) fn postgres_catalog_unique_constraint(name: String, definition: &str) -> Option<DdlConstraint> {
    let engine = ModelEngine::Postgres;
    let ddl = format!("CREATE TABLE stackport_key ({definition})");
    let statements = Parser::new(engine_dialect(engine)).with_recursion_limit(48).try_with_sql(&ddl).ok()?.parse_statements().ok()?;
    let [Statement::CreateTable(table)] = statements.as_slice() else { return None };
    let [TableConstraint::Unique(key)] = table.constraints.as_slice() else { return None };
    let DdlConstraint::Unique { columns, .. } = decode_unique(key, None, engine)? else { return None };
    Some(DdlConstraint::Unique { name: Some(name), columns })
}

fn add_check(table: &mut TableSpec, rule: CheckConstraint, engine: ModelEngine) -> usize {
    if rule.no_inherit || rule.enforced == Some(false) {
        return 1;
    }
    let expression = bounded_default(&rule.expr);
    if expression.chars().count() > crate::schema_model::DEFAULT_SQL_LIMIT {
        return 1;
    }
    if engine == ModelEngine::SqlServer && check_expression(&expression, engine, engine_dialect(engine)).is_none() {
        return 1;
    }
    table.constraints.push(DdlConstraint::Check {
        name: rule.name.as_ref().map(|name| name_part(name, engine)),
        expression,
    });
    0
}

fn add_column(
    table: &mut TableSpec,
    column: ColumnDef,
    if_absent: bool,
    search: &[String],
    engine: ModelEngine,
) -> Result<usize> {
    let name = name_part(&column.name, engine);
    if column_mut(table, &name, engine).is_some() {
        return if if_absent {
            Ok(0)
        } else {
            Err("테이블에 같은 이름의 열이 여러 번 선언되었습니다.".into())
        };
    }
    let not_null = column
        .options
        .iter()
        .any(|option| matches!(option.option, ColumnOption::NotNull));
    table.columns.push(DiagramColumn {
        name: name.clone(),
        declared_type: if engine == ModelEngine::SqlServer { sql_server::declared_type(&column.data_type) } else { column.data_type.to_string() },
        primary_key_position: 0,
        not_null,
        default_sql: None,
        comment: None,
        has_unmodeled_options: None,
        identity: None,
        snowflake_identity: None,
    });
    let mut omitted = 0;
    for option in column.options {
        match option.option {
            ColumnOption::NotNull | ColumnOption::Null => {}
            ColumnOption::Default(value) => {
                if engine == ModelEngine::SqlServer {
                    omitted += sql_server::set_default(table.columns.last_mut().expect("new column"), &value, option.name.is_some());
                } else if engine == ModelEngine::Oracle {
                    omitted += oracle::set_default(table.columns.last_mut().expect("new column"), &value);
                } else {
                    table.columns.last_mut().expect("new column").default_sql = Some(bounded_default(&value));
                }
            }
            ColumnOption::PrimaryKey(key) => {
                omitted +=
                    usize::from(key.characteristics.is_some() || !key.index_options.is_empty());
                assign_primary(table, vec![name.clone()], engine)?;
                table.primary_key_name = option
                    .name
                    .as_ref()
                    .or(key.name.as_ref())
                    .map(|name| name_part(name, engine));
            }
            ColumnOption::ForeignKey(mut key) => {
                omitted += usize::from(key.match_kind.is_some() || key.characteristics.is_some());
                key.name = option.name.or(key.name);
                table.foreign_keys.push(foreign_key(
                    key,
                    vec![name.clone()],
                    &table.name,
                    search,
                    engine,
                )?);
            }
            ColumnOption::Unique(mut key) => {
                key.name = option.name.or(key.name);
                omitted += add_unique(table, key, Some(&name), engine);
            }
            ColumnOption::Check(mut rule) => {
                rule.name = option.name.or(rule.name);
                omitted += add_check(table, rule, engine);
            }
            option if engine == ModelEngine::Sqlite && sqlite_autoincrement(&option) => {
                table.columns.last_mut().expect("new column").identity = Some(ModelIdentity::ByDefault);
            }
            option if engine.mysql_family() && mysql::auto_increment(&option) => {
                let column = table.columns.last_mut().expect("new column");
                column.identity = Some(ModelIdentity::ByDefault);
                column.not_null = true;
            }
            ColumnOption::Identity(identity) if engine == ModelEngine::SqlServer => {
                omitted += sql_server::apply_identity(table.columns.last_mut().expect("new column"), identity);
            }
            ColumnOption::Comment(comment) if engine.mysql_family() => {
                table.columns.last_mut().expect("new column").comment = Some(comment);
            }
            ColumnOption::Generated { generation_expr: Some(_), .. } | ColumnOption::OnUpdate(_) | ColumnOption::Invisible if engine.mysql_family() => {
                table.columns.last_mut().expect("new column").has_unmodeled_options = Some(true);
                omitted += 1;
            }
            ColumnOption::Generated { generated_as, sequence_options, generation_expr: None, .. }
                if matches!(engine, ModelEngine::Postgres | ModelEngine::Oracle) => {
                let column = table.columns.last_mut().expect("new column");
                omitted += apply_postgres_identity(column, Some(generated_as), sequence_options.is_some_and(|options| !options.is_empty()));
            }
            _ => omitted += 1,
        }
    }
    Ok(omitted)
}

fn sqlite_autoincrement(option: &ColumnOption) -> bool {
    matches!(option, ColumnOption::DialectSpecific(tokens)
        if matches!(tokens.as_slice(), [Token::Word(word)] if word.value.eq_ignore_ascii_case("AUTOINCREMENT")))
}

fn apply_postgres_identity(column: &mut DiagramColumn, mode: Option<GeneratedAs>, has_options: bool) -> usize {
    let identity = match mode {
        Some(GeneratedAs::Always) => ModelIdentity::Always,
        Some(GeneratedAs::ByDefault) => ModelIdentity::ByDefault,
        _ => return 1,
    };
    column.identity = Some(identity);
    column.not_null = true;
    usize::from(has_options)
}

pub(crate) fn sqlite_identity_column(sql: &str) -> Option<String> {
    let statement = Parser::new(&SQLiteDialect {}).with_recursion_limit(48)
        .try_with_sql(sql).ok()?.parse_statements().ok()?.into_iter().next()?;
    let Statement::CreateTable(table) = statement else { return None };
    table.columns.into_iter().find(|column| column.options.iter().any(|item| sqlite_autoincrement(&item.option)))
        .map(|column| column.name.value)
}

fn decode_index(index: &CreateIndex, name: String, engine: ModelEngine) -> Option<DdlIndex> {
    if !matches!(index.using, None | Some(IndexType::BTree)) || (engine != ModelEngine::SqlServer && !index.include.is_empty())
        || index.nulls_distinct == Some(false) || !index.with.is_empty() || !index.index_options.is_empty()
        || !index.alter_options.is_empty() || (engine.mysql_family() && index.predicate.is_some())
    {
        return None;
    }
    let columns = index_columns(&index.columns, engine)?;
    let where_sql = if let Some(predicate) = &index.predicate {
        let source = bounded_default(predicate);
        if source.chars().count() > crate::schema_model::DEFAULT_SQL_LIMIT {
            return None;
        }
        Some(check_expression(&source, engine, engine_dialect(engine))?)
    } else { None };
    Some(DdlIndex { name, unique: index.unique, columns, where_sql, include: Vec::new() })
}

fn index_columns(parts: &[IndexColumn], engine: ModelEngine) -> Option<Vec<DdlIndexColumn>> {
    if parts.is_empty() { return None; }
    parts.iter().map(|part| {
        let Expr::Identifier(column) = &part.column.expr else { return None };
        if part.operator_class.is_some() || part.column.with_fill.is_some() || part.column.options.nulls_first.is_some()
            || matches!(part.column.options.sort, Some(OrderBySort::Using(_))) {
            return None;
        }
        Some(DdlIndexColumn { column: name_part(column, engine), descending: part.column.options.sort == Some(OrderBySort::Desc) })
    }).collect()
}

pub(crate) const SQLITE_INDEX_SQL_LIMIT: usize = 128 * 1024;
pub(crate) const POSTGRES_INDEX_SQL_LIMIT: usize = 32 * 1024;

pub(crate) fn postgres_catalog_index(sql: &str, name: &str, table: &str, schema: &str) -> Option<DdlIndex> {
    if sql.len() > POSTGRES_INDEX_SQL_LIMIT {
        return None;
    }
    let engine = ModelEngine::Postgres;
    let mut statements = Parser::new(engine_dialect(engine)).with_recursion_limit(48)
        .try_with_sql(sql).ok()?.parse_statements().ok()?;
    let [Statement::CreateIndex(index)] = statements.as_mut_slice() else { return None };
    let index_name = object_name(index.name.as_ref()?, engine).ok()?;
    let owner = object_name(&index.table_name, engine).ok()?;
    if index_name.name != name || owner.name != table
        || [index_name.schema, owner.schema].iter().flatten().any(|value| value != schema) {
        return None;
    }
    // PostgreSQL's catalog adds parentheses around partial-index predicates.
    while let Some(Expr::Nested(inner)) = index.predicate.as_ref() {
        index.predicate = Some(*inner.clone());
    }
    let decoded = decode_index(index, name.to_owned(), engine)?;
    let mut keys = HashSet::new();
    decoded.columns.iter().all(|part| keys.insert(&part.column)).then_some(decoded)
}

pub(crate) fn sqlite_catalog_index(sql: &str, name: &str, table: &str) -> Option<DdlIndex> {
    let engine = ModelEngine::Sqlite;
    if sql.len() > SQLITE_INDEX_SQL_LIMIT || name.trim().is_empty() || name.chars().count() > 256
        || name.chars().any(char::is_control) {
        return None;
    }
    let statements = Parser::new(engine_dialect(engine)).with_recursion_limit(48)
        .try_with_sql(sql).ok()?.parse_statements().ok()?;
    let [Statement::CreateIndex(index)] = statements.as_slice() else { return None };
    let index_name = object_name(index.name.as_ref()?, engine).ok()?;
    let owner = object_name(&index.table_name, engine).ok()?;
    if !index_name.name.eq_ignore_ascii_case(name) || !owner.name.eq_ignore_ascii_case(table)
        || [index_name.schema, owner.schema].iter().flatten().any(|schema| !schema.eq_ignore_ascii_case("main")) {
        return None;
    }
    let decoded = decode_index(index, name.to_owned(), engine)?;
    let mut keys = HashSet::new();
    decoded.columns.iter().all(|part| keys.insert(part.column.to_ascii_lowercase())).then_some(decoded)
}

impl Catalog {
    fn add_index(&mut self, index: CreateIndex) -> Result<()> {
        let Some(name) = index.name.as_ref() else {
            self.omitted += 1;
            return Ok(());
        };
        let name = object_name(name, self.engine)?;
        let mut owner = object_name(&index.table_name, self.engine)?;
        if self.engine == ModelEngine::Sqlite && owner.schema.is_none() {
            owner.schema = name.schema.clone();
        }
        let Some(position) = key_candidates(&owner, &self.search_path, self.engine).iter()
            .find_map(|key| self.by_name.get(key)).copied() else {
            self.ignored += 1;
            return Ok(());
        };
        let table = &mut self.tables[position];
        let Some(decoded) = decode_index(&index, name.name, self.engine) else {
            self.omitted += 1;
            return Ok(());
        };
        if table.indexes.iter().any(|index| field_key(&index.name, self.engine) == field_key(&decoded.name, self.engine)) {
            return if index.if_not_exists { Ok(()) } else { Err("같은 인덱스가 여러 번 선언되었습니다.".into()) };
        }
        if self.engine == ModelEngine::SqlServer && !index.include.is_empty() {
            self.omitted += 1;
        }
        table.indexes.push(decoded);
        Ok(())
    }

    fn set_path(&mut self, values: Vec<Expr>) -> Result<()> {
        let mut search = Vec::new();
        for value in values {
            let schema = match value {
                Expr::Identifier(ident)
                    if ident.quote_style.is_none()
                        && ident.value.eq_ignore_ascii_case("default") =>
                {
                    "public".into()
                }
                Expr::Identifier(ident) => name_part(&ident, self.engine),
                Expr::Value(value) => match value.value {
                    Value::SingleQuotedString(schema) => schema,
                    _ => return Err("DDL의 search_path에 스키마 이름을 지정하세요.".into()),
                },
                _ => return Err("DDL의 search_path에 스키마 이름을 지정하세요.".into()),
            };
            if !matches!(schema.as_str(), "$user" | "pg_catalog" | "") {
                search.push(schema);
            }
        }
        self.search_path = search;
        Ok(())
    }

    fn read(&mut self, statement: Statement) -> Result<()> {
        match statement {
            Statement::CreateTable(table) => {
                if table.query.is_some() || table.like.is_some() || table.clone.is_some() || table.inherits.is_some()
                    || table.partition_of.is_some() || table.external
                {
                    self.ignored += 1;
                    return Ok(());
                }
                let mut name = object_name(&table.name, self.engine)?;
                if name.schema.is_none() && self.engine == ModelEngine::Postgres {
                    name.schema = Some(self.search_path.first().ok_or("테이블 이름에 스키마를 지정하세요.")?.clone());
                }
                if name.schema.is_none() && self.engine.mysql_family() {
                    name.schema = self.search_path.first().filter(|name| !name.is_empty()).cloned();
                }
                if self.engine == ModelEngine::SqlServer {
                    if name.name.starts_with('#') {
                        self.ignored += 1;
                        return Ok(());
                    }
                    name.schema.get_or_insert_with(|| "dbo".into());
                }
                if name.schema.is_none() && table.temporary && self.engine == ModelEngine::Sqlite {
                    name.schema = Some("temp".into());
                }
                let key = key_candidates(&name, &self.search_path, self.engine).remove(0);
                if self.by_name.contains_key(&key) {
                    return if table.if_not_exists { Ok(()) } else { Err("같은 테이블이 여러 번 선언되었습니다.".into()) };
                }
                if self.tables.len() >= TABLE_LIMIT {
                    return Err("DDL 파일에서 최대 512개 테이블을 가져올 수 있습니다.".into());
                }
                let mut spec = TableSpec { name, columns: Vec::new(), foreign_keys: Vec::new(), primary_key_name: None,
                    constraints: Vec::new(), indexes: Vec::new(), snowflake_hybrid: false };
                self.omitted += usize::from(table.strict || table.without_rowid || table.partition_by.is_some() || table.temporary || table.unlogged);
                if self.engine.mysql_family() {
                    self.omitted += usize::from(table.table_options != CreateTableOptions::None || table.comment.is_some());
                }
                for column in table.columns {
                    self.omitted += add_column(&mut spec, column, false, &self.search_path, self.engine)?;
                }
                for constraint in table.constraints {
                    self.omitted += add_constraint(&mut spec, constraint, &self.search_path, self.engine)?;
                }
                self.pending_creates.remove(&key);
                self.by_name.insert(key, self.tables.len());
                self.tables.push(spec);
            }
            Statement::AlterTable(alter) => {
                let name = object_name(&alter.name, self.engine)?;
                let mut keys = key_candidates(&name, &self.search_path, self.engine);
                if name.schema.is_none() && self.engine == ModelEngine::Sqlite {
                    keys.insert(0, ("temp".into(), key_part(&name.name, self.engine)));
                }
                let Some(position) = keys.iter().find_map(|key| self.by_name.get(key)).copied() else {
                    self.ignored += 1;
                    return Ok(());
                };
                let table = &mut self.tables[position];
                for operation in alter.operations {
                    match operation {
                        AlterTableOperation::AddConstraint { constraint, not_valid } => {
                            self.omitted += usize::from(not_valid) + add_constraint(table, constraint, &self.search_path, self.engine)?;
                        }
                        AlterTableOperation::AddColumn { column_def, if_not_exists, column_position: None, .. } => {
                            self.omitted += add_column(table, column_def, if_not_exists, &self.search_path, self.engine)?;
                        }
                        AlterTableOperation::AlterColumn { column_name, op } => {
                            let column = column_mut(table, &name_part(&column_name, self.engine), self.engine)
                                .ok_or("ALTER TABLE에 지정한 열을 찾을 수 없습니다.")?;
                            match op {
                                AlterColumnOperation::SetNotNull => column.not_null = true,
                                AlterColumnOperation::DropNotNull => column.not_null = false,
                                AlterColumnOperation::SetDefault { value } => column.default_sql = Some(bounded_default(&value)),
                                AlterColumnOperation::DropDefault => column.default_sql = None,
                                AlterColumnOperation::SetDataType { data_type, using, .. } => {
                                    column.declared_type = data_type.to_string();
                                    self.omitted += usize::from(using.is_some());
                                }
                                AlterColumnOperation::AddGenerated { generated_as, sequence_options } => {
                                    self.omitted += apply_postgres_identity(column, generated_as, sequence_options.is_some_and(|options| !options.is_empty()));
                                }
                            }
                        }
                        AlterTableOperation::OwnerTo { .. } | AlterTableOperation::EnableRowLevelSecurity
                        | AlterTableOperation::DisableRowLevelSecurity => self.omitted += 1,
                        _ => return Err("모델에 반영할 수 없는 ALTER TABLE 변경이 있습니다. 최종 테이블 정의가 담긴 SQL 파일을 선택하세요.".into()),
                    }
                }
            }
            Statement::Set(Set::SingleAssignment { variable, values, .. })
                if self.engine == ModelEngine::Postgres && variable.to_string().eq_ignore_ascii_case("search_path") => self.set_path(values)?,
            Statement::Use(Use::Object(database) | Use::Database(database)) if self.engine.mysql_family() => {
                let database = object_name(&database, self.engine)?;
                if database.schema.is_some() { return Err("USE에 데이터베이스 이름 하나를 지정하세요.".into()); }
                self.search_path = vec![database.name];
            }
            Statement::CreateIndex(index) => self.add_index(index)?,
            Statement::CreateView(view) if self.engine.mysql_family() => {
                let name = object_name(&view.name, self.engine)?;
                for key in key_candidates(&name, &self.search_path, self.engine) { self.pending_creates.remove(&key); }
                self.ignored += 1;
            }
            Statement::Drop { object_type: ObjectType::Index, names, .. } if matches!(self.engine, ModelEngine::Sqlite | ModelEngine::Postgres) => {
                for name in names {
                    let name = object_name(&name, self.engine)?;
                    let keys = key_candidates(&name, &self.search_path, self.engine);
                    'candidates: for (schema, key) in keys {
                        for table in &mut self.tables {
                            let owner = key_candidates(&table.name, &self.search_path, self.engine).remove(0).0;
                            if owner == schema {
                                if let Some(position) = table.indexes.iter().position(|index| key_part(&index.name, self.engine) == key) {
                                    table.indexes.remove(position);
                                    break 'candidates;
                                }
                            }
                        }
                    }
                }
            }
            Statement::Drop { object_type: ObjectType::Table, if_exists: true, names, .. } if self.engine.mysql_family() => {
                for name in names {
                    let key = key_candidates(&object_name(&name, self.engine)?, &self.search_path, self.engine).remove(0);
                    if self.by_name.contains_key(&key) {
                        return Err("이미 읽은 테이블을 삭제하는 DDL이 있습니다. 최종 테이블 정의가 담긴 SQL 파일을 선택하세요.".into());
                    }
                    self.pending_creates.insert(key);
                }
            }
            Statement::Drop { object_type: ObjectType::Table | ObjectType::Schema | ObjectType::Database | ObjectType::Index, .. } =>
                return Err("테이블 또는 스키마를 삭제하는 DDL이 있습니다. 최종 테이블 정의가 담긴 SQL 파일을 선택하세요.".into()),
            _ => self.ignored += 1,
        }
        Ok(())
    }

    fn finish(self) -> Result<DdlModelSnapshot> {
        if !self.pending_creates.is_empty() {
            return Err("DROP TABLE IF EXISTS 뒤에 같은 테이블의 CREATE TABLE 정의가 필요합니다.".into());
        }
        if self.tables.is_empty() {
            return Err("가져올 테이블 정의를 찾을 수 없습니다.".into());
        }
        let columns: Vec<HashMap<String, String>> = self
            .tables
            .iter()
            .map(|table| {
                table
                    .columns
                    .iter()
                    .map(|column| (field_key(&column.name, self.engine), column.name.clone()))
                    .collect()
            })
            .collect();
        let mut remaining = FIELD_LIMIT;
        let tables = self
            .tables
            .into_iter()
            .enumerate()
            .map(|(index, mut table)| {
                remaining = remaining
                    .checked_sub(table.columns.len())
                    .ok_or("DDL 파일의 열과 외래 키 대응이 30,000개를 넘습니다.")?;
                let mut foreign_keys = Vec::new();
                for (group, key) in table.foreign_keys.into_iter().enumerate() {
                    let target = key
                        .targets
                        .iter()
                        .find_map(|candidate| self.by_name.get(candidate))
                        .copied();
                    remaining = remaining
                        .checked_sub(key.columns.len())
                        .ok_or("DDL 파일의 열과 외래 키 대응이 30,000개를 넘습니다.")?;
                    for (sequence, source) in key.columns.iter().enumerate() {
                        let from_column = columns[index]
                            .get(&field_key(source, self.engine))
                            .cloned()
                            .ok_or("외래 키에 해당하는 시작 열을 찾을 수 없습니다.")?;
                        let to_column = key.referred_columns.get(sequence).map(|name| {
                            target
                                .and_then(|position| {
                                    columns[position].get(&field_key(name, self.engine))
                                })
                                .cloned()
                                .unwrap_or_else(|| name.clone())
                        });
                        foreign_keys.push(ForeignKeyInfo {
                            id: group as i64,
                            sequence: sequence as i64,
                            target_table: target.map_or_else(
                                || format!("missing:{group}"),
                                |position| position.to_string(),
                            ),
                            from_column,
                            to_column,
                            on_delete: key.on_delete.clone(),
                            on_update: key.on_update.clone(),
                            name: key.name.clone(),
                        });
                    }
                }
                for constraint in &mut table.constraints {
                    match constraint {
                        DdlConstraint::Unique { columns: key, .. } => {
                            remaining = remaining.checked_sub(key.len()).ok_or("DDL 파일의 열과 키 대응이 30,000개를 넘습니다.")?;
                            for column in key {
                                *column = columns[index].get(&field_key(column, self.engine)).cloned()
                                    .ok_or("UNIQUE 제약에 해당하는 열을 찾을 수 없습니다.")?;
                            }
                        }
                        DdlConstraint::Check { .. } => {
                            remaining = remaining.checked_sub(1).ok_or("DDL 파일의 열과 제약 조건이 30,000개를 넘습니다.")?;
                        }
                    }
                }
                for key in &mut table.indexes {
                    remaining = remaining.checked_sub(key.columns.len() + key.include.len()).ok_or("DDL 파일의 열과 인덱스 열이 30,000개를 넘습니다.")?;
                    for part in &mut key.columns {
                        part.column = columns[index].get(&field_key(&part.column, self.engine)).cloned()
                            .ok_or("인덱스에 해당하는 열을 찾을 수 없습니다.")?;
                    }
                    for column in &mut key.include {
                        *column = columns[index].get(&field_key(column, self.engine)).cloned()
                            .ok_or("인덱스 INCLUDE에 해당하는 열을 찾을 수 없습니다.")?;
                    }
                }
                let label = table.name.label(self.engine);
                let mut source = table.name;
                if self.engine == ModelEngine::Sqlite
                    && source
                        .schema
                        .as_deref()
                        .is_none_or(|schema| schema.eq_ignore_ascii_case("main"))
                {
                    source.schema = None;
                }
                Ok(DdlTable {
                    label,
                    source,
                    snowflake_hybrid: table.snowflake_hybrid,
                    diagram: DiagramTable {
                        name: index.to_string(),
                        columns: table.columns,
                        foreign_keys,
                        primary_key_name: table.primary_key_name,
                        constraints: table.constraints,
                        unmodeled_unique_keys: 0,
                        indexes: table.indexes,
                        unmodeled_indexes: 0,
                    },
                })
            })
            .collect::<Result<_>>()?;
        Ok(DdlModelSnapshot {
            tables,
            ignored_statements: self.ignored,
            omitted_options: self.omitted,
        })
    }
}

fn dump_tokens(mut tokens: Vec<TokenWithSpan>, text: &str) -> Vec<TokenWithSpan> {
    let lines: Vec<&str> = text.lines().collect();
    let markers: HashSet<u64> = tokens
        .iter()
        .filter_map(|token| {
            if token.token != Token::Backslash || token.span.start.column != 1 {
                return None;
            }
            let row = token.span.start.line;
            let line = lines.get(row.checked_sub(1)? as usize)?;
            let mut words = line.split_ascii_whitespace();
            let recognized = matches!(words.next(), Some("\\restrict" | "\\unrestrict"))
                && words
                    .next()
                    .is_some_and(|word| word.bytes().all(|byte| byte.is_ascii_alphanumeric()))
                && words.next().is_none();
            recognized.then_some(row)
        })
        .collect();
    tokens.retain(|token| !markers.contains(&token.span.start.line));
    tokens
}

fn sqlite_pragma_tokens(mut tokens: Vec<TokenWithSpan>) -> Vec<TokenWithSpan> {
    for statement in tokens.split_mut(|token| token.token == Token::SemiColon) {
        let mut words = statement.iter_mut().filter(|token| !matches!(token.token, Token::Whitespace(_)));
        let Some(pragma) = words.next() else { continue };
        if !matches!(&pragma.token, Token::Word(word) if word.quote_style.is_none() && word.value.eq_ignore_ascii_case("PRAGMA")) {
            continue;
        }
        let Some(name) = words.next() else { continue };
        if !matches!(name.token, Token::Word(_)) {
            continue;
        }
        let Some(mut operator) = words.next() else { continue };
        if operator.token == Token::Period {
            let Some(qualified) = words.next() else { continue };
            if !matches!(qualified.token, Token::Word(_)) {
                continue;
            }
            let Some(next) = words.next() else { continue };
            operator = next;
        }
        let Some(value) = words.next() else { continue };
        if !(operator.token == Token::Eq && words.next().is_none()
            || operator.token == Token::LParen && words.next().is_some_and(|token| token.token == Token::RParen) && words.next().is_none()) {
            continue;
        }
        if let Token::Word(word) = &value.token {
            if word.quote_style.is_none() && (word.value.eq_ignore_ascii_case("ON") || word.value.eq_ignore_ascii_case("OFF")) {
                // The tokenizer keeps SQLite's valid PRAGMA switches as words. The parser expects a literal.
                value.token = Token::Number(if word.value.eq_ignore_ascii_case("ON") { "1" } else { "0" }.into(), false);
            }
        }
    }
    tokens
}

pub fn read_schema_model_ddl(
    source: &str,
    engine: ModelEngine,
    encoding: Option<SqlFileEncoding>,
) -> Result<DdlModelSnapshot> {
    let dialect = engine_dialect(engine);
    let document = open_sql_file_with_encoding(source, encoding)?;
    let mut catalog = Catalog {
        engine,
        search_path: vec![match engine {
            ModelEngine::Sqlite => "main",
            ModelEngine::Postgres => "public",
            ModelEngine::SqlServer => "dbo",
            ModelEngine::Snowflake => "PUBLIC",
            ModelEngine::Mysql | ModelEngine::MariaDb | ModelEngine::Oracle => "",
        }.into()],
        by_name: HashMap::new(),
        tables: Vec::new(),
        pending_creates: HashSet::new(),
        ignored: 0,
        omitted: 0,
    };
    if engine == ModelEngine::SqlServer {
        sql_server::read(&document.text, &mut catalog)?;
        return catalog.finish();
    }
    if engine == ModelEngine::Oracle {
        oracle::read(&document.text, &mut catalog)?;
        return catalog.finish();
    }
    if engine == ModelEngine::Snowflake {
        snowflake::read(&document.text, &mut catalog)?;
        return catalog.finish();
    }
    let (tokens, ignored) = if engine.mysql_family() {
        mysql::dump_tokens(&document.text)?
    } else {
        let tokens = Tokenizer::new(dialect, &document.text).tokenize_with_location().map_err(tokenizer_error)?;
        let tokens = if engine == ModelEngine::Postgres { dump_tokens(tokens, &document.text) } else { sqlite_pragma_tokens(tokens) };
        (tokens, 0)
    };
    let statements = Parser::new(dialect)
        .with_recursion_limit(48)
        .with_tokens_with_locations(tokens)
        .parse_statements()
        .map_err(|error| parser_error(error, None))?;
    if statements.len() + ignored > STATEMENT_LIMIT {
        return Err("DDL 파일은 최대 4,096개 SQL 문장까지 분석할 수 있습니다.".into());
    }
    catalog.ignored = ignored;
    for statement in statements {
        catalog.read(statement)?;
    }
    catalog.finish()
}

fn parser_error(error: sqlparser::parser::ParserError, fallback_line: Option<u64>) -> String {
    let message = error.to_string();
    let line = message.rsplit_once("Line: ").map(|(_, tail)| {
        tail.chars().take_while(char::is_ascii_digit).collect::<String>()
    }).and_then(|line| line.parse::<u64>().ok());
    match line.or(fallback_line) {
        Some(line) => format!("SQL DDL 파일의 {line}행을 분석할 수 없습니다. SQL 방언과 문장을 확인하세요."),
        None => "SQL DDL 파일을 분석할 수 없습니다. SQL 방언과 문장을 확인하세요.".into(),
    }
}

fn tokenizer_error(error: TokenizerError) -> String {
    format!("SQL DDL 파일의 {}행 {}열에서 구문을 읽을 수 없습니다.", error.location.line, error.location.column)
}

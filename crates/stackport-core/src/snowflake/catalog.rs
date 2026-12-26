use super::{
    api::Row,
    profiles::valid_identifier,
    query::{query_id, Registration, DEADLINE},
    Manager, Session,
};
use crate::{
    column_mask::{ColumnMask, MASKED},
    native_table_filter as input,
    relational_object_search::{ObjectKind, RelationalObjectSearch, SearchField},
    sql_file::{validate_definition, DEFINITION_TOO_LARGE, MAX_BYTES},
    table_query::{bounded_filter_text, FilterOperand, FilterValue, TableQueryDialect},
    Result, TableQueryClauses,
};
use serde::Serialize;
use tokio_util::sync::CancellationToken;

const CATALOG_ROWS: usize = 50;
const DATA_ROWS: usize = 50;
const PREVIEW_COLUMNS: usize = 64;
const CELL_LIMIT: usize = 256;
const INVALID_RESULT: &str = "Snowflake 조회 결과의 형식이 올바르지 않습니다.";

#[derive(Serialize)]
pub struct CatalogPage<T> {
    items: Vec<T>,
    has_next: bool,
}

impl<T> CatalogPage<T> {
    fn new(mut items: Vec<T>, limit: usize) -> Self {
        let has_next = items.len() > limit;
        items.truncate(limit);
        Self { items, has_next }
    }
}

#[derive(Serialize)]
pub struct Object {
    pub(super) id: String,
    schema: String,
    name: String,
    kind: ObjectKind,
}

#[derive(Serialize)]
pub struct Column {
    pub(super) name: String,
    pub(super) data_type: String,
    nullable: bool,
    identity: bool,
    #[serde(skip)]
    pub(super) native_type: String,
}

#[derive(Serialize)]
pub struct DataPage {
    columns: Vec<Column>,
    rows: Vec<Vec<Option<Cell>>>,
    has_next: bool,
    stable_order: bool,
    more_columns: bool,
    query_sql: String,
}

#[derive(Serialize)]
struct Cell {
    text: String,
    encoding: &'static str,
    bytes: usize,
    truncated: bool,
}

impl Manager {
    pub async fn schemas(
        &self,
        id: &str,
        search: String,
        page: u32,
    ) -> Result<CatalogPage<String>> {
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let offset = page_offset(page)?;
        let condition = search_clause(&search, "SCHEMA_NAME")?;
        let mut bindings = Vec::new();
        if !condition.is_empty() {
            bindings.push(search.trim());
        }
        let information = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
        let sql = format!(
            "SELECT SCHEMA_NAME FROM {information}.SCHEMATA WHERE TRUE{condition} \
                           ORDER BY SCHEMA_NAME LIMIT {limit} OFFSET {offset}",
            limit = CATALOG_ROWS + 1
        );
        let rows = session.api.query(&sql, &bindings, CATALOG_ROWS + 1).await?;
        let names = rows
            .into_iter()
            .map(|row| {
                let [name] = exact(row)?;
                identifier(name)
            })
            .collect::<Result<_>>()?;
        Ok(CatalogPage::new(names, CATALOG_ROWS))
    }

    pub async fn objects(
        &self,
        id: &str,
        schema: String,
        search: String,
        page: u32,
    ) -> Result<CatalogPage<Object>> {
        self.search_objects(id, RelationalObjectSearch::in_schema(schema, search, page))
            .await
    }

    pub async fn search_objects(
        &self,
        id: &str,
        input: RelationalObjectSearch,
    ) -> Result<CatalogPage<Object>> {
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let (sql, bindings) = object_search_query(&session.database, &input)?;
        let rows = session.api.query(&sql, &bindings, CATALOG_ROWS + 1).await?;
        let objects = rows.into_iter().map(decode_catalog_object).collect::<Result<_>>()?;
        Ok(CatalogPage::new(objects, CATALOG_ROWS))
    }

    pub async fn resolve_catalog_object(&self, id: &str, profile_id: &str, schema: &str, name: &str) -> Result<Object> {
        if ![schema, name].into_iter().all(valid_identifier) {
            return Err("Snowflake 스키마와 객체 이름을 확인하세요.".into());
        }
        let session = self.session(id)?;
        self.store.verify_native_catalog_profile(&session.profile, profile_id).await?;
        let _operation = session.operation()?;
        let information = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
        let sql = format!("SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM {information}.TABLES
            WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? LIMIT 1");
        let mut rows = session.api.query(&sql, &[schema, name], 1).await?.into_iter();
        if let Some(row) = rows.next() {
            let object = decode_catalog_object(row)?;
            if object.schema == schema && object.name == name {
                return Ok(object);
            }
        }
        Err("Snowflake 객체를 찾을 수 없거나 조회 권한이 없습니다.".into())
    }

    pub async fn columns(&self, id: &str, object: String) -> Result<CatalogPage<Column>> {
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let [schema, name] = object_names(&object)?;
        visible_columns(&session, &schema, &name).await
    }

    pub async fn definition(&self, id: &str, object: String) -> Result<String> {
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let [schema, name] = object_names(&object)?;
        let sql = definition_query(&session.database, &schema, &name);
        let rows = session.api.query(&sql, &[], 1).await?;
        let [text, bytes] = exact(rows.into_iter().next().ok_or(INVALID_RESULT)?)?;
        let bytes = bytes
            .as_deref()
            .and_then(|size| size.parse::<usize>().ok())
            .ok_or(INVALID_RESULT)?;
        if bytes > MAX_BYTES {
            return Err(DEFINITION_TOO_LARGE.into());
        }
        let text = text
            .filter(|text| text.len() == bytes)
            .ok_or(INVALID_RESULT)?;
        validate_definition(&text)?;
        Ok(text)
    }

    pub async fn data(
        &self,
        id: &str,
        object: String,
        page: u32,
        clauses: TableQueryClauses,
    ) -> Result<DataPage> {
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let [schema, name] = object_names(&object)?;
        let (columns, keys) = preview_metadata(&session, &schema, &name).await?;
        if columns.items.is_empty() {
            return Err("Snowflake 객체에 표시할 열이 없거나 조회 권한이 없습니다.".into());
        }
        let stable_order = !keys.is_empty();
        let (query_sql, parameters) = preview_query(
            &session.database,
            &schema,
            &name,
            &columns.items,
            &clauses,
            &keys,
            page,
        )?;
        let bindings: Vec<_> = parameters.iter().map(String::as_str).collect();
        let limit = DATA_ROWS + usize::from(stable_order);
        let rows = session.api.query(&query_sql, &bindings, limit).await?;
        let has_next = rows.len() > DATA_ROWS;
        let rows = rows
            .into_iter()
            .take(DATA_ROWS)
            .map(|row| parse_preview_row(row, &columns.items, ColumnMask::current()))
            .collect::<Result<_>>()?;
        Ok(DataPage {
            columns: columns.items,
            rows,
            has_next,
            stable_order,
            more_columns: columns.has_next,
            query_sql,
        })
    }

    pub async fn record_count(
        &self,
        id: &str,
        object: String,
        request: &str,
        clauses: TableQueryClauses,
    ) -> Result<String> {
        let [schema, name] = object_names(&object)?;
        clauses.validate_saved(false)?;
        let session = self.session(id)?;
        let _permit = session.operation()?;
        let (_guard, stop) = Registration::claim(&session, query_id(request)?)?;
        let read = async {
            let columns = read_columns(&session, &schema, &name, PREVIEW_COLUMNS, &stop).await?;
            if columns.is_empty() {
                return Err("Snowflake 객체에 표시할 열이 없거나 조회 권한이 없습니다.".into());
            }
            check_sort(&columns, &clauses)?;
            let (suffix, params) = data_suffix(&columns, &clauses.without_sort())?;
            let table = [&session.database, &schema, &name]
                .map(|value| quote(value))
                .join(".");
            let sql = format!("SELECT COUNT(*) FROM {table} AS sp_source{suffix}");
            let bindings: Vec<_> = params.iter().map(String::as_str).collect();
            let rows = session
                .api
                .query_cancellable(&sql, &bindings, 1, &stop)
                .await?;
            let [value] = exact(rows.into_iter().next().ok_or(INVALID_RESULT)?)?;
            value
                .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit()))
                .ok_or_else(|| INVALID_RESULT.into())
        };
        tokio::pin!(read);
        tokio::select! {
            biased;
            _ = tokio::time::sleep(DEADLINE) => {
                stop.cancel();
                let _ = read.await;
                Err("Snowflake 행 수 조회 시간이 초과되었습니다.".into())
            }
            result = &mut read => {
                if stop.is_cancelled() { Err("Snowflake 행 수 조회를 중단했습니다.".into()) } else { result }
            }
        }
    }
}

fn decode_catalog_object(row: Row) -> Result<Object> {
    let [schema, name, kind] = exact(row)?;
    let schema = identifier(schema)?;
    let name = identifier(name)?;
    let kind = match kind.as_deref().ok_or(INVALID_RESULT)? {
        "VIEW" => ObjectKind::View,
        "MATERIALIZED VIEW" => ObjectKind::MaterializedView,
        _ => ObjectKind::Table,
    };
    let id = object_id(&schema, &name)?;
    Ok(Object { id, schema, name, kind })
}

fn definition_query(database: &str, schema: &str, name: &str) -> String {
    // GET_DDL requires literal arguments. Quote first as an identifier, then as a string.
    let target = [database, schema, name].map(quote).join(".");
    let literal = string_literal(&target);
    format!(
        "SELECT IFF(OCTET_LENGTH(body) <= {MAX_BYTES}, body, NULL), OCTET_LENGTH(body)
        FROM (SELECT GET_DDL('TABLE', {literal}, TRUE) AS body)"
    )
}

fn object_search_query<'a>(
    database: &str,
    input: &'a RelationalObjectSearch,
) -> Result<(String, Vec<&'a str>)> {
    input.validate_scope(valid_identifier)?;
    let offset = page_offset(input.page)?;
    let information = format!("{}.INFORMATION_SCHEMA", quote(database));
    let mut bindings = Vec::with_capacity(2);
    let scope = if let Some(schema) = input.schema.as_deref() {
        bindings.push(schema);
        " AND t.TABLE_SCHEMA = ?"
    } else {
        ""
    };
    let kind = match input.kind {
        Some(ObjectKind::Table) => " AND t.TABLE_TYPE NOT IN ('VIEW', 'MATERIALIZED VIEW')",
        Some(ObjectKind::View) => " AND t.TABLE_TYPE = 'VIEW'",
        Some(ObjectKind::MaterializedView) => " AND t.TABLE_TYPE = 'MATERIALIZED VIEW'",
        None => "",
    };
    let condition = match input.field {
        SearchField::Name => search_clause(&input.term, "t.TABLE_NAME")?,
        SearchField::Column => {
            let term = search_clause(&input.term, "c.COLUMN_NAME")?;
            format!(
                " AND EXISTS (SELECT 1 FROM {information}.COLUMNS AS c \
                WHERE c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME{term})"
            )
        }
    };
    if !condition.is_empty() {
        bindings.push(input.term.trim());
    }
    let sql = format!(
        "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE FROM {information}.TABLES AS t \
         WHERE TRUE{scope}{kind}{condition} ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME \
         LIMIT {limit} OFFSET {offset}",
        limit = CATALOG_ROWS + 1
    );
    Ok((sql, bindings))
}

async fn visible_columns(
    session: &Session,
    schema: &str,
    name: &str,
) -> Result<CatalogPage<Column>> {
    let columns = read_columns(
        session,
        schema,
        name,
        PREVIEW_COLUMNS + 1,
        &session.api.operation_token(),
    )
    .await?;
    Ok(CatalogPage::new(columns, PREVIEW_COLUMNS))
}

pub(super) async fn read_columns(
    session: &Session,
    schema: &str,
    name: &str,
    limit: usize,
    stop: &CancellationToken,
) -> Result<Vec<Column>> {
    let information = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
    let sql = format!(
        "SELECT COLUMN_NAME, DATA_TYPE, IS_NULLABLE, IS_IDENTITY, \
                       NUMERIC_PRECISION, NUMERIC_SCALE FROM {information}.COLUMNS \
                       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? \
                       ORDER BY ORDINAL_POSITION LIMIT {limit}"
    );
    let rows = session
        .api
        .query_cancellable(&sql, &[schema, name], limit, stop)
        .await?;
    rows.into_iter().map(decode_column).collect()
}

fn decode_column(row: Row) -> Result<Column> {
    let [name, native_type, nullable, identity, precision, scale] = exact(row)?;
    let native_type = native_type.ok_or(INVALID_RESULT)?;
    Ok(Column {
        name: identifier(name)?,
        data_type: declared_type(native_type.clone(), precision, scale, None),
        nullable: nullable.as_deref() == Some("YES"),
        identity: identity.as_deref() == Some("YES"),
        native_type,
    })
}

// Avoid SHOW on views and keyless tables. Fetch the declared key together
// with preview metadata, then resolve its exact component order on that table.
async fn preview_metadata(
    session: &Session,
    schema: &str,
    name: &str,
) -> Result<(CatalogPage<Column>, Vec<String>)> {
    let info = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
    let limit = PREVIEW_COLUMNS + 1;
    let sql = format!(
        "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, c.IS_IDENTITY,
                c.NUMERIC_PRECISION, c.NUMERIC_SCALE, k.CONSTRAINT_NAME
         FROM {info}.COLUMNS c LEFT JOIN {info}.TABLE_CONSTRAINTS k
           ON k.TABLE_SCHEMA = c.TABLE_SCHEMA AND k.TABLE_NAME = c.TABLE_NAME
          AND k.CONSTRAINT_TYPE = 'PRIMARY KEY'
         WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
         ORDER BY c.ORDINAL_POSITION LIMIT {limit}"
    );
    let rows = session.api.query(&sql, &[schema, name], limit).await?;
    let mut fields = Vec::new();
    let mut constraint = None;
    for mut row in rows {
        let key = row.pop().ok_or(INVALID_RESULT)?;
        if !fields.is_empty() && constraint != key {
            return Err(INVALID_RESULT.into());
        }
        constraint = key;
        fields.push(decode_column(row)?);
    }
    let columns = CatalogPage::new(fields, PREVIEW_COLUMNS);
    let Some(constraint) = constraint else {
        return Ok((columns, Vec::new()));
    };
    let table = [session.database.as_str(), schema, name]
        .map(quote)
        .join(".");
    let sql = format!(
        r#"SHOW PRIMARY KEYS IN TABLE {table} ->> SELECT
           "constraint_name", "column_name", "key_sequence"
           FROM $1 ORDER BY "key_sequence" LIMIT {limit}"#
    );
    let rows = session.api.query(&sql, &[], limit).await?;
    let keys = preview_keys(rows, &constraint, &columns.items)?;
    Ok((columns, keys))
}

fn preview_keys(rows: Vec<Row>, constraint: &str, columns: &[Column]) -> Result<Vec<String>> {
    let mut keys = Vec::new();
    for row in rows {
        let [name, key, position] = exact(row)?;
        let key = identifier(key)?;
        if name.as_deref() != Some(constraint)
            || position.and_then(|p| p.parse::<usize>().ok()) != Some(keys.len() + 1)
            || keys.contains(&key)
            || !columns
                .iter()
                .any(|c| c.name == key && sortable(&c.native_type))
        {
            // Never use just the visible prefix of a composite key.
            return Ok(Vec::new());
        }
        keys.push(key);
    }
    Ok(keys)
}

fn page_offset(page: u32) -> Result<usize> {
    if page > 10_000 {
        return Err("Snowflake 탐색 페이지 범위를 벗어났습니다.".into());
    }
    Ok(page as usize * CATALOG_ROWS)
}

fn search_clause(search: &str, column: &str) -> Result<String> {
    if search.chars().count() > 128 || search.chars().any(char::is_control) {
        return Err("검색어는 128자 이내로 입력하세요.".into());
    }
    Ok(if search.trim().is_empty() {
        String::new()
    } else {
        format!(" AND CONTAINS(UPPER({column}), UPPER(?))")
    })
}

pub(super) fn identifier(value: Option<String>) -> Result<String> {
    value
        .filter(|text| valid_identifier(text))
        .ok_or_else(|| INVALID_RESULT.into())
}

pub(super) fn exact<const N: usize>(row: Row) -> Result<[Option<String>; N]> {
    row.try_into().map_err(|_| INVALID_RESULT.into())
}

pub(super) fn object_names(object: &str) -> Result<[String; 2]> {
    if object.len() <= 4_096 {
        if let Ok(names) = serde_json::from_str::<[String; 2]>(object) {
            if names.iter().all(|name| valid_identifier(name)) {
                return Ok(names);
            }
        }
    }
    Err("Snowflake 목록에서 테이블 또는 뷰를 선택하세요.".into())
}

pub(super) fn object_id(schema: &str, name: &str) -> Result<String> {
    serde_json::to_string(&[schema, name]).map_err(|_| INVALID_RESULT.into())
}

pub(super) fn declared_type(data_type: String, precision: Option<String>, scale: Option<String>, length: Option<String>) -> String {
    match (data_type.as_str(), precision, scale, length) {
        ("NUMBER", Some(precision), Some(scale), _) => format!("NUMBER({precision},{scale})"),
        ("TEXT" | "VARCHAR" | "BINARY" | "VARBINARY", _, _, Some(length)) => format!("{data_type}({length})"),
        _ => data_type,
    }
}

pub(super) fn quote(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

pub(crate) fn string_literal(value: &str) -> String {
    format!("'{}'", value.replace('\\', "\\\\").replace('\'', "''"))
}

impl Column {
    pub(super) fn binary(&self) -> bool {
        matches!(self.native_type.as_str(), "BINARY" | "VARBINARY")
    }

    pub(super) fn value_expression(&self) -> String {
        value_expression(&self.name, &self.native_type)
    }
}

pub(super) fn value_expression(column: &str, native_type: &str) -> String {
    let name = format!("sp_source.{}", quote(column));
    match native_type {
        "BINARY" | "VARBINARY" => name,
        "DATE" => format!("TO_VARCHAR({name}, 'YYYY-MM-DD')"),
        "TIME" => format!("TO_VARCHAR({name}, 'HH24:MI:SS.FF9')"),
        "TIMESTAMP_NTZ" => format!("TO_VARCHAR({name}, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF9')"),
        "TIMESTAMP_LTZ" | "TIMESTAMP_TZ" => {
            format!("TO_VARCHAR({name}, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF9TZH:TZM')")
        }
        "VECTOR" => format!("TO_VARCHAR({name}::ARRAY)"),
        _ => format!("TO_VARCHAR({name})"),
    }
}

fn preview_query(
    database: &str,
    schema: &str,
    name: &str,
    columns: &[Column],
    clauses: &TableQueryClauses,
    keys: &[String],
    page: u32,
) -> Result<(String, Vec<String>)> {
    let table = [database, schema, name].map(quote).join(".");
    let projection = preview_projection(columns);
    // This order is a browsing hint only. Snowflake need not enforce a
    // declared primary key and it is never used to authorize an edit.
    let (suffix, parameters) = ordered_suffix(columns, clauses, keys)?;
    let limit = if keys.is_empty() {
        if page != 0 {
            return Err(
                "Snowflake에서 정렬 가능한 기본 키를 확인할 수 없어 첫 페이지만 표시합니다.".into(),
            );
        }
        format!("LIMIT {DATA_ROWS}")
    } else {
        format!(
            "LIMIT {} OFFSET {}",
            DATA_ROWS + 1,
            u64::from(page) * DATA_ROWS as u64
        )
    };
    Ok((
        format!("SELECT {projection}\nFROM {table} AS sp_source{suffix}\n{limit}"),
        parameters,
    ))
}

pub(super) fn preview_projection(columns: &[Column]) -> String {
    let mut projection = Vec::with_capacity(columns.len() * 2);
    for column in columns {
        let expression = column.value_expression();
        projection.push(if column.binary() {
            format!("HEX_ENCODE(SUBSTR({expression}, 1, {CELL_LIMIT}))")
        } else {
            format!("LEFT({expression}, {CELL_LIMIT})")
        });
        projection.push(format!("OCTET_LENGTH({expression})"));
    }
    projection.join(", ")
}

pub(super) fn data_suffix(
    columns: &[Column],
    clauses: &TableQueryClauses,
) -> Result<(String, Vec<String>)> {
    ordered_suffix(columns, clauses, &[])
}

fn check_sort(columns: &[Column], clauses: &TableQueryClauses) -> Result<()> {
    clauses.validate_sort(|name| {
        columns
            .iter()
            .any(|column| column.name == name && sortable(&column.native_type))
    })
}

fn ordered_suffix(
    columns: &[Column],
    clauses: &TableQueryClauses,
    keys: &[String],
) -> Result<(String, Vec<String>)> {
    let mut parameters = Vec::new();
    check_sort(columns, clauses)?;
    let suffix = clauses.suffix(
        TableQueryDialect::Snowflake,
        "sp_source",
        columns.iter().map(|column| column.name.as_str()),
        keys.iter().map(String::as_str),
        |name, value, operation| {
            let column = columns
                .iter()
                .find(|column| column.name == name)
                .ok_or(input::UNSUPPORTED)?;
            filter_binding(&column.native_type, value, operation, &mut parameters)
        },
    )?;
    Ok((suffix, parameters))
}

pub(super) fn sortable(native: &str) -> bool {
    matches!(
        native,
        "TEXT"
            | "VARCHAR"
            | "CHAR"
            | "STRING"
            | "NUMBER"
            | "FIXED"
            | "DECIMAL"
            | "NUMERIC"
            | "FLOAT"
            | "REAL"
            | "DOUBLE"
            | "DOUBLE PRECISION"
            | "DECFLOAT"
            | "BOOLEAN"
            | "DATE"
            | "TIME"
            | "TIMESTAMP_NTZ"
            | "TIMESTAMP_LTZ"
            | "TIMESTAMP_TZ"
            | "BINARY"
            | "VARBINARY"
    )
}

pub(super) fn filter_binding(
    native: &str,
    value: &FilterValue,
    operation: FilterOperand,
    parameters: &mut Vec<String>,
) -> Result<String> {
    let text = value.text();
    bounded_filter_text(text)?;
    let character = matches!(native, "TEXT" | "VARCHAR" | "CHAR" | "STRING");
    if matches!(operation, FilterOperand::Contains) && !character {
        return Err("포함 조건은 문자열 열에 사용할 수 있습니다.".into());
    }
    let trimmed = text.trim();
    let (bound, expression) = match native {
        "TEXT" | "VARCHAR" | "CHAR" | "STRING" => (text.into(), "?".into()),
        "NUMBER" | "FIXED" | "DECIMAL" | "NUMERIC" => {
            let (precision, scale) = input::decimal_shape(trimmed)?;
            (
                trimmed.into(),
                format!("TO_DECIMAL(?, {precision}, {scale})"),
            )
        }
        "FLOAT" | "REAL" | "DOUBLE" | "DOUBLE PRECISION" => {
            input::finite_float(trimmed)?;
            (trimmed.into(), "TO_DOUBLE(?)".into())
        }
        "DECFLOAT" => {
            input::decimal_shape(trimmed)?;
            (trimmed.into(), "TO_DECFLOAT(?)".into())
        }
        "BOOLEAN" => (input::boolean(trimmed)?.to_string(), "TO_BOOLEAN(?)".into()),
        "DATE" => (
            input::date(trimmed)?.into(),
            "TO_DATE(?, 'YYYY-MM-DD')".into(),
        ),
        "TIME" => (
            input::time(trimmed, 9)?,
            "TO_TIME(?, 'HH24:MI:SS.FF9')".into(),
        ),
        "TIMESTAMP_NTZ" | "TIMESTAMP_LTZ" | "TIMESTAMP_TZ" => {
            let (mut timestamp, offset) = input::timestamp(trimmed, 9, native != "TIMESTAMP_NTZ")?;
            let expression = if let Some(offset) = offset {
                timestamp.push(' ');
                timestamp.push_str(&offset);
                "TO_TIMESTAMP_TZ(?, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF9 TZH:TZM')"
            } else {
                "TO_TIMESTAMP_NTZ(?, 'YYYY-MM-DD\"T\"HH24:MI:SS.FF9')"
            };
            (timestamp, expression.into())
        }
        _ => return Err(input::UNSUPPORTED.into()),
    };
    parameters.push(bound);
    Ok(expression)
}

pub(super) fn related_row(row: Row, columns: &[Column]) -> Result<Vec<crate::Cell>> {
    Ok(parse_preview_row(row, columns, ColumnMask::current())?
        .into_iter()
        .map(|cell| match cell {
            Some(cell) => crate::Cell {
                kind: if cell.encoding == "hex" { "blob" } else { "text" },
                display: cell.text,
                truncated: cell.truncated,
                lossy_text: false,
            },
            None => crate::Cell {
                kind: "null",
                display: String::new(),
                truncated: false,
                lossy_text: false,
            },
        })
        .collect())
}

fn parse_preview_row(row: Row, columns: &[Column], mask: &ColumnMask) -> Result<Vec<Option<Cell>>> {
    if row.len() != columns.len() * 2 {
        return Err(INVALID_RESULT.into());
    }
    let mut values = row.into_iter();
    columns
        .iter()
        .map(|column| {
            let text = values.next().flatten();
            let size = values.next().flatten();
            // Always consume both fields so later columns remain aligned.
            if mask.matches(&column.name) {
                return Ok(Some(Cell {
                    text: MASKED.into(),
                    encoding: "utf8",
                    bytes: MASKED.len(),
                    truncated: false,
                }));
            }
            match (text, size) {
                (None, None) => Ok(None),
                (Some(text), Some(size)) => {
                    let bytes: usize = size.parse().map_err(|_| INVALID_RESULT)?;
                    let prefix = if column.binary() {
                        if text.len() % 2 != 0 || !text.bytes().all(|byte| byte.is_ascii_hexdigit())
                        {
                            return Err(INVALID_RESULT.into());
                        }
                        text.len() / 2
                    } else {
                        text.len()
                    };
                    if bytes < prefix {
                        return Err(INVALID_RESULT.into());
                    }
                    Ok(Some(Cell {
                        text,
                        encoding: if column.binary() { "hex" } else { "utf8" },
                        bytes,
                        truncated: bytes > prefix,
                    }))
                }
                _ => Err(INVALID_RESULT.into()),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn object_search_uses_bound_terms_and_correlates_columns_by_schema() {
        let literal = "x%_'";
        let schema = "Mixed.Case";
        let input = serde_json::from_value(serde_json::json!({
            "schema": schema,
            "field": "column",
            "kind": "view",
            "term": literal,
            "page": 1
        }))
        .unwrap();
        let (sql, values) = object_search_query("db\"name", &input).unwrap();
        assert_eq!(values, [schema, literal]);
        assert!(!sql.contains(literal) && !sql.contains(schema));
        assert!(sql.contains("\"db\"\"name\".INFORMATION_SCHEMA.TABLES"));
        assert!(sql.contains("t.TABLE_SCHEMA = ? AND t.TABLE_TYPE = 'VIEW'"));
        assert!(sql.contains("c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME"));
        assert!(sql.contains("CONTAINS(UPPER(c.COLUMN_NAME), UPPER(?))"));
        assert!(sql.ends_with("ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME LIMIT 51 OFFSET 50"));

        let all_schemas = RelationalObjectSearch {
            schema: None,
            term: "Order Daily".into(),
            field: SearchField::Name,
            kind: Some(ObjectKind::MaterializedView),
            page: 0,
        };
        let (sql, values) = object_search_query("DB", &all_schemas).unwrap();
        assert_eq!(values, ["Order Daily"]);
        assert!(sql.contains("t.TABLE_TYPE = 'MATERIALIZED VIEW'"));
        assert!(sql.contains("CONTAINS(UPPER(t.TABLE_NAME), UPPER(?))"));
        assert!(!sql.contains("t.TABLE_SCHEMA = ?") && !sql.contains(".COLUMNS"));
    }

    #[test]
    fn preview_keys_require_one_visible_sortable_sequence() {
        let columns = [
            column("ID", "NUMBER"),
            column("Org", "TEXT"),
            column("Data", "VARIANT"),
        ];
        let key = |name: &str, field: &str, position: &str| {
            vec![
                Some(name.to_owned()),
                Some(field.to_owned()),
                Some(position.to_owned()),
            ]
        };
        let first = key("PK", "Org", "1");
        let valid = vec![first.clone(), key("PK", "ID", "2")];
        assert_eq!(preview_keys(valid, "PK", &columns).unwrap(), ["Org", "ID"]);
        for bad in [
            key("PK", "Org", "2"),
            key("PK", "Data", "2"),
            key("PK", "id", "2"),
            key("PK", "ID", "3"),
            key("Changed", "ID", "2"),
        ] {
            assert!(preview_keys(vec![first.clone(), bad], "PK", &columns)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn preview_quotes_server_identifiers_and_keeps_exact_native_values() {
        let columns = [
            column("n\"ame", "NUMBER"),
            column("데이터", "TEXT"),
            column("blob", "BINARY"),
            column("missing", "TEXT"),
        ];
        let target = serde_json::to_string(&["Case.Schema", "T\"able"]).unwrap();
        let [schema, name] = object_names(&target).unwrap();
        let (sql, bindings) = preview_query(
            "DB",
            &schema,
            &name,
            &columns,
            &TableQueryClauses::default(),
            &[],
            0,
        )
        .unwrap();
        assert!(bindings.is_empty());
        assert!(sql.contains("LEFT(TO_VARCHAR(sp_source.\"n\"\"ame\"), 256)"));
        assert!(sql.contains("\"DB\".\"Case.Schema\".\"T\"\"able\" AS sp_source\nLIMIT 50"));
        assert!(sql.contains("HEX_ENCODE(SUBSTR(sp_source.\"blob\", 1, 256))"));
        let number = "123456789012345678901234567890.12345678";
        let row = [
            Some(number),
            Some("39"),
            Some("서울"),
            Some("10"),
            Some("00FF"),
            Some("9"),
            None,
            None,
        ]
        .map(|value| value.map(str::to_owned))
        .to_vec();
        let row = parse_preview_row(row, &columns, ColumnMask::current()).unwrap();
        assert_eq!(row[0].as_ref().unwrap().text, number);
        assert!(!row[0].as_ref().unwrap().truncated);
        assert!(row[1].as_ref().unwrap().truncated);
        let binary = row[2].as_ref().unwrap();
        assert_eq!(
            (binary.encoding, binary.bytes, binary.truncated),
            ("hex", 9, true)
        );
        assert!(row[3].is_none());
    }

    #[test]
    fn masked_preview_conceals_nulls_and_binary_sizes_without_shifting_columns() {
        let columns = [
            column("PHOTO", "BINARY"),
            column("email", "TEXT"),
            column("amount", "NUMBER"),
        ];
        let row = [
            Some("AA00"),
            Some("91234"),
            None,
            None,
            Some("23"),
            Some("2"),
        ]
        .map(|value| value.map(str::to_owned))
        .to_vec();
        let mask = ColumnMask::new(&["photo", "email"]);
        let cells = parse_preview_row(row, &columns, &mask).unwrap();
        let masked = serde_json::json!({
            "text": MASKED, "encoding": "utf8", "bytes": MASKED.len(), "truncated": false
        });
        assert_eq!(serde_json::to_value(&cells[0]).unwrap(), masked);
        assert_eq!(serde_json::to_value(&cells[1]).unwrap(), masked);
        assert_eq!(cells[2].as_ref().unwrap().text, "23");
    }

    #[test]
    fn preview_binds_exact_filters_and_sorts_before_the_limit() {
        let amount = "9007199254740993.123456789";
        let literal = "a' OR 1=1 -- %_";
        let clauses = serde_json::from_value(serde_json::json!({
            "conjunction": "any",
            "filters": [
                {"column": "amount", "condition": {"kind": "eq",
                    "value": {"kind": "text", "value": amount}}},
                {"column": "label", "condition": {"kind": "contains", "value": literal}}
            ],
            "sort": [
                {"column": "amount", "direction": "desc", "nulls": "last"},
                {"column": "label", "direction": "asc", "nulls": "first"}
            ]
        }))
        .unwrap();
        let (sql, values) = preview_query(
            "DB",
            "PUBLIC",
            "ITEMS",
            &[column("amount", "NUMBER"), column("label", "TEXT")],
            &clauses,
            &[],
            0,
        )
        .unwrap();
        assert_eq!(values, [amount, literal]);
        assert!(!sql.contains(literal) && !sql.contains(amount));
        assert!(sql.contains("TO_DECIMAL(?, 25, 9)"));
        assert!(sql.contains(" OR CONTAINS(sp_source.\"label\", ?)"));
        assert!(sql.ends_with(
            "ORDER BY sp_source.\"amount\" DESC NULLS LAST, sp_source.\"label\" ASC NULLS FIRST\nLIMIT 50"
        ));
    }

    fn column(name: &str, data_type: &str) -> Column {
        Column {
            name: name.into(),
            data_type: data_type.into(),
            native_type: data_type.into(),
            nullable: true,
            identity: false,
        }
    }
}

//! Bounded, parameterized reads in the selected Snowflake database.
//! UNPIVOT searches all included columns in a single reference to each table.

use super::{query_id, Registration, DEADLINE};
use crate::{
    column_mask::ColumnMask,
    data_search::{MAX_COLUMNS, MAX_HITS, MAX_TABLES, PREVIEW_CHARS},
    snowflake::{
        api::{unavailable_object, Row, BAD_RESPONSE},
        catalog::{exact, identifier, object_id, quote, value_expression},
        valid_identifier, Manager, Session,
    },
    DataSearchHit, DataSearchInput, DataSearchReport, Result,
};
use tokio_util::sync::CancellationToken;

const CATALOG_ROWS: usize = 1024;
const BATCH_SIZE: usize = 8;
const CANCELLED: &str = "Snowflake 데이터 검색을 중단했습니다.";

impl Manager {
    pub async fn search_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        input.validate()?;
        if input.schema.as_deref().is_some_and(|name| {
            !valid_identifier(name) || name.eq_ignore_ascii_case("INFORMATION_SCHEMA")
        }) {
            return Err("데이터를 검색할 Snowflake 사용자 스키마를 확인하세요.".into());
        }
        let session = self.session(id)?;
        let _permit = session.operation()?;
        let (_guard, stop) = Registration::claim(&session, query_id(request)?)?;
        let search = scan(&session, &input, &stop);
        tokio::pin!(search);
        tokio::select! {
            biased;
            _ = tokio::time::sleep(DEADLINE) => {
                // Let query_cancellable cancel the pending server handle before
                // releasing the session's SQL slot. Dropping the future loses it.
                stop.cancel();
                let _ = search.await;
                Err("Snowflake 검색 시간이 45초를 초과했습니다. 검색 범위를 좁혀 주세요.".into())
            }
            result = &mut search => {
                if stop.is_cancelled() { Err(CANCELLED.into()) } else { result }
            }
        }
    }
}

struct Table {
    schema: String,
    name: String,
    columns: Vec<(String, String)>,
    total: usize,
}

fn catalog<'a>(
    database: &str,
    input: &'a DataSearchInput,
    after: Option<&'a (String, String)>,
) -> (String, Vec<&'a str>) {
    let info = format!("{}.INFORMATION_SCHEMA", quote(database));
    let mut bindings = Vec::new();
    let mut sql = format!(
        "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE,
             COUNT(*) OVER (PARTITION BY t.TABLE_SCHEMA, t.TABLE_NAME)
         FROM {info}.TABLES t JOIN {info}.COLUMNS c
           ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
         WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA <> 'INFORMATION_SCHEMA'
           AND COALESCE(t.IS_DYNAMIC, 'NO') = 'NO' AND COALESCE(t.IS_ICEBERG, 'NO') = 'NO'"
    );
    if let Some(schema) = &input.schema {
        sql.push_str(" AND t.TABLE_SCHEMA = ?");
        bindings.push(schema.as_str());
    }
    for (column, term) in [
        ("t.TABLE_NAME", &input.table),
        ("c.COLUMN_NAME", &input.column),
    ] {
        if !term.is_empty() {
            sql.push_str(&format!(" AND CONTAINS(LOWER({column}), LOWER(?))"));
            bindings.push(term.as_str());
        }
    }
    if let Some((schema, name)) = after {
        sql.push_str(" AND (t.TABLE_SCHEMA > ? OR (t.TABLE_SCHEMA = ? AND t.TABLE_NAME > ?))");
        bindings.extend([schema.as_str(), schema.as_str(), name.as_str()]);
    }
    sql.push_str(&format!(
        " QUALIFY ROW_NUMBER() OVER (PARTITION BY t.TABLE_SCHEMA, t.TABLE_NAME ORDER BY c.ORDINAL_POSITION) <= {MAX_COLUMNS}
          ORDER BY t.TABLE_SCHEMA, t.TABLE_NAME, c.ORDINAL_POSITION LIMIT {}",
        CATALOG_ROWS + 1
    ));
    (sql, bindings)
}

// Use only scalar types whose conversions are known and match grid formatting.
fn supported(ty: &str) -> bool {
    matches!(
        ty,
        "TEXT"
            | "VARCHAR"
            | "CHAR"
            | "NUMBER"
            | "FLOAT"
            | "DOUBLE"
            | "BOOLEAN"
            | "DATE"
            | "TIME"
            | "TIMESTAMP_NTZ"
            | "TIMESTAMP_TZ"
            | "TIMESTAMP_LTZ"
    )
}

fn decode_catalog(
    rows: Vec<Row>,
    input: &DataSearchInput,
    after: Option<&(String, String)>,
) -> Result<Vec<Table>> {
    let more = rows.len() > CATALOG_ROWS;
    let mut tables = Vec::<Table>::new();
    for row in rows {
        let [schema, name, column, ty, count] = exact(row)?;
        let schema = identifier(schema)?;
        let name = identifier(name)?;
        let column = identifier(column)?;
        let ty = ty.ok_or(BAD_RESPONSE)?;
        let total = count
            .as_deref()
            .and_then(|v| v.parse::<usize>().ok())
            .filter(|n| (1..=1_000_000).contains(n))
            .ok_or(BAD_RESPONSE)?;
        if schema.eq_ignore_ascii_case("INFORMATION_SCHEMA")
            || input.schema.as_ref().is_some_and(|scope| scope != &schema)
            || !input.matches_table(&name)
            || !input.matches_column(&column)
        {
            return Err(BAD_RESPONSE.into());
        }
        let key = (&schema, &name);
        if tables.last().is_none_or(|t| (&t.schema, &t.name) != key) {
            let prev = tables
                .last()
                .map(|t| (&t.schema, &t.name))
                .or_else(|| after.map(|(s, n)| (s, n)));
            if prev.is_some_and(|prev| prev >= key) {
                return Err(BAD_RESPONSE.into());
            }
            tables.push(Table {
                schema,
                name,
                columns: vec![],
                total,
            });
        }
        let t = tables.last_mut().ok_or(BAD_RESPONSE)?;
        if total != t.total
            || t.columns.len() >= MAX_COLUMNS
            || t.columns.iter().any(|(name, _)| name == &column)
        {
            return Err(BAD_RESPONSE.into());
        }
        t.columns.push((column, ty));
    }
    // One extra row identifies the final (possibly incomplete) table.
    // Start the next page after the last complete table, never mid-table.
    if more {
        tables.pop();
    }
    if (more && tables.is_empty())
        || tables
            .iter()
            .any(|t| t.columns.len() != t.total.min(MAX_COLUMNS))
    {
        return Err(BAD_RESPONSE.into());
    }
    Ok(tables)
}

async fn scan(
    session: &Session,
    input: &DataSearchInput,
    stop: &CancellationToken,
) -> Result<DataSearchReport> {
    let mut report = DataSearchReport::default();
    let mut cursor = None;
    let mut remaining = MAX_TABLES;
    loop {
        let (sql, bindings) = catalog(&session.database, input, cursor.as_ref());
        let rows = session
            .api
            .query_cancellable(&sql, &bindings, CATALOG_ROWS + 1, stop)
            .await?;
        let more = rows.len() > CATALOG_ROWS;
        let mut tables = decode_catalog(rows, input, cursor.as_ref())?;
        let excess = tables.len() > remaining;
        tables.truncate(remaining);
        remaining -= tables.len();
        cursor = tables.last().map(|t| (t.schema.clone(), t.name.clone()));
        for table in &mut tables {
            table
                .columns
                .retain(|(name, ty)| supported(ty) && !ColumnMask::current().matches(name));
            report.skipped_columns += table.total - table.columns.len();
        }
        tables.retain(|table| !table.columns.is_empty());
        for chunk in tables.chunks(BATCH_SIZE) {
            let mut pending = vec![chunk];
            while let Some(batch) = pending.pop() {
                let limit = MAX_HITS + 1 - report.hits.len();
                let sql = statement(&session.database, batch, input, limit);
                if sql.len() <= super::SQL_LIMIT {
                    match session
                        .api
                        .query_cancellable(&sql, &[&input.term], limit, stop)
                        .await
                    {
                        Ok(rows) => {
                            report.scanned_tables += batch.len();
                            for row in rows {
                                if report.hits.len() == MAX_HITS {
                                    report.truncated = true;
                                    return Ok(report);
                                }
                                report.hits.push(hit(batch, row)?);
                            }
                            continue;
                        }
                        Err(reason) if unavailable_object(&reason) => {}
                        Err(reason) => return Err(reason),
                    }
                }
                // Isolate a table that was removed or lost SELECT privileges.
                if batch.len() == 1 {
                    report.skipped_tables += 1;
                } else {
                    let (left, right) = batch.split_at(batch.len() / 2);
                    pending.extend([right, left]);
                }
            }
        }
        if excess || remaining == 0 || !more {
            report.truncated = excess || more;
            return Ok(report);
        }
    }
}

fn statement(database: &str, tables: &[Table], input: &DataSearchInput, limit: usize) -> String {
    let (needle, cell) = if input.case_sensitive {
        ("?", "sp_cell")
    } else {
        ("LOWER(?)", "LOWER(sp_cell)")
    };
    let (predicate, start) = if input.whole {
        (format!("{cell} = sp_term"), "1".to_owned())
    } else {
        let pos = format!("POSITION(sp_term, {cell})");
        (format!("{pos} > 0"), format!("GREATEST({pos} - 24, 1)"))
    };
    let mut parts = Vec::new();
    for (index, table) in tables.iter().enumerate() {
        let mut aliases = Vec::new();
        let mut fields = Vec::new();
        for (i, (column, ty)) in table.columns.iter().enumerate() {
            let value = value_expression(column, ty);
            fields.push(format!("COLLATE({value}, '') AS SP_{i}"));
            aliases.push(format!("SP_{i}"));
        }
        let target = [database, &table.schema, &table.name].map(quote).join(".");
        parts.push(format!(
            "SELECT {index}, sp_key, SUBSTR(sp_cell, {start}, {PREVIEW_CHARS})
             FROM (SELECT {} FROM {target} AS sp_source)
             UNPIVOT EXCLUDE NULLS (sp_cell FOR sp_key IN ({}))
             CROSS JOIN sp_needle WHERE {predicate}",
            fields.join(", "),
            aliases.join(", ")
        ));
    }
    format!(
        "WITH sp_needle AS (SELECT {needle} AS sp_term) {} LIMIT {limit}",
        parts.join(" UNION ALL ")
    )
}

fn hit(tables: &[Table], row: Row) -> Result<DataSearchHit> {
    let [index, alias, excerpt] = exact(row)?;
    let table = index
        .as_deref()
        .and_then(|v| v.parse::<usize>().ok())
        .and_then(|i| tables.get(i))
        .ok_or(BAD_RESPONSE)?;
    let (column, _) = alias
        .as_deref()
        .and_then(|v| v.strip_prefix("SP_"))
        .and_then(|i| i.parse::<usize>().ok())
        .and_then(|i| table.columns.get(i))
        .ok_or(BAD_RESPONSE)?;
    let excerpt = excerpt
        .filter(|s| !s.is_empty() && s.chars().count() <= PREVIEW_CHARS)
        .ok_or(BAD_RESPONSE)?;
    // Standard Snowflake primary keys are not enforced. Open the table
    // rather than asserting a filter uniquely identifies the original row.
    Ok(DataSearchHit {
        schema: table.schema.clone(),
        table: table.name.clone(),
        catalog_id: Some(object_id(&table.schema, &table.name)?),
        kind: "table".into(),
        column: column.clone(),
        excerpt,
        ..Default::default()
    })
}

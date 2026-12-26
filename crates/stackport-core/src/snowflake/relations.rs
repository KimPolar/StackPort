//! Navigate declared Snowflake keys. Standard tables need not enforce uniqueness,
//! so both directions return pages, never an assumed single parent.
use super::{
    api::{Row, BAD_RESPONSE},
    catalog::{
        exact, filter_binding, identifier, preview_projection, quote, read_columns, related_row,
        sortable, Column,
    },
    query::{query_id, Registration, DEADLINE, SQL_LIMIT},
    valid_identifier, Manager, Session,
};
use crate::{
    column_mask::ColumnMask,
    foreign_key_picker::MAX_PARTS,
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    table_query::{FilterOperand, FilterValue},
    Result,
};
use std::collections::BTreeMap;
use tokio_util::sync::CancellationToken;

const KEY_ROWS: usize = 4_000;
const COLUMN_LIMIT: usize = 4_096;
const STALE: &str = "Snowflake 참조 관계나 열 조회 권한이 바뀌었습니다. 관계 목록을 새로 고치세요.";

impl Manager {
    pub async fn relations(&self, id: &str, schema: &str, table: &str) -> Result<Vec<Relation>> {
        validate_source(schema, table)?;
        let session = self.session(id)?;
        let _permit = session.operation()?;
        let stop = session.api.operation_token();
        let mut result = discover(&session, schema, table, false, &stop).await?;
        result.extend(discover(&session, schema, table, true, &stop).await?);
        Ok(result)
    }

    pub async fn related_page(
        &self,
        id: &str,
        schema: &str,
        table: &str,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        validate_source(schema, table)?;
        input.validate()?;
        if input.values.iter().any(|v| v.kind != "text") || input.relation.object.is_some() {
            return Err(STALE.into());
        }
        let session = self.session(id)?;
        let _permit = session.operation()?;
        let (_guard, stop) = Registration::claim(&session, query_id(request)?)?;
        let read = page(&session, schema, table, &input, &stop);
        tokio::pin!(read);
        tokio::select! {
            biased;
            _ = tokio::time::sleep(DEADLINE) => {
                stop.cancel();
                // Give the SQL API time to cancel the pending statement handle.
                let _ = read.await;
                Err("Snowflake 관련 행 조회 시간이 초과되었습니다.".into())
            }
            result = &mut read => {
                if stop.is_cancelled() { Err("Snowflake 관련 행 조회를 중단했습니다.".into()) } else { result }
            }
        }
    }
}

fn validate_source(schema: &str, table: &str) -> Result<()> {
    if !valid_identifier(schema)
        || schema.eq_ignore_ascii_case("INFORMATION_SCHEMA")
        || !valid_identifier(table)
    {
        return Err("참조할 Snowflake 테이블 이름을 확인하세요.".into());
    }
    Ok(())
}

// SHOW exposes the exact ordinal pairs. LEFT JOIN keeps an inaccessible or
// unsupported part visible as a missing type, invalidating the entire FK.
fn key_sql(db: &str, schema: &str, table: &str, reverse: bool) -> String {
    let scope = [db, schema, table].map(quote).join(".");
    let command = if reverse { "EXPORTED" } else { "IMPORTED" };
    let info = format!("{}.INFORMATION_SCHEMA", quote(db));
    let join = |side: &str| {
        format!(
            r#"LEFT JOIN (
            SELECT c.TABLE_CATALOG, c.TABLE_SCHEMA, c.TABLE_NAME, c.COLUMN_NAME, c.DATA_TYPE
            FROM {info}.COLUMNS c JOIN {info}.TABLES t
              ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME
            WHERE t.TABLE_TYPE = 'BASE TABLE' AND t.TABLE_SCHEMA <> 'INFORMATION_SCHEMA'
              AND COALESCE(t.IS_DYNAMIC, 'NO') = 'NO' AND COALESCE(t.IS_ICEBERG, 'NO') = 'NO'
        ) {side} ON {side}.TABLE_CATALOG = k."{side}_database_name"
              AND {side}.TABLE_SCHEMA = k."{side}_schema_name"
              AND {side}.TABLE_NAME = k."{side}_table_name"
              AND {side}.COLUMN_NAME = k."{side}_column_name""#
        )
    };
    format!(
        r#"SHOW {command} KEYS IN TABLE {scope} ->> SELECT
            k."fk_database_name", k."fk_schema_name", k."fk_table_name", k."fk_name", k."fk_column_name",
            k."pk_database_name", k."pk_schema_name", k."pk_table_name", k."pk_column_name",
            k."key_sequence", fk.DATA_TYPE, pk.DATA_TYPE
            FROM $1 k {} {} LIMIT {}"#,
        join("fk"),
        join("pk"),
        KEY_ROWS + 1,
    )
}

fn supported_key(ty: Option<&str>) -> bool {
    ty.is_some_and(|ty| {
        sortable(ty)
            && !matches!(
                ty,
                "BINARY"
                    | "VARBINARY"
                    | "FLOAT"
                    | "REAL"
                    | "DOUBLE"
                    | "DOUBLE PRECISION"
                    | "DECFLOAT"
            )
    })
}

fn decode(
    database: &str,
    schema: &str,
    table: &str,
    reverse: bool,
    rows: Vec<Row>,
) -> Result<Vec<Relation>> {
    if rows.len() > KEY_ROWS {
        return Err("Snowflake 외래 키 조회 한도를 넘었습니다.".into());
    }
    let mut groups = BTreeMap::new();
    for row in rows {
        let [fk_db, fk_schema, fk_table, key, from, pk_db, pk_schema, pk_table, to, ordinal, from_ty, to_ty] =
            exact(row)?;
        if fk_db.as_deref() != Some(database) || pk_db.as_deref() != Some(database) {
            continue;
        }
        let (owner, name, dest, target, from, to) = if reverse {
            (pk_schema, pk_table, fk_schema, fk_table, to, from)
        } else {
            (fk_schema, fk_table, pk_schema, pk_table, from, to)
        };
        if owner.as_deref() != Some(schema) || name.as_deref() != Some(table) {
            return Err(BAD_RESPONSE.into());
        }
        let destination = (identifier(dest)?, identifier(target)?, identifier(key)?);
        let position = ordinal
            .as_deref()
            .and_then(|s| s.parse::<usize>().ok())
            .ok_or(BAD_RESPONSE)?;
        let pair = if supported_key(from_ty.as_deref()) && supported_key(to_ty.as_deref()) {
            Some((identifier(from)?, identifier(to)?))
        } else {
            None
        };
        let parts = groups.entry(destination).or_insert_with(BTreeMap::new);
        if parts.insert(position, pair).is_some() {
            return Err(BAD_RESPONSE.into());
        }
    }
    let mut result = Vec::new();
    for ((schema, table, id), parts) in groups {
        if parts.len() > MAX_PARTS
            || schema.eq_ignore_ascii_case("INFORMATION_SCHEMA")
            || parts.keys().copied().ne(1..=parts.len())
        {
            continue;
        }
        let Some(pairs) = parts.into_values().collect::<Option<Vec<_>>>() else {
            continue;
        };
        if pairs
            .iter()
            .any(|(from, to)| ColumnMask::current().any([from.as_str(), to.as_str()]))
        {
            continue;
        }
        let (columns, target_columns) = pairs.into_iter().unzip();
        result.push(Relation {
            id,
            direction: if reverse { "child" } else { "parent" }.into(),
            schema,
            table,
            object: None,
            columns,
            target_columns,
        });
    }
    Ok(result)
}

async fn discover(
    session: &Session,
    schema: &str,
    table: &str,
    reverse: bool,
    stop: &CancellationToken,
) -> Result<Vec<Relation>> {
    let sql = key_sql(&session.database, schema, table, reverse);
    let rows = session
        .api
        .query_cancellable(&sql, &[], KEY_ROWS + 1, stop)
        .await?;
    decode(&session.database, schema, table, reverse, rows)
}

fn statement(
    database: &str,
    input: &RelationInput,
    columns: &[Column],
) -> Result<(String, Vec<String>)> {
    let fk = &input.relation;
    let mut parameters = Vec::new();
    let mut predicates = Vec::new();
    for (name, value) in fk.target_columns.iter().zip(&input.values) {
        let column = columns.iter().find(|c| &c.name == name).ok_or(STALE)?;
        if !supported_key(Some(&column.native_type)) {
            return Err(STALE.into());
        }
        let binding = filter_binding(
            &column.native_type,
            &FilterValue::Text(value.value.clone()),
            FilterOperand::Comparison,
            &mut parameters,
        )?;
        predicates.push(format!("sp_source.{} = {binding}", quote(name)));
    }
    let target = [database, &fk.schema, &fk.table].map(quote).join(".");
    // Tie-break on the entire projected text, including differences hidden by
    // case-insensitive collations. Identical rows are indistinguishable.
    let order = columns
        .iter()
        .map(|c| format!("COLLATE({}, '')", c.value_expression()))
        .collect::<Vec<_>>()
        .join(", ");
    let sql = format!(
        "SELECT {} FROM {target} AS sp_source WHERE {} ORDER BY {order} LIMIT {} OFFSET {}",
        preview_projection(columns),
        predicates.join(" AND "),
        PAGE_SIZE + 1,
        input.page as usize * PAGE_SIZE
    );
    if sql.len() > SQL_LIMIT {
        return Err("Snowflake 관련 행 조회문의 길이 제한을 넘었습니다.".into());
    }
    Ok((sql, parameters))
}

async fn page(
    session: &Session,
    schema: &str,
    table: &str,
    input: &RelationInput,
    stop: &CancellationToken,
) -> Result<RelatedPage> {
    let fk = &input.relation;
    if !discover(session, schema, table, fk.direction == "child", stop)
        .await?
        .contains(fk)
    {
        return Err(STALE.into());
    }
    let mut columns = read_columns(session, &fk.schema, &fk.table, COLUMN_LIMIT + 1, stop).await?;
    let total = columns.len();
    columns.retain(|c| !c.binary() && preview_column(&c.name, &fk.target_columns));
    if columns.len() > MAX_COLUMNS {
        columns.sort_by_key(|c| !fk.target_columns.contains(&c.name));
        columns.truncate(MAX_COLUMNS);
    }
    let (sql, params) = statement(&session.database, input, &columns)?;
    let bindings: Vec<_> = params.iter().map(String::as_str).collect();
    let mut rows = session
        .api
        .query_cancellable(&sql, &bindings, PAGE_SIZE + 1, stop)
        .await?;
    let has_next = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    Ok(RelatedPage {
        columns: columns.iter().map(|c| c.name.clone()).collect(),
        rows: rows
            .into_iter()
            .map(|row| related_row(row, &columns))
            .collect::<Result<_>>()?,
        has_next,
        more_columns: columns.len() < total,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(position: &str, from: &str, to: &str) -> Row {
        [
            "DEMO", "OPS", "Child", "Order FK", from, "DEMO", "Sales", "Order", to, position,
            "NUMBER", "NUMBER",
        ]
        .into_iter()
        .map(|s| Some(s.to_owned()))
        .collect()
    }

    #[test]
    fn both_directions_preserve_exact_names_and_composite_order() {
        let rows = vec![pair("2", "order.id", "ID"), pair("1", "org", "Org")];
        let parent = decode("DEMO", "OPS", "Child", false, rows.clone()).unwrap();
        let child = decode("DEMO", "Sales", "Order", true, rows).unwrap();
        assert_eq!(parent.len(), 1);
        assert_eq!(child.len(), 1);
        assert_eq!(parent[0].direction, "parent");
        assert_eq!(parent[0].schema, "Sales");
        assert_eq!(parent[0].table, "Order");
        assert_eq!(parent[0].columns, ["org", "order.id"]);
        assert_eq!(parent[0].target_columns, ["Org", "ID"]);
        assert_eq!(child[0].direction, "child");
        assert_eq!(child[0].columns, parent[0].target_columns);
        assert_eq!(child[0].target_columns, parent[0].columns);
    }

    #[test]
    fn never_uses_partial_unsupported_or_inaccessible_keys() {
        let links = |rows| decode("DEMO", "OPS", "Child", false, rows);
        let first = pair("1", "org", "Org");
        let second = pair("2", "order.id", "ID");
        assert!(links(vec![second.clone()]).unwrap().is_empty());
        assert!(links(vec![first.clone(), first.clone()]).is_err());
        for bad_type in [None, Some("FLOAT"), Some("BINARY"), Some("OBJECT")] {
            let mut invalid = second.clone();
            invalid[11] = bad_type.map(str::to_owned);
            assert!(links(vec![first.clone(), invalid]).unwrap().is_empty());
        }
        let mut external = first;
        external[5] = Some("OTHER".into());
        assert!(links(vec![external]).unwrap().is_empty());
        assert!(links(vec![vec![]; KEY_ROWS + 1]).is_err());
    }

    #[test]
    fn metadata_is_scoped_to_one_quoted_table() {
        let sql = key_sql("demo", "a.b", "A\"B", false);
        assert!(sql.starts_with(r#"SHOW IMPORTED KEYS IN TABLE "demo"."a.b"."A""B" ->> SELECT"#));
        assert!(sql.contains(r#"fk.COLUMN_NAME = k."fk_column_name""#));
        assert!(sql.contains(r#"pk.COLUMN_NAME = k."pk_column_name""#));
        assert!(sql.ends_with("LIMIT 4001"));
    }
}

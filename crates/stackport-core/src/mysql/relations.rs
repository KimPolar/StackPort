//! Follow declared InnoDB relationships without modifying the source grid.
use super::{
    cell,
    foreign_keys::{discover, lock_tables, target_columns, Direction},
    grid, primary_columns, quoted, read_message, require_identifier,
    value_search::{readable, Metadata},
    Conn, MysqlManager, Params, Queryable, ReadError, ReadResult, Row, Value, CELL_BYTES,
};
use crate::{
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    table_query::{FilterOperand, FilterValue},
    Cell, Result,
};

impl MysqlManager {
    pub async fn relations(&self, id: &str, database: &str, table: &str) -> Result<Vec<Relation>> {
        require_identifier(database)?;
        require_identifier(table)?;
        let (database, table) = (database.to_owned(), table.to_owned());
        self.read(id, |connection| {
            Box::pin(async move {
                let mut all = list(connection, &database, &table, Direction::Parent).await?;
                all.extend(list(connection, &database, &table, Direction::Child).await?);
                Ok(all)
            })
        })
        .await
    }

    pub async fn related_page(
        &self,
        id: &str,
        database: &str,
        table: &str,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        require_identifier(database)?;
        require_identifier(table)?;
        input.validate()?;
        let session = self.session(id)?;
        self.run_read_request(id, &session, request, None, async |connection| {
            connection
                .query_drop("START TRANSACTION READ ONLY")
                .await
                .map_err(|error| super::server_message(&error))?;
            let result = page(connection, database, table, &input).await;
            let _ = connection.query_drop("ROLLBACK").await;
            result.map_err(|error| read_message(&error).to_owned())
        })
        .await
    }
}

async fn list(
    connection: &mut Conn,
    database: &str,
    table: &str,
    direction: Direction,
) -> ReadResult<Vec<Relation>> {
    let side = match direction {
        Direction::Parent => "parent",
        Direction::Child => "child",
    };
    Ok(discover(connection, database, table, direction)
        .await?
        .into_iter()
        .map(|fk| Relation {
            // Constraint names can repeat in different child schemas.
            id: format!(
                "{side}:{}:{}:{}:{}:{}",
                fk.schema.len(),
                fk.schema,
                fk.table.len(),
                fk.table,
                fk.id
            ),
            direction: side.into(),
            schema: fk.schema,
            table: fk.table,
            object: None,
            columns: fk.columns,
            target_columns: fk.target_columns,
        })
        .collect())
}

async fn page(
    connection: &mut Conn,
    database: &str,
    table: &str,
    input: &RelationInput,
) -> ReadResult<RelatedPage> {
    let relation = &input.relation;
    let stale = || {
        ReadError::InvalidQuery(
            "외래 키 정보나 읽기 권한이 바뀌었습니다. 관계 목록을 다시 불러오세요.".into(),
        )
    };
    let direction = match relation.direction.as_str() {
        "parent" => Direction::Parent,
        "child" => Direction::Child,
        _ => return Err(stale()),
    };
    if !list(connection, database, table, direction)
        .await?
        .contains(relation)
    {
        return Err(stale());
    }
    let schema = &relation.schema;
    let name = &relation.table;
    match direction {
        Direction::Parent => {
            lock_tables(
                connection,
                database,
                table,
                schema,
                name,
                &relation.target_columns,
            )
            .await?
        }
        Direction::Child => {
            lock_tables(connection, schema, name, database, table, &relation.columns).await?
        }
    }
    if !list(connection, database, table, direction)
        .await?
        .contains(relation)
    {
        return Err(stale());
    }
    let columns = target_columns(connection, schema, name).await?;
    let primary = primary_columns(connection, schema, name).await?;
    let (sql, params, mut result) = select(&columns, &primary, input)?;
    let rows: Vec<Row> = connection.exec(sql, params).await?;
    result.has_next = rows.len() > PAGE_SIZE;
    for row in rows.into_iter().take(PAGE_SIZE) {
        if row.len() != result.columns.len() {
            return Err(ReadError::Shape);
        }
        result.rows.push(
            row.unwrap()
                .into_iter()
                .map(decode)
                .collect::<ReadResult<_>>()?,
        );
    }
    Ok(result)
}

fn select(
    columns: &[Metadata],
    primary: &[String],
    input: &RelationInput,
) -> ReadResult<(String, Params, RelatedPage)> {
    let relation = &input.relation;
    let keys = &relation.target_columns;
    let mut params = Vec::new();
    let mut predicates = Vec::new();
    for (name, value) in keys.iter().zip(&input.values) {
        let key = columns
            .iter()
            .find(|c| &c.0 == name && readable(c) && super::edit::key_kind(&c.1))
            .ok_or(ReadError::Missing)?;
        if value.kind != "text" {
            return Err(ReadError::InvalidQuery(
                "MySQL 원본 키의 형식을 확인하세요.".into(),
            ));
        }
        // Reuse exact DECIMAL comparisons for integers, including BIGINT UNSIGNED.
        let binding = grid::typed_filter_binding(
            &key.1,
            &FilterValue::Text(value.value.clone()),
            FilterOperand::Comparison,
            &mut params,
        )
        .map_err(ReadError::InvalidQuery)?;
        predicates.push(format!("sp_source.{} = {binding}", quoted(name)));
    }

    let mut names = columns
        .iter()
        .filter(|c| readable(c) && preview_column(&c.0, keys))
        .map(|c| c.0.clone())
        .collect::<Vec<_>>();
    let more_columns = names.len() < columns.len() || names.len() > MAX_COLUMNS;
    if names.len() > MAX_COLUMNS {
        // Retain all matched columns even on very wide tables.
        names.sort_by_key(|name| !keys.contains(name));
        names.truncate(MAX_COLUMNS);
    }
    let fields = names
        .iter()
        .map(|name| {
            format!(
                "LEFT(CAST(CONVERT(sp_source.{} USING utf8mb4) AS BINARY), {})",
                quoted(name),
                CELL_BYTES + 1
            )
        })
        .collect::<Vec<_>>();
    let order = if !primary.is_empty() && primary.iter().all(|pk| names.contains(pk)) {
        primary
            .iter()
            .map(|name| format!("sp_source.{}", quoted(name)))
            .collect::<Vec<_>>()
    } else {
        // Without a readable primary key, sort by the exact projected bytes.
        // Rows tied here are indistinguishable in the related grid.
        (1..=fields.len()).map(|n| n.to_string()).collect()
    };
    let sql = format!(
        "SELECT {} FROM {}.{} AS sp_source WHERE {} ORDER BY {} LIMIT ? OFFSET ?",
        fields.join(", "),
        quoted(&relation.schema),
        quoted(&relation.table),
        predicates.join(" AND "),
        order.join(", ")
    );
    params.push(Value::UInt((PAGE_SIZE + 1) as u64));
    params.push(Value::UInt(u64::from(input.page) * PAGE_SIZE as u64));
    Ok((
        sql,
        Params::Positional(params),
        RelatedPage {
            columns: names,
            more_columns,
            ..Default::default()
        },
    ))
}

fn decode(value: Value) -> ReadResult<Cell> {
    match value {
        Value::NULL => Ok(Cell {
            kind: "null",
            display: String::new(),
            truncated: false,
            lossy_text: false,
        }),
        Value::Bytes(bytes) => {
            let sample = cell(
                &bytes[..bytes.len().min(CELL_BYTES)],
                bytes.len() as u64,
                false,
            );
            Ok(Cell {
                kind: if sample.encoding == "utf8" {
                    "text"
                } else {
                    "blob"
                },
                display: sample.text,
                truncated: sample.truncated,
                lossy_text: false,
            })
        }
        _ => Err(ReadError::Shape),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ForeignKeyValue;

    fn test_input() -> RelationInput {
        RelationInput {
            relation: Relation {
                id: "fk".into(),
                direction: "parent".into(),
                schema: "schema".into(),
                table: "ta`ble".into(),
                object: None,
                columns: vec!["zone".into(), "item".into()],
                target_columns: vec!["a`b".into(), "sku".into()],
            },
            values: vec![
                ForeignKeyValue {
                    kind: "text".into(),
                    value: "a'%_  ".into(),
                },
                ForeignKeyValue {
                    kind: "text".into(),
                    value: u64::MAX.to_string(),
                },
            ],
            page: 2,
        }
    }

    fn col(name: &str, ty: &str) -> Metadata {
        (name.into(), ty.into(), String::new(), "select".into())
    }

    #[test]
    fn quotes_both_names_and_binds_exact_keys_in_constraint_order() {
        let columns = vec![
            col("sku", "bigint"),
            col("id", "int"),
            col("a`b", "varchar"),
        ];
        let (sql, params, _) = select(&columns, &["id".into()], &test_input())
            .ok()
            .unwrap();
        assert!(sql.contains("FROM `schema`.`ta``ble`"));
        assert!(sql.ends_with("WHERE sp_source.`a``b` = ? AND sp_source.`sku` = CAST(? AS DECIMAL(20,0)) ORDER BY sp_source.`id` LIMIT ? OFFSET ?"));
        assert_eq!(
            params,
            Params::Positional(vec![
                Value::from("a'%_  "),
                Value::UInt(u64::MAX),
                Value::UInt(51),
                Value::UInt(100),
            ])
        );
        let mut input = test_input();
        input.values[1].value.push('0');
        assert!(select(&columns, &[], &input).is_err());
    }

    #[test]
    fn filters_non_readable_and_secret_columns_and_keeps_keys_beyond_limit() {
        let mut hidden = col("hidden", "text");
        hidden.3 = "update".into();
        let mut columns = vec![hidden, col("access_token", "varchar")];
        columns.extend((1..=MAX_COLUMNS).map(|i| col(&format!("col{i}"), "int")));
        columns.extend([col("sku", "bigint"), col("a`b", "varchar")]);
        let (sql, _, page) = select(&columns, &[], &test_input()).ok().unwrap();
        assert!(page.more_columns);
        assert_eq!(page.columns.len(), MAX_COLUMNS);
        assert_eq!(page.columns[..2], ["sku", "a`b"]);
        assert!(!sql.contains("hidden") && !sql.contains("access_token"));
        assert!(sql.contains("ORDER BY 1, 2, 3,"));
        columns.last_mut().unwrap().3.clear();
        assert!(select(&columns, &[], &test_input()).is_err());
    }

    #[test]
    fn converts_bounded_cells_without_turning_null_into_empty_text() {
        assert_eq!(decode(Value::NULL).ok().unwrap().kind, "null");
        let empty = decode(Value::from("")).ok().unwrap();
        assert_eq!(empty.kind, "text");
        assert_eq!(empty.display, "");
        let bytes = "말".repeat(CELL_BYTES).into_bytes();
        let text = decode(Value::Bytes(bytes[..=CELL_BYTES].to_vec()))
            .ok()
            .unwrap();
        assert_eq!(text.kind, "text");
        assert_eq!(text.display.len(), CELL_BYTES / 3 * 3);
        assert!(text.truncated);
    }
}

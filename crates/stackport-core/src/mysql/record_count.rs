//! Exact filtered count for an explicit jump to the last grid record.

use super::{
    grid_source, query, read_columns, read_message, require_identifier, Conn, MysqlColumn,
    MysqlManager, Params, Queryable, ReadError, ReadResult, Result, TableQueryClauses, Value,
};

impl MysqlManager {
    pub async fn record_count(
        &self,
        id: &str,
        database: &str,
        table: &str,
        request: &str,
        clauses: TableQueryClauses,
    ) -> Result<String> {
        require_identifier(database)?;
        require_identifier(table)?;
        let session = self.session(id)?;
        self.run_read_request(id, &session, request, None, async |connection| {
            connection
                .query_drop("START TRANSACTION READ ONLY")
                .await
                .map_err(|error| super::server_message(&error))?;
            let result = count(connection, database, table, clauses).await;
            let _ = connection.query_drop("ROLLBACK").await;
            result.map_err(|error| read_message(&error).to_owned())
        })
        .await
    }
}

async fn count(
    connection: &mut Conn,
    database: &str,
    table: &str,
    clauses: TableQueryClauses,
) -> ReadResult<String> {
    let columns = read_columns(connection, database, table).await?;
    let (sql, values) =
        statement(database, table, &columns, clauses).map_err(ReadError::InvalidQuery)?;
    let rows: Vec<(u64,)> = query(connection, &sql, Params::Positional(values)).await?;
    match rows.as_slice() {
        [(total,)] => Ok(total.to_string()),
        _ => Err(ReadError::Shape),
    }
}

fn statement(
    database: &str,
    table: &str,
    columns: &[MysqlColumn],
    clauses: TableQueryClauses,
) -> Result<(String, Vec<Value>)> {
    // Reject stale or invalid sort columns, then omit the entire ORDER BY,
    // including the grid's usual primary key tie-breaker.
    clauses.validate_saved(false)?;
    clauses.validate_sort(|name| columns.iter().any(|column| column.name == name))?;
    let (source, values) = grid_source(database, table, columns, &clauses.without_sort(), [])?;
    Ok((format!("SELECT COUNT(*) {source}"), values))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn column(name: &str, data_type: &str) -> MysqlColumn {
        MysqlColumn {
            name: name.into(),
            data_type: data_type.into(),
            column_type: data_type.into(),
            nullable: true,
            key: String::new(),
            extra: String::new(),
            default_value: None,
            collation: None,
        }
    }

    #[test]
    fn matches_grid_predicate_and_exact_bindings_without_ordering_or_paging() {
        let columns = [column("i`d", "bigint"), column("note", "varchar")];
        let clauses = serde_json::from_value(json!({
            "filters": [
                {"column":"i`d","condition":{"kind":"eq","value":{"kind":"text","value":u64::MAX.to_string()}}},
                {"column":"note","condition":{"kind":"contains","value":"%_'값"}}
            ],
            "conjunction":"any",
            "sort":[{"column":"note","direction":"desc","nulls":"last"}]
        })).unwrap();
        let (preview, bound) = grid_source("a`b", "t", &columns, &clauses, ["i`d"]).unwrap();
        let (sql, values) = statement("a`b", "t", &columns, clauses).unwrap();
        assert_eq!(
            sql,
            format!(
                "SELECT COUNT(*) {}",
                preview.split_once("\nORDER BY").unwrap().0
            )
        );
        assert!(sql.starts_with("SELECT COUNT(*) FROM `a``b`.`t` AS sp_source\nWHERE "));
        assert!(sql.contains(
            "sp_source.`i``d` = CAST(? AS DECIMAL(20,0)) OR LOCATE(?, sp_source.`note`)"
        ));
        assert_eq!(values, bound);
        assert_eq!(values, [Value::UInt(u64::MAX), Value::from("%_'값")]);
    }

    #[test]
    fn supports_empty_filter_and_rejects_stale_columns() {
        let columns = [column("id", "int")];
        let (sql, values) = statement("db", "t", &columns, TableQueryClauses::default()).unwrap();
        assert_eq!(sql, "SELECT COUNT(*) FROM `db`.`t` AS sp_source");
        assert!(values.is_empty());
        for input in [
            json!({"filters":[],"conjunction":"all","sort":[{"column":"gone","direction":"desc","nulls":"first"}]}),
            json!({"filters":[{"column":"gone","condition":{"kind":"is_null"}}],"conjunction":"all","sort":[]}),
        ] {
            assert!(
                statement("db", "t", &columns, serde_json::from_value(input).unwrap()).is_err()
            );
        }
    }
}

//! Search one table per statement on a cancellable, read-only connection.

use super::{
    grid, primary_columns, query, quoted, read_message, require_identifier, valid_identifier, Conn,
    Error, MysqlManager, Params, Queryable, ReadError, ReadResult, Value,
};
use crate::{
    data_search::{
        DataSearchHit, DataSearchInput, DataSearchKey, DataSearchReport, MAX_COLUMNS, MAX_HITS,
        MAX_KEY_CHARS, MAX_TABLES, PREVIEW_CHARS,
    },
    table_query::{FilterOperand, FilterValue},
    Result,
};

impl MysqlManager {
    pub async fn search_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        input.validate()?;
        if let Some(schema) = &input.schema {
            require_identifier(schema)?;
            if system_schema(schema) {
                return Err("MySQL 시스템 데이터베이스에서는 값을 검색할 수 없습니다.".into());
            }
        }
        let session = self.session(id)?;
        self.run_read_request(id, &session, request, None, async |connection| {
            connection
                .query_drop("START TRANSACTION READ ONLY")
                .await
                .map_err(|error| super::server_message(&error))?;
            let result = search(connection, &input).await;
            let _ = connection.query_drop("ROLLBACK").await;
            result.map_err(|error| read_message(&error).to_owned())
        })
        .await
    }
}

pub(super) fn system_schema(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "mysql" | "information_schema" | "performance_schema" | "sys" | "ndbinfo"
    )
}

fn supported_engine(engine: &str) -> bool {
    // Do not implicitly follow FEDERATED, CONNECT or other proxy tables.
    matches!(
        engine.to_ascii_lowercase().as_str(),
        "innodb" | "myisam" | "aria" | "memory" | "archive" | "csv" | "rocksdb" | "ndbcluster"
    )
}

fn catalog(input: &DataSearchInput) -> (String, Params) {
    let mut sql = String::from(
        "SELECT TABLE_SCHEMA, TABLE_NAME, ENGINE FROM information_schema.TABLES
         WHERE TABLE_TYPE = 'BASE TABLE'
         AND LOWER(TABLE_SCHEMA) NOT IN ('mysql','information_schema','performance_schema','sys','ndbinfo')",
    );
    let mut values = Vec::new();
    if let Some(schema) = &input.schema {
        sql.push_str(" AND CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)");
        values.push(Value::from(schema.as_str()));
    }
    if !input.table.is_empty() {
        sql.push_str(
            " AND LOCATE(LOWER(CONVERT(? USING utf8mb4)) COLLATE utf8mb4_bin,
                     LOWER(CONVERT(TABLE_NAME USING utf8mb4)) COLLATE utf8mb4_bin) > 0",
        );
        values.push(Value::from(input.table.as_str()));
    }
    sql.push_str(" ORDER BY CAST(TABLE_SCHEMA AS BINARY), CAST(TABLE_NAME AS BINARY) LIMIT ?");
    values.push(Value::from((MAX_TABLES + 1) as u64));
    (sql, Params::Positional(values))
}

struct Table {
    schema: String,
    name: String,
    engine: String,
}

impl Table {
    fn qualified(&self) -> String {
        format!("{}.{}", quoted(&self.schema), quoted(&self.name))
    }
}

async fn search(connection: &mut Conn, input: &DataSearchInput) -> ReadResult<DataSearchReport> {
    let (sql, values) = catalog(input);
    let tables: Vec<(String, String, Option<String>)> = query(connection, &sql, values).await?;
    let more_tables = tables.len() > MAX_TABLES;
    let mut report = DataSearchReport::default();
    for (schema, name, engine) in tables.into_iter().take(MAX_TABLES) {
        if system_schema(&schema)
            || input.schema.as_ref().is_some_and(|scope| scope != &schema)
            || !input.matches_table(&name)
        {
            continue;
        }
        let engine = engine.unwrap_or_default();
        if !valid_identifier(&schema) || !valid_identifier(&name) || !supported_engine(&engine) {
            report.skipped_tables += 1;
            continue;
        }
        let table = Table {
            schema,
            name,
            engine,
        };
        let previous = report.hits.len();
        match scan_table(connection, &table, input, &mut report).await {
            Ok(()) => {}
            // A table can disappear or lose SELECT rights after enumeration.
            Err(ReadError::Server(Error::Server(error)))
                if matches!(error.code, 1044 | 1049 | 1054 | 1142 | 1143 | 1146 | 1412) =>
            {
                report.hits.truncate(previous);
                report.skipped_tables += 1;
            }
            Err(error) => return Err(error),
        }
        if report.truncated {
            break;
        }
    }
    report.truncated |= more_tables;
    Ok(report)
}

#[derive(Default)]
struct Projection {
    columns: Vec<String>,
    keys: Vec<(String, String)>,
    skipped: usize,
}

// Fetch no column defaults, expressions or comments. Invisible or generated
// columns cannot become searchable, even when explicitly named in the filter.
pub(super) type Metadata = (String, String, String, String);

pub(super) fn readable((name, ty, extra, privileges): &Metadata) -> bool {
    valid_identifier(name)
        && !crate::column_mask::ColumnMask::current().matches(name)
        && privileges
            .split(',')
            .any(|p| p.trim().eq_ignore_ascii_case("select"))
        && !extra.split_ascii_whitespace().any(|flag| {
            matches!(
                flag.to_ascii_lowercase().as_str(),
                "invisible" | "generated" | "virtual" | "persistent" | "stored"
            )
        })
        && matches!(
            ty.as_str(),
            "char"
                | "varchar"
                | "tinytext"
                | "text"
                | "mediumtext"
                | "longtext"
                | "json"
                | "enum"
                | "set"
                | "tinyint"
                | "smallint"
                | "mediumint"
                | "int"
                | "bigint"
                | "decimal"
                | "numeric"
                | "float"
                | "double"
                | "year"
                | "date"
                | "time"
                | "datetime"
                | "timestamp"
        )
}

fn projection(columns: &[Metadata], primary: &[String], input: &DataSearchInput) -> Projection {
    let mut plan = Projection::default();
    for column in columns {
        if input.matches_column(&column.0) {
            if plan.columns.len() < MAX_COLUMNS && readable(column) {
                plan.columns.push(column.0.clone());
            } else {
                plan.skipped += 1;
            }
        }
    }
    // A prefix of a composite key is not an identity. Do not use rounded
    // floating-point display values or keys beyond the grid's filter limit.
    if primary.len() <= 16 {
        plan.keys = primary
            .iter()
            .map(|key| {
                let column = columns.iter().find(|column| &column.0 == key)?;
                (readable(column) && !matches!(column.1.as_str(), "float" | "double"))
                    .then(|| (key.clone(), column.1.clone()))
            })
            .collect::<Option<Vec<_>>>()
            .unwrap_or_default();
    }
    plan
}

async fn scan_table(
    connection: &mut Conn,
    table: &Table,
    input: &DataSearchInput,
    report: &mut DataSearchReport,
) -> ReadResult<()> {
    // Acquire a metadata lock in the read-only transaction, then verify that
    // the catalog still describes a base table on the allowed storage engine.
    connection
        .query_drop(format!("SELECT 1 FROM {} LIMIT 0", table.qualified()))
        .await?;
    let columns: Vec<Metadata> = query(
        connection,
        "SELECT c.COLUMN_NAME, c.DATA_TYPE, c.EXTRA, c.PRIVILEGES
         FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t
           ON CAST(t.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
          AND CAST(t.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
         WHERE CAST(c.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND CAST(c.TABLE_NAME AS BINARY) = CAST(? AS BINARY)
           AND t.TABLE_TYPE = 'BASE TABLE' AND t.ENGINE = ?
         ORDER BY c.ORDINAL_POSITION LIMIT 4096",
        (
            table.schema.as_str(),
            table.name.as_str(),
            table.engine.as_str(),
        ),
    )
    .await?;
    let primary = primary_columns(connection, &table.schema, &table.name).await?;
    let plan = projection(&columns, &primary, input);
    report.skipped_columns += plan.skipped;
    if plan.columns.is_empty() {
        if columns.is_empty() || plan.skipped > 0 {
            report.skipped_tables += 1;
        }
        return Ok(());
    }
    let (sql, parameters) = select(table, &plan, input, MAX_HITS - report.hits.len());
    let mut result = connection.exec_iter(sql, parameters).await?;
    while let Some(row) = result.next().await? {
        append_row(table, &plan, &row.unwrap(), report)?;
        if report.truncated {
            break;
        }
    }
    result.drop_result().await?;
    report.scanned_tables += 1;
    Ok(())
}

fn select(
    table: &Table,
    plan: &Projection,
    input: &DataSearchInput,
    remaining: usize,
) -> (String, Params) {
    let fold = |text: &str| {
        if input.case_sensitive {
            format!("{text} COLLATE utf8mb4_bin")
        } else {
            format!("LOWER({text}) COLLATE utf8mb4_bin")
        }
    };
    let needle = fold("CONVERT(? USING utf8mb4)");
    let context = PREVIEW_CHARS
        .saturating_sub(input.term.chars().count())
        .min(36);
    let mut fields = Vec::new();
    let mut predicates = Vec::new();
    for column in &plan.columns {
        let original = format!("CONVERT(sp_source.{} USING utf8mb4)", quoted(column));
        let text = fold(&original);
        let (predicate, start) = if input.whole {
            // Binary equality retains trailing spaces under PAD SPACE collations.
            (
                format!("CAST({text} AS BINARY) = CAST(sp_find.needle AS BINARY)"),
                "1".into(),
            )
        } else {
            let position = format!("LOCATE(sp_find.needle, {text})");
            // LOCATE can return an unsigned value. Clamp before subtraction.
            (
                format!("{position} > 0"),
                format!("GREATEST({position}, {}) - {context}", context + 1),
            )
        };
        fields.push(format!(
            "CASE WHEN {predicate} THEN SUBSTRING({original}, {start}, {PREVIEW_CHARS}) END"
        ));
        predicates.push(predicate);
    }
    for (key, _) in &plan.keys {
        fields.push(format!(
            "LEFT(CONVERT(sp_source.{} USING utf8mb4), {})",
            quoted(key),
            MAX_KEY_CHARS + 1
        ));
    }
    let sql = format!(
        "SELECT {} FROM {} AS sp_source CROSS JOIN (SELECT {needle} AS needle) AS sp_find WHERE {} LIMIT ?",
        fields.join(", "), table.qualified(), predicates.join(" OR ")
    );
    let values = vec![
        Value::from(input.term.as_str()),
        Value::from((remaining + 1) as u64),
    ];
    (sql, Params::Positional(values))
}

fn key_values(keys: &[(String, String)], values: &[Value]) -> Vec<DataSearchKey> {
    if keys.len() != values.len() {
        return Vec::new();
    }
    keys.iter()
        .zip(values)
        .map(|((column, ty), value)| {
            let Value::Bytes(bytes) = value else {
                return None;
            };
            let text = std::str::from_utf8(bytes).ok()?;
            if text.chars().count() > MAX_KEY_CHARS {
                return None;
            }
            grid::typed_filter_binding(
                ty,
                &FilterValue::Text(text.into()),
                FilterOperand::Comparison,
                &mut Vec::new(),
            )
            .ok()?;
            Some(DataSearchKey {
                column: column.clone(),
                kind: "text".into(),
                value: text.into(),
            })
        })
        .collect::<Option<Vec<_>>>()
        .unwrap_or_default()
}

fn append_row(
    table: &Table,
    plan: &Projection,
    values: &[Value],
    report: &mut DataSearchReport,
) -> ReadResult<()> {
    if values.len() != plan.columns.len() + plan.keys.len() {
        return Err(ReadError::Shape);
    }
    let (cells, key_cells) = values.split_at(plan.columns.len());
    let keys = key_values(&plan.keys, key_cells);
    for (column, value) in plan.columns.iter().zip(cells) {
        if matches!(value, Value::NULL) {
            continue;
        }
        if report.hits.len() == MAX_HITS {
            report.truncated = true;
            break;
        }
        let Value::Bytes(bytes) = value else {
            return Err(ReadError::Shape);
        };
        let text = std::str::from_utf8(bytes).map_err(|_| ReadError::Shape)?;
        if text.chars().count() > PREVIEW_CHARS {
            return Err(ReadError::Shape);
        }
        report.hits.push(DataSearchHit {
            schema: table.schema.clone(),
            table: table.name.clone(),
            column: column.clone(),
            excerpt: text.into(),
            keys: keys.clone(),
            kind: "BASE TABLE".into(),
            engine: Some(table.engine.clone()),
            ..DataSearchHit::default()
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> DataSearchInput {
        DataSearchInput {
            schema: Some("tenant`db".into()),
            table: "%_or'ders".into(),
            column: String::new(),
            term: "%_find'me".into(),
            case_sensitive: false,
            whole: false,
        }
    }

    fn table() -> Table {
        Table {
            schema: "tenant`db".into(),
            name: "items`daily".into(),
            engine: "InnoDB".into(),
        }
    }

    fn column(name: &str, ty: &str) -> Metadata {
        (
            name.into(),
            ty.into(),
            String::new(),
            "select,update".into(),
        )
    }

    #[test]
    fn scoped_catalog_never_interpolates_filters_or_follows_views_and_proxy_engines() {
        let input = input();
        let (sql, parameters) = catalog(&input);
        assert!(sql.contains("TABLE_TYPE = 'BASE TABLE'"));
        assert!(sql.contains("CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)"));
        assert!(sql.contains("LOCATE("));
        assert!(
            !sql.contains(&input.table) && !sql.contains(input.schema.as_ref().unwrap().as_str())
        );
        assert_eq!(
            parameters,
            Params::Positional(vec![
                Value::from("tenant`db"),
                Value::from(input.table),
                Value::from((MAX_TABLES + 1) as u64)
            ])
        );
        assert!(system_schema("InFormation_SCHEMA"));
        assert!(system_schema("MYSQL"));
        assert!(!system_schema("mysql_sales"));
        assert!(!supported_engine("FEDERATED"));
        assert!(!supported_engine("CONNECT"));
        assert!(supported_engine("Aria") && supported_engine("InnoDB"));
    }

    #[test]
    fn base_column_projection_omits_expressions_binaries_and_partial_primary_keys() {
        let mut columns = vec![
            column("id", "bigint"),
            column("part", "varchar"),
            column("payload", "blob"),
            column("tag", "varchar"),
            column("geo", "geometry"),
            column("secret", "text"),
            column("hidden", "int"),
            column("computed", "int"),
            column("virtual", "text"),
        ];
        columns[5].3 = "update".into();
        columns[6].2 = "INVISIBLE".into();
        columns[7].2 = "STORED GENERATED".into();
        columns[8].2 = "VIRTUAL GENERATED".into();
        let plan = projection(&columns, &["id".into(), "hidden".into()], &input());
        assert_eq!(plan.columns, ["id", "part", "tag"]);
        assert_eq!(plan.skipped, 6);
        assert!(plan.keys.is_empty());
        assert!(
            projection(&columns, &vec![String::from("id"); 17], &input())
                .keys
                .is_empty()
        );
        let mut scoped = input();
        scoped.column = "AG".into();
        let plan = projection(&columns, &["part".into(), "id".into()], &scoped);
        assert_eq!(plan.columns, ["tag"]);
        assert_eq!(plan.keys.len(), 2);
        let wide: Vec<_> = (0..MAX_COLUMNS + 3)
            .map(|i| column(&format!("c{i}"), "text"))
            .collect();
        let capped = projection(&wide, &[], &input());
        assert_eq!(capped.columns.len(), MAX_COLUMNS);
        assert_eq!(capped.skipped, 3);
    }

    #[test]
    fn row_query_has_one_bound_literal_and_quoted_metadata_in_both_match_modes() {
        let mut input = input();
        let plan = projection(
            &[column("a`b", "text"), column("id", "bigint")],
            &["id".into()],
            &input,
        );
        let (sql, values) = select(&table(), &plan, &input, 3);
        assert!(sql.contains("FROM `tenant``db`.`items``daily` AS sp_source"));
        assert!(sql.contains("LOWER(CONVERT(sp_source.`a``b` USING utf8mb4)) COLLATE utf8mb4_bin"));
        assert!(!sql.contains(&input.term) && !sql.contains(" LIKE "));
        assert_eq!(sql.matches(" FROM ").count(), 1);
        assert_eq!(sql.matches('?').count(), 2);
        assert!(sql.contains("GREATEST(LOCATE(") && sql.contains("SUBSTRING("));
        assert!(sql.contains(&format!(
            "LEFT(CONVERT(sp_source.`id` USING utf8mb4), {})",
            MAX_KEY_CHARS + 1
        )));
        assert_eq!(
            values,
            Params::Positional(vec![Value::from(input.term.as_str()), Value::from(4u64)])
        );
        input.whole = true;
        input.case_sensitive = true;
        let (exact, bound) = select(&table(), &plan, &input, 3);
        assert_eq!(values, bound);
        assert!(exact.contains("AS BINARY) = CAST(sp_find.needle AS BINARY)"));
        assert!(!exact.contains("LOWER(") && !exact.contains("LOCATE("));
    }

    #[test]
    fn results_preserve_complete_keys_and_bound_hits_without_returning_unmatched_cells() {
        let plan = Projection {
            columns: vec!["a".into(), "b".into(), "c".into()],
            keys: vec![
                ("tenant".into(), "varchar".into()),
                ("id".into(), "bigint".into()),
            ],
            skipped: 0,
        };
        let mut values = vec![
            Value::from("A"),
            Value::NULL,
            Value::from("B"),
            Value::from("한글"),
            Value::from("18446744073709551615"),
        ];
        let mut report = DataSearchReport::default();
        assert!(append_row(&table(), &plan, &values, &mut report).is_ok());
        assert_eq!(report.hits.len(), 2);
        assert_eq!(report.hits[1].column, "c");
        assert_eq!(report.hits[1].keys[1].value, "18446744073709551615");
        assert_eq!(report.hits[1].keys[0].kind, "text");
        for invalid in [
            Value::NULL,
            Value::from("x\0y"),
            Value::from("가".repeat(MAX_KEY_CHARS + 1)),
        ] {
            values[3] = invalid;
            assert!(key_values(&plan.keys, &values[3..]).is_empty());
        }
        values[0] = Value::from("한".repeat(PREVIEW_CHARS + 1));
        assert!(matches!(
            append_row(&table(), &plan, &values, &mut report),
            Err(ReadError::Shape)
        ));
        report
            .hits
            .resize_with(MAX_HITS - 1, DataSearchHit::default);
        values[0] = Value::from("한".repeat(PREVIEW_CHARS));
        assert!(append_row(&table(), &plan, &values, &mut report).is_ok());
        assert_eq!(report.hits.len(), MAX_HITS);
        assert!(report.truncated && report.hits.last().unwrap().keys.is_empty());
    }
}

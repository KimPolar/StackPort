//! Search physical heap tables once, with a bounded projection per matching cell.

use super::session::{field, pg_error};
use crate::{
    data_search::{
        DataSearchHit, DataSearchInput, DataSearchKey, DataSearchReport, MAX_COLUMNS, MAX_HITS,
        MAX_KEY_CHARS, MAX_TABLES, PREVIEW_CHARS,
    },
    quote_identifier, Result,
};
use tokio_postgres::{types::Type, Row, Transaction};

const TABLES: &str = r#"
    SELECT n.oid, c.oid, n.nspname::text, c.relname::text,
           c.relrowsecurity OR c.relhasrules AS restricted
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE c.relkind = 'r' AND am.amname = 'heap'
      AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
      AND ($1::text IS NULL OR n.nspname::text COLLATE pg_catalog."C" = $1)
      AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
      AND pg_catalog.has_table_privilege(c.oid, 'SELECT')
    ORDER BY n.nspname, c.relname, c.oid"#;

// Recheck the identity and type of the locked table under READ COMMITTED.
// Keep *all* primary key attributes, even unsupported or out-of-scope ones:
// suppressing a single key component would produce an unsafe partial filter.
// A parent's key need not be unique across the children included by the grid.
const COLUMNS: &str = r#"
    SELECT a.attname::text, a.atttypid, a.attgenerated <> '', pk.position
    FROM pg_catalog.pg_attribute a
    JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_am am ON am.oid = c.relam
    LEFT JOIN LATERAL (
        SELECT k.ordinality::integer AS position
        FROM pg_catalog.pg_index i
        CROSS JOIN pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS k(attnum, ordinality)
        WHERE i.indrelid = c.oid AND i.indisprimary AND i.indisvalid
          AND k.ordinality <= i.indnkeyatts AND k.attnum = a.attnum
          AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits WHERE inhparent = $1)
    ) pk ON true
    WHERE c.oid = $1 AND n.oid = $2
      AND n.nspname::text COLLATE pg_catalog."C" = $3
      AND c.relname::text COLLATE pg_catalog."C" = $4
      AND c.relkind = 'r' AND am.amname = 'heap'
      AND NOT c.relrowsecurity AND NOT c.relhasrules
      AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attnum"#;

struct Table {
    schema_id: u32,
    object_id: u32,
    schema: String,
    name: String,
}

impl Table {
    fn qualified(&self) -> String {
        format!(
            "{}.{}",
            quote_identifier(&self.schema),
            quote_identifier(&self.name)
        )
    }
}

struct Column {
    name: String,
    oid: u32,
    generated: bool,
    primary: Option<i32>,
}

impl Column {
    fn read(row: &Row) -> Result<Self> {
        Ok(Self {
            name: field(row, 0)?,
            oid: field(row, 1)?,
            generated: field(row, 2)?,
            primary: field(row, 3)?,
        })
    }

    // Casting arbitrary types (including arrays and domains) can run custom
    // output functions. Accept only known built-in scalar type OIDs.
    fn searchable(&self) -> bool {
        !self.generated
            && matches!(
                Type::from_oid(self.oid),
                Some(
                    Type::TEXT
                        | Type::VARCHAR
                        | Type::BPCHAR
                        | Type::NAME
                        | Type::BOOL
                        | Type::INT2
                        | Type::INT4
                        | Type::INT8
                        | Type::FLOAT4
                        | Type::FLOAT8
                        | Type::NUMERIC
                        | Type::DATE
                        | Type::TIME
                        | Type::TIMETZ
                        | Type::TIMESTAMP
                        | Type::TIMESTAMPTZ
                        | Type::INTERVAL
                        | Type::UUID
                        | Type::INET
                        | Type::CIDR
                        | Type::MACADDR
                        | Type::MACADDR8
                        | Type::BIT
                        | Type::VARBIT
                        | Type::JSON
                        | Type::JSONB
                        | Type::XML
                )
            )
    }
}

struct Projection<'a> {
    cells: Vec<&'a str>,
    keys: Vec<&'a str>,
}

impl<'a> Projection<'a> {
    fn new(columns: &'a [Column], input: &DataSearchInput, report: &mut DataSearchReport) -> Self {
        let mut cells = Vec::new();
        let mut primary = Vec::new();
        for column in columns {
            if let Some(position) = column.primary {
                primary.push((position, column));
            }
            if !input.matches_column(&column.name) {
                continue;
            }
            if !column.searchable() || cells.len() == MAX_COLUMNS {
                report.skipped_columns += 1;
                continue;
            }
            cells.push(column.name.as_str());
        }
        primary.sort_unstable_by_key(|(position, _)| *position);
        let keys = if primary.len() <= 16
            && primary.iter().all(|(_, column)| {
                column.searchable()
                    && !matches!(Type::from_oid(column.oid), Some(Type::JSON | Type::XML))
            }) {
            primary
                .into_iter()
                .map(|(_, column)| column.name.as_str())
                .collect()
        } else {
            Vec::new()
        };
        Self { cells, keys }
    }

    fn sql(&self, table: &Table, input: &DataSearchInput, limit: usize) -> String {
        let cells = self
            .cells
            .iter()
            .enumerate()
            .map(|(index, name)| {
                format!(
                    r#"({index}, src.{}::pg_catalog.text COLLATE pg_catalog."default")"#,
                    quote_identifier(name)
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        let keys = self
            .keys
            .iter()
            .map(|name| {
                let value = format!("src.{}::pg_catalog.text", quote_identifier(name));
                format!(
                    ", CASE WHEN pg_catalog.length({value}) <= {MAX_KEY_CHARS} THEN {value} END"
                )
            })
            .collect::<String>();
        let (value, needle) = if input.case_sensitive {
            ("cell.val", "$1::pg_catalog.text")
        } else {
            (
                "pg_catalog.lower(cell.val)",
                "pg_catalog.lower($1::pg_catalog.text)",
            )
        };
        let (predicate, start) = if input.whole {
            (
                format!(r#"{value} COLLATE pg_catalog."C" = {needle}"#),
                "1".into(),
            )
        } else {
            let position = format!("pg_catalog.strpos({value}, {needle})");
            (
                format!("{position} > 0"),
                format!("GREATEST({position} - 26, 1)"),
            )
        };
        // ONLY keeps inherited rows and partition leaves from being visited
        // twice and prevents expansion into foreign child tables.
        format!(
            "SELECT cell.idx, pg_catalog.substr(cell.val, {start}, {PREVIEW_CHARS}){keys}
             FROM ONLY {} AS src
             CROSS JOIN LATERAL (VALUES {cells}) AS cell(idx, val)
             WHERE {predicate} LIMIT {limit}",
            table.qualified()
        )
    }

    fn read_keys(
        &self,
        mut read: impl FnMut(usize) -> Result<Option<String>>,
    ) -> Result<Vec<DataSearchKey>> {
        let mut keys = Vec::with_capacity(self.keys.len());
        for (i, &name) in self.keys.iter().enumerate() {
            let Some(value) = read(i + 2)? else {
                return Ok(Vec::new());
            };
            keys.push(DataSearchKey {
                column: name.into(),
                kind: "text".into(),
                value,
            });
        }
        Ok(keys)
    }

    fn hit(&self, table: &Table, row: &Row) -> Result<DataSearchHit> {
        let index: i32 = field(row, 0)?;
        let column = self
            .cells
            .get(index as usize)
            .ok_or("PostgreSQL 검색 결과의 열을 확인할 수 없습니다.")?;
        Ok(DataSearchHit {
            schema: table.schema.clone(),
            table: table.name.clone(),
            column: (*column).into(),
            excerpt: field(row, 1)?,
            keys: self.read_keys(|i| field(row, i))?,
            schema_id: Some(i64::from(table.schema_id)),
            object_id: Some(i64::from(table.object_id)),
            catalog_id: None,
            kind: "table".into(),
            engine: None,
        })
    }
}

async fn tables(
    tx: &Transaction<'_>,
    input: &DataSearchInput,
    report: &mut DataSearchReport,
) -> Result<Vec<Table>> {
    // Bound metadata batches too. Apply the shared Unicode substring filter
    // before consuming table slots, independently of the server's locale.
    let statement = tx.prepare(TABLES).await.map_err(pg_error)?;
    let portal = tx
        .bind(&statement, &[&input.schema])
        .await
        .map_err(pg_error)?;
    let mut tables = Vec::new();
    loop {
        let rows = tx.query_portal(&portal, 256).await.map_err(pg_error)?;
        for row in &rows {
            let name: String = field(row, 3)?;
            if !input.matches_table(&name) {
                continue;
            }
            // Report readable policy/rule tables without locking or querying them.
            if field::<bool>(row, 4)? {
                report.skipped_tables += 1;
                continue;
            }
            if tables.len() == MAX_TABLES {
                report.truncated = true;
                return Ok(tables);
            }
            tables.push(Table {
                schema_id: field(row, 0)?,
                object_id: field(row, 1)?,
                schema: field(row, 2)?,
                name,
            });
        }
        if rows.len() < 256 {
            return Ok(tables);
        }
    }
}

// Concurrent DDL, permission changes and an expensive table should not
// prevent searching other tables. Connection and SQL errors remain visible.
fn optional<T>(result: std::result::Result<T, tokio_postgres::Error>) -> Result<Option<T>> {
    match result {
        Ok(value) => Ok(Some(value)),
        Err(error) => match error.code().map(|code| code.code()) {
            Some("42P01" | "3F000" | "42501" | "55P03" | "57014") => Ok(None),
            _ => Err(pg_error(error)),
        },
    }
}

async fn scan_table(
    tx: &Transaction<'_>,
    table: &Table,
    input: &DataSearchInput,
    report: &mut DataSearchReport,
) -> Result<()> {
    let lock = format!(
        "LOCK TABLE ONLY {} IN ACCESS SHARE MODE NOWAIT",
        table.qualified()
    );
    if optional(tx.batch_execute(&lock).await)?.is_none() {
        report.skipped_tables += 1;
        return Ok(());
    }
    let Some(rows) = optional(
        tx.query_typed(
            COLUMNS,
            &[
                (&table.object_id, Type::OID),
                (&table.schema_id, Type::OID),
                (&table.schema, Type::TEXT),
                (&table.name, Type::TEXT),
            ],
        )
        .await,
    )?
    else {
        report.skipped_tables += 1;
        return Ok(());
    };
    let columns = rows.iter().map(Column::read).collect::<Result<Vec<_>>>()?;
    let projection = Projection::new(&columns, input, report);
    if projection.cells.is_empty() {
        if columns.is_empty() {
            report.skipped_tables += 1;
        }
        return Ok(());
    }
    let remaining = MAX_HITS - report.hits.len();
    let query = projection.sql(table, input, remaining + 1);
    let Some(rows) = optional(tx.query_typed(&query, &[(&input.term, Type::TEXT)]).await)? else {
        report.skipped_tables += 1;
        return Ok(());
    };
    report.scanned_tables += 1;
    report.truncated |= rows.len() > remaining;
    for row in rows.iter().take(remaining) {
        report.hits.push(projection.hit(table, row)?);
    }
    Ok(())
}

pub(super) async fn scan(
    tx: &Transaction<'_>,
    input: &DataSearchInput,
) -> Result<DataSearchReport> {
    tx.batch_execute(
        "SET LOCAL search_path = pg_catalog;
        SET LOCAL statement_timeout = '2s';
        SET LOCAL row_security = on;
        SET LOCAL extra_float_digits = 3",
    )
    .await
    .map_err(pg_error)?;
    let mut report = DataSearchReport::default();
    let targets = tables(tx, input, &mut report).await?;
    tx.batch_execute("SAVEPOINT sp_search_table")
        .await
        .map_err(pg_error)?;
    for table in targets {
        if report.hits.len() == MAX_HITS {
            report.truncated = true;
            break;
        }
        scan_table(tx, &table, input, &mut report).await?;
        // Release the table lock immediately and recover from local timeouts.
        tx.batch_execute("ROLLBACK TO SAVEPOINT sp_search_table")
            .await
            .map_err(pg_error)?;
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> DataSearchInput {
        DataSearchInput {
            term: "100%_'한글".into(),
            schema: None,
            table: "".into(),
            column: "".into(),
            case_sensitive: false,
            whole: false,
        }
    }

    fn column(name: &str, ty: Type, primary: Option<i32>) -> Column {
        Column {
            name: name.into(),
            oid: ty.oid(),
            generated: false,
            primary,
        }
    }

    #[test]
    fn single_physical_table_scan_binds_literals_and_limits_each_returned_field() {
        let table = Table {
            schema_id: 1,
            object_id: 2,
            schema: "a.b".into(),
            name: "x\";--".into(),
        };
        let columns = [
            column("pk", Type::INT8, Some(1)),
            column("값\".A", Type::TEXT, None),
        ];
        let mut input = input();
        let projection = Projection::new(&columns, &input, &mut DataSearchReport::default());
        let sql = projection.sql(&table, &input, 17);
        assert!(sql.contains(r#"FROM ONLY "a.b"."x"";--" AS src"#));
        assert!(sql.contains(r#"src."값"".A"::pg_catalog.text"#));
        assert!(sql.contains(
            "pg_catalog.strpos(pg_catalog.lower(cell.val), pg_catalog.lower($1::pg_catalog.text))"
        ));
        assert!(!sql.contains(&input.term));
        assert!(sql.contains(&format!(", {PREVIEW_CHARS})")));
        assert!(sql.contains(&format!("<= {MAX_KEY_CHARS} THEN")));
        assert!(sql.ends_with("LIMIT 17"));

        input.case_sensitive = true;
        input.whole = true;
        let sql = projection.sql(&table, &input, 1);
        assert!(sql.contains(r#"cell.val COLLATE pg_catalog."C" = $1::pg_catalog.text"#));
        assert!(!sql.contains("lower(") && !sql.contains("strpos("));
    }

    #[test]
    fn skipped_types_and_generated_fields_never_become_search_or_partial_key_expressions() {
        let mut generated = column("computed", Type::TEXT, None);
        generated.generated = true;
        let columns = [
            column("id", Type::INT4, Some(1)),
            column("bytes", Type::BYTEA, Some(2)),
            column("items", Type::TEXT_ARRAY, None),
            Column {
                oid: 99_999,
                ..column("custom", Type::TEXT, None)
            },
            generated,
            column("document", Type::JSONB, None),
        ];
        let mut report = DataSearchReport::default();
        let plan = Projection::new(&columns, &input(), &mut report);
        assert_eq!(plan.cells, ["id", "document"]);
        assert!(plan.keys.is_empty());
        assert_eq!(report.skipped_columns, 4);
    }

    #[test]
    fn key_links_require_postgres_equality_even_when_the_cell_is_searchable() {
        for (ty, supports_equality) in [
            (Type::UUID, true),
            (Type::BIT, true),
            (Type::VARBIT, true),
            (Type::JSONB, true),
            (Type::JSON, false),
            (Type::XML, false),
        ] {
            let columns = [column("key", ty, Some(1))];
            let plan = Projection::new(&columns, &input(), &mut DataSearchReport::default());
            assert_eq!(plan.cells, ["key"]);
            assert_eq!(!plan.keys.is_empty(), supports_equality);
        }
    }

    #[test]
    fn filtered_columns_keep_ordered_exact_keys_or_none_when_one_is_too_long() {
        let columns = [
            column("part", Type::TEXT, Some(2)),
            column("id", Type::INT8, Some(1)),
            column("Title", Type::VARCHAR, None),
        ];
        let input = DataSearchInput {
            column: "iTLe".into(),
            ..input()
        };
        let plan = Projection::new(&columns, &input, &mut DataSearchReport::default());
        assert_eq!(plan.cells, ["Title"]);
        assert_eq!(plan.keys, ["id", "part"]);
        let values = ["9007199254740995", "  한글  "];
        let keys = plan.read_keys(|i| Ok(Some(values[i - 2].into()))).unwrap();
        assert_eq!(keys[0].kind, "text");
        assert_eq!(keys[0].value, values[0]);
        assert_eq!(keys[1].value, values[1]);
        assert!(plan
            .read_keys(|i| Ok((i == 2).then(|| values[0].into())))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn wide_tables_count_omissions_and_never_exceed_filter_limit() {
        let columns = (0..MAX_COLUMNS + 3)
            .map(|i| column(&i.to_string(), Type::INT8, (i < 17).then_some(i as i32 + 1)))
            .collect::<Vec<_>>();
        let mut report = DataSearchReport::default();
        let plan = Projection::new(&columns, &input(), &mut report);
        assert_eq!(plan.cells.len(), MAX_COLUMNS);
        assert!(plan.keys.is_empty());
        assert_eq!(report.skipped_columns, 3);
    }
}

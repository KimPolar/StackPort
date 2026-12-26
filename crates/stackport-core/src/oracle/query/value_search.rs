//! Search readable Oracle tables in one read-only transaction. Only matched
//! excerpts and complete grid-compatible keys cross the connection.
use super::{query_id, Failure, Job, Manager, Registration, Status};
use crate::{
    column_mask::ColumnMask,
    data_search::{
        DataSearchHit, DataSearchInput, DataSearchKey, DataSearchReport, MAX_COLUMNS, MAX_HITS,
        MAX_KEY_CHARS, MAX_TABLES, PREVIEW_CHARS,
    },
    oracle::{
        catalog::{filter_binding, ident, COLUMN_LIMIT},
        connect, query_error, Session, IO_TIMEOUT,
    },
    table_query::{FilterOperand, FilterValue},
    Result,
};
use oracledb::{Connection, ErrorKind, Row, ToDbValue};
use std::time::Instant;

type Read<T> = std::result::Result<T, Failure>;
const CANCELLED: &str = "Oracle 데이터 검색을 중단했습니다.";
const TIMEOUT: &str =
    "Oracle 데이터 검색 시간이 초과되었습니다. 테이블이나 열 이름으로 범위를 줄이세요.";

impl Manager {
    pub async fn record_count(
        &self,
        id: &str,
        object: i64,
        request: &str,
        clauses: crate::TableQueryClauses,
    ) -> Result<String> {
        use crate::oracle::catalog::{count_statement, Parameter};
        clauses.validate_saved(false)?;
        self.read_only(id, request, move |reader| {
            let (sql, params) = count_statement(reader.connection, object, clauses)?;
            let bindings: Vec<_> = params.iter().map(Parameter::bound).collect();
            let result = reader.rows(&sql, &bindings)?;
            let row = result.first().ok_or("행 수를 확인할 수 없습니다.")?;
            Ok(row.get::<&str>(0).map_err(query_error)?.to_owned())
        })
        .await
    }

    pub async fn search_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        input.validate()?;
        self.read_only(id, request, move |reader| {
            scan(reader.connection, reader.job, &input).map_err(message)
        })
        .await
    }

    pub(in crate::oracle) async fn read_only<T: Send + 'static>(
        &self,
        id: &str,
        request: &str,
        read: impl FnOnce(&ReadOnly<'_>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (registration, job) =
            Registration::claim(self.session(id)?, query_id(request)?, Instant::now())?;
        tokio::task::spawn_blocking(move || {
            let result = run(&registration.0, &job, read);
            // Unregister before the last check, so any accepted cancellation
            // (even while closing the dedicated connection) wins over results.
            drop(registration);
            if let Some(status) = job.stopped() {
                return Err(message(Failure::Stopped(status)));
            }
            result.map_err(message)
        })
        .await
        .map_err(|_| "Oracle 검색 작업을 마치지 못했습니다.")?
    }
}

pub(in crate::oracle) struct ReadOnly<'a> {
    connection: &'a Connection,
    job: &'a Job,
}

impl ReadOnly<'_> {
    pub(in crate::oracle) fn rows(&self, sql: &str, params: &[&dyn ToDbValue]) -> Result<Vec<Row>> {
        let mut rows = Vec::new();
        query(self.connection, self.job, sql, params, 8, |row| {
            rows.push(row);
            Ok(true)
        })
        .map_err(message)?;
        Ok(rows)
    }

    pub(in crate::oracle) fn major(&self) -> Result<usize> {
        Ok(self.connection.version().map_err(query_error)?.0)
    }
}

fn message(error: Failure) -> String {
    match error {
        Failure::Stopped(Status::Cancelled) => CANCELLED.into(),
        Failure::Stopped(_) => TIMEOUT.into(),
        Failure::Driver(err) if err.db_error_code() == Some(1013) => CANCELLED.into(),
        Failure::Driver(err) if matches!(err.kind(), ErrorKind::CallTimeoutExceeded) => {
            TIMEOUT.into()
        }
        Failure::Driver(err) => query_error(err),
        Failure::Value(text) => text,
    }
}

fn run<T>(session: &Session, job: &Job, read: impl FnOnce(&ReadOnly<'_>) -> Result<T>) -> Read<T> {
    if let Some(status) = job.stopped() {
        return Err(Failure::Stopped(status));
    }
    let config = session.operation_config().map_err(Failure::Value)?;
    let (connection, wallet) =
        connect(&session.profile.settings, config).map_err(Failure::Value)?;
    job.prepare_call(&connection)?;
    connection.execute("SET TRANSACTION READ ONLY", &[])?;
    let result = read(&ReadOnly {
        connection: &connection,
        job,
    })
    .map_err(Failure::Value);
    let rollback = connection
        .set_call_timeout(Some(IO_TIMEOUT))
        .and_then(|()| connection.rollback());
    drop(connection);
    drop(wallet);
    let report = result?;
    rollback?;
    Ok(report)
}

pub(in crate::oracle) fn local_tables(major: usize) -> String {
    // Hybrid tables can contain external partitions starting in 19c.
    let local = if major >= 19 {
        "AND t.hybrid = 'NO'"
    } else {
        ""
    };
    format!(
        "SELECT o.object_id, t.owner, t.table_name
         FROM sys.all_tables t
         JOIN sys.all_objects o ON o.owner = t.owner AND o.object_name = t.table_name
         JOIN sys.all_users u ON u.username = t.owner
         WHERE o.object_type = 'TABLE' AND o.subobject_name IS NULL
           AND o.oracle_maintained = 'N' AND u.oracle_maintained = 'N'
           AND t.nested = 'NO' AND t.secondary = 'N' AND NVL(t.dropped, 'NO') = 'NO'
           AND t.temporary = 'N' AND (t.iot_type IS NULL OR t.iot_type = 'IOT') {local}
           AND NOT EXISTS (SELECT 1 FROM sys.all_mviews m
                           WHERE m.owner = t.owner AND m.mview_name = t.table_name)
           AND NOT EXISTS (SELECT 1 FROM sys.all_external_tables e
                           WHERE e.owner = t.owner AND e.table_name = t.table_name)"
    )
}

fn tables_sql(major: usize) -> String {
    let tables = local_tables(major);
    format!(
        "{tables}
           AND t.owner = NVL(:sp_owner, t.owner)
           AND INSTR(LOWER(t.table_name), LOWER(NVL(:sp_table, t.table_name))) > 0
         ORDER BY t.owner, t.table_name, o.object_id FETCH FIRST :sp_limit ROWS ONLY"
    )
}

// Count *all* primary-key columns before joining visible columns. Never treat
// the visible subset of an invisible composite key as a row identity.
const COLUMNS: &str = "
    WITH target AS (
        SELECT o.owner, o.object_name FROM sys.all_objects o
        WHERE o.object_id = :sp_id AND o.owner = :sp_owner AND o.object_name = :sp_table
          AND o.object_type = 'TABLE' AND o.subobject_name IS NULL
    ), pk AS (
        SELECT cc.column_name, cc.position, COUNT(*) OVER () AS arity
        FROM target t JOIN sys.all_constraints k
          ON k.owner = t.owner AND k.table_name = t.object_name
        JOIN sys.all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
        WHERE k.constraint_type = 'P' AND k.status = 'ENABLED' AND k.validated = 'VALIDATED'
    )
    SELECT c.column_name, c.data_type, c.column_id, pk.position, pk.arity,
           CASE WHEN c.virtual_column = 'NO' AND c.data_type_owner IS NULL THEN 1 ELSE 0 END
    FROM target t JOIN sys.all_tab_cols c ON c.owner = t.owner AND c.table_name = t.object_name
    LEFT JOIN pk ON pk.column_name = c.column_name
    WHERE c.hidden_column = 'NO' AND c.column_id IS NOT NULL
    ORDER BY c.column_id FETCH FIRST 4097 ROWS ONLY";

struct Table {
    id: i64,
    schema: String,
    name: String,
}

struct Column {
    name: String,
    native: String,
    ordinal: i64,
    primary: Option<i64>,
    arity: Option<i64>,
    stored: bool,
}

impl Column {
    fn expression(&self) -> Option<String> {
        if !self.stored {
            return None;
        }
        let field = format!("src.{}", ident(&self.name));
        Some(match self.native.as_str() {
            "CHAR" | "VARCHAR2" | "NCHAR" | "NVARCHAR2" | "CLOB" | "NCLOB" => field,
            "NUMBER" | "FLOAT" | "BINARY_FLOAT" | "BINARY_DOUBLE" => {
                format!("TO_CHAR({field}, 'TM9', 'NLS_NUMERIC_CHARACTERS = ''.,''')")
            }
            "DATE" => format!(r#"TO_CHAR({field}, 'YYYY-MM-DD"T"HH24:MI:SS')"#),
            native if native.starts_with("TIMESTAMP") => {
                let zone = if native.ends_with("TIME ZONE") {
                    "TZH:TZM"
                } else {
                    ""
                };
                format!(r#"TO_CHAR({field}, 'YYYY-MM-DD"T"HH24:MI:SS.FF{zone}')"#)
            }
            native if native.starts_with("INTERVAL") => format!("TO_CHAR({field})"),
            "ROWID" => format!("ROWIDTOCHAR({field})"),
            "BOOLEAN" => format!("CASE WHEN {field} THEN 'TRUE' WHEN NOT {field} THEN 'FALSE' END"),
            "JSON" => format!("JSON_SERIALIZE({field} RETURNING CLOB)"),
            _ => return None,
        })
    }

    fn key_expression(&self) -> Option<String> {
        // Oracle grid filters currently accept only the first page of columns.
        if !(1..=COLUMN_LIMIT).contains(&self.ordinal) {
            return None;
        }
        let text = self.expression()?;
        match self.native.as_str() {
            "NUMBER" | "FLOAT" => Some(text),
            "CHAR" | "VARCHAR2" | "NCHAR" | "NVARCHAR2" => Some(format!(
                "CASE WHEN LENGTH4({text}) <= {MAX_KEY_CHARS} THEN {text} END"
            )),
            ty if ty == "DATE" || ty.starts_with("TIMESTAMP") => Some(format!(
                "CASE WHEN EXTRACT(YEAR FROM src.{}) > 0 THEN {text} END",
                ident(&self.name)
            )),
            _ => None,
        }
    }

    fn match_expression(&self, text: &str, input: &DataSearchInput) -> String {
        let fold = |expr: &str| {
            if input.case_sensitive {
                expr.to_owned()
            } else {
                format!("LOWER({expr})")
            }
        };
        let needle = fold(
            if matches!(self.native.as_str(), "NCHAR" | "NVARCHAR2" | "NCLOB") {
                "TO_NCHAR(q.needle)"
            } else {
                "q.needle"
            },
        );
        let value = fold(text);
        let lob = matches!(self.native.as_str(), "CLOB" | "NCLOB" | "JSON");
        let (position, same_length) = if lob {
            // Oracle LOB offsets count UTF-16 code units. Start at the actual
            // match so an excerpt cannot begin inside a surrogate pair.
            (
                format!("INSTR({value}, {needle})"),
                format!("LENGTH({value}) = LENGTH2({needle})"),
            )
        } else {
            (
                format!("INSTR4({value} COLLATE BINARY, {needle})"),
                format!("LENGTH4({value}) = LENGTH4({needle})"),
            )
        };
        let predicate = if input.whole {
            format!("{position} = 1 AND {same_length}")
        } else {
            format!("{position} > 0")
        };
        let excerpt = if lob {
            format!(
                "SYS.DBMS_LOB.SUBSTR({text}, {}, {position})",
                PREVIEW_CHARS * 2
            )
        } else {
            format!("SUBSTR4({text}, GREATEST({position} - 24, 1), {PREVIEW_CHARS})")
        };
        format!("CASE WHEN {predicate} THEN {excerpt} END")
    }
}

struct Plan<'a> {
    cells: Vec<(&'a Column, String)>,
    keys: Vec<(&'a Column, String)>,
    skipped: usize,
}

impl<'a> Plan<'a> {
    fn new(columns: &'a [Column], input: &DataSearchInput) -> Self {
        Self::with_mask(columns, input, ColumnMask::current())
    }

    fn with_mask(columns: &'a [Column], input: &DataSearchInput, mask: &ColumnMask) -> Self {
        let mut cells = Vec::new();
        let mut keys = Vec::new();
        let mut skipped = 0;
        for column in columns {
            if mask.matches(&column.name) {
                skipped += usize::from(input.matches_column(&column.name));
                continue;
            }
            if column.primary.is_some() {
                if let Some(expression) = column.key_expression() {
                    keys.push((column, expression));
                }
            }
            if !input.matches_column(&column.name) {
                continue;
            }
            if let Some(text) = column.expression().filter(|_| cells.len() < MAX_COLUMNS) {
                cells.push((column, column.match_expression(&text, input)));
            } else {
                skipped += 1;
            }
        }
        keys.sort_by_key(|(column, _)| column.primary);
        if keys.len() > 16
            || keys.iter().enumerate().any(|(i, (column, _))| {
                column.arity != Some(keys.len() as i64) || column.primary != Some(i as i64 + 1)
            })
        {
            keys.clear();
        }
        Self {
            cells,
            keys,
            skipped,
        }
    }

    fn sql(&self, table: &Table) -> String {
        let fields = self
            .cells
            .iter()
            .enumerate()
            .map(|(i, (_, expression))| format!("{expression} AS sp_hit_{i}"))
            .chain(
                self.keys
                    .iter()
                    .enumerate()
                    .map(|(i, (_, expression))| format!("{expression} AS sp_key_{i}")),
            )
            .collect::<Vec<_>>()
            .join(", ");
        let matched = (0..self.cells.len())
            .map(|i| format!("m.sp_hit_{i} IS NOT NULL"))
            .collect::<Vec<_>>()
            .join(" OR ");
        format!(
            "SELECT m.* FROM (
              SELECT {fields} FROM {}.{} src
              CROSS JOIN (SELECT :sp_term AS needle FROM sys.dual) q
             ) m WHERE {matched} FETCH FIRST :sp_limit ROWS ONLY",
            ident(&table.schema),
            ident(&table.name)
        )
    }

    fn keys(
        &self,
        mut value_at: impl FnMut(usize) -> Read<Option<String>>,
    ) -> Read<Vec<DataSearchKey>> {
        let mut keys = Vec::new();
        for (i, (column, _)) in self.keys.iter().enumerate() {
            let Some(value) = value_at(self.cells.len() + i)? else {
                return Ok(Vec::new());
            };
            if value.chars().count() > MAX_KEY_CHARS
                || filter_binding(
                    &column.native,
                    &FilterValue::Text(value.clone()),
                    FilterOperand::Comparison,
                    &mut Vec::new(),
                )
                .is_err()
            {
                return Ok(Vec::new());
            }
            keys.push(DataSearchKey {
                column: column.name.clone(),
                value,
                kind: "text".into(),
            });
        }
        Ok(keys)
    }
}

// Advance one row at a time and check cancellation before every possible
// round trip. Keep array fetches small even for 128 CLOB excerpt columns.
fn query(
    connection: &Connection,
    job: &Job,
    sql: &str,
    parameters: &[&dyn ToDbValue],
    batch_size: u32,
    mut accept: impl FnMut(Row) -> Read<bool>,
) -> Read<()> {
    job.prepare_call(connection)?;
    let statement = connection
        .statement(sql)?
        .prefetch_rows(batch_size)
        .fetch_array_size(batch_size)
        .exclude_from_cache()
        .build()?;
    job.prepare_call(connection)?;
    let mut cursor = statement.query(parameters)?;
    loop {
        job.prepare_call(connection)?;
        let Some(row) = cursor.next() else { break };
        if !accept(row?)? {
            break;
        }
    }
    Ok(())
}

fn scan(connection: &Connection, job: &Job, input: &DataSearchInput) -> Read<DataSearchReport> {
    let mut report = DataSearchReport::default();
    let mut tables = Vec::new();
    let owner = input.schema.as_deref().unwrap_or("");
    query(
        connection,
        job,
        &tables_sql(connection.version()?.0),
        &[&owner, &input.table, &(MAX_TABLES as i64 + 1)],
        32,
        |row| {
            if tables.len() == MAX_TABLES {
                report.truncated = true;
                return Ok(false);
            }
            let table = Table {
                id: row.get(0)?,
                schema: row.get(1)?,
                name: row.get(2)?,
            };
            if input
                .schema
                .as_ref()
                .is_none_or(|name| name == &table.schema)
                && input.matches_table(&table.name)
            {
                tables.push(table);
            }
            Ok(true)
        },
    )?;
    for table in &tables {
        let start = report.hits.len();
        match scan_table(connection, job, input, table, &mut report) {
            Ok(true) => {
                report.truncated = true;
                break;
            }
            Ok(false) => {}
            // The catalog can include objects without SELECT grants. Discard
            // any partial table on privilege loss, concurrent DDL or a lock.
            Err(Failure::Driver(error))
                if matches!(
                    error.db_error_code(),
                    Some(54 | 904 | 942 | 1031 | 1466 | 8103)
                ) =>
            {
                report.hits.truncate(start);
                report.skipped_tables += 1;
            }
            Err(error) => return Err(error),
        }
    }
    Ok(report)
}

fn scan_table(
    connection: &Connection,
    job: &Job,
    input: &DataSearchInput,
    table: &Table,
    report: &mut DataSearchReport,
) -> Read<bool> {
    let mut columns = Vec::new();
    query(
        connection,
        job,
        COLUMNS,
        &[&table.id, &table.schema, &table.name],
        32,
        |row| {
            columns.push(Column {
                name: row.get(0)?,
                native: row.get(1)?,
                ordinal: row.get(2)?,
                primary: row.get(3)?,
                arity: row.get(4)?,
                stored: row.get::<i64>(5)? == 1,
            });
            Ok(true)
        },
    )?;
    if columns.is_empty() || columns.len() > 4096 {
        report.skipped_tables += 1;
        return Ok(false);
    }
    let plan = Plan::new(&columns, input);
    let mut more = false;
    if !plan.cells.is_empty() {
        let limit = (MAX_HITS - report.hits.len() + 1) as i64;
        query(
            connection,
            job,
            &plan.sql(table),
            &[&input.term, &limit],
            2,
            |row| {
                let keys = plan.keys(|index| Ok(row.get(index)?))?;
                for (index, (column, _)) in plan.cells.iter().enumerate() {
                    let Some(text) = row.get::<Option<&str>>(index)? else {
                        continue;
                    };
                    if report.hits.len() == MAX_HITS {
                        more = true;
                        return Ok(false);
                    }
                    report.hits.push(DataSearchHit {
                        schema: table.schema.clone(),
                        table: table.name.clone(),
                        object_id: Some(table.id),
                        kind: "table".into(),
                        column: column.name.clone(),
                        excerpt: text.chars().take(PREVIEW_CHARS).collect(),
                        keys: keys.clone(),
                        ..Default::default()
                    });
                }
                Ok(true)
            },
        )?;
        report.scanned_tables += 1;
    }
    report.skipped_columns += plan.skipped;
    Ok(more)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, ty: &str) -> Column {
        Column {
            name: name.into(),
            native: ty.into(),
            ordinal: 1,
            stored: true,
            primary: None,
            arity: None,
        }
    }

    fn pk(name: &str, ty: &str, position: i64) -> Column {
        Column {
            primary: Some(position),
            arity: Some(2),
            ..column(name, ty)
        }
    }

    fn input() -> DataSearchInput {
        DataSearchInput {
            term: "O'Brien%_한글".into(),
            schema: Some("A'B".into()),
            table: "custom%_".into(),
            column: "".into(),
            case_sensitive: false,
            whole: false,
        }
    }

    fn target() -> Table {
        Table {
            id: 123,
            schema: "A.B".into(),
            name: "Name\"'--".into(),
        }
    }

    #[test]
    fn search_omits_masked_excerpts_and_incomplete_keys() {
        let columns = [
            pk("ID", "NUMBER", 1),
            pk("EMAIL", "VARCHAR2", 2),
            column("Memo", "CLOB"),
        ];
        let mask = ColumnMask::new(&["email"]);
        let mut input = input();
        let plan = Plan::with_mask(&columns, &input, &mask);
        assert!(plan.keys.is_empty());
        assert_eq!(plan.skipped, 1);
        assert_eq!(plan.cells.len(), 2);
        assert!(!plan.sql(&target()).contains("EMAIL"));
        input.column = "memo".into();
        let scoped = Plan::with_mask(&columns, &input, &mask);
        assert!(scoped.keys.is_empty());
        assert_eq!(scoped.cells.len(), 1);
        assert_eq!(scoped.skipped, 0);
    }

    #[test]
    fn catalog_excludes_nonlocal_tables_and_uses_bound_scope() {
        let sql = tables_sql(19);
        assert!(sql.contains("o.object_type = 'TABLE'"));
        assert!(sql.contains("sys.all_external_tables"));
        assert!(sql.contains("sys.all_mviews"));
        assert!(sql.contains("u.oracle_maintained = 'N'"));
        assert!(sql.contains("t.hybrid = 'NO'"));
        assert!(!tables_sql(12).contains("t.hybrid"));
        assert!(
            sql.contains(":sp_owner") && sql.contains(":sp_table") && sql.contains(":sp_limit")
        );
        assert!(
            COLUMNS.contains("c.virtual_column = 'NO'")
                && COLUMNS.contains("c.hidden_column = 'NO'")
        );
        assert!(COLUMNS.contains("k.validated = 'VALIDATED'"));
    }

    #[test]
    fn query_binds_one_literal_and_selects_only_bounded_matching_values() {
        let mut input = input();
        let columns = [
            column("value\"#1", "VARCHAR2"),
            column("memo", "NCLOB"),
            column("amount", "NUMBER"),
            column("stamp", "TIMESTAMP(6) WITH TIME ZONE"),
        ];
        let sql = Plan::new(&columns, &input).sql(&target());
        assert_eq!(sql.matches(":sp_term").count(), 1);
        assert!(sql.contains(r#"FROM "A.B"."Name""'--" src"#));
        assert!(sql.contains(r##"INSTR4(LOWER(src."value""#1") COLLATE BINARY, LOWER(q.needle))"##));
        assert!(sql.contains(r#"INSTR(LOWER(src."memo"), LOWER(TO_NCHAR(q.needle)))"#));
        assert!(sql.contains(r#"SYS.DBMS_LOB.SUBSTR(src."memo", 360, INSTR("#));
        assert!(sql.contains("NLS_NUMERIC_CHARACTERS"));
        assert!(sql.contains("SS.FFTZH:TZM"));
        assert!(!sql.contains(&input.term) && !sql.contains(" LIKE "));
        assert!(sql.ends_with("FETCH FIRST :sp_limit ROWS ONLY"));
        input.case_sensitive = true;
        input.whole = true;
        let sql = Plan::new(&columns, &input).sql(&target());
        assert!(!sql.contains("LOWER("));
        assert!(sql.contains(r#"LENGTH(src."memo") = LENGTH2(TO_NCHAR(q.needle))"#));
        assert!(sql.contains("= 1 AND LENGTH4("));
    }

    #[test]
    fn filtered_columns_retain_only_complete_lossless_primary_keys() {
        let mut input = input();
        input.column = "emO".into();
        let mut columns = [
            pk("id", "NUMBER", 2),
            pk("region", "VARCHAR2", 1),
            column("memo", "CLOB"),
        ];
        let plan = Plan::new(&columns, &input);
        assert_eq!(plan.cells.len(), 1);
        let values = [" 가나다 ", "9223372036854775747"];
        let keys = plan.keys(|i| Ok(Some(values[i - 1].into()))).ok().unwrap();
        assert_eq!(keys[0].column, "region");
        assert_eq!(keys[0].value, values[0]);
        assert_eq!(keys[1].value, values[1]);
        assert!(plan
            .keys(|i| Ok((i == 1).then(|| values[0].into())))
            .ok()
            .unwrap()
            .is_empty());
        assert!(plan
            .keys(|_| Ok(Some("x".repeat(129))))
            .ok()
            .unwrap()
            .is_empty());
        assert!(plan
            .keys(|_| Ok(Some("1E+101".into())))
            .ok()
            .unwrap()
            .is_empty());
        assert!(Plan::new(&columns[1..], &input).keys.is_empty());
        columns[1].ordinal = COLUMN_LIMIT + 1;
        assert!(Plan::new(&columns, &input).keys.is_empty());
        columns[1] = pk("region", "BINARY_FLOAT", 1);
        assert!(Plan::new(&columns, &input).keys.is_empty());
    }

    #[test]
    fn omitted_columns_never_leak_to_expressions_or_keys() {
        let mut columns = vec![
            pk("id", "NUMBER", 1),
            pk("payload", "RAW", 2),
            column("label", "BLOB"),
            column("callback", "USER_TYPE"),
            Column {
                stored: false,
                ..column("generated", "VARCHAR2")
            },
        ];
        columns.extend((0..MAX_COLUMNS).map(|i| column(&format!("v{i}"), "CHAR")));
        let plan = Plan::new(&columns, &input());
        assert_eq!(plan.cells.len(), MAX_COLUMNS);
        assert_eq!(plan.skipped, 5);
        assert!(plan.keys.is_empty());
        let sql = plan.sql(&target());
        for name in ["payload", "label", "callback", "generated", "v127"] {
            assert!(!sql.contains(name));
        }
    }
}

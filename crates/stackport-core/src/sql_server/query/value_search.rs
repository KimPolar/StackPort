//! Search physical SQL Server tables using a dedicated, cancellable TDS connection.

use super::super::{
    catalog::{filter_binding, get, ident, text_expression, COLUMN_LIMIT},
    query_error, required_text, valid_identifier,
};
use super::{
    connect, query_id, Manager, Registration, SqlClient, CANCEL_TIMEOUT, QUERY_TIMEOUT, TIMEOUT,
};
use crate::{
    column_mask::ColumnMask,
    data_search::{
        DataSearchHit, DataSearchInput, DataSearchKey, DataSearchReport, MAX_COLUMNS, MAX_HITS,
        MAX_KEY_CHARS, MAX_TABLES, PREVIEW_CHARS,
    },
    table_query::{FilterOperand, FilterValue},
    Result,
};
use tiberius::{Row, ToSql};
use tokio::time::timeout;

const CANCELLED: &str = "SQL Server 데이터 검색을 중단했습니다.";
const TIMED_OUT: &str = "SQL Server 데이터 검색이 30초를 초과했습니다. 검색 범위를 줄이세요.";
pub(in crate::sql_server) const META_LIMIT: usize = 4096;
const UNICODE: &str = "Latin1_General_100_CI_AS_SC";
const ORDINAL: &str = "Latin1_General_100_BIN2";

impl Manager {
    pub async fn search_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        input.validate()?;
        if input
            .schema
            .as_deref()
            .is_some_and(|schema| !valid_identifier(schema))
        {
            return Err("SQL Server 스키마 이름을 확인하세요.".into());
        }
        self.cancellable_read(id, request, async |client| scan(client, &input).await)
            .await
    }

    pub(in crate::sql_server) async fn cancellable_read<T>(
        &self,
        id: &str,
        request: &str,
        read: impl AsyncFnOnce(&mut SqlClient) -> Result<T>,
    ) -> Result<T> {
        let session = self.session(id)?;
        let (registration, stop) = Registration::claim(&session, query_id(request)?)?;
        let auth = session.operation_auth()?.ok_or(CANCELLED)?;
        let mut client = tokio::select! {
            biased;
            _ = stop.cancelled() => return Err(CANCELLED.into()),
            result = timeout(TIMEOUT, connect(&session.profile.settings, auth)) =>
                result.map_err(|_| "SQL Server 검색 연결 시간이 초과되었습니다.")??,
        };
        let outcome = tokio::select! {
            biased;
            _ = stop.cancelled() => Err(CANCELLED),
            result = timeout(QUERY_TIMEOUT, read(&mut client)) =>
                result.map_err(|_| TIMED_OUT),
        };
        let cancelled = registration.stop_accepting_cancel();
        match outcome {
            // A partial TDS token may remain. Best-effort attention, then drop
            // this connection without touching the workspace's shared client.
            Err(reason) => {
                let _ = timeout(CANCEL_TIMEOUT, client.cancel_query()).await;
                Err(reason.into())
            }
            Ok(_) if cancelled => Err(CANCELLED.into()),
            Ok(report) => report,
        }
    }
}

// Match with ordinal comparisons even on an accent-insensitive database.
// Lowercase both operands under the same Unicode-aware collation first.
fn normalized(value: &str, exact_case: bool) -> String {
    if exact_case {
        format!("{value} COLLATE {ORDINAL}")
    } else {
        format!("LOWER({value} COLLATE {UNICODE}) COLLATE {ORDINAL}")
    }
}

fn tables_sql() -> String {
    let filter = normalized("@P2", false);
    let name = normalized("t.name", false);
    format!(
        "SELECT TOP (@P3) t.object_id, s.name, t.name
         FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id
         WHERE t.is_ms_shipped = 0 AND t.is_filetable = 0
           AND t.is_remote_data_archive_enabled = 0
           AND NOT EXISTS (SELECT 1 FROM sys.external_tables AS x WHERE x.object_id = t.object_id)
           AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name), 'OBJECT', 'SELECT') = 1
           AND (@P1 IS NULL OR s.name COLLATE {ORDINAL} = @P1)
           AND (DATALENGTH(@P2) = 0 OR CHARINDEX({filter}, {name}) > 0)
         ORDER BY s.name, t.name, t.object_id"
    )
}

// Keep all key attributes, including unsupported ones, to prevent a partial
// composite key from turning into a misleading single-row link.
pub(in crate::sql_server) const COLUMNS: &str = "
    SELECT TOP (@P2) c.name, COALESCE(TYPE_NAME(c.system_type_id), N''), c.is_hidden,
           CONVERT(int, COALESCE(ic.key_ordinal, 0)),
           CONVERT(bit, CASE WHEN c.is_hidden = 0 AND c.is_computed = 0 AND c.is_masked = 0
               AND c.encryption_type IS NULL AND c.generated_always_type = 0
               AND c.is_column_set = 0 AND c.is_filestream = 0
               AND HAS_PERMS_BY_NAME(QUOTENAME(s.name) + N'.' + QUOTENAME(t.name),
                                     'OBJECT', 'SELECT', c.name, 'COLUMN') = 1
               THEN 1 ELSE 0 END)
    FROM sys.tables AS t JOIN sys.schemas AS s ON s.schema_id = t.schema_id
    JOIN sys.columns AS c ON c.object_id = t.object_id
    LEFT JOIN sys.indexes AS pk ON pk.object_id = t.object_id
         AND pk.is_primary_key = 1 AND pk.is_disabled = 0
    LEFT JOIN sys.index_columns AS ic ON ic.object_id = t.object_id AND ic.index_id = pk.index_id
         AND ic.column_id = c.column_id AND ic.key_ordinal > 0
    WHERE t.object_id = @P1 AND t.is_ms_shipped = 0 AND t.is_filetable = 0
         AND t.is_remote_data_archive_enabled = 0
         AND NOT EXISTS (SELECT 1 FROM sys.external_tables AS x WHERE x.object_id = t.object_id)
    ORDER BY c.column_id";

struct Table {
    id: i32,
    schema: String,
    name: String,
}

impl Table {
    fn qualified(&self) -> String {
        format!("{}.{}", ident(&self.schema), ident(&self.name))
    }
}

pub(in crate::sql_server) struct Column {
    pub(in crate::sql_server) name: String,
    pub(in crate::sql_server) native: String,
    pub(in crate::sql_server) hidden: bool,
    pub(in crate::sql_server) key: i32,
    pub(in crate::sql_server) allowed: bool,
}

impl Column {
    pub(in crate::sql_server) fn decode(row: &Row) -> Result<Self> {
        Ok(Self {
            name: required_text(row, 0)?.into(),
            native: required_text(row, 1)?.into(),
            hidden: get(row, 2)?,
            key: get(row, 3)?,
            allowed: get(row, 4)?,
        })
    }

    pub(in crate::sql_server) fn expression(&self) -> Option<String> {
        if !self.allowed
            || self.hidden
            || !valid_identifier(&self.name)
            || matches!(
                self.native.as_str(),
                "geometry" | "geography" | "hierarchyid"
            )
        {
            return None;
        }
        text_expression(&self.native, &format!("sp_source.{}", ident(&self.name)))
    }
}

struct Projection<'a> {
    cells: Vec<(&'a Column, String)>,
    keys: Vec<(&'a Column, String)>,
}

impl<'a> Projection<'a> {
    fn new(columns: &'a [Column], input: &DataSearchInput, report: &mut DataSearchReport) -> Self {
        Self::with_mask(columns, input, report, ColumnMask::current())
    }

    fn with_mask(
        columns: &'a [Column],
        input: &DataSearchInput,
        report: &mut DataSearchReport,
        mask: &ColumnMask,
    ) -> Self {
        let mut cells = Vec::new();
        let mut keys = Vec::new();
        let mut complete = true;
        let mut visible = 0;
        for column in columns {
            if !column.hidden {
                visible += 1;
            }
            let wanted = input.matches_column(&column.name);
            if !wanted && column.key == 0 {
                continue;
            }
            let expression = if mask.matches(&column.name) {
                None
            } else {
                column.expression()
            };
            if column.key > 0 {
                if let Some(key) = expression
                    .as_ref()
                    .filter(|_| visible <= COLUMN_LIMIT && keys.len() < 16)
                {
                    keys.push((column, key.clone()));
                } else {
                    complete = false;
                }
            }
            if wanted {
                match expression {
                    Some(value) if cells.len() < MAX_COLUMNS => cells.push((column, value)),
                    _ => report.skipped_columns += 1,
                }
            }
        }
        keys.sort_by_key(|(column, _)| column.key);
        if !complete
            || keys
                .iter()
                .enumerate()
                .any(|(i, (column, _))| column.key != i as i32 + 1)
        {
            keys.clear();
        }
        Self { cells, keys }
    }

    fn sql(&self, table: &Table, input: &DataSearchInput) -> String {
        let cells = self
            .cells
            .iter()
            .enumerate()
            .map(|(index, (_, value))| format!("({index}, {value} COLLATE {UNICODE})"))
            .collect::<Vec<_>>()
            .join(", ");
        let keys = self
            .keys
            .iter()
            .map(|(_, value)| format!(", LEFT({value} COLLATE {UNICODE}, {})", MAX_KEY_CHARS + 1))
            .collect::<String>();
        let value = normalized("cell.val", input.case_sensitive);
        let needle = normalized("CONVERT(nvarchar(max), @P1)", input.case_sensitive);
        let (start, position, condition) = if input.whole {
            (
                "1",
                String::new(),
                format!("DATALENGTH({value}) = DATALENGTH({needle}) AND {value} = {needle}"),
            )
        } else {
            // BIN2 positions count UTF-16 code units. Convert the prefix length
            // to Unicode characters before cutting the preview, retaining spaces.
            (
                "CASE WHEN pos.ch > 24 THEN pos.ch - 24 ELSE 1 END",
                format!(
                    "CROSS APPLY (VALUES (CHARINDEX({needle}, {value}))) AS hit(at_unit)
                 CROSS APPLY (VALUES (LEN(LEFT(cell.val COLLATE {ORDINAL}, NULLIF(hit.at_unit,0)-1)
                    COLLATE {UNICODE} + N'!'))) AS pos(ch)"
                ),
                "hit.at_unit > 0".to_string(),
            )
        };
        format!(
            "SELECT TOP (@P2) cell.idx, SUBSTRING(cell.val, {start}, {PREVIEW_CHARS}){keys}
             FROM {} AS sp_source
             CROSS APPLY (VALUES {cells}) AS cell(idx, val)
             {position}
             WHERE OBJECT_ID(@P3, N'U') = @P4 AND {condition}",
            table.qualified()
        )
    }

    fn row_keys(
        &self,
        mut read: impl FnMut(usize) -> Result<Option<String>>,
    ) -> Result<Vec<DataSearchKey>> {
        let mut keys = Vec::with_capacity(self.keys.len());
        for (index, (column, _)) in self.keys.iter().enumerate() {
            let Some(value) = read(index + 2)? else {
                return Ok(Vec::new());
            };
            if value.chars().count() > MAX_KEY_CHARS
                || value.contains('\0')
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
                kind: "text".into(),
                value,
            });
        }
        Ok(keys)
    }

    fn hit(&self, table: &Table, row: &Row) -> Result<DataSearchHit> {
        let (column, _) = self
            .cells
            .get(get::<i32>(row, 0)? as usize)
            .ok_or("SQL Server 검색 결과 열을 확인할 수 없습니다.")?;
        let excerpt = required_text(row, 1)?;
        if excerpt.chars().count() > PREVIEW_CHARS {
            return Err("SQL Server 검색 미리보기 제한을 초과했습니다.".into());
        }
        Ok(DataSearchHit {
            object_id: Some(i64::from(table.id)),
            schema: table.schema.clone(),
            table: table.name.clone(),
            kind: "table".into(),
            column: column.name.clone(),
            excerpt: excerpt.into(),
            keys: self.row_keys(|index| {
                row.try_get::<&str, _>(index)
                    .map(|s| s.map(str::to_owned))
                    .map_err(query_error)
            })?,
            ..Default::default()
        })
    }
}

pub(in crate::sql_server) async fn rows(
    client: &mut SqlClient,
    sql: &str,
    params: &[&dyn ToSql],
) -> tiberius::Result<Vec<Row>> {
    client.query(sql, params).await?.into_first_result().await
}

// A lock, dropped object or revoked grant affects this table only. Keep
// connection, SQL syntax and decoding failures visible to the user.
fn optional(result: tiberius::Result<Vec<Row>>) -> Result<Option<Vec<Row>>> {
    match result {
        Ok(rows) => Ok(Some(rows)),
        Err(error) if matches!(error.code(), Some(207 | 208 | 229 | 230 | 1205 | 1222)) => Ok(None),
        Err(error) => Err(query_error(error)),
    }
}

async fn scan(client: &mut SqlClient, input: &DataSearchInput) -> Result<DataSearchReport> {
    client
        .simple_query("SET LOCK_TIMEOUT 500")
        .await
        .map_err(query_error)?
        .into_results()
        .await
        .map_err(query_error)?;
    let tables = rows(
        client,
        &tables_sql(),
        &[
            &input.schema.as_deref(),
            &input.table,
            &((MAX_TABLES + 1) as i32),
        ],
    )
    .await
    .map_err(query_error)?;
    let mut report = DataSearchReport {
        truncated: tables.len() > MAX_TABLES,
        ..Default::default()
    };
    for row in tables.iter().take(MAX_TABLES) {
        let table = Table {
            id: get(row, 0)?,
            schema: required_text(row, 1)?.to_owned(),
            name: required_text(row, 2)?.to_owned(),
        };
        if !valid_identifier(&table.name)
            || !valid_identifier(&table.schema)
            || input
                .schema
                .as_ref()
                .is_some_and(|scope| scope != &table.schema)
        {
            report.skipped_tables += 1;
            continue;
        }
        let Some(metadata) =
            optional(rows(client, COLUMNS, &[&table.id, &((META_LIMIT + 1) as i32)]).await)?
        else {
            report.skipped_tables += 1;
            continue;
        };
        if metadata.is_empty() || metadata.len() > META_LIMIT {
            report.skipped_tables += 1;
            continue;
        }
        let columns = metadata
            .iter()
            .map(Column::decode)
            .collect::<Result<Vec<_>>>()?;
        let projection = Projection::new(&columns, input, &mut report);
        if projection.cells.is_empty() {
            continue;
        }
        let remaining = MAX_HITS - report.hits.len();
        let sql = projection.sql(&table, input);
        let Some(matches) = optional(
            rows(
                client,
                &sql,
                &[
                    &input.term,
                    &((remaining + 1) as i32),
                    &table.qualified(),
                    &table.id,
                ],
            )
            .await,
        )?
        else {
            report.skipped_tables += 1;
            continue;
        };
        report.scanned_tables += 1;
        for row in matches.iter().take(remaining) {
            report.hits.push(projection.hit(&table, row)?);
        }
        if matches.len() > remaining {
            report.truncated = true;
            break;
        }
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn input() -> DataSearchInput {
        DataSearchInput {
            term: "한글😀%_' ".into(),
            schema: None,
            table: "".into(),
            column: "".into(),
            whole: false,
            case_sensitive: false,
        }
    }

    fn column(name: &str, native: &str, key: i32) -> Column {
        Column {
            name: name.into(),
            native: native.into(),
            hidden: false,
            key,
            allowed: true,
        }
    }

    #[test]
    fn hidden_search_fields_cannot_reappear_as_primary_key_values() {
        let columns = [
            column("tenant", "int", 1),
            column("email", "nvarchar", 2),
            column("label", "nvarchar", 0),
        ];
        let mask = ColumnMask::new(&["EMAIL"]);
        let mut report = DataSearchReport::default();
        let mut input = input();
        let plan = Projection::with_mask(&columns, &input, &mut report, &mask);
        assert!(plan.keys.is_empty());
        assert_eq!(report.skipped_columns, 1);
        assert_eq!(plan.cells.len(), 2);
        assert!(plan.cells.iter().all(|(c, _)| c.name != "email"));
        input.column = "label".into();
        let scoped = Projection::with_mask(&columns, &input, &mut report, &mask);
        assert!(scoped.keys.is_empty());
        assert_eq!(scoped.cells.len(), 1);
        assert_eq!(report.skipped_columns, 1);
    }

    #[test]
    fn metadata_excludes_proxy_and_restricted_fields() {
        let sql = tables_sql();
        assert!(
            sql.contains("FROM sys.tables")
                && sql.contains("NOT EXISTS (SELECT 1 FROM sys.external_tables")
        );
        assert!(sql.contains("HAS_PERMS_BY_NAME") && sql.contains("CHARINDEX("));
        assert!(sql.contains("TOP (@P3)") && sql.contains("@P1 IS NULL"));
        for flag in [
            "is_hidden = 0",
            "is_masked = 0",
            "is_computed = 0",
            "encryption_type IS NULL",
            "generated_always_type = 0",
            "'SELECT', c.name, 'COLUMN'",
        ] {
            assert!(COLUMNS.contains(flag));
        }
    }

    #[test]
    fn search_quotes_identifiers_binds_literals_and_respects_trailing_spaces() {
        let table = Table {
            id: 7,
            schema: "a.b".into(),
            name: "item];--".into(),
        };
        let columns = [column("id", "bigint", 1), column("text]'", "nvarchar", 0)];
        let mut input = input();
        let plan = Projection::new(&columns, &input, &mut DataSearchReport::default());
        let sql = plan.sql(&table, &input);
        assert!(sql.contains("FROM [a.b].[item]];--] AS sp_source"));
        assert!(sql.contains("sp_source.[text]]']"));
        assert!(sql.contains("OBJECT_ID(@P3, N'U') = @P4"));
        assert!(sql.contains("SELECT TOP (@P2)"));
        assert!(sql.contains("CHARINDEX(LOWER(CONVERT(nvarchar(max), @P1)"));
        assert!(sql.contains("NULLIF(hit.at_unit,0)-1"));
        assert!(!sql.contains(&input.term));
        assert!(sql.contains(&format!(", {PREVIEW_CHARS})")));
        assert!(sql.contains(&format!(", {})", MAX_KEY_CHARS + 1)));

        input.case_sensitive = true;
        input.whole = true;
        let sql = plan.sql(&table, &input);
        assert!(sql.contains("DATALENGTH(cell.val COLLATE Latin1_General_100_BIN2)"));
        assert!(!sql.contains("CHARINDEX(") && !sql.contains("LOWER("));
    }

    #[test]
    fn scoped_search_preserves_exact_keys_or_opens_the_whole_table() {
        let columns = [
            column("text", "nvarchar", 2),
            column("id", "decimal", 1),
            column("Label", "ntext", 0),
        ];
        let mut input = input();
        input.column = "ABEL".into();
        let plan = Projection::new(&columns, &input, &mut DataSearchReport::default());
        assert_eq!(plan.cells.len(), 1);
        assert_eq!(plan.cells[0].0.name, "Label");
        let id = "12345678901234567890123456789012345.123";
        let values = [id, "  한글 "];
        let keys = plan.row_keys(|i| Ok(Some(values[i - 2].into()))).unwrap();
        assert_eq!(keys[0].value, id);
        assert_eq!(keys[0].column, "id");
        assert_eq!(keys[1].value, values[1]);
        assert!(plan
            .row_keys(|i| Ok((i == 2).then(|| id.into())))
            .unwrap()
            .is_empty());
        assert!(plan
            .row_keys(|i| Ok(Some(if i == 2 {
                id.into()
            } else {
                "😀".repeat(129)
            })))
            .unwrap()
            .is_empty());
        assert!(plan
            .row_keys(|_| Ok(Some("bad decimal".into())))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn inaccessible_or_unsupported_key_parts_disable_row_links() {
        let columns = [
            column("id", "int", 1),
            column("part", "varbinary", 2),
            column("spatial", "geometry", 0),
            Column {
                hidden: true,
                ..column("hidden", "nvarchar", 0)
            },
            Column {
                allowed: false,
                ..column("denied", "varchar", 0)
            },
            column("computed_type", "custom", 0),
        ];
        let mut report = DataSearchReport::default();
        let plan = Projection::new(&columns, &input(), &mut report);
        assert_eq!(report.skipped_columns, 5);
        assert_eq!(plan.cells.len(), 1);
        assert!(plan.keys.is_empty());
    }

    #[test]
    fn wide_search_uses_only_keys_visible_to_grid_filters() {
        let mut columns = (0..MAX_COLUMNS + 1)
            .map(|i| column(&format!("c{i}"), "int", 0))
            .collect::<Vec<_>>();
        columns[COLUMN_LIMIT].key = 1;
        let mut report = DataSearchReport::default();
        let plan = Projection::new(&columns, &input(), &mut report);
        assert_eq!(report.skipped_columns, 1);
        assert_eq!(plan.cells.len(), MAX_COLUMNS);
        assert!(plan.keys.is_empty());
        columns[0].hidden = true;
        let plan = Projection::new(&columns, &input(), &mut DataSearchReport::default());
        assert_eq!(plan.keys.len(), 1);
    }
}

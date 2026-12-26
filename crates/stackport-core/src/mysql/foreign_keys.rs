//! Read-only, paged chooser for existing InnoDB foreign keys.
use super::{
    edit::key_kind,
    query, quoted, read_message, require_identifier, valid_identifier,
    value_search::{readable, system_schema, Metadata},
    Conn, MysqlManager, Params, Queryable, ReadError, ReadResult, Row, Value,
};
use crate::{
    foreign_key_picker::{
        label_rank, ForeignKeyInput, ForeignKeyPage, ForeignKeyReference, ForeignKeyRow,
        ForeignKeyValue, LABEL_CHARS, MAX_KEY_BYTES, MAX_LABELS, MAX_PARTS, PAGE_SIZE,
    },
    Result,
};

impl MysqlManager {
    pub async fn foreign_keys(
        &self,
        id: &str,
        database: &str,
        table: &str,
    ) -> Result<Vec<ForeignKeyReference>> {
        require_identifier(database)?;
        require_identifier(table)?;
        let (database, table) = (database.to_owned(), table.to_owned());
        self.read(id, |connection| {
            Box::pin(
                async move { discover(connection, &database, &table, Direction::Parent).await },
            )
        })
        .await
    }

    pub async fn foreign_key_page(
        &self,
        id: &str,
        database: &str,
        table: &str,
        request: &str,
        input: ForeignKeyInput,
    ) -> Result<ForeignKeyPage> {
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

struct Part {
    id: String,
    ordinal: u64,
    schema: String,
    table: String,
    source: Metadata,
    target: Metadata,
}

fn reference(parts: &[Part]) -> Option<ForeignKeyReference> {
    let first = parts.first()?;
    if parts.len() > MAX_PARTS
        || !valid_identifier(&first.id)
        || !valid_identifier(&first.schema)
        || !valid_identifier(&first.table)
        || system_schema(&first.schema)
    {
        return None;
    }
    let mut fk = ForeignKeyReference {
        id: first.id.clone(),
        schema: first.schema.clone(),
        table: first.table.clone(),
        columns: Vec::new(),
        target_columns: Vec::new(),
    };
    for (index, part) in parts.iter().enumerate() {
        if part.ordinal != index as u64 + 1
            || part.schema != fk.schema
            || part.table != fk.table
            || fk.columns.contains(&part.source.0)
            || fk.target_columns.contains(&part.target.0)
            || ![&part.source, &part.target]
                .into_iter()
                .all(|column| readable(column) && key_kind(&column.1))
        {
            return None;
        }
        fk.columns.push(part.source.0.clone());
        fk.target_columns.push(part.target.0.clone());
    }
    Some(fk)
}

#[derive(Clone, Copy)]
pub(super) enum Direction {
    Parent,
    Child,
}

pub(super) async fn discover(
    connection: &mut Conn,
    database: &str,
    table: &str,
    direction: Direction,
) -> ReadResult<Vec<ForeignKeyReference>> {
    if system_schema(database) {
        return Ok(Vec::new());
    }
    // Keep inaccessible columns in the result as invalid parts. Filtering
    // them in SQL could turn a composite key into a valid-looking prefix.
    type CatalogRow = (
        String,
        u64,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
        String,
    );
    let (source, target) = match direction {
        Direction::Parent => ("k.", "k.REFERENCED_"),
        Direction::Child => ("k.REFERENCED_", "k."),
    };
    let sql = format!(
        "SELECT k.CONSTRAINT_NAME, k.ORDINAL_POSITION,
                {target}TABLE_SCHEMA, {target}TABLE_NAME,
                COALESCE(c.COLUMN_NAME, ''), COALESCE(c.DATA_TYPE, ''),
                COALESCE(c.EXTRA, ''), COALESCE(c.PRIVILEGES, ''),
                COALESCE(p.COLUMN_NAME, ''), COALESCE(p.DATA_TYPE, ''),
                COALESCE(p.EXTRA, ''), COALESCE(p.PRIVILEGES, '')
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.TABLES s
           ON s.TABLE_SCHEMA = k.TABLE_SCHEMA AND s.TABLE_NAME = k.TABLE_NAME
          AND CAST(s.TABLE_SCHEMA AS BINARY) = CAST(k.TABLE_SCHEMA AS BINARY)
          AND CAST(s.TABLE_NAME AS BINARY) = CAST(k.TABLE_NAME AS BINARY)
          AND s.TABLE_TYPE = 'BASE TABLE' AND s.ENGINE = 'InnoDB'
         JOIN information_schema.TABLES t
           ON t.TABLE_SCHEMA = k.REFERENCED_TABLE_SCHEMA AND t.TABLE_NAME = k.REFERENCED_TABLE_NAME
          AND CAST(t.TABLE_SCHEMA AS BINARY) = CAST(k.REFERENCED_TABLE_SCHEMA AS BINARY)
          AND CAST(t.TABLE_NAME AS BINARY) = CAST(k.REFERENCED_TABLE_NAME AS BINARY)
          AND t.TABLE_TYPE = 'BASE TABLE' AND t.ENGINE = 'InnoDB'
         LEFT JOIN information_schema.COLUMNS c
           ON c.TABLE_SCHEMA = s.TABLE_SCHEMA AND c.TABLE_NAME = s.TABLE_NAME
          AND CAST(c.TABLE_SCHEMA AS BINARY) = CAST(s.TABLE_SCHEMA AS BINARY)
          AND CAST(c.TABLE_NAME AS BINARY) = CAST(s.TABLE_NAME AS BINARY)
          AND CAST(c.COLUMN_NAME AS BINARY) = CAST(k.COLUMN_NAME AS BINARY)
         LEFT JOIN information_schema.COLUMNS p
           ON p.TABLE_SCHEMA = t.TABLE_SCHEMA AND p.TABLE_NAME = t.TABLE_NAME
          AND CAST(p.TABLE_SCHEMA AS BINARY) = CAST(t.TABLE_SCHEMA AS BINARY)
          AND CAST(p.TABLE_NAME AS BINARY) = CAST(t.TABLE_NAME AS BINARY)
          AND CAST(p.COLUMN_NAME AS BINARY) = CAST(k.REFERENCED_COLUMN_NAME AS BINARY)
         WHERE {source}TABLE_SCHEMA = ? AND CAST({source}TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND {source}TABLE_NAME = ? AND CAST({source}TABLE_NAME AS BINARY) = CAST(? AS BINARY)
           AND k.REFERENCED_TABLE_NAME IS NOT NULL
         ORDER BY CAST(k.TABLE_SCHEMA AS BINARY), CAST(k.TABLE_NAME AS BINARY),
                  CAST(k.CONSTRAINT_NAME AS BINARY), k.ORDINAL_POSITION LIMIT 4097"
    );
    let rows: Vec<CatalogRow> = query(connection, &sql, (database, database, table, table)).await?;
    if rows.len() > 4096 {
        return Err(ReadError::Shape);
    }
    let parts: Vec<_> = rows
        .into_iter()
        .map(
            |(id, ordinal, schema, table, cn, ct, ce, cp, pn, pt, pe, pp)| Part {
                id,
                ordinal,
                schema,
                table,
                source: (cn, ct, ce, cp),
                target: (pn, pt, pe, pp),
            },
        )
        .collect();
    Ok(parts
        .chunk_by(|a, b| a.id == b.id && a.schema == b.schema && a.table == b.table)
        .filter_map(reference)
        .map(|mut fk| {
            if matches!(direction, Direction::Child) {
                std::mem::swap(&mut fk.columns, &mut fk.target_columns);
            }
            fk
        })
        .collect())
}

fn label_columns(columns: &[Metadata], keys: &[String]) -> Vec<String> {
    let mut ranked: Vec<_> = columns
        .iter()
        .filter(|column| {
            !keys.contains(&column.0)
                && readable(column)
                && matches!(
                    column.1.as_str(),
                    "char" | "varchar" | "tinytext" | "text" | "mediumtext" | "longtext"
                )
        })
        .filter_map(|column| Some((label_rank(&column.0)?, &column.0)))
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    ranked
        .into_iter()
        .take(MAX_LABELS)
        .map(|(_, name)| name.clone())
        .collect()
}

async fn page(
    connection: &mut Conn,
    database: &str,
    table: &str,
    input: &ForeignKeyInput,
) -> ReadResult<ForeignKeyPage> {
    let stale = || {
        ReadError::InvalidQuery(
            "외래 키 정보나 읽기 권한이 바뀌었습니다. 테이블을 다시 여세요.".into(),
        )
    };
    let fk = discover(connection, database, table, Direction::Parent)
        .await?
        .into_iter()
        .find(|candidate| candidate == &input.reference)
        .ok_or_else(stale)?;
    lock_tables(
        connection,
        database,
        table,
        &fk.schema,
        &fk.table,
        &fk.target_columns,
    )
    .await?;
    if !discover(connection, database, table, Direction::Parent)
        .await?
        .contains(&fk)
    {
        return Err(stale());
    }
    let columns = target_columns(connection, &fk.schema, &fk.table).await?;
    let labels = label_columns(&columns, &fk.target_columns);
    let (sql, params) = select(&fk, &labels, &input.term, input.page);
    let rows: Vec<Row> = connection.exec(sql, params).await?;
    let mut result = ForeignKeyPage {
        labels,
        has_next: rows.len() > PAGE_SIZE,
        ..Default::default()
    };
    for row in rows.into_iter().take(PAGE_SIZE) {
        match decode(row.unwrap(), fk.columns.len(), result.labels.len())? {
            Some(row) => result.rows.push(row),
            None => result.skipped += 1,
        }
    }
    Ok(result)
}

// Lock both table definitions without fetching values. Require a readable
// child row, since column-level grants may hide the final FK part.
pub(super) async fn lock_tables(
    connection: &mut Conn,
    database: &str,
    table: &str,
    parent_schema: &str,
    parent_table: &str,
    parent_keys: &[String],
) -> ReadResult<()> {
    connection
        .query_drop(format!(
            "SELECT * FROM {}.{} LIMIT 0",
            quoted(database),
            quoted(table)
        ))
        .await?;
    connection
        .query_drop(format!(
            "SELECT {} FROM {}.{} LIMIT 0",
            parent_keys
                .iter()
                .map(|name| quoted(name))
                .collect::<Vec<_>>()
                .join(", "),
            quoted(parent_schema),
            quoted(parent_table)
        ))
        .await?;
    Ok(())
}

pub(super) async fn target_columns(
    connection: &mut Conn,
    schema: &str,
    table: &str,
) -> ReadResult<Vec<Metadata>> {
    query(
        connection,
        "SELECT COLUMN_NAME, DATA_TYPE, EXTRA, PRIVILEGES
         FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = ? AND CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND TABLE_NAME = ? AND CAST(TABLE_NAME AS BINARY) = CAST(? AS BINARY)
         ORDER BY ORDINAL_POSITION LIMIT 4096",
        (schema, schema, table, table),
    )
    .await
}

fn select(fk: &ForeignKeyReference, labels: &[String], term: &str, page: u32) -> (String, Params) {
    let mut fields = Vec::new();
    let mut required = Vec::new();
    let mut matches = Vec::new();
    let mut order = Vec::new();
    let mut params = Vec::new();
    for (i, name) in fk.target_columns.iter().chain(labels).enumerate() {
        let column = format!("sp_source.{}", quoted(name));
        let text = format!("CONVERT({column} USING utf8mb4)");
        let mut start = "1".to_string();
        if !term.is_empty() {
            let pos = format!("LOCATE(sp_find.needle, LOWER({text}) COLLATE utf8mb4_bin)");
            matches.push(format!("{pos} > 0"));
            let context = LABEL_CHARS.saturating_sub(term.chars().count()).min(24);
            start = format!("GREATEST({pos}, {}) - {context}", context + 1);
        }
        if i < fk.target_columns.len() {
            // Convert integers/decimals server-side. A too-long key is skipped
            // as a whole; a prefix must never be sent to the edit draft.
            fields.push(format!(
                "CASE WHEN OCTET_LENGTH({text}) <= {MAX_KEY_BYTES} THEN {text} END"
            ));
            required.push(format!("{column} IS NOT NULL"));
            order.push(column);
        } else {
            fields.push(format!("SUBSTRING({text}, {start}, {LABEL_CHARS})"));
        }
    }
    let join = if matches.is_empty() {
        ""
    } else {
        params.push(Value::from(term));
        required.push(format!("({})", matches.join(" OR ")));
        " CROSS JOIN (SELECT LOWER(CONVERT(? USING utf8mb4)) COLLATE utf8mb4_bin AS needle) AS sp_find"
    };
    let sql = format!(
        "SELECT {} FROM {}.{} AS sp_source{join} WHERE {} ORDER BY {} LIMIT ? OFFSET ?",
        fields.join(", "),
        quoted(&fk.schema),
        quoted(&fk.table),
        required.join(" AND "),
        order.join(", "),
    );
    params.push(Value::from((PAGE_SIZE + 1) as u64));
    params.push(Value::from(u64::from(page) * PAGE_SIZE as u64));
    (sql, Params::Positional(params))
}

fn decode(values: Vec<Value>, keys: usize, labels: usize) -> ReadResult<Option<ForeignKeyRow>> {
    if values.len() != keys + labels {
        return Err(ReadError::Shape);
    }
    let mut row = ForeignKeyRow {
        values: Vec::new(),
        labels: Vec::new(),
    };
    for (index, value) in values.into_iter().enumerate() {
        let text = match value {
            Value::Bytes(bytes) => String::from_utf8(bytes).map_err(|_| ReadError::Shape)?,
            Value::NULL if index >= keys => {
                row.labels.push(None);
                continue;
            }
            Value::NULL => return Ok(None),
            _ => return Err(ReadError::Shape),
        };
        if index < keys {
            let key = ForeignKeyValue {
                kind: "text".into(),
                value: text,
            };
            if key.validate().is_err() {
                return Ok(None);
            }
            row.values.push(key);
        } else {
            row.labels.push((!text.contains('\0')).then_some(text));
        }
    }
    Ok(Some(row))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(name: &str, ty: &str) -> Metadata {
        (name.into(), ty.into(), "".into(), "select,update".into())
    }

    fn part(index: u64) -> Part {
        Part {
            id: "child_fk".into(),
            ordinal: index,
            schema: "other".into(),
            table: "p\x60arent".into(),
            source: column(&format!("child{index}"), "bigint"),
            target: column(&format!("id{index}"), "bigint"),
        }
    }

    #[test]
    fn preserves_ordinal_mapping_and_rejects_partial_keys() {
        let fk = reference(&[part(1), part(2)]).unwrap();
        assert_eq!(fk.columns, ["child1", "child2"]);
        assert_eq!(fk.target_columns, ["id1", "id2"]);
        assert!(reference(&[part(1), part(3)]).is_none());
        let mut denied = part(2);
        denied.target.3 = "update".into();
        assert!(reference(&[part(1), denied]).is_none());
        let mut hidden = part(2);
        hidden.source.2 = "VIRTUAL GENERATED".into();
        assert!(reference(&[part(1), hidden]).is_none());
        for ty in ["double", "float", "blob", "binary", "enum", "set"] {
            let mut bad = part(2);
            bad.target.1 = ty.into();
            assert!(reference(&[part(1), bad]).is_none());
        }
    }

    #[test]
    fn selects_only_readable_labels_in_preference_order() {
        let mut hidden = column("label", "varchar");
        hidden.2 = "INVISIBLE".into();
        let mut denied = column("title", "varchar");
        denied.3 = "update".into();
        let labels = label_columns(
            &[
                column("id", "char"),
                column("notes", "text"),
                column("code", "char"),
                column("title_blob", "blob"),
                column("password", "text"),
                hidden,
                denied,
                column("name", "varchar"),
                column("other", "longtext"),
            ],
            &["id".into()],
        );
        assert_eq!(labels, ["name", "code", "notes"]);
    }

    #[test]
    fn quotes_identifiers_and_binds_literal_search_and_page() {
        let fk = reference(&[part(1), part(2)]).unwrap();
        let term = "%_한'글";
        let (sql, params) = select(&fk, &["a\x60b".into()], term, 2);
        assert!(sql.contains("\x60other\x60.\x60p\x60\x60arent\x60"));
        assert!(sql.contains("sp_source.\x60a\x60\x60b\x60"));
        assert!(!sql.contains(term));
        assert!(!sql.contains(" LIKE "));
        assert!(
            sql.ends_with("ORDER BY sp_source.\x60id1\x60, sp_source.\x60id2\x60 LIMIT ? OFFSET ?")
        );
        assert_eq!(
            params,
            Params::Positional(vec![
                Value::from(term),
                Value::from(31u64),
                Value::from(60u64)
            ])
        );
        let (sql, _) = select(&fk, &[], "", 0);
        assert!(!sql.contains("sp_find"));
    }

    #[test]
    fn never_approximates_or_truncates_composite_values() {
        let large = "18446744073709551615";
        let row = decode(
            vec![Value::from(large), Value::from(" 한글  "), Value::NULL],
            2,
            1,
        )
        .ok()
        .flatten()
        .unwrap();
        assert_eq!(row.values[0].value, large);
        assert_eq!(row.values[1].value, " 한글  ");
        assert_eq!(row.labels, [None]);
        for invalid in [
            Value::NULL,
            Value::from("a\0b"),
            Value::from("x".repeat(MAX_KEY_BYTES + 1)),
        ] {
            assert!(matches!(
                decode(vec![Value::from("1"), invalid], 2, 0),
                Ok(None)
            ));
        }
        assert!(decode(vec![Value::Int(1)], 1, 0).is_err());
        assert!(decode(vec![Value::from("1")], 2, 0).is_err());
    }
}

use super::BackupSqlContents;
use crate::{
    db_error, query::MAX_SQL_FILE_STATEMENT, quote_identifier, restore, sql_statement, Result,
};
use rusqlite::{limits::Limit, types::ValueRef, Connection, OpenFlags};
use same_file::Handle;
use std::{
    fmt::Write as _,
    fs::File,
    io::{BufWriter, Write},
    path::Path,
    time::Duration,
};

const MAX_STATEMENT: usize = MAX_SQL_FILE_STATEMENT - 4;
const LARGE_STATEMENT: &str = "변환한 SQLite SQL 문장이 32 MiB 한도를 초과했습니다.";

struct Object {
    kind: String,
    name: String,
    ddl: String,
}

pub(super) fn generate(
    source: &Path,
    pinned: &File,
    output: File,
    contents: BackupSqlContents,
    interrupted: impl Fn() -> bool + Send + 'static,
    check: &impl Fn() -> Result<()>,
) -> Result<String> {
    let identity = Handle::from_file(
        pinned
            .try_clone()
            .map_err(|_| "백업 파일을 확인할 수 없습니다.")?,
    )
    .map_err(|_| "백업 파일을 확인할 수 없습니다.")?;
    check_source(source, &identity)?;
    let db = Connection::open_with_flags(
        source,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(db_error)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
    db.execute_batch("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN DEFERRED;")
        .map_err(db_error)?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_SQL_FILE_STATEMENT as i32);
    db.progress_handler(10_000, Some(interrupted));
    // Keep a single read snapshot throughout validation and serialization.
    let result = write_dump(&db, output, contents, check);
    check()?;
    result?;
    check_source(source, &identity)?;
    Ok(rusqlite::version().to_owned())
}

fn check_source(path: &Path, identity: &Handle) -> Result<()> {
    if !Handle::from_path(path).is_ok_and(|current| &current == identity) {
        return Err("백업 파일이 다른 파일로 교체되었습니다.".into());
    }
    restore::require_no_sidecars(path)
}

fn write_dump(
    db: &Connection,
    output: File,
    contents: BackupSqlContents,
    check: &impl Fn() -> Result<()>,
) -> Result<()> {
    let valid: String = db
        .query_row("PRAGMA main.integrity_check(1)", [], |row| row.get(0))
        .map_err(db_error)?;
    if valid != "ok" {
        return Err("SQLite 백업이 무결성 검사를 통과하지 못했습니다.".into());
    }
    let virtual_tables: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema='main' AND type IN ('virtual','shadow'))",
        [], |row| row.get(0),
    ).map_err(db_error)?;
    if virtual_tables {
        return Err("가상 테이블이 있는 SQLite 백업은 SQL로 변환할 수 없습니다.".into());
    }
    if contents != BackupSqlContents::Schema {
        let mut fk = db
            .prepare("PRAGMA main.foreign_key_check")
            .map_err(db_error)?;
        if fk
            .query([])
            .map_err(db_error)?
            .next()
            .map_err(db_error)?
            .is_some()
        {
            return Err("SQLite 백업의 외래 키 검증에 실패했습니다.".into());
        }
    }
    check()?;
    let mut catalog = db.prepare(
        "SELECT type, name, sql FROM main.sqlite_schema WHERE sql IS NOT NULL AND substr(name,1,7)<>'sqlite_' COLLATE NOCASE
         ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, name",
    ).map_err(db_error)?;
    let objects = catalog
        .query_map([], |row| {
            Ok(Object {
                kind: row.get(0)?,
                name: row.get(1)?,
                ddl: row.get(2)?,
            })
        })
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let tables = objects.iter().filter(|object| object.kind == "table");
    let mut sql = BufWriter::with_capacity(128 * 1024, output);
    write_bytes(
        &mut sql,
        b"-- StackPort SQLite backup SQL\nPRAGMA foreign_keys=OFF;\nBEGIN TRANSACTION;\n",
    )?;
    if contents != BackupSqlContents::Data {
        for object in tables.clone() {
            check()?;
            write_ddl(&mut sql, object)?;
        }
    }
    if contents != BackupSqlContents::Schema {
        let mut requires_utf8 = false;
        for table in tables.clone() {
            check()?;
            write_table(db, &mut sql, &table.name, &mut requires_utf8, check)?;
        }
        if tables
            .clone()
            .any(|table| sql_statement::contains_keyword(&table.ddl, b"AUTOINCREMENT"))
        {
            write_bytes(&mut sql, b"DELETE FROM main.sqlite_sequence;\n")?;
            write_table(db, &mut sql, "sqlite_sequence", &mut requires_utf8, check)?;
        }
    }
    if contents != BackupSqlContents::Data {
        for object in objects.iter().filter(|object| object.kind != "table") {
            check()?;
            write_ddl(&mut sql, object)?;
        }
        for name in ["user_version", "application_id"] {
            let value: i32 = db
                .pragma_query_value(None, name, |row| row.get(0))
                .map_err(db_error)?;
            write_bytes(
                &mut sql,
                format!("PRAGMA main.{name} = {value};\n").as_bytes(),
            )?;
        }
    }
    write_bytes(&mut sql, b"COMMIT;\n")?;
    sql.flush()
        .map_err(|_| "SQLite SQL 임시 파일을 쓸 수 없습니다.".into())
}

fn write_ddl(sql: &mut impl Write, object: &Object) -> Result<()> {
    if !matches!(object.kind.as_str(), "table" | "index" | "view" | "trigger")
        || object.ddl.contains('\0')
        || sql_statement::statement_ranges(&object.ddl).take(2).count() != 1
    {
        return Err("SQLite 백업의 스키마 정의를 확인할 수 없습니다.".into());
    }
    room(0, object.ddl.len())?;
    write_bytes(sql, object.ddl.as_bytes())?;
    // Finish after a newline in case a schema definition includes a trailing comment.
    write_bytes(sql, b"\n;\n")
}

struct Column {
    name: String,
    declared_type: String,
    primary: bool,
    hidden: i64,
}

fn dump_columns(db: &Connection, table: &str) -> Result<Vec<String>> {
    let mut details = db
        .prepare(
            "SELECT name, type, pk<>0, hidden FROM pragma_table_xinfo(?1, 'main') ORDER BY cid",
        )
        .map_err(db_error)?;
    let columns = details
        .query_map([table], |row| {
            Ok(Column {
                name: row.get(0)?,
                declared_type: row.get(1)?,
                primary: row.get(2)?,
                hidden: row.get(3)?,
            })
        })
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    if columns.is_empty() {
        return Err("SQLite 백업의 테이블 열을 확인할 수 없습니다.".into());
    }
    let has_rowid = db
        .query_row(
            "SELECT wr=0 FROM pragma_table_list WHERE schema='main' AND name=?1",
            [table],
            |row| row.get::<_, bool>(0),
        )
        .map_err(db_error)?;
    let mut key = columns.iter().filter(|column| column.primary);
    let rowid_in_columns = has_rowid
        && key
            .next()
            .is_some_and(|column| column.declared_type.eq_ignore_ascii_case("INTEGER"))
        && key.next().is_none()
        && !db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_index_list(?1, 'main') WHERE origin='pk')",
                [table],
                |row| row.get::<_, bool>(0),
            )
            .map_err(db_error)?;
    let rowid = ["rowid", "_rowid_", "oid"].into_iter().find(|alias| {
        !columns
            .iter()
            .any(|column| column.name.eq_ignore_ascii_case(alias))
    });
    let mut names = Vec::new();
    if has_rowid && !rowid_in_columns {
        if let Some(alias) = rowid {
            names.push(quote_identifier(alias));
        }
    }
    names.extend(
        columns
            .into_iter()
            .filter(|column| column.hidden == 0)
            .map(|column| quote_identifier(&column.name)),
    );
    Ok(names)
}

fn write_table(
    db: &Connection,
    sql: &mut impl Write,
    table: &str,
    requires_utf8: &mut bool,
    check: &impl Fn() -> Result<()>,
) -> Result<()> {
    let columns = dump_columns(db, table)?;
    let projection = columns.join(", ");
    let table = quote_identifier(table);
    let prefix = format!("INSERT INTO main.{table} ({projection}) VALUES (");
    room(0, prefix.len())?;
    let mut select = db
        .prepare(&format!("SELECT {projection} FROM main.{table}"))
        .map_err(db_error)?;
    let mut cursor = select.query([]).map_err(db_error)?;
    let mut statement = String::new();
    while let Some(row) = cursor.next().map_err(db_error)? {
        check()?;
        statement.clear();
        statement.push_str(&prefix);
        let mut raw_text = false;
        for column in 0..columns.len() {
            if column > 0 {
                room(statement.len(), 2)?;
                statement.push_str(", ");
            }
            raw_text |= push_value(
                &mut statement,
                row.get_ref(column).map_err(db_error)?,
                check,
            )?;
        }
        room(statement.len(), 2)?;
        statement.push_str(");\n");
        if raw_text && !*requires_utf8 {
            write_bytes(sql, b"PRAGMA encoding='UTF-8';\n")?;
            *requires_utf8 = true;
        }
        write_bytes(sql, statement.as_bytes())?;
    }
    Ok(())
}

fn push_value(
    sql: &mut String,
    value: ValueRef<'_>,
    check: &impl Fn() -> Result<()>,
) -> Result<bool> {
    match value {
        ValueRef::Null => {
            room(sql.len(), 4)?;
            sql.push_str("NULL");
        }
        ValueRef::Integer(value) => {
            room(sql.len(), 20)?;
            write!(sql, "{value}").expect("String writer");
        }
        ValueRef::Real(value) => push_real(sql, value)?,
        ValueRef::Blob(value) => append_hex(sql, value, false, check)?,
        ValueRef::Text(value) => match std::str::from_utf8(value) {
            Ok(text) if !value.contains(&0) => {
                let quotes = value.iter().filter(|&&byte| byte == b'\'').count();
                room(sql.len(), text.len() + quotes + 2)?;
                sql.push('\'');
                for part in text.split_inclusive('\'') {
                    sql.push_str(part);
                    if part.ends_with('\'') {
                        sql.push('\'');
                    }
                }
                sql.push('\'');
            }
            _ => {
                append_hex(sql, value, true, check)?;
                return Ok(true);
            }
        },
    }
    Ok(false)
}

fn push_real(sql: &mut String, value: f64) -> Result<()> {
    let literal = if value.is_nan() {
        return Err("SQLite 백업에 표현할 수 없는 실수가 있습니다.".into());
    } else if value.is_infinite() {
        if value.is_sign_negative() {
            "-9e999"
        } else {
            "9e999"
        }
        .into()
    } else if value == 0.0 {
        if value.is_sign_negative() {
            "-0.0"
        } else {
            "0.0"
        }
        .into()
    } else {
        // Parsing a decimal approximation in SQLite can round to an adjacent double.
        // An exact integer mantissa scaled by exact powers of two avoids that conversion.
        let bits = value.to_bits();
        let exponent = ((bits >> 52) & 0x7ff) as i32;
        let fraction = bits & ((1 << 52) - 1);
        let mantissa = if exponent == 0 {
            fraction
        } else {
            fraction | (1 << 52)
        } as i64;
        let signed = if value.is_sign_negative() {
            -mantissa
        } else {
            mantissa
        };
        let scale = if exponent == 0 {
            -1074
        } else {
            exponent - 1075
        };
        let operator = if scale < 0 { '/' } else { '*' };
        let mut remaining = scale.unsigned_abs();
        let mut expression = format!("(CAST({signed} AS REAL)");
        while remaining > 0 {
            let step = remaining.min(52);
            write!(expression, " {operator} {}", 1u64 << step).expect("String writer");
            remaining -= step;
        }
        expression.push(')');
        expression
    };
    room(sql.len(), literal.len())?;
    sql.push_str(&literal);
    Ok(())
}

fn append_hex(
    sql: &mut String,
    bytes: &[u8],
    text: bool,
    check: &impl Fn() -> Result<()>,
) -> Result<()> {
    let (start, end) = if text {
        ("CAST(X'", "' AS TEXT)")
    } else {
        ("X'", "'")
    };
    room(sql.len(), start.len() + 2 * bytes.len() + end.len())?;
    sql.push_str(start);
    const HEX: &[u8] = b"0123456789abcdef";
    for chunk in bytes.chunks(64 * 1024) {
        check()?;
        for &byte in chunk {
            sql.push(char::from(HEX[usize::from(byte >> 4)]));
            sql.push(char::from(HEX[usize::from(byte & 15)]));
        }
    }
    sql.push_str(end);
    Ok(())
}

fn room(current: usize, next: usize) -> Result<()> {
    if current.saturating_add(next) > MAX_STATEMENT {
        return Err(LARGE_STATEMENT.into());
    }
    Ok(())
}

fn write_bytes(writer: &mut impl Write, bytes: &[u8]) -> Result<()> {
    writer
        .write_all(bytes)
        .map_err(|_| "SQLite SQL 임시 파일을 쓸 수 없습니다.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_reparses_generated_real_values_without_losing_bits() {
        let db = Connection::open_in_memory().unwrap();
        let mut state = 123_456_789u64;
        let more = std::iter::repeat_with(|| {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1);
            f64::from_bits(state)
        })
        .take(2048)
        .filter(|number| !number.is_nan());
        for expected in [
            0.0,
            -0.0,
            f64::MAX,
            f64::MIN_POSITIVE,
            f64::from_bits(1),
            f64::from_bits((1 << 52) - 1),
            f64::INFINITY,
            f64::NEG_INFINITY,
            1.2778339991704565e-287,
        ]
        .into_iter()
        .chain(more)
        {
            let mut sql = String::from("SELECT ");
            push_real(&mut sql, expected).unwrap();
            let restored: f64 = db.query_row(&sql, [], |row| row.get(0)).unwrap();
            assert_eq!(restored.to_bits(), expected.to_bits(), "{sql}");
        }
    }
}

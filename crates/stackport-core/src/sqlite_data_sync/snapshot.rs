use super::{db_error, quote_identifier, Change, ColumnInfo, Connection, Result, Side, Store};
use crate::schema_sync;
use rusqlite::{
    limits::Limit,
    params_from_iter,
    types::{Value, ValueRef},
};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashSet},
    io::Write,
};

const MAX_ROWS: usize = 20_000;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_COLUMNS: usize = 64;
const MAX_KEYS: usize = 8;

#[derive(Clone, PartialEq)]
pub(super) struct DataRow {
    pub values: Vec<Value>,
    in_scope: bool,
}

impl DataRow {
    pub fn in_scope(&self) -> bool {
        self.in_scope
    }
}

pub(super) struct Snapshot {
    pub columns: Vec<String>,
    pub rows: BTreeMap<Vec<u8>, DataRow>,
    schema: [u8; 32],
}

pub(super) struct RowPair<'a> {
    pub key: &'a Vec<u8>,
    pub source: Option<&'a DataRow>,
    pub target: Option<&'a DataRow>,
}

impl RowPair<'_> {
    pub fn change(&self) -> Option<Change> {
        match (self.source, self.target) {
            (Some(source), Some(target)) if source.in_scope != target.in_scope => {
                Some(Change::OutsideScope)
            }
            (Some(source), Some(target)) if source != target => Some(Change::Update),
            (Some(_), Some(_)) => None,
            (Some(_), None) => Some(Change::Insert),
            (None, Some(_)) => Some(Change::Delete),
            (None, None) => unreachable!(),
        }
    }

    fn in_scope(&self) -> bool {
        self.source.is_some_and(|row| row.in_scope) || self.target.is_some_and(|row| row.in_scope)
    }
}

impl Snapshot {
    pub fn check_columns(keys: &[String], columns: &[String]) -> Result<()> {
        if keys.is_empty() || keys.len() > MAX_KEYS || keys.len() + columns.len() > MAX_COLUMNS {
            return Err(format!(
                "키는 1~{MAX_KEYS}개, 비교 대상 열은 키를 포함해 최대 {MAX_COLUMNS}개 선택하세요."
            ));
        }
        if crate::column_mask::ColumnMask::current()
            .any(keys.iter().chain(columns).map(String::as_str))
        {
            return Err("마스킹한 열은 데이터 비교와 동기화에서 제외하세요.".into());
        }
        let distinct: HashSet<_> = keys.iter().chain(columns).collect();
        if distinct.len() != keys.len() + columns.len() {
            return Err("비교할 열과 키는 중복 없이 선택하세요.".into());
        }
        Ok(())
    }

    pub fn read(db: &Connection, side: &Side, keys: &[String], columns: &[String]) -> Result<Self> {
        Self::read_in(db, "main", side, keys, columns)
    }

    pub fn read_in(
        db: &Connection,
        schema: &str,
        side: &Side,
        keys: &[String],
        columns: &[String],
    ) -> Result<Self> {
        let metadata = table_columns_in(db, schema, &side.table)?;
        let columns: Vec<_> = keys.iter().chain(columns).cloned().collect();
        let available: HashSet<_> = metadata.iter().map(|column| column.name.as_str()).collect();
        if !columns
            .iter()
            .all(|column| available.contains(column.as_str()))
        {
            return Err("양쪽 일반 테이블에 모두 있는 열을 선택하세요.".into());
        }
        let (predicate, params) = side.filter.sqlite_filter_expression(available)?;
        let projected = columns
            .iter()
            .map(|column| quote_identifier(column))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT {projected}, CASE WHEN ({predicate}) THEN 1 ELSE 0 END FROM {}.{} LIMIT {}",
            quote_identifier(schema),
            quote_identifier(&side.table),
            MAX_ROWS + 1,
        );
        let previous = db.set_limit(Limit::SQLITE_LIMIT_LENGTH, MAX_BYTES as i32);
        let result = Self::read_rows(db, &sql, params, columns.len(), keys.len());
        db.set_limit(Limit::SQLITE_LIMIT_LENGTH, previous);
        Ok(Self {
            columns,
            rows: result?,
            schema: schema_sync::digest_in(db, schema)?,
        })
    }

    fn read_rows(
        db: &Connection,
        sql: &str,
        params: Vec<Value>,
        column_count: usize,
        key_count: usize,
    ) -> Result<BTreeMap<Vec<u8>, DataRow>> {
        let mut statement = db.prepare(sql).map_err(db_error)?;
        let mut cursor = statement
            .query(params_from_iter(params))
            .map_err(db_error)?;
        let mut rows = BTreeMap::new();
        let mut size = 0;
        while let Some(row) = cursor.next().map_err(db_error)? {
            if rows.len() == MAX_ROWS {
                return Err(format!(
                    "비교는 테이블 하나당 최대 {MAX_ROWS}행을 검사합니다."
                ));
            }
            let mut values = Vec::with_capacity(column_count);
            let mut key = Vec::new();
            for index in 0..column_count {
                let value = row.get_ref(index).map_err(db_error)?;
                if index < key_count && value == ValueRef::Null {
                    return Err(
                        "비교 키에 NULL이 있습니다. 모든 행에 값이 있는 고유 키를 선택하세요."
                            .into(),
                    );
                }
                size += std::mem::size_of::<Value>()
                    + match value {
                        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => bytes.len(),
                        _ => 0,
                    };
                if size > MAX_BYTES {
                    return Err("비교 대상의 값이 테이블당 16 MiB 한도를 초과했습니다.".into());
                }
                if index < key_count {
                    encode(value, &mut key);
                }
                values.push(match value {
                    ValueRef::Text(bytes) => Value::Text(std::str::from_utf8(bytes)
                        .map_err(|_| "유효하지 않은 UTF-8 텍스트를 발견했습니다. 원본 값을 수정하거나 해당 열을 제외하세요.")?.into()),
                    _ => value.into(),
                });
            }
            let in_scope = row.get(column_count).map_err(db_error)?;
            size += key.len();
            if size > MAX_BYTES {
                return Err("비교 대상의 키와 값이 테이블당 16 MiB 한도를 초과했습니다.".into());
            }
            if rows.insert(key, DataRow { values, in_scope }).is_some() {
                return Err(
                    "선택한 키가 중복됩니다. 행을 고유하게 식별하는 키를 선택하세요.".into(),
                );
            }
        }
        Ok(rows)
    }

    pub fn scoped_count(&self) -> usize {
        self.rows.values().filter(|row| row.in_scope).count()
    }

    pub fn differences<'a>(&'a self, target: &'a Self) -> impl Iterator<Item = RowPair<'a>> {
        self.pairs(target).filter(RowPair::in_scope)
    }

    fn pairs<'a>(&'a self, target: &'a Self) -> impl Iterator<Item = RowPair<'a>> {
        self.rows
            .iter()
            .map(|(key, source)| RowPair {
                key,
                source: Some(source),
                target: target.rows.get(key),
            })
            .chain(
                target
                    .rows
                    .iter()
                    .filter(|(key, _)| !self.rows.contains_key(*key))
                    .map(|(key, target)| RowPair {
                        key,
                        source: None,
                        target: Some(target),
                    }),
            )
    }

    pub fn mismatched_rows(&self, target: &Self) -> usize {
        self.pairs(target)
            .filter(|row| row.source != row.target)
            .count()
    }

    pub fn digest(&self) -> [u8; 32] {
        let mut hash = Sha256::new();
        hash.update(b"stackport-sqlite-data-v1");
        hash.update(self.schema);
        hash.update((self.columns.len() as u64).to_be_bytes());
        for name in &self.columns {
            encode(ValueRef::Text(name.as_bytes()), &mut hash);
        }
        for row in self.rows.values() {
            hash.update([u8::from(row.in_scope)]);
            for value in &row.values {
                encode(ValueRef::from(value), &mut hash);
            }
        }
        hash.finalize().into()
    }
}

fn encode(value: ValueRef<'_>, writer: &mut impl Write) {
    // Both the in-memory key and digest need unambiguous SQLite storage classes.
    let write =
        |writer: &mut dyn Write, data: &[u8]| writer.write_all(data).expect("infallible writer");
    match value {
        ValueRef::Null => write(writer, &[0]),
        ValueRef::Integer(number) => {
            write(writer, &[1]);
            write(writer, &number.to_be_bytes());
        }
        ValueRef::Real(number) => {
            write(writer, &[2]);
            let bits = if number == 0.0 { 0 } else { number.to_bits() };
            write(writer, &bits.to_be_bytes());
        }
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => {
            write(
                writer,
                &[if matches!(value, ValueRef::Text(_)) {
                    3
                } else {
                    4
                }],
            );
            write(writer, &(bytes.len() as u64).to_be_bytes());
            write(writer, bytes);
        }
    }
}

pub(super) fn table_names(db: &Connection) -> Result<Vec<String>> {
    let mut statement = db
        .prepare(
            "SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table'
         AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE ORDER BY name COLLATE NOCASE",
        )
        .map_err(db_error)?;
    let collected = statement
        .query_map([], |row| row.get(0))
        .map_err(db_error)?
        .collect::<rusqlite::Result<_>>()
        .map_err(db_error)?;
    Ok(collected)
}

pub(super) fn table_columns(db: &Connection, name: &str) -> Result<Vec<ColumnInfo>> {
    table_columns_in(db, "main", name)
}

fn table_columns_in(db: &Connection, schema: &str, name: &str) -> Result<Vec<ColumnInfo>> {
    let allowed: bool = db
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_list WHERE schema = ?1 AND type = 'table'
            AND name = ?2 AND substr(name, 1, 7) <> 'sqlite_' COLLATE NOCASE)",
            [schema, name],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !allowed {
        return Err("비교에 사용할 일반 테이블을 선택하세요.".into());
    }
    Ok(Store::object_columns_in(db, schema, name)?
        .into_iter()
        .filter(|column| column.hidden == 0)
        .collect())
}

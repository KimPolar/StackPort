pub(in crate::postgres) mod create;
pub(crate) mod profiles;

use super::{
    paste, Attribute, Client, Plan, PostgresCellChange, PostgresEditInput, Store, Zeroizing,
};
use crate::schema_sync::{ensure_identity, identity};
use crate::{
    db_error,
    edit::{RowBatchSource, RowPastePreview},
    open_schema_db, quote_identifier as quote,
    table_query::TableQueryDialect,
    ColumnInfo, Result, TableQueryClauses,
};
use rusqlite::{
    limits::Limit,
    params_from_iter,
    types::{Value, ValueRef},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

use super::super::VALUE_LIMIT;

#[derive(Deserialize)]
pub struct SqlitePostgresTransferInput {
    profile_id: String,
    object: String,
    scope: TableQueryClauses,
    mapping: Vec<Mapping>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Mapping {
    source: String,
    target: String,
}

pub(in crate::postgres) struct Source {
    mapping: Vec<Mapping>,
    columns: Vec<ColumnInfo>,
    primary_key_columns: usize,
    manual_ddl: Vec<String>,
    rows: Vec<Vec<SourceValue>>,
}

enum SourceValue {
    Value(Value),
    InvalidText,
}

#[derive(Serialize)]
struct TransferColumn {
    source: String,
    source_type: String,
    target: String,
    target_type: String,
}

#[derive(Serialize)]
struct Issue {
    row: Option<usize>,
    column: Option<String>,
    message: String,
}

#[derive(Serialize)]
pub struct SqlitePostgresTransferPreview {
    row_count: usize,
    mapping: Vec<TransferColumn>,
    issues: Vec<Issue>,
    issue_count: usize,
    approved: Option<RowPastePreview>,
}

pub(in crate::postgres) fn read_source(
    store: &Store,
    input: SqlitePostgresTransferInput,
) -> Result<Source> {
    read(store, input, false)
}

fn read(store: &Store, input: SqlitePostgresTransferInput, include_ddl: bool) -> Result<Source> {
    let source = RowBatchSource::File;
    let limits = source.limits();
    source.validate(1, input.mapping.len(), 0)?;
    let profile = store.active_data_profile(&input.profile_id)?;
    let source_file = identity(&profile.path)?;
    if source_file == identity(&store.path)? {
        return Err("작업 공간 파일은 사용자 데이터 원본으로 열 수 없습니다.".into());
    }
    let db = open_schema_db(Path::new(&profile.path))?;
    ensure_identity(&source_file, &profile.path)?;
    let object = Store::read_object(&db, &input.object)?;
    let allowed: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_list WHERE schema='main' AND name=?1 AND type IN ('table','view'))",
        [&object.name], |row| row.get(0),
    ).map_err(db_error)?;
    if !allowed {
        return Err("SQLite 일반 테이블 또는 뷰를 선택하세요.".into());
    }
    let columns = Store::object_columns(&db, &object.name)?;
    let available: HashMap<_, _> = columns
        .iter()
        .filter(|column| column.hidden != 1)
        .map(|column| (column.name.as_str(), column))
        .collect();
    let mut target_names = HashSet::new();
    let mut selected_columns = Vec::new();
    let mut projection = Vec::new();
    for field in &input.mapping {
        if crate::column_mask::ColumnMask::current()
            .any([field.source.as_str(), field.target.as_str()])
        {
            return Err(
                "마스킹된 열은 전송할 수 없습니다. 원본과 대상 열 매핑을 확인하세요.".into(),
            );
        }
        if !target_names.insert(&field.target) {
            return Err("같은 대상 열을 두 번 매핑할 수 없습니다.".into());
        }
        let column = available
            .get(field.source.as_str())
            .ok_or("매핑한 SQLite 열을 찾을 수 없습니다.")?;
        selected_columns.push((*column).clone());
        projection.push(format!("sp_source.{}", quote(&column.name)));
    }
    let mut keys: Vec<_> = columns
        .iter()
        .filter(|column| column.primary_key_position > 0)
        .collect();
    keys.sort_by_key(|column| column.primary_key_position);
    let manual_ddl = if include_ddl {
        let mut definitions: Vec<_> = object
            .ddl
            .as_deref()
            .into_iter()
            .map(|sql| preview_ddl(sql))
            .collect();
        let mut statement = db
            .prepare(
                "SELECT substr(sql, 1, 4097) FROM main.sqlite_schema
             WHERE tbl_name = ?1 AND type IN ('index','trigger') AND sql IS NOT NULL
             ORDER BY type, name LIMIT 17",
            )
            .map_err(db_error)?;
        let mut extras = statement.query([&object.name]).map_err(db_error)?;
        let mut count = 0;
        while let Some(row) = extras.next().map_err(db_error)? {
            if count == 16 {
                definitions.push("-- 나머지 정의는 SQLite 원본에서 확인하세요.".into());
                break;
            }
            definitions.push(preview_ddl(&row.get::<_, String>(0).map_err(db_error)?));
            count += 1;
        }
        definitions
    } else {
        Vec::new()
    };
    let mut params = Vec::new();
    let scope = input.scope.suffix(
        TableQueryDialect::Sqlite,
        "sp_source",
        available.keys().copied(),
        keys.iter().map(|column| column.name.as_str()),
        |_, value, _| {
            params.push(value.sqlite_value()?);
            Ok("?".into())
        },
    )?;
    db.set_limit(Limit::SQLITE_LIMIT_LENGTH, (limits.bytes + 4096) as i32);
    let sql = format!(
        "SELECT {} FROM main.{} AS sp_source{scope}\nLIMIT {}",
        projection.join(", "),
        quote(&object.name),
        limits.rows + 1
    );
    let mut statement = db.prepare(&sql).map_err(db_error)?;
    let mut data = statement
        .query(params_from_iter(params))
        .map_err(db_error)?;
    let mut rows = Vec::new();
    let mut bytes = 0;
    while let Some(row) = data.next().map_err(db_error)? {
        source.validate(rows.len() + 1, input.mapping.len(), bytes)?;
        let mut values = Vec::with_capacity(input.mapping.len());
        for index in 0..input.mapping.len() {
            let value = row.get_ref(index).map_err(db_error)?;
            bytes += match value {
                ValueRef::Blob(data) | ValueRef::Text(data) => data.len(),
                _ => 8,
            };
            source.validate(rows.len() + 1, input.mapping.len(), bytes)?;
            values.push(match value {
                ValueRef::Text(data) => match std::str::from_utf8(data) {
                    Ok(text) => SourceValue::Value(Value::Text(text.into())),
                    Err(_) => SourceValue::InvalidText,
                },
                _ => SourceValue::Value(value.into()),
            });
        }
        rows.push(values);
    }
    ensure_identity(&source_file, &profile.path)?;
    Ok(Source {
        mapping: input.mapping,
        columns: selected_columns,
        primary_key_columns: keys.len(),
        manual_ddl,
        rows,
    })
}

fn preview_ddl(sql: &str) -> String {
    let mut chars = sql.chars();
    let mut preview: String = chars.by_ref().take(4096).collect();
    if chars.next().is_some() {
        preview.push_str("\n-- 전체 정의는 SQLite 원본에서 확인하세요.");
    }
    preview
}

pub(super) fn sequence_default(column: &Attribute) -> bool {
    column.default_sql.as_deref().is_some_and(|default| {
        default.starts_with("nextval(") || default.starts_with("pg_catalog.nextval(")
    })
}

pub(super) fn insertable(column: &Attribute) -> bool {
    column.insertable()
        && column.identity.is_empty()
        && !sequence_default(column)
        && matches!(
            column.type_oid,
            16 | 17 | 20 | 21 | 23 | 25 | 114 | 700 | 701 | 1043 | 1082 | 1700 | 2950
        )
}

pub(in crate::postgres) async fn preview(
    client: &mut Client,
    plan: &mut Plan,
    source: Source,
) -> Result<SqlitePostgresTransferPreview> {
    let fields: Vec<_> = source
        .mapping
        .iter()
        .map(|field| {
            plan.columns
                .iter()
                .find(|column| column.name == field.target)
                .ok_or_else(|| "매핑한 PostgreSQL 열을 찾을 수 없습니다.".into())
        })
        .collect::<Result<_>>()?;
    let mut response = source.report(&fields);
    for column in &fields {
        if !insertable(column) {
            response.issue(None, Some(&column.name), "값 보존을 지원하는 대상 열을 선택하세요. ID나 시퀀스 열은 서버 기본값을 사용합니다.");
        }
    }
    for column in &plan.columns {
        if column.required_for_insert() && !fields.iter().any(|field| field.name == column.name) {
            response.issue(None, Some(&column.name), "필수 대상 열을 매핑하세요.");
        }
    }
    if source.rows.is_empty() {
        response.issue(None, None, "조건에 일치하는 SQLite 행이 없습니다.");
    }
    if response.issue_count > 0 {
        return Ok(response);
    }

    let changes = convert_rows(source.rows, &fields, &mut response);
    if response.issue_count > 0 {
        return Ok(response);
    }
    let targets = source
        .mapping
        .into_iter()
        .map(|field| field.target)
        .collect();
    match paste::preview(client, plan, targets, changes).await {
        Ok(preview) => response.approved = Some(preview),
        Err(reason) => response.issue(None, None, &reason),
    }
    Ok(response)
}

impl Source {
    fn report(&self, fields: &[&Attribute]) -> SqlitePostgresTransferPreview {
        SqlitePostgresTransferPreview {
            row_count: self.rows.len(),
            mapping: self
                .mapping
                .iter()
                .zip(&self.columns)
                .zip(fields)
                .map(|((item, source), column)| TransferColumn {
                    source: item.source.clone(),
                    source_type: source.declared_type.clone(),
                    target: item.target.clone(),
                    target_type: column.data_type.clone(),
                })
                .collect(),
            issues: Vec::new(),
            issue_count: 0,
            approved: None,
        }
    }
}

fn convert_rows(
    rows: Vec<Vec<SourceValue>>,
    fields: &[&Attribute],
    response: &mut SqlitePostgresTransferPreview,
) -> Vec<Vec<PostgresCellChange>> {
    let mut changes = Vec::with_capacity(rows.len());
    for (row, values) in rows.into_iter().enumerate() {
        let mut converted = Vec::with_capacity(fields.len());
        for (value, column) in values.into_iter().zip(fields) {
            match convert(value, column) {
                Ok(input) => converted.push(PostgresCellChange {
                    column: column.name.clone(),
                    input,
                }),
                Err(message) => response.issue(Some(row + 1), Some(&column.name), message),
            }
        }
        changes.push(converted);
    }
    changes
}

impl SqlitePostgresTransferPreview {
    fn issue(&mut self, row: Option<usize>, column: Option<&str>, message: &str) {
        self.issue_count += 1;
        if self.issues.len() < 100 {
            self.issues.push(Issue {
                row,
                column: column.map(str::to_owned),
                message: message.into(),
            });
        }
    }
}

fn convert(
    value: SourceValue,
    column: &Attribute,
) -> std::result::Result<PostgresEditInput, &'static str> {
    use Value::*;
    let SourceValue::Value(value) = value else {
        return Err("SQLite TEXT가 유효한 UTF-8이 아닙니다.");
    };
    let literal = match (value, column.type_oid) {
        (Null, _) if column.nullable => return Ok(PostgresEditInput::Null),
        (Null, _) => return Err("대상 열은 NULL을 허용하지 않습니다."),
        (Integer(value), 21) if i16::try_from(value).is_ok() => value.to_string(),
        (Integer(value), 23) if i32::try_from(value).is_ok() => value.to_string(),
        (Integer(value), 20 | 1700) => value.to_string(),
        (Integer(value), 700) if ((value as f32) as i128) == i128::from(value) => value.to_string(),
        (Integer(value), 701) if ((value as f64) as i128) == i128::from(value) => value.to_string(),
        (Integer(0), 16) => "false".into(),
        (Integer(1), 16) => "true".into(),
        (Integer(_), 21 | 23) => return Err("정수가 대상 열의 범위를 초과합니다."),
        (Real(value), 701) if value.is_finite() => value.to_string(),
        (Real(value), 700)
            if value.is_finite() && ((value as f32) as f64).to_bits() == value.to_bits() =>
        {
            value.to_string()
        }
        (Real(_), 700 | 701) => {
            return Err("실수를 대상 부동소수점 타입에 정확히 저장할 수 없습니다.")
        }
        (Blob(value), 17) if value.len() <= (VALUE_LIMIT - 2) / 2 => {
            crate::json_import::hex_text(&value)
        }
        (Blob(_), 17) => return Err("바이너리 값이 전송 열의 크기 한도를 초과합니다."),
        (Text(value), 25 | 114 | 1043) => value,
        (Text(value), 1700) if decimal(&value).is_some() => value,
        (Text(value), 1082) => {
            let date = chrono::NaiveDate::parse_from_str(&value, "%Y-%m-%d")
                .map_err(|_| "날짜는 YYYY-MM-DD 형식으로 입력하세요.")?;
            if value.len() != 10
                || date.format("%Y-%m-%d").to_string() != value
                || value.starts_with("0000")
            {
                return Err("날짜는 유효한 YYYY-MM-DD 형식이어야 합니다.");
            }
            value
        }
        (Text(value), 2950) => uuid::Uuid::parse_str(&value)
            .map_err(|_| "유효한 UUID가 아닙니다.")?
            .to_string(),
        _ => return Err("SQLite 저장 타입을 선택한 PostgreSQL 열로 손실 없이 옮길 수 없습니다."),
    };
    let chars = literal.chars().take(VALUE_LIMIT + 1).count();
    if literal.contains('\0') || chars > VALUE_LIMIT {
        return Err("값은 NUL 문자 없이 4096자 이하여야 합니다.");
    }
    if column.type_oid == 1043 && column.typmod >= 4 && chars > (column.typmod - 4) as usize {
        return Err("문자열이 대상 varchar 길이를 초과합니다.");
    }
    Ok(PostgresEditInput::Text {
        value: Zeroizing::new(literal),
    })
}

fn decimal(text: &str) -> Option<(bool, &str, &str)> {
    let minus = text.starts_with('-');
    let number = text.strip_prefix(['-', '+']).unwrap_or(text);
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    if whole.is_empty() && fraction.is_empty()
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|byte| byte.is_ascii_digit())
    {
        return None;
    }
    let whole = whole.trim_start_matches('0');
    let fraction = fraction.trim_end_matches('0');
    Some((
        minus && (!whole.is_empty() || !fraction.is_empty()),
        whole,
        fraction,
    ))
}

pub(super) fn preserved(oid: i64, input: &PostgresEditInput, shown: Option<&str>) -> bool {
    match (input, shown) {
        (PostgresEditInput::Null, None) => true,
        (PostgresEditInput::Text { value }, Some(shown)) => match oid {
            1700 => decimal(value).is_some_and(|expected| decimal(shown) == Some(expected)),
            700 => value.parse::<f32>().ok().is_some_and(|expected| {
                shown
                    .parse::<f32>()
                    .ok()
                    .is_some_and(|actual| actual.to_bits() == expected.to_bits())
            }),
            701 => value.parse::<f64>().ok().is_some_and(|expected| {
                shown
                    .parse::<f64>()
                    .ok()
                    .is_some_and(|actual| actual.to_bits() == expected.to_bits())
            }),
            _ => value.as_str() == shown,
        },
        _ => false,
    }
}

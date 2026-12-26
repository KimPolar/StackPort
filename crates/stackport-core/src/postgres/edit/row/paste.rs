use super::{display_cell, read_transaction, Action, Plan};
use crate::postgres::edit::{
    cast_input, cell, field, pg_error, preview_value_projection, query, ApprovedValue,
    PostgresCellChange, PostgresEditInput, ServerValue,
};
use crate::{
    edit::{RowBatchSource, RowPastePreview},
    postgres::{edit::Attribute, parameters::Value},
    quote_identifier as quote, Cell, Result,
};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use tokio_postgres::{Client, Transaction};
use uuid::Uuid;

pub(super) struct PasteRows {
    columns: Vec<String>,
    rows: Vec<Vec<ApprovedValue>>,
    verify_values: bool,
}

impl PasteRows {
    pub(super) fn count(&self) -> usize {
        self.rows.len()
    }
}

pub(in crate::postgres) async fn preview(
    client: &mut Client,
    plan: &mut Plan,
    columns: Vec<String>,
    rows: Vec<Vec<PostgresCellChange>>,
) -> Result<RowPastePreview> {
    let source = plan
        .batch_source()
        .ok_or("여러 행 추가 작업을 다시 여세요.")?;
    let row_count = rows.len();
    source.validate(row_count, columns.len(), 0)?;
    let tx = read_transaction(client).await?;
    plan.recheck(&tx).await?;
    let mapped: HashSet<_> = columns.iter().map(String::as_str).collect();
    if mapped.len() != columns.len() {
        return Err("같은 대상 열을 두 번 선택했습니다.".into());
    }
    if let Some(column) = plan
        .columns
        .iter()
        .find(|column| column.required_for_insert() && !mapped.contains(column.name.as_str()))
    {
        return Err(format!("{} 필수 열을 매핑하세요.", column.name));
    }
    let fields = columns
        .iter()
        .map(|name| {
            plan.columns
                .iter()
                .find(|column| column.name == *name && column.insertable())
                .ok_or_else(|| format!("{name} 열에 직접 입력할 수 없습니다."))
        })
        .collect::<Result<Vec<_>>>()?;

    let (batch, rows) = normalize(&tx, source, &fields, &rows, plan.sqlite_transfer).await?;
    tx.commit().await.map_err(pg_error)?;
    let approval = Uuid::new_v4();
    plan.approval = Some(approval);
    plan.action = Action::Paste(source, Some(batch));
    Ok(RowPastePreview {
        approval: approval.to_string(),
        columns,
        rows,
        row_count,
    })
}

pub(super) async fn normalize(
    tx: &Transaction<'_>,
    source: RowBatchSource,
    fields: &[&Attribute],
    rows: &[Vec<PostgresCellChange>],
    verify_values: bool,
) -> Result<(PasteRows, Vec<Vec<Option<Cell>>>)> {
    let row_count = rows.len();
    let columns: Vec<_> = fields.iter().map(|field| field.name.clone()).collect();
    source.validate(
        row_count.max(1),
        columns.len(),
        rows.iter()
            .flatten()
            .filter_map(|change| match &change.input {
                PostgresEditInput::Text { value } => Some(value.len()),
                _ => None,
            })
            .sum(),
    )?;
    let limits = source.limits();
    let operation = source.name();
    let mapped: HashSet<_> = columns.iter().map(String::as_str).collect();
    if verify_values {
        tx.batch_execute("SET LOCAL bytea_output = 'hex'; SET LOCAL extra_float_digits = 3; SET LOCAL DateStyle = 'ISO, YMD'")
            .await.map_err(pg_error)?;
    }
    let aliases = (0..fields.len())
        .map(|index| format!("f{index}"))
        .collect::<Vec<_>>();
    // Keep the exact binary values behind the displayed text. Reinterpreting a literal such as now during INSERT would change the approved value.
    let projected = aliases
        .iter()
        .flat_map(|name| preview_value_projection(name))
        .collect::<Vec<_>>()
        .join(", ");
    let aliases = aliases.join(", ");
    let mut approved = Vec::with_capacity(row_count);
    let mut previews = Vec::with_capacity(limits.preview_rows.min(row_count));
    let mut normalized_bytes = 0;
    let mut source_rows = rows.iter().enumerate();
    // Bound the server's typed preview results before buffering them in memory.
    // Every chunk uses the same snapshot and transaction time.
    while approved.len() < row_count {
        let first = approved.len() + 1;
        let mut bindings = Vec::new();
        let chunk = source_rows
            .by_ref()
            .take(32)
            .map(|(index, row)| prepare_row(index, row, fields, &mapped, operation, &mut bindings))
            .collect::<Result<Vec<_>>>()?;
        let tuples = chunk
            .iter()
            .map(|(tuple, _)| tuple.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!("SELECT {projected} FROM (VALUES {tuples}) AS entries(ordinal, {aliases}) ORDER BY ordinal");
        let last = first + chunk.len() - 1;
        let converted = query(tx, &sql, &bindings)
            .await
            .map_err(|error| format!("{operation} {first}~{last}행 · {error}"))?;
        if converted.len() != chunk.len() {
            return Err("서버에서 추가할 값을 모두 확인하지 못했습니다.".into());
        }
        for (row, (_, omitted)) in converted.iter().zip(chunk) {
            let mut values = Vec::with_capacity(columns.len());
            let mut preview = Vec::with_capacity(columns.len());
            let index = approved.len() + 1;
            for (position, default) in omitted.into_iter().enumerate() {
                if default {
                    values.push(ApprovedValue::Default);
                    preview.push(None);
                    continue;
                }
                let shown = cell(field(row, 2 * position)?)
                    .map_err(|error| {
                        format!("{operation} {index}행 · {} · {error}", columns[position])
                    })?
                    .value;
                if verify_values
                    && !super::sqlite_transfer::preserved(
                        fields[position].type_oid,
                        &rows[index - 1][position].input,
                        shown.as_deref(),
                    )
                {
                    return Err(format!(
                        "전송 {index}행 · {} · PostgreSQL 변환에서 원본 값을 보존하지 못했습니다.",
                        columns[position]
                    ));
                }
                normalized_bytes += shown.as_ref().map_or(0, String::len);
                if normalized_bytes > limits.bytes {
                    return Err(format!(
                        "서버에서 변환된 값이 {} KiB를 초과했습니다.",
                        limits.bytes / 1024
                    ));
                }
                let binary: Option<ServerValue> = field(row, 2 * position + 1)?;
                if shown.is_some() != binary.is_some() {
                    return Err("서버에서 표시한 값을 저장용 형식으로 확인하지 못했습니다.".into());
                }
                values.push(binary.map_or(ApprovedValue::Null, ApprovedValue::Value));
                preview.push(Some(display_cell(shown, false)));
            }
            if index <= limits.preview_rows {
                previews.push(preview);
            }
            approved.push(values);
        }
    }
    Ok((
        PasteRows {
            columns,
            rows: approved,
            verify_values,
        },
        previews,
    ))
}

fn prepare_row(
    index: usize,
    row: &[PostgresCellChange],
    fields: &[&Attribute],
    mapped: &HashSet<&str>,
    operation: &str,
    bindings: &mut Vec<Value>,
) -> Result<(String, Vec<bool>)> {
    let row_error = |error: String| format!("{operation} {}행 · {error}", index + 1);
    let mut inputs = HashMap::with_capacity(row.len());
    for change in row {
        if !mapped.contains(change.column.as_str())
            || inputs
                .insert(change.column.as_str(), &change.input)
                .is_some()
        {
            return Err(row_error("매핑되지 않았거나 중복된 열이 있습니다.".into()));
        }
    }
    let mut expressions = vec![index.to_string()];
    let mut omitted = Vec::with_capacity(fields.len());
    for field in fields {
        let input = inputs
            .remove(field.name.as_str())
            .filter(|input| !matches!(input, PostgresEditInput::Default));
        omitted.push(input.is_none());
        let expression = match input {
            Some(input) => cast_input(field, input, bindings).map_err(row_error)?,
            None if field.required_for_insert() => {
                return Err(row_error(format!("{} 열의 값을 입력하세요.", field.name)))
            }
            None => None,
        };
        expressions.push(expression.unwrap_or_else(|| format!("NULL::{}", field.data_type)));
    }
    Ok((format!("({})", expressions.join(", ")), omitted))
}

pub(super) async fn apply(
    tx: &Transaction<'_>,
    table: &str,
    batch: &PasteRows,
    trace: &crate::edit_history::EditTrace,
) -> Result<()> {
    if batch.rows.is_empty() {
        return Ok(());
    }
    let mut bindings = Vec::new();
    let tuples = batch
        .rows
        .iter()
        .map(|row| {
            let expressions = row
                .iter()
                .map(|cell| match cell {
                    ApprovedValue::Default => "DEFAULT".into(),
                    ApprovedValue::Null => "NULL".into(),
                    ApprovedValue::Value(value) => {
                        bindings.push(value);
                        format!("${}", bindings.len())
                    }
                })
                .collect::<Vec<_>>();
            format!("({})", expressions.join(", "))
        })
        .collect::<Vec<_>>();
    let columns = batch
        .columns
        .iter()
        .map(|name| quote(name))
        .collect::<Vec<_>>()
        .join(", ");
    let returned = if batch.verify_values {
        &columns
    } else {
        "true"
    };
    let sql = format!(
        "INSERT INTO {table} ({columns}) VALUES {} RETURNING {returned}",
        tuples.join(", ")
    );
    trace.statement(&sql, 1, batch.count());
    let rows = query(tx, &sql, &bindings).await?;
    if rows.len() != batch.count() {
        return Err("예정된 행 수와 저장 결과가 다릅니다.".into());
    }
    if batch.verify_values {
        let mut expected: Vec<_> = batch
            .rows
            .iter()
            .map(|row| {
                wire_hash(row.iter().map(|cell| match cell {
                    ApprovedValue::Value(value) => Some(value),
                    ApprovedValue::Null => None,
                    ApprovedValue::Default => unreachable!("mapped transfer cells"),
                }))
            })
            .collect();
        let mut actual = Vec::with_capacity(rows.len());
        for row in &rows {
            let values: Vec<Option<ServerValue>> = (0..batch.columns.len())
                .map(|column| field(row, column))
                .collect::<Result<_>>()?;
            actual.push(wire_hash(values.iter().map(Option::as_ref)));
        }
        expected.sort_unstable();
        actual.sort_unstable();
        if expected != actual {
            return Err("저장된 열의 타입이나 값이 전송 미리보기와 다릅니다.".into());
        }
    }
    Ok(())
}

fn wire_hash<'a>(values: impl Iterator<Item = Option<&'a ServerValue>>) -> [u8; 32] {
    let mut hash = Sha256::new();
    for value in values {
        match value {
            None => hash.update([0]),
            Some(value) => {
                hash.update([1]);
                hash.update(value.oid.to_be_bytes());
                hash.update((value.bytes.len() as u64).to_be_bytes());
                hash.update(&*value.bytes);
            }
        }
    }
    hash.finalize().into()
}

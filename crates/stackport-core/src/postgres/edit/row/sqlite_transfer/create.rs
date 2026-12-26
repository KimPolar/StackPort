use super::{
    convert_rows, read, Attribute, Client, Mapping, Plan, Source, SourceValue,
    SqlitePostgresTransferInput, SqlitePostgresTransferPreview, Store,
};
use crate::{
    edit::{RowBatchSource, RowPastePreview},
    postgres::edit::{
        field, pg_error,
        row::{paste, read_transaction, Action},
    },
    quote_identifier as quote, Result, TableQueryClauses,
};
use rusqlite::types::Value;
use serde::{Deserialize, Serialize};
use std::time::Instant;
use tokio_postgres::Transaction;
use uuid::Uuid;

#[derive(Deserialize)]
pub struct SqlitePostgresCreateInput {
    schema: i64,
    table: String,
    profile_id: String,
    object: String,
    scope: TableQueryClauses,
    columns: Vec<ColumnInput>,
    copy_primary_key: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ColumnInput {
    pub(super) source: String,
    pub(super) target: String,
    data_type: Option<ColumnType>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum ColumnType {
    Bigint,
    Integer,
    Smallint,
    Numeric,
    DoublePrecision,
    Real,
    Text,
    Bytea,
    Boolean,
    Date,
    Json,
    Uuid,
}

impl ColumnType {
    fn postgres(self) -> (i64, &'static str, &'static str) {
        match self {
            Self::Bigint => (20, "int8", "bigint"),
            Self::Integer => (23, "int4", "integer"),
            Self::Smallint => (21, "int2", "smallint"),
            Self::Numeric => (1700, "numeric", "numeric"),
            Self::DoublePrecision => (701, "float8", "double precision"),
            Self::Real => (700, "float4", "real"),
            Self::Text => (25, "text", "text"),
            Self::Bytea => (17, "bytea", "bytea"),
            Self::Boolean => (16, "bool", "boolean"),
            Self::Date => (1082, "date", "date"),
            Self::Json => (114, "json", "json"),
            Self::Uuid => (2950, "uuid", "uuid"),
        }
    }
}

pub(in crate::postgres) struct Draft {
    schema: i64,
    table: String,
    choices: Vec<Option<ColumnType>>,
    copy_primary_key: bool,
    source: Source,
}

pub(in crate::postgres) fn read_draft(
    store: &Store,
    input: SqlitePostgresCreateInput,
) -> Result<Draft> {
    let source = read(
        store,
        SqlitePostgresTransferInput {
            profile_id: input.profile_id,
            object: input.object,
            scope: input.scope,
            mapping: input
                .columns
                .iter()
                .map(|field| Mapping {
                    source: field.source.clone(),
                    target: field.target.clone(),
                })
                .collect(),
        },
        true,
    )?;
    Ok(Draft {
        schema: input.schema,
        table: input.table,
        choices: input
            .columns
            .into_iter()
            .map(|field| field.data_type)
            .collect(),
        copy_primary_key: input.copy_primary_key,
        source,
    })
}

#[derive(Serialize)]
pub struct SqlitePostgresCreatePreview {
    #[serde(flatten)]
    preview: SqlitePostgresTransferPreview,
    token: Option<String>,
    table: String,
    ddl: Option<String>,
    source_ddl: Vec<String>,
}

pub(in crate::postgres) struct Target {
    schema: i64,
    schema_name: String,
    table_name: String,
    ddl: String,
    key: Vec<String>,
}

impl Target {
    fn qualified(&self) -> String {
        format!("{}.{}", quote(&self.schema_name), quote(&self.table_name))
    }
}

pub(in crate::postgres) async fn preview(
    client: &mut Client,
    draft: Draft,
) -> Result<(SqlitePostgresCreatePreview, Option<Plan>)> {
    let Draft {
        schema,
        table,
        choices,
        copy_primary_key,
        source,
    } = draft;
    let tx = read_transaction(client).await?;
    let (schema_name, max_identifier_length) = namespace(&tx, schema).await?;
    validate_identifier(&table, max_identifier_length)?;
    ensure_vacant(&tx, schema, &table).await?;
    for field in &source.mapping {
        validate_identifier(&field.target, max_identifier_length)?;
        if matches!(
            field.target.as_str(),
            "ctid" | "xmin" | "xmax" | "cmin" | "cmax" | "tableoid"
        ) {
            return Err(format!(
                "{}은 PostgreSQL 시스템 열 이름입니다. 다른 이름을 선택하세요.",
                field.target
            ));
        }
    }
    let mut key: Vec<_> = source
        .columns
        .iter()
        .zip(&source.mapping)
        .filter(|(column, _)| copy_primary_key && column.primary_key_position > 0)
        .map(|(column, field)| (column.primary_key_position, field.target.clone()))
        .collect();
    key.sort_by_key(|(position, _)| *position);
    if copy_primary_key
        && (key.is_empty()
            || key.len() != source.primary_key_columns
            || key.windows(2).any(|pair| pair[0].0 == pair[1].0))
    {
        return Err("기본 키를 복사하려면 원본 기본 키 열을 하나씩 모두 포함하세요.".into());
    }
    let key: Vec<_> = key.into_iter().map(|(_, name)| name).collect();

    let mut unresolved = Vec::new();
    let mut labels = Vec::new();
    let attributes: Vec<_> = choices
        .into_iter()
        .zip(&source.mapping)
        .zip(&source.columns)
        .enumerate()
        .map(|(index, ((choice, field), column))| {
            let selected = choice.or_else(|| infer(&source, index));
            if selected.is_none() {
                unresolved.push(index);
            }
            let (oid, typ, label) = selected.unwrap_or(ColumnType::Text).postgres();
            labels.push(if selected.is_some() {
                label
            } else {
                "타입 지정 필요"
            });
            Attribute {
                name: field.target.clone(),
                number: (index + 1) as i16,
                data_type: format!("pg_catalog.{typ}"),
                type_oid: oid,
                typmod: -1,
                nullable: !column.not_null && !key.contains(&field.target),
                default_sql: None,
                default_oid: None,
                identity: String::new(),
            }
        })
        .collect();
    let attributes_ref: Vec<_> = attributes.iter().collect();
    let mut data = source.report(&attributes_ref);
    for (column, label) in data.mapping.iter_mut().zip(labels) {
        column.target_type = label.into();
    }
    for index in unresolved {
        data.issue(
            None,
            Some(&source.mapping[index].target),
            "SQLite 저장 타입이 섞여 있습니다. 열의 타입을 선택하거나 행 범위를 조정하세요.",
        );
    }
    for column in &attributes {
        if column.type_oid == 114 && key.contains(&column.name) {
            data.issue(
                None,
                Some(&column.name),
                "PostgreSQL json 타입은 기본 키에 사용할 수 없습니다.",
            );
        }
    }
    let mut target = Target {
        schema,
        schema_name,
        table_name: table.clone(),
        ddl: String::new(),
        key,
    };
    let mut response = SqlitePostgresCreatePreview {
        preview: data,
        token: None,
        table,
        ddl: None,
        source_ddl: source.manual_ddl,
    };
    if response.preview.issue_count > 0 {
        return Ok((response, None));
    }
    target.ddl = create_statement(&target, &attributes);
    response.ddl = Some(target.ddl.clone());
    let changes = convert_rows(source.rows, &attributes_ref, &mut response.preview);
    if response.preview.issue_count > 0 {
        return Ok((response, None));
    }
    let (batch, rows) =
        match paste::normalize(&tx, RowBatchSource::File, &attributes_ref, &changes, true).await {
            Ok(result) => result,
            Err(error) => {
                response.preview.issue(None, None, &error);
                return Ok((response, None));
            }
        };
    tx.commit().await.map_err(pg_error)?;
    let token = Uuid::new_v4();
    let approval = Uuid::new_v4();
    response.token = Some(token.to_string());
    response.preview.approved = Some(RowPastePreview {
        approval: approval.to_string(),
        columns: attributes
            .iter()
            .map(|column| column.name.clone())
            .collect(),
        row_count: batch.count(),
        rows,
    });
    let plan = Plan {
        token,
        created: Instant::now(),
        object: target.schema,
        table: target.qualified(),
        key: Vec::new(),
        columns: attributes,
        action: Action::CreateSqlite(target, batch),
        approval: Some(approval),
        sqlite_transfer: true,
    };
    Ok((response, Some(plan)))
}

fn infer(source: &Source, index: usize) -> Option<ColumnType> {
    let mut classes = 0;
    for row in &source.rows {
        classes |= match &row[index] {
            SourceValue::Value(Value::Null) => 0,
            SourceValue::Value(Value::Integer(_)) => 1,
            SourceValue::Value(Value::Real(_)) => 2,
            SourceValue::Value(Value::Text(_)) | SourceValue::InvalidText => 4,
            SourceValue::Value(Value::Blob(_)) => 8,
        };
    }
    match classes {
        0 => {
            let declared = source.columns[index].declared_type.to_ascii_uppercase();
            Some(if declared.contains("INT") {
                ColumnType::Bigint
            } else if ["REAL", "FLOA", "DOUB"]
                .iter()
                .any(|token| declared.contains(token))
            {
                ColumnType::DoublePrecision
            } else if declared.contains("BLOB") {
                ColumnType::Bytea
            } else if declared.contains("NUMERIC") || declared.contains("DECIMAL") {
                ColumnType::Numeric
            } else {
                ColumnType::Text
            })
        }
        1 => Some(ColumnType::Bigint),
        2 | 3 => Some(ColumnType::DoublePrecision),
        4 => Some(ColumnType::Text),
        8 => Some(ColumnType::Bytea),
        _ => None,
    }
}

fn validate_identifier(name: &str, limit: usize) -> Result<()> {
    if name.trim().is_empty() || name.contains('\0') || name.len() > limit {
        return Err(format!(
            "테이블과 열 이름은 빈 이름이나 NUL 없이 UTF-8 {limit}바이트 이내로 입력하세요."
        ));
    }
    Ok(())
}

fn create_statement(target: &Target, columns: &[Attribute]) -> String {
    let mut clauses: Vec<_> = columns
        .iter()
        .map(|column| {
            format!(
                "    {} {}{}",
                quote(&column.name),
                column.data_type,
                if column.nullable { "" } else { " NOT NULL" },
            )
        })
        .collect();
    if !target.key.is_empty() {
        clauses.push(format!(
            "    PRIMARY KEY ({})",
            target
                .key
                .iter()
                .map(|key| quote(key))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    format!(
        "CREATE TABLE {} (\n{}\n) USING heap;",
        target.qualified(),
        clauses.join(",\n")
    )
}

async fn namespace(tx: &Transaction<'_>, schema: i64) -> Result<(String, usize)> {
    let row = tx.query_opt(
        "SELECT nspname::text, pg_catalog.current_setting('max_identifier_length')::int,
                pg_catalog.has_schema_privilege(oid,'USAGE') AND pg_catalog.has_schema_privilege(oid,'CREATE')
                AND NOT pg_catalog.pg_is_in_recovery()
         FROM pg_catalog.pg_namespace
         WHERE oid::bigint = $1 AND nspname !~ '^pg_' AND nspname <> 'information_schema'",
        &[&schema],
    ).await.map_err(pg_error)?.ok_or("PostgreSQL 대상 스키마가 변경되었습니다.")?;
    if !field::<bool>(&row, 2)? {
        return Err(
            "대상 스키마에 USAGE와 CREATE 권한이 있는 쓰기 가능한 연결을 사용하세요.".into(),
        );
    }
    Ok((field(&row, 0)?, field::<i32>(&row, 1)? as usize))
}

async fn ensure_vacant(tx: &Transaction<'_>, schema: i64, table: &str) -> Result<()> {
    let row = tx.query_one(
        "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_class WHERE relnamespace::bigint = $1 AND relname::text COLLATE pg_catalog.\"C\" = $2)
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace::bigint = $1 AND typname::text COLLATE pg_catalog.\"C\" = $2)",
        &[&schema, &table],
    ).await.map_err(pg_error)?;
    if field::<bool>(&row, 0)? {
        return Err("대상 스키마에 같은 이름의 객체가 있습니다. 새 이름을 선택하세요.".into());
    }
    Ok(())
}

pub(in crate::postgres::edit::row) async fn write(
    tx: &Transaction<'_>,
    target: &Target,
    columns: &[Attribute],
    batch: &paste::PasteRows,
    trace: &crate::edit_history::EditTrace,
) -> Result<()> {
    let (schema_name, _) = namespace(tx, target.schema).await?;
    if schema_name != target.schema_name {
        return Err("PostgreSQL 대상 스키마 이름이 바뀌었습니다. 다시 검토하세요.".into());
    }
    ensure_vacant(tx, target.schema, &target.table_name).await?;
    // create_statement emits only identifiers, mapped types, NOT NULL and the key.
    trace.statement(&target.ddl, 1, 0);
    tx.batch_execute(&target.ddl).await.map_err(pg_error)?;
    verify_structure(tx, target, columns).await?;
    let table = target.qualified();
    paste::apply(tx, &table, batch, trace).await?;
    let counted = tx
        .query_one(&format!("SELECT count(*) FROM {table}"), &[])
        .await
        .map_err(pg_error)?;
    if field::<i64>(&counted, 0)? != batch.count() as i64 {
        return Err("생성한 테이블의 행 수가 전송 미리보기와 다릅니다.".into());
    }
    Ok(())
}

async fn verify_structure(
    tx: &Transaction<'_>,
    target: &Target,
    columns: &[Attribute],
) -> Result<()> {
    let mismatch = "생성된 PostgreSQL 테이블이 검토한 구조와 다릅니다.";
    let relation = tx.query_opt(
        "SELECT c.oid::bigint FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relnamespace::bigint = $1 AND n.nspname::text COLLATE pg_catalog.\"C\" = $2
           AND c.relname::text COLLATE pg_catalog.\"C\" = $3 AND c.relkind = 'r' AND c.relpersistence = 'p'
           AND NOT c.relispartition AND NOT c.relrowsecurity AND NOT c.relhasrules
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND NOT t.tgisinternal)",
        &[&target.schema, &target.schema_name, &target.table_name],
    ).await.map_err(pg_error)?.ok_or(mismatch)?;
    let id: i64 = field(&relation, 0)?;
    let stored = tx.query(
        "SELECT attname::text, atttypid::bigint, atttypmod, NOT attnotnull, NOT atthasdef AND attgenerated = '' AND attidentity = ''
         FROM pg_catalog.pg_attribute WHERE attrelid::bigint = $1 AND attnum > 0 AND NOT attisdropped ORDER BY attnum",
        &[&id],
    ).await.map_err(pg_error)?;
    if stored.len() != columns.len() {
        return Err(mismatch.into());
    }
    for (actual, expected) in stored.iter().zip(columns) {
        if field::<String>(actual, 0)? != expected.name
            || field::<i64>(actual, 1)? != expected.type_oid
            || field::<i32>(actual, 2)? != expected.typmod
            || field::<bool>(actual, 3)? != expected.nullable
            || !field::<bool>(actual, 4)?
        {
            return Err(mismatch.into());
        }
    }
    let key = tx.query_one(
        "SELECT ARRAY(SELECT a.attname::text FROM pg_catalog.pg_index i
            CROSS JOIN pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS k(attnum, position)
            JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
            WHERE i.indrelid::bigint = $1 AND i.indisprimary AND i.indisvalid
              AND k.position <= i.indnkeyatts ORDER BY k.position)",
        &[&id],
    ).await.map_err(pg_error)?;
    if field::<Vec<String>>(&key, 0)? != target.key {
        return Err(mismatch.into());
    }
    Ok(())
}

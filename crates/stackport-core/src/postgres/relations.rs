//! Browse both sides of a declared FK without requiring a writable session.
use super::{
    edit::supported_type,
    foreign_keys::{locked_target, targets, Target},
    parameters::Value,
    session::{field, pg_error, preview_rows},
    value::{grid_text, ValueKind},
};
use crate::{
    quote_identifier as quote,
    relations::{preview_column, RelatedPage, Relation, RelationInput, MAX_COLUMNS, PAGE_SIZE},
    Cell, Result,
};
use tokio_postgres::{types::Type, Client, Transaction};
use zeroize::Zeroizing;

fn relation(target: &Target, reverse: bool) -> Relation {
    let fk = &target.reference;
    Relation {
        id: fk.id.clone(),
        direction: if reverse { "child" } else { "parent" }.into(),
        object: Some(i64::from(target.object)),
        schema: fk.schema.clone(),
        table: fk.table.clone(),
        columns: fk.columns.clone(),
        target_columns: fk.target_columns.clone(),
    }
}

pub(super) async fn list(client: &Client, object: i64) -> Result<Vec<Relation>> {
    let mut result = Vec::new();
    for reverse in [false, true] {
        for target in targets(client, object, None, reverse).await? {
            result.push(relation(&target, reverse));
        }
    }
    Ok(result)
}

struct Column {
    name: String,
    oid: u32,
}

impl Column {
    fn supported(&self) -> bool {
        // Avoid invoking custom output functions, including domains and arrays.
        supported_type(i64::from(self.oid))
            || matches!(
                Type::from_oid(self.oid),
                Some(
                    Type::BYTEA
                        | Type::NAME
                        | Type::INET
                        | Type::CIDR
                        | Type::MACADDR
                        | Type::MACADDR8
                        | Type::BIT
                        | Type::VARBIT
                )
            )
    }

    fn projection(&self) -> String {
        let column = format!("t.{}", quote(&self.name));
        match ValueKind::for_type(i64::from(self.oid)) {
            Some(kind) => kind.grid_preview(&column),
            None => grid_text(&column),
        }
    }

    fn cell(&self, value: Option<String>, truncated: bool) -> Cell {
        Cell {
            kind: match value {
                None => "null",
                Some(_) if self.oid == Type::BYTEA.oid() => "blob",
                Some(_) => "text",
            },
            display: value.unwrap_or_default(),
            truncated,
            lossy_text: false,
        }
    }
}

fn projection(mut columns: Vec<Column>, keys: &[String]) -> (Vec<Column>, bool) {
    let total = columns.len();
    columns.retain(|column| column.supported() && preview_column(&column.name, keys));
    if columns.len() > MAX_COLUMNS {
        // Retain the entire FK, including keys outside the first column page.
        columns.sort_by_key(|column| !keys.contains(&column.name));
        columns.truncate(MAX_COLUMNS);
    }
    let omitted = columns.len() != total;
    (columns, omitted)
}

fn page_sql(table: &str, partitioned: bool, keys: &[String], columns: &[Column]) -> String {
    let fields = columns
        .iter()
        .map(Column::projection)
        .collect::<Vec<_>>()
        .join(", ");
    let predicate = keys
        .iter()
        .enumerate()
        .map(|(i, key)| format!("t.{} = ${}", quote(key), i + 1))
        .collect::<Vec<_>>()
        .join(" AND ");
    // A traditional inheritance child does not share its parent's FK. The
    // tableoid/ctid pair distinguishes equal matches even without a unique key.
    let only = if partitioned { "" } else { "ONLY " };
    format!(
        "SELECT {fields} FROM {only}{table} AS t WHERE {predicate} \
         ORDER BY t.tableoid, t.ctid LIMIT {} OFFSET ${}",
        PAGE_SIZE + 1,
        keys.len() + 1
    )
}

pub(super) async fn page(
    tx: &Transaction<'_>,
    object: i64,
    input: &RelationInput,
) -> Result<RelatedPage> {
    if input.values.iter().any(|key| key.kind != "text") {
        return Err("PostgreSQL 참조 키의 원본 값을 확인할 수 없습니다.".into());
    }
    let reverse = input.relation.direction == "child";
    let target = locked_target(tx, object, &input.relation.id, reverse, |candidate| {
        relation(candidate, reverse) == input.relation
    })
    .await?;
    let columns = tx
        .query(
            "SELECT attname::text, atttypid FROM pg_catalog.pg_attribute
         WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped AND attgenerated <> 'v'
         ORDER BY attnum",
            &[&target.object],
        )
        .await
        .map_err(pg_error)?
        .iter()
        .map(|row| {
            Ok(Column {
                name: field(row, 0)?,
                oid: field(row, 1)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let keys = &target.reference.target_columns;
    let (columns, more_columns) = projection(columns, keys);
    if keys
        .iter()
        .any(|key| !columns.iter().any(|column| &column.name == key))
    {
        return Err("참조 열이 변경되었습니다. 테이블을 다시 여세요.".into());
    }
    // Parse source values using their original types. A bigint FK can reference
    // an integer, and a numeric can have extra scale.
    let mut types = target
        .source_types
        .iter()
        .map(|oid| Type::from_oid(*oid))
        .collect::<Option<Vec<_>>>()
        .ok_or("참조 열의 형식을 확인할 수 없습니다.")?;
    types.push(Type::INT8);
    let mut values = input
        .values
        .iter()
        .map(|v| Value::Text {
            value: Zeroizing::new(v.value.clone()),
        })
        .collect::<Vec<_>>();
    values.push(Value::Text {
        value: Zeroizing::new((i64::from(input.page) * PAGE_SIZE as i64).to_string()),
    });
    let sql = page_sql(&target.qualified(), target.partitioned, keys, &columns);
    let statement = tx.prepare_typed(&sql, &types).await.map_err(pg_error)?;
    let portal = tx
        .bind_raw(&statement, values.iter())
        .await
        .map_err(pg_error)?;
    let rows = tx.query_portal(&portal, 0).await.map_err(pg_error)?;
    let has_next = rows.len() > PAGE_SIZE;
    let preview = preview_rows(
        &rows[..rows.len().min(PAGE_SIZE)],
        columns.iter().map(|column| column.name.as_str()),
    )?;
    let rows = preview
        .into_iter()
        .map(|row| {
            columns
                .iter()
                .zip(row)
                .map(|(column, cell)| column.cell(cell.value, cell.truncated))
                .collect()
        })
        .collect();
    Ok(RelatedPage {
        columns: columns.into_iter().map(|column| column.name).collect(),
        rows,
        has_next,
        more_columns,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binds_composite_values_in_fk_order_and_skips_traditional_inheritance() {
        let keys = vec!["parent_no".into(), "odd\"name".into()];
        let columns = [Column {
            name: "a\"b".into(),
            oid: 25,
        }];
        let sql = page_sql(r#""odd.schema"."child""a""#, false, &keys, &columns);
        assert!(sql.contains(r#"FROM ONLY "odd.schema"."child""a" AS t WHERE t."parent_no" = $1 AND t."odd""name" = $2"#));
        assert!(sql.contains(r#"pg_catalog.left(t."a""b"::pg_catalog.text, 513)"#));
        assert!(sql.ends_with("ORDER BY t.tableoid, t.ctid LIMIT 51 OFFSET $3"));
        assert!(page_sql("parent", true, &keys, &columns).contains(" FROM parent AS t "));
    }

    #[test]
    fn omits_unknown_output_types_and_keeps_complete_keys_on_wide_tables() {
        let mut fields: Vec<_> = (0..MAX_COLUMNS)
            .map(|i| Column {
                name: i.to_string(),
                oid: 20,
            })
            .collect();
        fields.push(Column {
            name: "extra".into(),
            oid: 50_000,
        });
        fields.push(Column {
            name: "fk".into(),
            oid: 23,
        });
        let (columns, more) = projection(fields, &["fk".into(), "63".into()]);
        assert!(more);
        assert_eq!(columns.len(), MAX_COLUMNS);
        assert!(columns.iter().all(Column::supported));
        assert!(columns.iter().any(|column| column.name == "fk"));
        assert!(columns.iter().any(|column| column.name == "63"));
    }

    #[test]
    fn separates_null_empty_text_and_binary() {
        let bytes = Column {
            name: "bytes".into(),
            oid: Type::BYTEA.oid(),
        };
        assert!(bytes.projection().contains("pg_catalog.substr("));
        assert_eq!(bytes.cell(None, false).kind, "null");
        assert_eq!(bytes.cell(Some(String::new()), true).kind, "blob");
        let text = Column {
            name: "title".into(),
            oid: Type::TEXT.oid(),
        };
        assert_eq!(text.cell(Some(String::new()), false).kind, "text");
    }
}

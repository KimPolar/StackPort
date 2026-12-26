//! PostgreSQL FK lookups share the read-only, cancellable data search session.
use super::{
    edit::supported_type,
    session::{field, pg_error},
};
use crate::{
    foreign_key_picker::{
        label_rank, ForeignKeyInput, ForeignKeyPage, ForeignKeyReference, ForeignKeyRow,
        ForeignKeyValue, LABEL_CHARS, MAX_KEY_BYTES, MAX_LABELS, MAX_PARTS, PAGE_SIZE,
    },
    quote_identifier as quote, Result,
};
use tokio_postgres::{Client, GenericClient, Row, Transaction};

// Match conkey and confkey by ordinal, never by table-column order. An
// unsupported or missing component disqualifies the entire constraint.
const REFERENCES: &str = r#"
    SELECT k.oid, dst.oid, sn.nspname::text, src.relname::text,
           dn.nspname::text, dst.relname::text, dst.relkind = 'p',
           pair.sources, pair.targets, pair.source_types, pair.target_types
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class src ON src.oid = k.conrelid
    JOIN pg_catalog.pg_class dst ON dst.oid = k.confrelid
    JOIN pg_catalog.pg_namespace sn ON sn.oid = src.relnamespace
    JOIN pg_catalog.pg_namespace dn ON dn.oid = dst.relnamespace
    JOIN pg_catalog.pg_am sa ON sa.oid = src.relam
    LEFT JOIN pg_catalog.pg_am da ON da.oid = dst.relam
    CROSS JOIN LATERAL (
        SELECT pg_catalog.array_agg(a.attname::text ORDER BY cols.position) AS sources,
               pg_catalog.array_agg(b.attname::text ORDER BY cols.position) AS targets,
               pg_catalog.array_agg(a.atttypid ORDER BY cols.position) AS source_types,
               pg_catalog.array_agg(b.atttypid ORDER BY cols.position) AS target_types
        FROM ROWS FROM (pg_catalog.unnest(k.conkey), pg_catalog.unnest(k.confkey))
             WITH ORDINALITY AS cols(source, target, position)
        JOIN pg_catalog.pg_attribute a ON a.attrelid = src.oid AND a.attnum = cols.source
             AND NOT a.attisdropped AND a.attgenerated = ''
        JOIN pg_catalog.pg_attribute b ON b.attrelid = dst.oid AND b.attnum = cols.target
             AND NOT b.attisdropped AND b.attgenerated = ''
    ) pair
    WHERE k.contype = 'f' AND k.conparentid = 0 AND k.conrelid = $1
      AND ($2::oid IS NULL OR k.oid = $2)
      AND pg_catalog.cardinality(k.conkey) BETWEEN 1 AND $3::integer
      AND pg_catalog.cardinality(pair.sources) = pg_catalog.cardinality(k.conkey)
      AND src.relkind = 'r' AND sa.amname = 'heap'
      AND ((dst.relkind = 'r' AND da.amname = 'heap')
        OR (dst.relkind = 'p' AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.pg_partition_tree(dst.oid) t
            JOIN pg_catalog.pg_class part ON part.oid = t.relid
            LEFT JOIN pg_catalog.pg_am am ON am.oid = part.relam
            WHERE part.relkind <> 'p' AND (part.relkind <> 'r' OR am.amname IS DISTINCT FROM 'heap')
        )))
      AND NOT dst.relrowsecurity AND NOT dst.relhasrules
      AND sn.nspname !~ '^pg_' AND sn.nspname <> 'information_schema'
      AND dn.nspname !~ '^pg_' AND dn.nspname <> 'information_schema'
      AND pg_catalog.has_schema_privilege(sn.oid, 'USAGE')
      AND pg_catalog.has_schema_privilege(dn.oid, 'USAGE')
      AND pg_catalog.has_table_privilege(src.oid, 'SELECT')
      AND pg_catalog.has_table_privilege(dst.oid, 'SELECT')
    ORDER BY k.oid"#;

#[derive(PartialEq, Eq)]
struct Target {
    reference: ForeignKeyReference,
    parent: u32,
    source: String,
    partitioned: bool,
}

fn supported_keys(sources: &[u32], targets: &[u32]) -> bool {
    !sources.is_empty()
        && sources.len() == targets.len()
        && sources
            .iter()
            .chain(targets)
            .all(|&oid| supported_type(i64::from(oid)))
}

impl Target {
    fn qualified(&self) -> String {
        format!(
            "{}.{}",
            quote(&self.reference.schema),
            quote(&self.reference.table)
        )
    }
}

async fn targets(
    client: &impl GenericClient,
    object: i64,
    constraint: Option<u32>,
) -> Result<Vec<Target>> {
    let oid = u32::try_from(object).map_err(|_| "PostgreSQL 테이블 ID를 확인하세요.")?;
    let mut targets = Vec::new();
    for row in client
        .query(REFERENCES, &[&oid, &constraint, &(MAX_PARTS as i32)])
        .await
        .map_err(pg_error)?
    {
        if !supported_keys(&field::<Vec<u32>>(&row, 9)?, &field::<Vec<u32>>(&row, 10)?) {
            continue;
        }
        targets.push(Target {
            reference: ForeignKeyReference {
                id: field::<u32>(&row, 0)?.to_string(),
                schema: field(&row, 4)?,
                table: field(&row, 5)?,
                columns: field(&row, 7)?,
                target_columns: field(&row, 8)?,
            },
            parent: field(&row, 1)?,
            source: format!(
                "{}.{}",
                quote(&field::<String>(&row, 2)?),
                quote(&field::<String>(&row, 3)?)
            ),
            partitioned: field(&row, 6)?,
        });
    }
    Ok(targets)
}

pub(super) async fn list(client: &Client, object: i64) -> Result<Vec<ForeignKeyReference>> {
    Ok(targets(client, object, None)
        .await?
        .into_iter()
        .map(|t| t.reference)
        .collect())
}

fn label_names(names: Vec<String>, keys: &[String]) -> Vec<String> {
    let mut labels: Vec<_> = names
        .into_iter()
        .filter(|name| !keys.contains(name))
        .filter_map(|name| label_rank(&name).map(|rank| (rank, name)))
        .collect();
    labels.sort_by_key(|(rank, _)| *rank);
    labels
        .into_iter()
        .take(MAX_LABELS)
        .map(|(_, name)| name)
        .collect()
}

fn page_sql(target: &Target, labels: &[String]) -> String {
    let keys: Vec<_> = target
        .reference
        .target_columns
        .iter()
        .map(|k| format!("t.{}", quote(k)))
        .collect();
    let mut projections = Vec::new();
    let mut filters = Vec::new();
    let mut search = vec!["$1::text = ''".to_string()];
    for (i, column) in keys
        .iter()
        .cloned()
        .chain(labels.iter().map(|s| format!("t.{}", quote(s))))
        .enumerate()
    {
        let text = format!("{column}::pg_catalog.text");
        if i < keys.len() {
            // NULL in the result signals an oversized key. Never stage a prefix.
            projections.push(format!(
                "CASE WHEN pg_catalog.octet_length({text}) <= {MAX_KEY_BYTES} THEN {text} END"
            ));
            filters.push(format!("{column} IS NOT NULL"));
        } else {
            projections.push(format!("pg_catalog.left({text}, {})", LABEL_CHARS + 1));
        }
        search.push(format!(r#"pg_catalog.strpos(pg_catalog.lower({text} COLLATE pg_catalog."default"), pg_catalog.lower($1::text)) > 0"#));
    }
    filters.push(format!("({})", search.join(" OR ")));
    // Traditional inheritance does not extend the parent's unique key to its
    // children. Declarative partitions, in contrast, hold all the parent rows.
    let only = if target.partitioned { "" } else { "ONLY " };
    format!(
        "SELECT {} FROM {only}{} AS t WHERE {} ORDER BY {} LIMIT {} OFFSET $2::bigint",
        projections.join(", "),
        target.qualified(),
        filters.join(" AND "),
        keys.join(", "),
        PAGE_SIZE + 1,
    )
}

fn decode(row: &Row, key_count: usize) -> Result<Option<ForeignKeyRow>> {
    let mut values = Vec::with_capacity(key_count);
    for i in 0..key_count {
        let Some(value) = field::<Option<String>>(row, i)? else {
            return Ok(None);
        };
        let key = ForeignKeyValue {
            kind: "text".into(),
            value,
        };
        if key.validate().is_err() {
            return Ok(None);
        }
        values.push(key);
    }
    let mut labels = Vec::new();
    for i in key_count..row.len() {
        let mut value = field::<Option<String>>(row, i)?;
        if let Some(s) = &mut value {
            if s.chars().count() > LABEL_CHARS {
                s.pop();
                s.push('…');
            }
        }
        labels.push(value);
    }
    Ok(Some(ForeignKeyRow { values, labels }))
}

pub(super) async fn page(
    tx: &Transaction<'_>,
    object: i64,
    input: &ForeignKeyInput,
) -> Result<ForeignKeyPage> {
    const STALE: &str = "외래 키 정보나 조회 권한이 바뀌었습니다. 편집 창을 다시 여세요.";
    let constraint: u32 = input.reference.id.parse().map_err(|_| STALE)?;
    let target = targets(tx, object, Some(constraint))
        .await?
        .into_iter()
        .find(|item| item.reference == input.reference)
        .ok_or(STALE)?;
    tx.batch_execute(&format!(
        "LOCK TABLE ONLY {}, ONLY {} IN ACCESS SHARE MODE NOWAIT",
        target.source,
        target.qualified()
    ))
    .await
    .map_err(pg_error)?;
    // Re-read both identities, permissions and key mapping under lock in the
    // READ COMMITTED transaction before deriving any projection.
    if !targets(tx, object, Some(constraint))
        .await?
        .contains(&target)
    {
        return Err(STALE.into());
    }
    let names = tx
        .query(
            "SELECT attname::text FROM pg_catalog.pg_attribute
         WHERE attrelid = $1 AND attnum > 0 AND NOT attisdropped AND attgenerated = ''
           AND atttypid IN (25,1042,1043) ORDER BY attnum",
            &[&target.parent],
        )
        .await
        .map_err(pg_error)?
        .iter()
        .map(|row| field(row, 0))
        .collect::<Result<_>>()?;
    let keys = &target.reference.target_columns;
    let labels = label_names(names, keys);
    let offset = i64::from(input.page) * PAGE_SIZE as i64;
    let rows = tx
        .query(&page_sql(&target, &labels), &[&input.term, &offset])
        .await
        .map_err(pg_error)?;
    let mut page = ForeignKeyPage {
        labels,
        has_next: rows.len() > PAGE_SIZE,
        ..Default::default()
    };
    for row in rows.iter().take(PAGE_SIZE) {
        match decode(row, keys.len())? {
            Some(choice) => page.rows.push(choice),
            None => page.skipped += 1,
        }
    }
    Ok(page)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_an_entire_mapping_for_one_missing_or_unsupported_component() {
        assert!(supported_keys(&[20, 1043], &[20, 25]));
        assert!(!supported_keys(&[20], &[20, 25]));
        assert!(!supported_keys(&[20, 17], &[20, 25]));
        assert!(!supported_keys(&[20, 25], &[20, 50_000]));
        assert!(!supported_keys(&[], &[]));
    }

    #[test]
    fn chooses_readable_labels_in_priority_then_column_order() {
        let names = [
            "id",
            "password",
            "notes",
            "code",
            "display name",
            "title",
            "키",
        ]
        .map(String::from)
        .to_vec();
        assert_eq!(
            label_names(names, &["id".into()]),
            ["display name", "title", "code"]
        );
    }

    #[test]
    fn quotes_both_parts_and_bounds_whole_keys_and_text_snippets() {
        let mut target = Target {
            parent: 100,
            source: "child".into(),
            partitioned: false,
            reference: ForeignKeyReference {
                id: "123".into(),
                schema: "odd.schema".into(),
                table: "a\"b".into(),
                columns: vec!["a".into(), "b".into()],
                target_columns: vec!["z".into(), "x\"y".into()],
            },
        };
        let sql = page_sql(&target, &["text%'_".into()]);
        assert!(sql.contains(r#"FROM ONLY "odd.schema"."a""b" AS t"#));
        assert!(sql.contains(r#"t."z" IS NOT NULL AND t."x""y" IS NOT NULL"#));
        assert!(sql.contains(r#"ORDER BY t."z", t."x""y" LIMIT 31 OFFSET $2::bigint"#));
        assert!(sql.contains(r#"pg_catalog.left(t."text%'_"::pg_catalog.text, 121)"#));
        assert_eq!(sql.matches("pg_catalog.octet_length(").count(), 2);
        assert_eq!(sql.matches("pg_catalog.strpos(").count(), 3);
        assert!(sql.contains("pg_catalog.lower($1::text)"));
        target.partitioned = true;
        assert!(page_sql(&target, &[]).contains(r#"FROM "odd.schema"."a""b" AS t"#));
    }
}

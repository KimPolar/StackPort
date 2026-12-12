use super::{field, pg_error, Table};
use crate::{
    model_ddl::{postgres_catalog_index, postgres_catalog_unique_constraint, DdlConstraint, DdlIndex, POSTGRES_INDEX_SQL_LIMIT},
    model_ddl_export::CreatedIndex,
    Result,
};
use serde::Serialize;
use tokio_postgres::Transaction;

const INDEX_LIMIT: i64 = 4_096;

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(in crate::postgres) struct CatalogIndex {
    pub(in crate::postgres) name: String,
    pub(in crate::postgres) definition: Option<DdlIndex>,
    pub(in crate::postgres) can_drop: bool,
    #[serde(skip_serializing)]
    id: u32,
    #[serde(skip_serializing)]
    fingerprint: String,
}

impl CatalogIndex {
    pub(in crate::postgres) fn same_definition(&self, other: &Self) -> bool {
        self.id == other.id && self.name == other.name && self.fingerprint == other.fingerprint
            && self.definition == other.definition
    }

    pub(in crate::postgres) fn matches(&self, expected: &CreatedIndex) -> bool {
        self.definition.as_ref().is_some_and(|index| {
            index.unique == expected.unique && index.where_sql.is_some() == expected.partial
                && index.columns.iter().map(|part| (part.column.as_str(), part.descending))
                    .eq(expected.columns.iter().map(|(name, descending)| (name.as_str(), *descending)))
        })
    }
}

pub(super) async fn read(tx: &Transaction<'_>, tables: &mut [Table]) -> Result<()> {
    if tables.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = tables.iter().map(|table| table.id).collect();
    let rows = tx.query(INDEXES, &[&ids, &(INDEX_LIMIT + 1), &(POSTGRES_INDEX_SQL_LIMIT as i32 + 1)])
        .await.map_err(pg_error)?;
    if rows.len() as i64 > INDEX_LIMIT {
        return Err("관계도에 표시할 인덱스가 4,096개를 넘습니다. 스키마 범위를 확인하세요.".into());
    }
    let mut owners: std::collections::HashMap<_, _> = tables.iter_mut().map(|table| (table.id, table)).collect();
    for row in &rows {
        let owner = field::<u32>(row, 0)?;
        let table = owners.get_mut(&owner).ok_or("PostgreSQL 인덱스의 테이블을 찾을 수 없습니다.")?;
        let name: String = field(row, 2)?;
        let definition = if field(row, 5)? {
            postgres_catalog_index(&field::<String>(row, 3)?, &name, &table.name, &table.schema)
        } else { None };
        let can_drop = definition.is_some() && field::<bool>(row, 6)?;
        table.indexes.push(CatalogIndex { name, definition, can_drop, id: field(row, 1)?, fingerprint: field(row, 4)? });
    }
    Ok(())
}

pub(super) async fn read_unique_constraints(tx: &Transaction<'_>, tables: &mut [Table]) -> Result<()> {
    if tables.is_empty() {
        return Ok(());
    }
    let ids: Vec<_> = tables.iter().map(|table| table.id).collect();
    let rows = tx.query(
        "SELECT c.conrelid, c.conname::text, pg_catalog.left(pg_catalog.pg_get_constraintdef(c.oid), $3),
                c.convalidated AND NOT c.condeferrable AND i.indisvalid AND i.indimmediate AND i.indnatts = i.indnkeyatts
         FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_index i ON i.indexrelid = c.conindid
         WHERE c.contype = 'u' AND c.conrelid = ANY($1::oid[])
         ORDER BY c.conrelid, c.conname LIMIT $2",
        &[&ids, &(INDEX_LIMIT + 1), &(POSTGRES_INDEX_SQL_LIMIT as i32 + 1)],
    ).await.map_err(pg_error)?;
    if rows.len() as i64 > INDEX_LIMIT {
        return Err("관계도에 표시할 UNIQUE 제약이 4,096개를 넘습니다. 스키마 범위를 확인하세요.".into());
    }
    let mut owners: std::collections::HashMap<_, _> = tables.iter_mut().map(|table| (table.id, table)).collect();
    for row in &rows {
        let owner = field::<u32>(row, 0)?;
        let table = owners.get_mut(&owner).ok_or("PostgreSQL 고유 키의 테이블을 찾을 수 없습니다.")?;
        let sql: String = field(row, 2)?;
        let decoded = if field::<bool>(row, 3)? && sql.len() <= POSTGRES_INDEX_SQL_LIMIT {
            postgres_catalog_unique_constraint(field(row, 1)?, &sql)
        } else { None };
        if let Some(rule) = decoded.filter(|rule| match rule {
            DdlConstraint::Unique { columns, .. } => columns.iter().all(|name| table.columns.iter().any(|column| column.name == *name)),
            DdlConstraint::Check { .. } => false,
        }) {
            table.constraints.push(rule);
        } else {
            table.unmodeled_unique_keys += 1;
        }
    }
    Ok(())
}

const INDEXES: &str = "
    SELECT i.indrelid, r.oid, r.relname::text,
           pg_catalog.left(ddl.definition, $3), pg_catalog.md5(ddl.definition),
           i.indisvalid AND i.indisready AND i.indislive AND m.amname = 'btree'
               AND i.indexprs IS NULL AND i.indnkeyatts = i.indnatts,
           r.relkind = 'i' AND NOT r.relispartition AND NOT i.indisclustered AND NOT i.indisreplident
               AND r.reloptions IS NULL AND r.reltablespace = 0 AND pg_catalog.obj_description(r.oid, 'pg_class') IS NULL
               AND pg_catalog.pg_has_role(r.relowner, 'USAGE')
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = r.oid)
               AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass
                    AND d.objid = r.oid AND d.deptype IN ('e', 'x'))
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class r ON r.oid = i.indexrelid
    JOIN pg_catalog.pg_am m ON m.oid = r.relam
    CROSS JOIN LATERAL (SELECT pg_catalog.pg_get_indexdef(r.oid) AS definition) ddl
    WHERE i.indrelid = ANY($1::oid[]) AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.conindid = r.oid AND k.conrelid = i.indrelid
          AND k.contype IN ('p', 'u', 'x')
    )
    ORDER BY i.indrelid, r.relname LIMIT $2";

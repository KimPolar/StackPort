use super::session::{field, kind, pg_error};
use crate::{model_ddl::DdlConstraint, schema_model::ModelIdentity, Result};
use serde::Serialize;
use std::collections::{BTreeSet, HashMap};
use tokio_postgres::Transaction;

mod indexes;
pub(super) use indexes::CatalogIndex;

const TABLE_LIMIT: i64 = 150;
const MODEL_TABLE_LIMIT: i64 = 512;
const COLUMN_LIMIT: i64 = 16_000;
const KEY_PAIR_LIMIT: i64 = 4_000;

#[derive(Serialize)]
pub struct PostgresSchemaDiagram {
    pub(super) tables: Vec<Table>,
    foreign_keys: Vec<KeyPair>,
}

#[derive(Serialize)]
pub struct PostgresModelBaseline {
    schema: Option<String>,
    pub(super) diagram: PostgresSchemaDiagram,
    pub(super) creation_scopes: Vec<CreationScope>,
    pub(super) review_token: String,
}

#[derive(Clone, Serialize)]
pub(super) struct CreationScope {
    pub(super) id: u32,
    pub(super) name: String,
    pub(super) occupied_names: Vec<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(super) struct Table {
    pub(super) id: u32,
    pub(super) schema_id: u32,
    pub(super) schema: String,
    pub(super) name: String,
    pub(super) label: String,
    kind: &'static str,
    pub(super) can_add_columns: bool,
    pub(super) can_apply_model: bool,
    pub(super) can_create_indexes: bool,
    pub(super) columns: Vec<Column>,
    pub(super) indexes: Vec<CatalogIndex>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    constraints: Vec<DdlConstraint>,
    unmodeled_unique_keys: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    primary_key_name: Option<String>,
}

#[derive(Clone, PartialEq, Eq, Serialize)]
pub(super) struct Column {
    pub(super) name: String,
    declared_type: String,
    pub(super) primary_key_position: i32,
    pub(super) not_null: bool,
    pub(super) default_sql: Option<String>,
    pub(super) can_change_default: bool,
    #[serde(skip_serializing)]
    pub(super) default_oid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) identity: Option<ModelIdentity>,
}

#[derive(Serialize)]
struct KeyPair {
    id: u32,
    source: u32,
    target: u32,
    sequence: i32,
    from_column: String,
    to_column: String,
    on_delete: String,
    on_update: String,
    name: String,
    validated: bool,
}

pub(super) async fn accessible_schema(tx: &Transaction<'_>, schema: i64) -> Result<(u32, String)> {
    let schema = u32::try_from(schema).map_err(|_| "PostgreSQL 스키마 ID가 올바르지 않습니다.")?;
    let row = tx
        .query_opt(
            "SELECT n.nspname::text FROM pg_catalog.pg_namespace n WHERE n.oid = $1
         AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
         AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')",
            &[&schema],
        )
        .await
        .map_err(pg_error)?
        .ok_or("조회할 수 있는 PostgreSQL 스키마를 찾을 수 없습니다.")?;
    Ok((schema, field(&row, 0)?))
}

async fn root_tables(tx: &Transaction<'_>, schema: Option<u32>, limit: i64) -> Result<Vec<u32>> {
    let roots = tx
        .query(
            "SELECT c.oid FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE ($1::oid IS NULL OR c.relnamespace = $1) AND c.relkind IN ('r','p')
               AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
               AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
               AND pg_catalog.has_table_privilege(c.oid, 'SELECT') LIMIT $2",
            &[&schema, &(limit + 1)],
        )
        .await
        .map_err(pg_error)?
        .iter()
        .map(|row| field(row, 0))
        .collect::<Result<Vec<_>>>()?;
    if roots.len() as i64 > limit {
        return Err(format!(
            "조회 가능한 PostgreSQL 테이블이 {limit}개를 넘습니다. 스키마 범위를 확인하세요."
        ));
    }
    Ok(roots)
}

pub(super) async fn load(tx: &Transaction<'_>, schema: i64) -> Result<PostgresSchemaDiagram> {
    let (schema, _) = accessible_schema(tx, schema).await?;
    let roots = root_tables(tx, Some(schema), TABLE_LIMIT).await?;
    read_diagram(tx, roots, Some(schema), true).await
}

pub(super) async fn load_model_baseline(
    tx: &Transaction<'_>,
    schema: Option<i64>,
) -> Result<PostgresModelBaseline> {
    let (id, schema) = match schema {
        Some(schema) => {
            let (id, name) = accessible_schema(tx, schema).await?;
            (Some(id), Some(name))
        }
        None => (None, None),
    };
    let roots = root_tables(tx, id, MODEL_TABLE_LIMIT).await?;
    let diagram = read_diagram(tx, roots, id, false).await?;
    let creation_scopes = tx.query(
        "SELECT n.oid, n.nspname::text, ARRAY(
             SELECT c.relname::text FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid
             UNION SELECT t.typname::text FROM pg_catalog.pg_type t WHERE t.typnamespace = n.oid
         ) FROM pg_catalog.pg_namespace n
         WHERE ($1::oid IS NULL OR n.oid = $1) AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
           AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND pg_catalog.has_schema_privilege(n.oid, 'CREATE')
         ORDER BY n.nspname",
        &[&id],
    ).await.map_err(pg_error)?.iter().map(|row| Ok(CreationScope {
        id: field(row, 0)?, name: field(row, 1)?, occupied_names: field(row, 2)?,
    })).collect::<Result<Vec<_>>>()?;
    Ok(PostgresModelBaseline {
        schema,
        diagram,
        creation_scopes,
        review_token: String::new(),
    })
}

pub(super) async fn read_diagram(
    tx: &Transaction<'_>,
    roots: Vec<u32>,
    schema: Option<u32>,
    include_neighbors: bool,
) -> Result<PostgresSchemaDiagram> {
    let rows = tx
        .query(
            FOREIGN_KEYS,
            &[&roots, &(KEY_PAIR_LIMIT + 1), &include_neighbors],
        )
        .await
        .map_err(pg_error)?;
    if rows.len() as i64 > KEY_PAIR_LIMIT {
        return Err("관계도의 외래 키 열 연결이 4,000개를 넘습니다.".into());
    }
    let mut ids: BTreeSet<u32> = roots.into_iter().collect();
    let mut foreign_keys = Vec::with_capacity(rows.len());
    for row in &rows {
        let key = KeyPair {
            id: field(row, 0)?,
            source: field(row, 1)?,
            target: field(row, 2)?,
            sequence: field(row, 3)?,
            from_column: field(row, 4)?,
            to_column: field(row, 5)?,
            on_delete: action(field(row, 6)?),
            on_update: action(field(row, 7)?),
            name: field(row, 8)?,
            validated: field(row, 9)?,
        };
        ids.extend([key.source, key.target]);
        foreign_keys.push(key);
    }
    if include_neighbors && ids.len() as i64 > TABLE_LIMIT {
        return Err(
            "다른 스키마의 연결된 테이블을 포함하면 관계도의 테이블이 150개를 넘습니다.".into(),
        );
    }
    let ids: Vec<u32> = ids.into_iter().collect();

    let rows = tx
        .query(
            COLUMNS,
            &[
                &ids,
                &(COLUMN_LIMIT + 1),
                &(crate::schema_model::DEFAULT_SQL_LIMIT as i32 + 1),
            ],
        )
        .await
        .map_err(pg_error)?;
    if rows.len() as i64 > COLUMN_LIMIT {
        return Err("관계도에 표시할 테이블의 열이 16,000개를 넘습니다.".into());
    }
    let mut columns: HashMap<u32, Vec<Column>> = HashMap::new();
    for row in &rows {
        columns.entry(field(row, 0)?).or_default().push(Column {
            name: field(row, 1)?,
            declared_type: field(row, 2)?,
            primary_key_position: field(row, 3)?,
            not_null: field(row, 4)?,
            default_sql: field(row, 5)?,
            can_change_default: field(row, 6)?,
            default_oid: field(row, 7)?,
            identity: ModelIdentity::from_postgres(&field::<String>(row, 8)?),
        });
    }

    let rows = tx
        .query(
            "SELECT c.oid, n.oid, n.nspname::text, c.relname::text,
                pg_catalog.format('%I.%I', n.nspname, c.relname), c.relkind::text,
                c.relkind = 'r' AND NOT c.relispartition AND c.reloftype = 0 AND NOT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid OR i.inhrelid = c.oid
                ), pg_catalog.pg_has_role(c.relowner, 'USAGE'),
                (SELECT pk.conname::text FROM pg_catalog.pg_constraint pk WHERE pk.conrelid = c.oid AND pk.contype = 'p'),
                pg_catalog.has_schema_privilege(n.oid, 'CREATE')
         FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE c.oid = ANY($1::oid[]) AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
           AND pg_catalog.has_table_privilege(c.oid, 'SELECT') ORDER BY n.oid <> $2, n.nspname, c.relname, c.oid",
            &[&ids, &schema],
        )
        .await
        .map_err(pg_error)?;
    let mut tables = rows
        .iter()
        .map(|row| {
            let id = field(row, 0)?;
            Ok(Table {
                id,
                schema_id: field(row, 1)?,
                schema: field(row, 2)?,
                name: field(row, 3)?,
                label: field(row, 4)?,
                kind: kind(field::<String>(row, 5)?.as_str())?,
                can_add_columns: field(row, 6)?,
                can_apply_model: field(row, 7)?,
                can_create_indexes: field(row, 9)?,
                columns: columns.remove(&id).unwrap_or_default(),
                indexes: Vec::new(),
                constraints: Vec::new(),
                unmodeled_unique_keys: 0,
                primary_key_name: field(row, 8)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    indexes::read(tx, &mut tables).await?;
    indexes::read_unique_constraints(tx, &mut tables).await?;
    Ok(PostgresSchemaDiagram {
        tables,
        foreign_keys,
    })
}

pub(super) fn action(code: i8) -> String {
    match code as u8 {
        b'a' => "NO ACTION",
        b'r' => "RESTRICT",
        b'c' => "CASCADE",
        b'n' => "SET NULL",
        b'd' => "SET DEFAULT",
        _ => "알 수 없음",
    }
    .into()
}

const FOREIGN_KEYS: &str = "
    SELECT k.oid, src.oid, dst.oid, (cols.position - 1)::integer,
           a.attname::text, b.attname::text, k.confdeltype, k.confupdtype, k.conname::text, k.convalidated
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class src ON src.oid = k.conrelid
    JOIN pg_catalog.pg_class dst ON dst.oid = k.confrelid
    JOIN pg_catalog.pg_namespace sn ON sn.oid = src.relnamespace
    JOIN pg_catalog.pg_namespace dn ON dn.oid = dst.relnamespace
    CROSS JOIN LATERAL ROWS FROM (pg_catalog.unnest(k.conkey), pg_catalog.unnest(k.confkey))
        WITH ORDINALITY AS cols(source, target, position)
    JOIN pg_catalog.pg_attribute a ON a.attrelid = src.oid AND a.attnum = cols.source AND NOT a.attisdropped
    JOIN pg_catalog.pg_attribute b ON b.attrelid = dst.oid AND b.attnum = cols.target AND NOT b.attisdropped
    WHERE k.contype = 'f' AND k.conparentid = 0
      AND ((k.conrelid = ANY($1::oid[]) AND k.confrelid = ANY($1::oid[]))
        OR ($3 AND (k.conrelid = ANY($1::oid[]) OR k.confrelid = ANY($1::oid[]))))
      AND src.relkind IN ('r','p') AND sn.nspname !~ '^pg_' AND sn.nspname <> 'information_schema'
      AND dst.relkind IN ('r','p') AND dn.nspname !~ '^pg_' AND dn.nspname <> 'information_schema'
      AND pg_catalog.has_schema_privilege(sn.oid, 'USAGE') AND pg_catalog.has_schema_privilege(dn.oid, 'USAGE')
      AND pg_catalog.has_table_privilege(src.oid, 'SELECT') AND pg_catalog.has_table_privilege(dst.oid, 'SELECT')
    ORDER BY k.oid, cols.position LIMIT $2";

const COLUMNS: &str = "
    SELECT a.attrelid, a.attname::text, pg_catalog.format_type(a.atttypid, a.atttypmod),
           COALESCE(pg_catalog.array_position(pk.conkey, a.attnum), 0), a.attnotnull,
           CASE WHEN a.attgenerated = '' THEN pg_catalog.left(pg_catalog.pg_get_expr(d.adbin, d.adrelid), $3) END,
           a.attidentity = '' AND a.attgenerated = '', d.oid, a.attidentity::text
    FROM pg_catalog.pg_attribute a
    LEFT JOIN pg_catalog.pg_constraint pk ON pk.conrelid = a.attrelid AND pk.contype = 'p'
    LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
    ORDER BY a.attrelid, a.attnum LIMIT $2";

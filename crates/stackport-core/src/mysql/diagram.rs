use super::{
    query, quoted, require_identifier, Conn, MysqlManager, MysqlObject, Params, ReadError,
    ReadResult, Value,
};
use crate::{DiagramColumn, DiagramTable, ForeignKeyInfo, Result};
use crate::schema_model::ModelIdentity;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

mod indexes;

const TABLE_LIMIT: usize = 150;
const KEY_LIMIT: usize = 4_000;
const COLUMN_LIMIT: usize = 16_000;
type TableKey = (String, String);

#[derive(Serialize)]
pub struct MysqlDiagramTable {
    pub(super) schema: String,
    pub(super) object: MysqlObject,
    pub(super) index_catalog: Vec<indexes::CatalogIndex>,
    #[serde(flatten)]
    pub(super) diagram: DiagramTable,
}

impl MysqlDiagramTable {
    fn new(schema: String, name: String, kind: String, engine: Option<String>) -> Self {
        Self {
            diagram: DiagramTable {
                name: qualified(&schema, &name),
                columns: Vec::new(),
                foreign_keys: Vec::new(),
                primary_key_name: None,
                constraints: Vec::new(),
                unmodeled_unique_keys: 0,
                indexes: Vec::new(),
                unmodeled_indexes: 0,
            },
            schema,
            object: MysqlObject { name, kind, engine },
            index_catalog: Vec::new(),
        }
    }
}

pub(super) struct KeyColumn {
    source: TableKey,
    pub(super) target: TableKey,
    pub(super) constraint: String,
    pub(super) ordinal: i64,
    pub(super) column: String,
    pub(super) target_column: Option<String>,
    pub(super) update: Option<String>,
    pub(super) delete: Option<String>,
}

impl MysqlManager {
    pub async fn schema_diagram(
        &self,
        id: &str,
        database: String,
    ) -> Result<Vec<MysqlDiagramTable>> {
        require_identifier(&database)?;
        let maria = self.session(id)?.engine == "MariaDB";
        self.read(id, |connection| {
            Box::pin(async move { read_diagram(connection, &database, maria).await })
        })
        .await
    }
}

fn qualified(schema: &str, name: &str) -> String {
    format!("{}.{}", quoted(schema), quoted(name))
}

fn canonical_column(table: &MysqlDiagramTable, name: &str) -> String {
    let folded = name.to_lowercase();
    table
        .diagram
        .columns
        .iter()
        .find(|column| column.name.to_lowercase() == folded)
        .map_or_else(|| name.to_owned(), |column| column.name.clone())
}

pub(super) async fn read_diagram_table(
    connection: &mut Conn,
    database: &str,
    table: &str,
    maria: bool,
) -> ReadResult<MysqlDiagramTable> {
    let key = (database.to_owned(), table.to_owned());
    let mut tables = BTreeMap::new();
    read_columns(
        connection,
        &BTreeSet::from([key.clone()]),
        &mut tables,
        maria,
    )
    .await?;
    let keys = key_columns(connection, database, Some(table)).await?;
    indexes::read(connection, &mut tables, &keys).await?;
    attach_keys(&mut tables, keys);
    tables.remove(&key).ok_or(ReadError::Missing)
}

pub(super) async fn read_diagram(
    connection: &mut Conn,
    database: &str,
    maria: bool,
) -> ReadResult<Vec<MysqlDiagramTable>> {
    let roots: Vec<(String, String, Option<String>)> = query(
        connection,
        "SELECT TABLE_NAME, TABLE_TYPE, ENGINE FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ? AND CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED')
         LIMIT ?",
        (database, database, TABLE_LIMIT as u64 + 1),
    )
    .await?;
    if roots.is_empty() {
        return Ok(Vec::new());
    }
    if roots.len() > TABLE_LIMIT {
        return Err(ReadError::InvalidQuery(
            "관계도의 테이블이 150개를 넘습니다.".into(),
        ));
    }
    let mut tables: BTreeMap<_, _> = roots
        .into_iter()
        .map(|(name, kind, engine)| {
            (
                (database.to_owned(), name.clone()),
                MysqlDiagramTable::new(database.to_owned(), name, kind, engine),
            )
        })
        .collect();
    let mut keys = key_columns(connection, database, None).await?;
    keys.retain(|key| tables.contains_key(&key.source) || tables.contains_key(&key.target));
    let endpoints: BTreeSet<_> = tables
        .keys()
        .chain(keys.iter().flat_map(|key| [&key.source, &key.target]))
        .cloned()
        .collect();
    if endpoints.len() > TABLE_LIMIT {
        return Err(ReadError::InvalidQuery(
            "다른 데이터베이스의 참조 대상을 포함하면 관계도의 테이블이 150개를 넘습니다.".into(),
        ));
    }
    read_columns(connection, &endpoints, &mut tables, maria).await?;
    indexes::read(connection, &mut tables, &keys).await?;
    attach_keys(&mut tables, keys);

    let mut result: Vec<_> = tables.into_values().collect();
    result.sort_by_key(|table| table.schema != database);
    Ok(result)
}

fn attach_keys(tables: &mut BTreeMap<TableKey, MysqlDiagramTable>, keys: Vec<KeyColumn>) {
    let mut groups = BTreeMap::new();
    for key in keys {
        let target_column = key.target_column.map(|column| {
            tables
                .get(&key.target)
                .map_or_else(|| column.clone(), |table| canonical_column(table, &column))
        });
        let Some(source) = tables.get_mut(&key.source) else {
            continue;
        };
        let next = groups.len() as i64;
        let id = *groups
            .entry((key.source, key.constraint.clone()))
            .or_insert(next);
        let from_column = canonical_column(source, &key.column);
        source.diagram.foreign_keys.push(ForeignKeyInfo {
            id,
            sequence: key.ordinal - 1,
            target_table: qualified(&key.target.0, &key.target.1),
            from_column,
            to_column: target_column,
            on_update: key.update.unwrap_or_default(),
            on_delete: key.delete.unwrap_or_default(),
            name: Some(key.constraint),
        });
    }
}

pub(super) async fn key_columns(connection: &mut Conn, database: &str, table: Option<&str>) -> ReadResult<Vec<KeyColumn>> {
    let rules = super::structure::RULE_JOIN;
    let scope = match table {
        Some(_) => "k.TABLE_SCHEMA = ? AND CAST(k.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
            AND k.TABLE_NAME = ? AND CAST(k.TABLE_NAME AS BINARY) = CAST(? AS BINARY)",
        None => "(k.TABLE_SCHEMA = ? AND CAST(k.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY))
            OR (k.REFERENCED_TABLE_SCHEMA = ? AND CAST(k.REFERENCED_TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY))",
    };
    let sql = format!("SELECT k.TABLE_SCHEMA, k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION, k.COLUMN_NAME,
                k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE
         FROM information_schema.KEY_COLUMN_USAGE k
         JOIN information_schema.TABLES source_table
           ON CAST(source_table.TABLE_SCHEMA AS BINARY) = CAST(k.TABLE_SCHEMA AS BINARY)
          AND CAST(source_table.TABLE_NAME AS BINARY) = CAST(k.TABLE_NAME AS BINARY)
          AND source_table.TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED')
         {rules}
         WHERE k.REFERENCED_TABLE_SCHEMA IS NOT NULL AND k.REFERENCED_TABLE_NAME IS NOT NULL
           AND ({scope})
         ORDER BY CAST(k.TABLE_SCHEMA AS BINARY), CAST(k.TABLE_NAME AS BINARY),
                  CAST(k.CONSTRAINT_NAME AS BINARY), k.ORDINAL_POSITION LIMIT ?");
    type Row = (
        String,
        String,
        String,
        i64,
        String,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let target = table.unwrap_or(database);
    let rows: Vec<Row> = query(
        connection,
        &sql,
        (database, database, target, target, KEY_LIMIT as u64 + 1),
    )
    .await?;
    if rows.len() > KEY_LIMIT {
        return Err(ReadError::InvalidQuery(
            "관계도의 외래 키 열 연결이 4,000개를 넘습니다.".into(),
        ));
    }
    Ok(rows
        .into_iter()
        .map(
            |(
                schema,
                table,
                constraint,
                ordinal,
                column,
                target_schema,
                target_table,
                target_column,
                update,
                delete,
            )| KeyColumn {
                source: (schema, table),
                target: (target_schema, target_table),
                constraint,
                ordinal,
                column,
                target_column,
                update,
                delete,
            },
        )
        .collect())
}

async fn read_columns(
    connection: &mut Conn,
    endpoints: &BTreeSet<TableKey>,
    tables: &mut BTreeMap<TableKey, MysqlDiagramTable>,
    maria: bool,
) -> ReadResult<()> {
    let pairs = vec!["(CAST(? AS BINARY), CAST(? AS BINARY))"; endpoints.len()].join(", ");
    let parameters: Vec<Value> = endpoints
        .iter()
        .flat_map(|(schema, name)| [Value::from(schema.as_str()), Value::from(name.as_str())])
        .chain([Value::from(COLUMN_LIMIT as u64 + 1)])
        .collect();
    let sql = format!("SELECT c.TABLE_SCHEMA, c.TABLE_NAME, t.TABLE_TYPE, t.ENGINE, c.COLUMN_NAME, c.COLUMN_TYPE,
                c.IS_NULLABLE = 'NO', c.COLUMN_DEFAULT, COALESCE(p.ORDINAL_POSITION, 0),
                c.DATA_TYPE, c.EXTRA, c.COLUMN_COMMENT
         FROM information_schema.COLUMNS c
         JOIN information_schema.TABLES t
           ON CAST(t.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
          AND CAST(t.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
          AND t.TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED')
         LEFT JOIN information_schema.KEY_COLUMN_USAGE p
           ON CAST(p.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
          AND CAST(p.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
          AND CAST(p.COLUMN_NAME AS BINARY) = CAST(c.COLUMN_NAME AS BINARY)
          AND p.CONSTRAINT_NAME = 'PRIMARY' AND p.REFERENCED_TABLE_NAME IS NULL
         WHERE (CAST(c.TABLE_SCHEMA AS BINARY), CAST(c.TABLE_NAME AS BINARY)) IN ({pairs})
         ORDER BY CAST(c.TABLE_SCHEMA AS BINARY), CAST(c.TABLE_NAME AS BINARY), c.ORDINAL_POSITION LIMIT ?");
    type Row = (
        String,
        String,
        String,
        Option<String>,
        String,
        String,
        bool,
        Option<String>,
        i64,
        String,
        String,
        String,
    );
    let columns: Vec<Row> = query(connection, &sql, Params::Positional(parameters)).await?;
    if columns.len() > COLUMN_LIMIT {
        return Err(ReadError::InvalidQuery(
            "관계도에 표시할 테이블의 열이 16,000개를 넘습니다.".into(),
        ));
    }
    for (
        schema,
        table,
        kind,
        engine,
        name,
        declared_type,
        not_null,
        default_sql,
        primary_key_position,
        data_type,
        extra,
        comment,
    ) in columns
    {
        let entry = tables
            .entry((schema.clone(), table.clone()))
            .or_insert_with(|| MysqlDiagramTable::new(schema, table, kind, engine));
        let options = extra.to_ascii_uppercase();
        entry.diagram.columns.push(DiagramColumn {
            name,
            declared_type,
            primary_key_position,
            not_null,
            default_sql: default_sql.map(|value| catalog_default(value, &data_type, &extra, maria)),
            comment: (!comment.is_empty()).then_some(comment),
            has_unmodeled_options: [
                "VIRTUAL GENERATED",
                "STORED GENERATED",
                "PERSISTENT",
                "ON UPDATE",
                "INVISIBLE",
            ]
            .iter()
            .any(|option| options.contains(option))
            .then_some(true),
            identity: options.split_ascii_whitespace().any(|option| option == "AUTO_INCREMENT").then_some(ModelIdentity::ByDefault),
            snowflake_identity: None,
        });
        if primary_key_position > 0 {
            entry
                .diagram
                .primary_key_name
                .get_or_insert_with(|| "PRIMARY".into());
        }
    }
    Ok(())
}

pub(super) fn catalog_default(value: String, data_type: &str, extra: &str, maria: bool) -> String {
    // MariaDB distinguishes literals and expressions in COLUMN_DEFAULT itself.
    if maria
        || extra.contains("DEFAULT_GENERATED")
        || matches!(
            data_type,
            "tinyint"
                | "smallint"
                | "mediumint"
                | "int"
                | "bigint"
                | "decimal"
                | "float"
                | "double"
                | "bit"
        )
        || matches!(data_type, "timestamp" | "datetime")
            && value.to_ascii_uppercase().starts_with("CURRENT_TIMESTAMP")
    {
        return value;
    }
    let binary = matches!(
        data_type,
        "binary" | "varbinary" | "tinyblob" | "blob" | "mediumblob" | "longblob"
    );
    if binary || value.contains('\\') || value.chars().any(char::is_control) {
        // A hex literal has the same value with either setting of NO_BACKSLASH_ESCAPES.
        let mut literal = if binary {
            "X'".to_owned()
        } else {
            "_utf8mb4 X'".to_owned()
        };
        for byte in value.bytes() {
            let _ = write!(literal, "{byte:02X}");
        }
        literal.push('\'');
        literal
    } else {
        format!("'{}'", value.replace('\'', "''"))
    }
}

use super::{
    query, quoted, require_identifier, Conn, Error, MysqlCatalogPage, MysqlManager, MysqlObject,
    Params, Queryable, ReadError, ReadResult, Row, Value, CATALOG_LIMIT,
};
use crate::{
    schema_dictionary::{
        DictionaryColumn, DictionaryObject, DictionaryRule, DictionarySource, MAX_COLUMNS,
        MAX_RULES,
    },
    schema_document::MAX_OBJECTS,
    Result, SchemaDictionary,
};
use mysql_async::prelude::FromValue;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

const EXPRESSION_LIMIT: usize = 4096;
const DEFINITION_LIMIT: usize = 262_144;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MysqlStructureSection {
    Indexes,
    Constraints,
    References,
    Definition,
}

#[derive(Serialize)]
#[serde(tag = "section", rename_all = "snake_case")]
pub enum MysqlStructure {
    Indexes {
        #[serde(flatten)]
        page: MysqlCatalogPage<MysqlIndex>,
    },
    Constraints {
        #[serde(flatten)]
        page: MysqlCatalogPage<MysqlConstraint>,
    },
    References {
        #[serde(flatten)]
        page: MysqlCatalogPage<MysqlIncomingReference>,
    },
    Definition {
        definition: MysqlDefinition,
    },
}

#[derive(Serialize)]
pub struct MysqlDefinition {
    text: String,
    truncated: bool,
}

#[derive(Serialize)]
pub struct MysqlIndex {
    pub(super) name: String,
    pub(super) method: String,
    pub(super) unique: bool,
    pub(super) visible: Option<bool>,
    pub(super) parts: Vec<MysqlIndexPart>,
    #[serde(skip_serializing)]
    pub(super) comment: String,
    #[serde(skip_serializing)]
    pub(super) status: String,
}

#[derive(Serialize)]
pub(super) struct MysqlIndexPart {
    pub(super) column: Option<String>,
    pub(super) expression: Option<MysqlDefinition>,
    pub(super) order: Option<String>,
    pub(super) prefix: Option<u64>,
    cardinality: Option<String>,
    #[serde(skip_serializing)]
    pub(super) expression_digest: Option<String>,
}

#[derive(Serialize)]
pub struct MysqlConstraint {
    name: String,
    kind: String,
    columns: Vec<MysqlKeyColumn>,
    reference: Option<MysqlRelation>,
    on_update: Option<String>,
    on_delete: Option<String>,
    expression: Option<MysqlDefinition>,
    enforced: Option<bool>,
}

#[derive(Serialize)]
pub struct MysqlIncomingReference {
    name: String,
    source: MysqlRelation,
    columns: Vec<MysqlKeyColumn>,
    on_update: Option<String>,
    on_delete: Option<String>,
}

#[derive(Serialize)]
struct MysqlKeyColumn {
    local: String,
    referenced: Option<String>,
}

#[derive(Serialize)]
struct MysqlRelation {
    database: String,
    name: String,
    object: Option<MysqlObject>,
}

impl MysqlManager {
    pub async fn review_dictionary_source(&self, id: &str, database: String, object: Option<String>) -> Result<crate::dictionary_schedule::ReviewedDictionarySource> {
        use crate::dictionary_schedule::{DictionaryScope, ReviewedDictionarySource};
        let session = self.session(id)?;
        let store = self.store.clone();
        let profile_id = session.profile_id.clone();
        let revision = session.profile_revision;
        let credential = tokio::task::spawn_blocking(move || store.mysql_credential_status(&profile_id, revision)).await
            .map_err(|_| "저장된 MySQL 계열 인증 상태를 확인할 수 없습니다.")??;
        if !credential.usable { return Err("예약 실행에는 이 연결의 Windows 저장 암호가 필요합니다.".into()); }
        let document = self.schema_dictionary(id, database.clone(), object.clone()).await?;
        Ok(ReviewedDictionarySource { profile_id: session.profile_id.clone(), revision,
            scope: DictionaryScope::Mysql { database, tunnel: session.tunnel.as_ref().map(crate::ssh_tunnel::DatabaseTunnel::backup_route) },
            object, document })
    }

    pub async fn schema_dictionary(
        &self,
        id: &str,
        database: String,
        table: Option<String>,
    ) -> Result<SchemaDictionary> {
        require_identifier(&database)?;
        if let Some(table) = &table {
            require_identifier(table)?;
        }
        let session = self.session(id)?;
        let store = self.store.clone();
        let profile_id = session.profile_id.clone();
        let profile_revision = session.profile_revision;
        let profile =
            tokio::task::spawn_blocking(move || store.mysql_profile(&profile_id, profile_revision))
                .await
                .map_err(|_| "MySQL 계열 연결 정보를 확인할 수 없습니다.")??;
        let scope = table
            .as_ref()
            .map_or_else(|| database.clone(), |table| format!("{database}.{table}"));
        let maria = session.engine == "MariaDB";
        let objects = self
            .read(id, |connection| {
                Box::pin(async move {
                    read_dictionary(connection, &database, table.as_deref(), maria).await
                })
            })
            .await?;
        Ok(SchemaDictionary { source: DictionarySource {
            engine: session.engine, operation: "mysql.schema.export", connection: profile.settings.name,
            environment: session.environment.clone(), scope, project: session.project_id.clone(), profile: session.profile_id.clone(),
            note: "현재 계정에 공개된 메타데이터를 문서화합니다. 권한에 따라 일부 열이나 규칙이 빠질 수 있습니다.",
        }, objects })
    }

    pub async fn structure(
        &self,
        id: &str,
        database: String,
        table: String,
        section: MysqlStructureSection,
        page: u32,
    ) -> Result<MysqlStructure> {
        require_identifier(&database)?;
        require_identifier(&table)?;
        let offset = u64::from(page) * CATALOG_LIMIT as u64;
        self.read(id, |connection| {
            Box::pin(async move {
                let kind = object_kind(connection, &database, &table).await?;
                match section {
                    MysqlStructureSection::Indexes => Ok(MysqlStructure::Indexes {
                        page: indexes(connection, &database, &table, offset).await?,
                    }),
                    MysqlStructureSection::Constraints => Ok(MysqlStructure::Constraints {
                        page: constraints(connection, &database, &table, offset).await?,
                    }),
                    MysqlStructureSection::References => Ok(MysqlStructure::References {
                        page: incoming(connection, &database, &table, offset).await?,
                    }),
                    MysqlStructureSection::Definition => Ok(MysqlStructure::Definition {
                        definition: definition(connection, &database, &table, &kind).await?,
                    }),
                }
            })
        })
        .await
    }
}

async fn read_dictionary(
    connection: &mut Conn,
    database: &str,
    table: Option<&str>,
    maria: bool,
) -> ReadResult<Vec<DictionaryObject>> {
    let rows: Vec<(String, String, String)> = query(connection,
        "SELECT TABLE_NAME, TABLE_TYPE, COALESCE(LEFT(TABLE_COMMENT, 2049), '') FROM information_schema.TABLES
         WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)
           AND TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED','VIEW','SYSTEM VIEW')
         ORDER BY CAST(TABLE_NAME AS BINARY) LIMIT ?",
        (database, table, MAX_OBJECTS as u64 + 1),
    ).await?;
    if rows.len() > MAX_OBJECTS {
        return Err(ReadError::InvalidQuery(
            "데이터 사전은 512개 객체까지 만들 수 있습니다. 객체를 선택하세요.".into(),
        ));
    }
    if rows.is_empty() {
        return Ok(Vec::new());
    }
    let mut positions = HashMap::new();
    let mut objects: Vec<_> = rows
        .into_iter()
        .enumerate()
        .map(|(index, (name, kind, comment))| {
            positions.insert(name.clone(), index);
            DictionaryObject {
                schema: database.to_owned(),
                name,
                kind: match kind.as_str() {
                    "VIEW" | "SYSTEM VIEW" => "뷰",
                    "SYSTEM VERSIONED" => "시스템 버전 테이블",
                    _ => "테이블",
                },
                comment: if kind.ends_with("VIEW") && comment == "VIEW" {
                    String::new()
                } else {
                    limit_text(comment, 2048)
                },
                ..Default::default()
            }
        })
        .collect();
    let constraints = constraints_for(connection, database, table, 0, MAX_RULES + 1).await?;
    let indexes = indexes_for(connection, database, table, 0, MAX_RULES + 1).await?;
    if constraints.len() + indexes.len() > MAX_RULES {
        return Err(ReadError::InvalidQuery(
            "데이터 사전의 키와 규칙 한도를 넘었습니다. 객체를 선택하세요.".into(),
        ));
    }
    let mut keys = HashMap::new();
    for (owner, entry) in constraints {
        let Some(&index) = positions.get(&owner) else {
            continue;
        };
        if entry.kind == "PRIMARY KEY" {
            for (order, column) in entry.columns.iter().enumerate() {
                keys.insert((index, column.local.clone()), order + 1);
            }
        }
        let mut attributes = Vec::new();
        if !entry.columns.is_empty() {
            attributes.push(
                entry
                    .columns
                    .iter()
                    .map(|column| match &column.referenced {
                        Some(target) => format!("{} → {target}", column.local),
                        None => column.local.clone(),
                    })
                    .collect::<Vec<_>>()
                    .join(", "),
            );
        }
        if let Some(target) = entry.reference {
            let visible = if target.object.is_some() {
                ""
            } else {
                " · 참조 대상 조회 범위 밖"
            };
            attributes.push(format!("{}.{}{visible}", target.database, target.name));
            for (operation, action) in [
                ("ON UPDATE", entry.on_update),
                ("ON DELETE", entry.on_delete),
            ] {
                attributes.push(format!(
                    "{operation} {}",
                    action.as_deref().unwrap_or("미확인")
                ));
            }
        }
        if let Some(expression) = entry.expression {
            attributes.push(document_definition(expression));
        }
        if entry.enforced == Some(false) {
            attributes.push("검사 적용 안 함".into());
        }
        let kind = match entry.kind.as_str() {
            "PRIMARY KEY" => "기본 키",
            "FOREIGN KEY" => "외래 키",
            "UNIQUE" => "고유 키",
            "CHECK" => "검사 제약",
            _ => "제약",
        };
        objects[index].rules.push(DictionaryRule {
            kind,
            name: entry.name,
            detail: attributes.join(" · "),
        });
    }
    for (owner, entry) in indexes {
        let Some(&index) = positions.get(&owner) else {
            continue;
        };
        let parts = entry
            .parts
            .into_iter()
            .map(|part| {
                let mut name = part
                    .column
                    .or_else(|| part.expression.map(document_definition))
                    .unwrap_or_default();
                if let Some(prefix) = part.prefix {
                    name.push_str(&format!("({prefix})"));
                }
                if part.order.as_deref() == Some("D") {
                    name.push_str(" DESC");
                }
                name
            })
            .collect::<Vec<_>>()
            .join(", ");
        let mut flags = vec![entry.method];
        if entry.unique {
            flags.push("고유".into());
        }
        if entry.visible == Some(false) {
            flags.push("비활성 또는 숨김".into());
        }
        flags.push(parts);
        objects[index].rules.push(DictionaryRule {
            kind: "인덱스",
            name: entry.name,
            detail: flags.join(" · "),
        });
    }
    type ColumnRow = (
        String,
        String,
        String,
        String,
        bool,
        Option<String>,
        String,
        String,
        Option<String>,
        String,
    );
    let columns: Vec<ColumnRow> = query(connection,
        "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, LEFT(COLUMN_TYPE, 4097), IS_NULLABLE = 'NO',
                LEFT(COLUMN_DEFAULT, 4097), COALESCE(EXTRA, ''), COALESCE(LEFT(COLUMN_COMMENT, 2049), ''),
                COLLATION_NAME, COALESCE(LEFT(GENERATION_EXPRESSION, 4097), '')
         FROM information_schema.COLUMNS WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)
         ORDER BY CAST(TABLE_NAME AS BINARY), ORDINAL_POSITION LIMIT ?",
        (database, table, MAX_COLUMNS as u64 + 1),
    ).await?;
    if columns.len() > MAX_COLUMNS {
        return Err(ReadError::InvalidQuery(
            "데이터 사전의 열 한도를 넘었습니다. 객체를 선택하세요.".into(),
        ));
    }
    for (
        owner,
        name,
        kind,
        declared_type,
        not_null,
        default,
        extra,
        comment,
        collation,
        generation,
    ) in columns
    {
        let Some(&index) = positions.get(&owner) else {
            continue;
        };
        let key_position = keys.remove(&(index, name.clone()));
        let default = default
            .map(|value| {
                if value.chars().nth(4096).is_some() {
                    limit_text(value, 4096)
                } else {
                    super::diagram::catalog_default(value, &kind, &extra, maria)
                }
            })
            .unwrap_or_default();
        let mut attributes = Vec::new();
        if !extra.is_empty() {
            attributes.push(extra);
        }
        if let Some(collation) = collation {
            attributes.push(collation);
        }
        if !generation.is_empty() {
            attributes.push(limit_text(generation, 4096));
        }
        objects[index].columns.push(DictionaryColumn {
            name,
            declared_type: limit_text(declared_type, 4096),
            not_null,
            default,
            comment: limit_text(comment, 2048),
            key_position,
            attributes: attributes.join(" · "),
        });
    }
    let definition_rows: Vec<(String, String, String, Option<String>)> = query(connection,
        "SELECT TABLE_NAME, 'view' AS rule_type, TABLE_NAME, LEFT(VIEW_DEFINITION, 16385) FROM information_schema.VIEWS
         WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY) AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)
         UNION ALL
         SELECT EVENT_OBJECT_TABLE, 'trigger', TRIGGER_NAME,
                LEFT(CONCAT(ACTION_TIMING, ' ', EVENT_MANIPULATION, ' · ', ACTION_STATEMENT), 16385)
         FROM information_schema.TRIGGERS WHERE CAST(EVENT_OBJECT_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND CAST(EVENT_OBJECT_TABLE AS BINARY) = CAST(COALESCE(?, EVENT_OBJECT_TABLE) AS BINARY)
         ORDER BY 1, 2, 3 LIMIT ?",
        (database, table, database, table, MAX_RULES as u64 + 1),
    ).await?;
    if definition_rows.len() > MAX_RULES {
        return Err(ReadError::InvalidQuery(
            "데이터 사전의 뷰 또는 트리거 한도를 넘었습니다.".into(),
        ));
    }
    for (owner, kind, name, detail) in definition_rows {
        let Some(&index) = positions.get(&owner) else {
            continue;
        };
        objects[index].rules.push(DictionaryRule {
            kind: if kind == "view" {
                "뷰 정의"
            } else {
                "트리거"
            },
            name,
            detail: limit_text(detail.unwrap_or_default(), 16384),
        });
    }
    Ok(objects)
}

fn limit_text(mut value: String, limit: usize) -> String {
    if let Some((end, _)) = value.char_indices().nth(limit) {
        value.truncate(end);
        value.push_str(" … [일부]");
    }
    value
}

fn document_definition(value: MysqlDefinition) -> String {
    if value.truncated {
        format!("{} … [일부]", value.text)
    } else {
        value.text
    }
}

async fn object_kind(connection: &mut Conn, database: &str, table: &str) -> ReadResult<String> {
    let row = connection
        .exec_first::<Row, _, _>(
            "SELECT TABLE_TYPE AS object_kind FROM information_schema.TABLES
             WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
               AND CAST(TABLE_NAME AS BINARY) = CAST(? AS BINARY)
               AND TABLE_TYPE IN ('BASE TABLE','VIEW','SYSTEM VIEW','SYSTEM VERSIONED')",
            (database, table),
        )
        .await?
        .ok_or(ReadError::Missing)?;
    field(&row, "object_kind")
}

async fn catalog_columns(connection: &mut Conn, table: &str) -> ReadResult<Vec<String>> {
    let columns: Vec<(String,)> = query(
        connection,
        "SELECT UPPER(COLUMN_NAME) FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = 'information_schema' AND UPPER(TABLE_NAME) = ?",
        (table,),
    )
    .await?;
    Ok(columns.into_iter().map(|(name,)| name).collect())
}

async fn indexes(
    connection: &mut Conn,
    database: &str,
    table: &str,
    offset: u64,
) -> ReadResult<MysqlCatalogPage<MysqlIndex>> {
    let rows = indexes_for(connection, database, Some(table), offset, CATALOG_LIMIT + 1).await?;
    Ok(MysqlCatalogPage::new(
        rows.into_iter().map(|(_, index)| index).collect(),
    ))
}

async fn indexes_for(
    connection: &mut Conn,
    database: &str,
    table: Option<&str>,
    offset: u64,
    limit: usize,
) -> ReadResult<Vec<(String, MysqlIndex)>> {
    let rows = index_groups(connection,
        "CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY) AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)",
        vec![Value::from(database), table.map_or(Value::NULL, Value::from)], offset, limit).await?;
    Ok(rows.into_iter().map(|(_, table, index)| (table, index)).collect())
}

pub(super) async fn index_groups(
    connection: &mut Conn,
    scope: &str,
    mut parameters: Vec<Value>,
    offset: u64,
    limit: usize,
) -> ReadResult<Vec<(String, String, MysqlIndex)>> {
    let fields = catalog_columns(connection, "STATISTICS").await?;
    let has = |name| fields.iter().any(|column| column == name);
    let expression = if has("EXPRESSION") {
        "s.EXPRESSION"
    } else {
        "NULL"
    };
    let visible = if has("IS_VISIBLE") {
        "s.IS_VISIBLE = 'YES'"
    } else if has("IGNORED") {
        "s.IGNORED = 'NO'"
    } else {
        "NULL"
    };
    let sql = format!(
        "SELECT s.TABLE_SCHEMA AS schema_name, s.TABLE_NAME AS object_name, s.INDEX_NAME AS index_name, s.INDEX_TYPE AS method, s.NON_UNIQUE = 0 AS unique_key,
                s.COLUMN_NAME AS column_name, s.COLLATION AS sort_order, s.SUB_PART AS prefix_length,
                CAST(s.CARDINALITY AS CHAR) AS cardinality,
                LEFT({expression}, {EXPRESSION_LIMIT}) AS expression_text,
                COALESCE(CHAR_LENGTH({expression}) > {EXPRESSION_LIMIT}, 0) AS expression_cut,
                SHA2({expression}, 256) AS expression_digest, s.INDEX_COMMENT AS index_comment, s.COMMENT AS index_status,
                {visible} AS visible
         FROM information_schema.STATISTICS s
         JOIN (
           SELECT DISTINCT CAST(TABLE_SCHEMA AS BINARY) AS schema_key, CAST(TABLE_NAME AS BINARY) AS table_key,
                           CAST(INDEX_NAME AS BINARY) AS index_key FROM information_schema.STATISTICS
           WHERE {scope}
           ORDER BY schema_key, table_key, index_key LIMIT ? OFFSET ?
         ) page ON page.schema_key = CAST(s.TABLE_SCHEMA AS BINARY) AND page.table_key = CAST(s.TABLE_NAME AS BINARY)
                AND page.index_key = CAST(s.INDEX_NAME AS BINARY)
         ORDER BY page.schema_key, page.table_key, page.index_key, s.SEQ_IN_INDEX"
    );
    parameters.extend([Value::from(limit as u64), Value::from(offset)]);
    let rows = connection
        .exec::<Row, _, _>(sql, Params::Positional(parameters))
        .await?;
    let mut output: Vec<(String, String, MysqlIndex)> = Vec::new();
    for row in rows {
        let schema: String = field(&row, "schema_name")?;
        let owner: String = field(&row, "object_name")?;
        let name: String = field(&row, "index_name")?;
        if output
            .last()
            .is_none_or(|(database, table, index)| *database != schema || *table != owner || index.name != name)
        {
            output.push((
                schema, owner,
                MysqlIndex {
                    name,
                    method: field(&row, "method")?,
                    unique: field(&row, "unique_key")?,
                    visible: field(&row, "visible")?,
                    parts: Vec::new(),
                    comment: field(&row, "index_comment")?,
                    status: field(&row, "index_status")?,
                },
            ));
        }
        output
            .last_mut()
            .ok_or(ReadError::Shape)?
            .2
            .parts
            .push(MysqlIndexPart {
                column: field(&row, "column_name")?,
                expression: expression_fragment(&row)?,
                order: field(&row, "sort_order")?,
                prefix: field(&row, "prefix_length")?,
                cardinality: field(&row, "cardinality")?,
                expression_digest: field(&row, "expression_digest")?,
            });
    }
    Ok(output)
}

pub(super) async fn verify_model_indexes(
    connection: &mut Conn,
    database: &str,
    table: &str,
    expected: &[crate::model_ddl_export::CreatedIndex],
) -> ReadResult<()> {
    if expected.is_empty() {
        return Ok(());
    }
    let actual = indexes_for(connection, database, Some(table), 0, CATALOG_LIMIT).await?;
    for index in expected {
        let found = actual.iter().any(|(_, observed)| {
            observed.name == index.name && observed.method == "BTREE" && observed.unique == index.unique
                && observed.visible != Some(false) && observed.parts.len() == index.columns.len()
                && observed.parts.iter().zip(&index.columns).all(|(part, (name, descending))| {
                    part.column.as_ref() == Some(name) && part.prefix.is_none() && part.expression.is_none()
                        && part.order.as_deref() == Some(if *descending { "D" } else { "A" })
                })
        });
        if !found {
            return Err(ReadError::InvalidQuery(format!("{} 인덱스를 검토한 정의와 대조할 수 없습니다.", index.name)));
        }
    }
    Ok(())
}

async fn constraints(
    connection: &mut Conn,
    database: &str,
    table: &str,
    offset: u64,
) -> ReadResult<MysqlCatalogPage<MysqlConstraint>> {
    let rows =
        constraints_for(connection, database, Some(table), offset, CATALOG_LIMIT + 1).await?;
    Ok(MysqlCatalogPage::new(
        rows.into_iter().map(|(_, constraint)| constraint).collect(),
    ))
}

async fn constraints_for(
    connection: &mut Conn,
    database: &str,
    table: Option<&str>,
    offset: u64,
    limit: usize,
) -> ReadResult<Vec<(String, MysqlConstraint)>> {
    let fields = catalog_columns(connection, "CHECK_CONSTRAINTS").await?;
    let table_scoped_checks = fields.iter().any(|name| name == "TABLE_NAME");
    let check_table = if table_scoped_checks {
        "AND CAST(ch.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)"
    } else {
        ""
    };
    let check_join = if fields.is_empty() {
        String::new()
    } else {
        format!(
            "LEFT JOIN information_schema.CHECK_CONSTRAINTS ch ON c.CONSTRAINT_TYPE = 'CHECK'
             AND CAST(ch.CONSTRAINT_SCHEMA AS BINARY) = CAST(c.CONSTRAINT_SCHEMA AS BINARY)
             AND CAST(ch.CONSTRAINT_NAME AS BINARY) = CAST(c.CONSTRAINT_NAME AS BINARY) {check_table}"
        )
    };
    let expression = if fields.is_empty() {
        "NULL"
    } else {
        "ch.CHECK_CLAUSE"
    };
    let enforced = if catalog_columns(connection, "TABLE_CONSTRAINTS")
        .await?
        .iter()
        .any(|name| name == "ENFORCED")
    {
        "CASE WHEN CONSTRAINT_TYPE = 'CHECK' THEN ENFORCED = 'YES' END"
    } else {
        "NULL"
    };
    // MariaDB can make KEY_COLUMN_USAGE and table-scoped CHECK_CONSTRAINTS
    // visible to a read-only account while hiding rows from TABLE_CONSTRAINTS.
    let check_candidates = if table_scoped_checks {
        "UNION ALL
         SELECT CONSTRAINT_SCHEMA, CONSTRAINT_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, 'CHECK', NULL
         FROM information_schema.CHECK_CONSTRAINTS
         WHERE CAST(CONSTRAINT_SCHEMA AS BINARY) = CAST(? AS BINARY)
           AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)"
    } else {
        ""
    };
    let sql = format!(
        "SELECT c.TABLE_NAME AS object_name, c.CONSTRAINT_NAME AS constraint_name, c.CONSTRAINT_TYPE AS constraint_kind, c.enforced_check,
                k.COLUMN_NAME AS local_column, k.REFERENCED_COLUMN_NAME AS referenced_column,
                k.REFERENCED_TABLE_SCHEMA AS link_database, k.REFERENCED_TABLE_NAME AS link_name,
                link_info.TABLE_TYPE AS link_type, link_info.ENGINE AS link_engine,
                r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule,
                LEFT({expression}, {EXPRESSION_LIMIT}) AS expression_text,
                COALESCE(CHAR_LENGTH({expression}) > {EXPRESSION_LIMIT}, 0) AS expression_cut
         FROM (
           SELECT CONSTRAINT_SCHEMA, TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE,
                  MAX(enforced_check) AS enforced_check
           FROM (
             SELECT CAST(CONSTRAINT_SCHEMA AS BINARY) AS CONSTRAINT_SCHEMA,
                    CAST(TABLE_SCHEMA AS BINARY) AS TABLE_SCHEMA, CAST(TABLE_NAME AS BINARY) AS TABLE_NAME,
                    CAST(CONSTRAINT_NAME AS BINARY) AS CONSTRAINT_NAME, CONSTRAINT_TYPE,
                    {enforced} AS enforced_check
             FROM information_schema.TABLE_CONSTRAINTS
             WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
               AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)
             UNION ALL
             SELECT CONSTRAINT_SCHEMA, TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME,
                    CASE WHEN REFERENCED_TABLE_NAME IS NOT NULL THEN 'FOREIGN KEY'
                         WHEN CONSTRAINT_NAME = 'PRIMARY' THEN 'PRIMARY KEY' ELSE 'UNIQUE' END,
                    NULL
             FROM information_schema.KEY_COLUMN_USAGE
             WHERE CAST(TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
               AND CAST(TABLE_NAME AS BINARY) = CAST(COALESCE(?, TABLE_NAME) AS BINARY)
             {check_candidates}
           ) candidates
           GROUP BY CONSTRAINT_SCHEMA, TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE
           ORDER BY TABLE_NAME, CONSTRAINT_NAME, CONSTRAINT_TYPE LIMIT ? OFFSET ?
         ) c
         LEFT JOIN information_schema.KEY_COLUMN_USAGE k
           ON CAST(k.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
           AND CAST(k.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
           AND CAST(k.CONSTRAINT_NAME AS BINARY) = CAST(c.CONSTRAINT_NAME AS BINARY)
           AND ((c.CONSTRAINT_TYPE = 'FOREIGN KEY' AND k.REFERENCED_TABLE_NAME IS NOT NULL)
             OR (c.CONSTRAINT_TYPE IN ('PRIMARY KEY','UNIQUE') AND k.REFERENCED_TABLE_NAME IS NULL))
         {check_join}
         {RULE_JOIN}
         LEFT JOIN information_schema.TABLES link_info
           ON CAST(link_info.TABLE_SCHEMA AS BINARY) = CAST(k.REFERENCED_TABLE_SCHEMA AS BINARY)
           AND CAST(link_info.TABLE_NAME AS BINARY) = CAST(k.REFERENCED_TABLE_NAME AS BINARY)
         ORDER BY CAST(c.TABLE_NAME AS BINARY), CAST(c.CONSTRAINT_NAME AS BINARY), c.CONSTRAINT_TYPE, k.ORDINAL_POSITION"
    );
    let mut parameters = vec![
        Value::from(database),
        Value::from(table),
        Value::from(database),
        Value::from(table),
    ];
    if table_scoped_checks {
        parameters.extend([Value::from(database), Value::from(table)]);
    }
    parameters.extend([Value::UInt(limit as u64), Value::UInt(offset)]);
    let rows = connection
        .exec::<Row, _, _>(sql, Params::Positional(parameters))
        .await?;
    let mut output: Vec<(String, MysqlConstraint)> = Vec::new();
    for row in rows {
        let owner: String = field(&row, "object_name")?;
        let name: String = field(&row, "constraint_name")?;
        let kind: String = field(&row, "constraint_kind")?;
        if output
            .last()
            .is_none_or(|(table, item)| *table != owner || item.name != name || item.kind != kind)
        {
            output.push((
                owner,
                MysqlConstraint {
                    name,
                    kind,
                    columns: Vec::new(),
                    reference: relation(&row)?,
                    on_update: field(&row, "update_rule")?,
                    on_delete: field(&row, "delete_rule")?,
                    expression: expression_fragment(&row)?,
                    enforced: field(&row, "enforced_check")?,
                },
            ));
        }
        if let Some(column) = key_column(&row)? {
            output
                .last_mut()
                .ok_or(ReadError::Shape)?
                .1
                .columns
                .push(column);
        }
    }
    Ok(output)
}

pub(super) const RULE_JOIN: &str = "LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
    ON CAST(r.CONSTRAINT_SCHEMA AS BINARY) = CAST(k.CONSTRAINT_SCHEMA AS BINARY)
    AND CAST(r.TABLE_NAME AS BINARY) = CAST(k.TABLE_NAME AS BINARY)
    AND CAST(r.CONSTRAINT_NAME AS BINARY) = CAST(k.CONSTRAINT_NAME AS BINARY)
    AND k.REFERENCED_TABLE_NAME IS NOT NULL";

async fn incoming(
    connection: &mut Conn,
    database: &str,
    table: &str,
    offset: u64,
) -> ReadResult<MysqlCatalogPage<MysqlIncomingReference>> {
    let sql = format!(
        "SELECT k.CONSTRAINT_NAME AS constraint_name, k.COLUMN_NAME AS local_column,
                k.REFERENCED_COLUMN_NAME AS referenced_column,
                k.TABLE_SCHEMA AS link_database, k.TABLE_NAME AS link_name,
                link_info.TABLE_TYPE AS link_type, link_info.ENGINE AS link_engine,
                r.UPDATE_RULE AS update_rule, r.DELETE_RULE AS delete_rule
         FROM (
           SELECT DISTINCT CAST(TABLE_SCHEMA AS BINARY) AS schema_key, CAST(TABLE_NAME AS BINARY) AS table_key,
                           CAST(CONSTRAINT_NAME AS BINARY) AS constraint_key
           FROM information_schema.KEY_COLUMN_USAGE
           WHERE CAST(REFERENCED_TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
             AND CAST(REFERENCED_TABLE_NAME AS BINARY) = CAST(? AS BINARY)
           ORDER BY schema_key, table_key, constraint_key LIMIT 101 OFFSET ?
         ) page
         JOIN information_schema.KEY_COLUMN_USAGE k
           ON CAST(k.TABLE_SCHEMA AS BINARY) = page.schema_key
           AND CAST(k.TABLE_NAME AS BINARY) = page.table_key
           AND CAST(k.CONSTRAINT_NAME AS BINARY) = page.constraint_key
           AND k.REFERENCED_TABLE_NAME IS NOT NULL
         {RULE_JOIN}
         LEFT JOIN information_schema.TABLES link_info
           ON CAST(link_info.TABLE_SCHEMA AS BINARY) = page.schema_key
           AND CAST(link_info.TABLE_NAME AS BINARY) = page.table_key
         ORDER BY page.schema_key, page.table_key, page.constraint_key, k.ORDINAL_POSITION"
    );
    let rows = connection
        .exec::<Row, _, _>(sql, (database, table, offset))
        .await?;
    let mut output: Vec<MysqlIncomingReference> = Vec::new();
    for row in rows {
        let name: String = field(&row, "constraint_name")?;
        let source = relation(&row)?.ok_or(ReadError::Shape)?;
        if output.last().is_none_or(|item| {
            item.name != name
                || item.source.database != source.database
                || item.source.name != source.name
        }) {
            output.push(MysqlIncomingReference {
                name,
                source,
                columns: Vec::new(),
                on_update: field(&row, "update_rule")?,
                on_delete: field(&row, "delete_rule")?,
            });
        }
        let column = key_column(&row)?.ok_or(ReadError::Shape)?;
        output
            .last_mut()
            .ok_or(ReadError::Shape)?
            .columns
            .push(column);
    }
    Ok(MysqlCatalogPage::new(output))
}

async fn definition(
    connection: &mut Conn,
    database: &str,
    table: &str,
    kind: &str,
) -> ReadResult<MysqlDefinition> {
    let view = kind.ends_with("VIEW");
    let object_type = if view { "VIEW" } else { "TABLE" };
    let sql = format!(
        "SHOW CREATE {object_type} {}.{}",
        quoted(database),
        quoted(table)
    );
    let row = connection
        .query_first::<Row, _>(sql)
        .await
        .map_err(|error| match &error {
            Error::Server(error) if view && matches!(error.code, 1044 | 1142 | 1143 | 1227) => {
                ReadError::InvalidQuery(
                    "뷰의 생성 SQL을 읽으려면 해당 뷰의 SHOW VIEW 권한이 필요합니다.".into(),
                )
            }
            _ => ReadError::Server(error),
        })?
        .ok_or(ReadError::Missing)?;
    let mut text = row
        .get_opt::<String, _>(1)
        .ok_or(ReadError::Shape)?
        .map_err(|_| ReadError::Shape)?;
    let boundary = text
        .char_indices()
        .nth(DEFINITION_LIMIT)
        .map(|(index, _)| index);
    if let Some(index) = boundary {
        text.truncate(index);
    }
    Ok(MysqlDefinition {
        text,
        truncated: boundary.is_some(),
    })
}

fn field<T: FromValue>(row: &Row, name: &str) -> ReadResult<T> {
    row.get_opt(name)
        .ok_or(ReadError::Shape)?
        .map_err(|_| ReadError::Shape)
}

fn expression_fragment(row: &Row) -> ReadResult<Option<MysqlDefinition>> {
    let Some(text) = field::<Option<String>>(row, "expression_text")? else {
        return Ok(None);
    };
    Ok(Some(MysqlDefinition {
        text,
        truncated: field(row, "expression_cut")?,
    }))
}

fn key_column(row: &Row) -> ReadResult<Option<MysqlKeyColumn>> {
    let Some(local) = field::<Option<String>>(row, "local_column")? else {
        return Ok(None);
    };
    Ok(Some(MysqlKeyColumn {
        local,
        referenced: field(row, "referenced_column")?,
    }))
}

fn relation(row: &Row) -> ReadResult<Option<MysqlRelation>> {
    let (Some(database), Some(name)) = (
        field::<Option<String>>(row, "link_database")?,
        field::<Option<String>>(row, "link_name")?,
    ) else {
        return Ok(None);
    };
    let object = match field::<Option<String>>(row, "link_type")? {
        Some(kind) => Some(MysqlObject {
            name: name.clone(),
            kind,
            engine: field(row, "link_engine")?,
        }),
        None => None,
    };
    Ok(Some(MysqlRelation {
        database,
        name,
        object,
    }))
}

use super::{
    catalog_offset, query, require_identifier, MysqlCatalogPage, MysqlManager, CATALOG_LIMIT,
};
use crate::{relational_object_search::ObjectKind, Result};
use mysql_async::{Params, Value};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MysqlObjectSearch {
    schema: Option<String>,
    field: SearchField,
    kind: Option<ObjectKind>,
    term: String,
    page: u32,
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum SearchField {
    Name,
    Column,
    Comment,
    Definition,
}

#[derive(Serialize)]
pub struct MysqlObjectSearchHit {
    schema: String,
    name: String,
    kind: ObjectKind,
    table_type: String,
    engine: Option<String>,
}

impl MysqlManager {
    pub async fn search_objects(
        &self,
        id: &str,
        input: MysqlObjectSearch,
    ) -> Result<MysqlCatalogPage<MysqlObjectSearchHit>> {
        let (sql, bindings) = search_query(input)?;
        self.read(id, |connection| {
            Box::pin(async move {
                let rows: Vec<(String, String, String, Option<String>)> =
                    query(connection, &sql, Params::Positional(bindings)).await?;
                let items = rows
                    .into_iter()
                    .map(|(schema, name, table_type, engine)| {
                        let kind = if table_type.ends_with("VIEW") {
                            ObjectKind::View
                        } else {
                            ObjectKind::Table
                        };
                        MysqlObjectSearchHit {
                            schema,
                            name,
                            kind,
                            table_type,
                            engine,
                        }
                    })
                    .collect();
                Ok(MysqlCatalogPage::new(items))
            })
        })
        .await
    }
}

fn search_query(input: MysqlObjectSearch) -> Result<(String, Vec<Value>)> {
    let term = input.term.trim();
    let offset = catalog_offset(term, input.page)?;
    if term.is_empty() && (!matches!(input.field, SearchField::Name) || input.kind.is_none()) {
        return Err("검색어를 입력하세요.".into());
    }
    let types = match input.kind {
        None => "('BASE TABLE','SYSTEM VERSIONED','VIEW','SYSTEM VIEW')",
        Some(ObjectKind::Table) => "('BASE TABLE','SYSTEM VERSIONED')",
        Some(ObjectKind::View) => "('VIEW','SYSTEM VIEW')",
        Some(ObjectKind::MaterializedView) => {
            return Err("MySQL과 MariaDB의 객체 종류를 확인하세요.".into())
        }
    };
    let mut sql = format!(
        "SELECT t.TABLE_SCHEMA, t.TABLE_NAME, t.TABLE_TYPE, t.ENGINE
        FROM information_schema.TABLES t WHERE t.TABLE_TYPE IN {types}"
    );
    let mut bindings = Vec::new();

    if let Some(schema) = input.schema {
        require_identifier(&schema)?;
        sql.push_str(" AND CAST(t.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)");
        bindings.push(Value::from(schema));
    }

    const COLUMNS: &str = "SELECT 1 FROM information_schema.COLUMNS c
        WHERE CAST(c.TABLE_SCHEMA AS BINARY) = CAST(t.TABLE_SCHEMA AS BINARY)
          AND CAST(c.TABLE_NAME AS BINARY) = CAST(t.TABLE_NAME AS BINARY)";
    match input.field {
        SearchField::Name if term.is_empty() => {}
        SearchField::Name => {
            sql.push_str(" AND LOCATE(?, t.TABLE_NAME) > 0");
            bindings.push(Value::from(term));
        }
        SearchField::Column => {
            sql.push_str(&format!(
                " AND EXISTS ({COLUMNS} AND LOCATE(?, c.COLUMN_NAME) > 0)"
            ));
            bindings.push(Value::from(term));
        }
        SearchField::Comment => {
            sql.push_str(&format!(
                " AND ((t.TABLE_TYPE IN ('BASE TABLE','SYSTEM VERSIONED')
                AND LOCATE(?, t.TABLE_COMMENT) > 0)
                OR EXISTS ({COLUMNS} AND LOCATE(?, c.COLUMN_COMMENT) > 0))"
            ));
            bindings.extend([Value::from(term), Value::from(term)]);
        }
        SearchField::Definition => {
            sql.push_str(
                " AND t.TABLE_TYPE IN ('VIEW','SYSTEM VIEW')
                AND EXISTS (SELECT 1 FROM information_schema.VIEWS v
                  WHERE CAST(v.TABLE_SCHEMA AS BINARY) = CAST(t.TABLE_SCHEMA AS BINARY)
                    AND CAST(v.TABLE_NAME AS BINARY) = CAST(t.TABLE_NAME AS BINARY)
                    AND LOCATE(?, v.VIEW_DEFINITION) > 0)",
            );
            bindings.push(Value::from(term));
        }
    }
    sql.push_str(
        " ORDER BY CAST(t.TABLE_SCHEMA AS BINARY), CAST(t.TABLE_NAME AS BINARY) LIMIT ? OFFSET ?",
    );
    bindings.extend([Value::from((CATALOG_LIMIT + 1) as u64), Value::from(offset)]);
    Ok((sql, bindings))
}

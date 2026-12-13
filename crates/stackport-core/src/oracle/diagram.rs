use super::{
    catalog::{decode_column, ident, rows},
    query_error, Manager,
};
use crate::{
    model_ddl_export::oracle_generation::COMMENT_BYTES,
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::ModelIdentity,
    ForeignKeyInfo, Result,
};
use oracledb::{Connection, Row, ToDbValue};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};

mod model_metadata;

const SCOPE: &str = include_str!("diagram_scope.sql");
const TABLE_LIMIT: usize = 150;
const COLUMN_LIMIT: usize = 16_000;
const LINK_LIMIT: usize = 4_000;
const CHANGED: &str = "Oracle 테이블 정의가 달라졌습니다. 관계도를 새로고침하세요.";

#[derive(Serialize)]
pub struct OracleDiagramTable {
    id: i64,
    source: Source,
    label: String,
    #[serde(flatten)]
    table: DiagramTable,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    reference_states: BTreeMap<i64, ReferenceState>,
    unmodeled_options: usize,
    #[serde(skip_serializing_if = "is_false")]
    unknown_primary_key: bool,
    #[serde(skip_serializing_if = "is_false")]
    unknown_checks: bool,
}

#[derive(Serialize)]
struct Source {
    schema: String,
    name: String,
}

#[derive(Serialize)]
struct ReferenceState {
    disabled: bool,
    validated: bool,
    #[serde(skip_serializing_if = "is_false")]
    unmodeled: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl Manager {
    pub async fn model_baseline(
        &self,
        id: &str,
        project_id: &str,
        schema: String,
    ) -> Result<Vec<OracleDiagramTable>> {
        let profile = self.session(id)?.profile.clone();
        if profile.project_id != project_id {
            return Err("같은 프로젝트에서 연결된 Oracle 데이터베이스를 선택하세요.".into());
        }
        let store = self.store.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let saved = store.oracle_profile(&profile.id, profile.revision)?;
            if crate::workspace_resume::active_project_name(&store.connect()?, &profile.project_id)?
                .is_none()
                || saved.project_id != profile.project_id
                || saved.settings != profile.settings
            {
                return Err("현재 프로젝트의 Oracle 연결을 다시 여세요.".into());
            }
            Ok(())
        })
        .await
        .map_err(|_| "Oracle 연결 설정을 읽을 수 없습니다.")??;
        self.schema_diagram(id, schema, None).await
    }

    pub async fn schema_diagram(
        &self,
        id: &str,
        schema: String,
        object: Option<i64>,
    ) -> Result<Vec<OracleDiagramTable>> {
        if schema.trim().is_empty()
            || schema.len() > 128
            || schema.chars().any(char::is_control)
            || object.is_some_and(|id| id <= 0)
        {
            return Err("관계도를 열 Oracle 스키마와 테이블을 확인하세요.".into());
        }
        self.read(id, move |connection| {
            read_diagram(connection, &schema, object)
        })
        .await
    }
}

fn read_diagram(
    connection: &Connection,
    schema: &str,
    object: Option<i64>,
) -> Result<Vec<OracleDiagramTable>> {
    let parameters: &[&dyn ToDbValue] = &[&schema, &object];
    let table_rows = rows(
        connection,
        &format!(
            "{SCOPE} SELECT object_id, owner, table_name, unmodeled FROM graph_tables
        ORDER BY CASE WHEN owner = (SELECT schema_name FROM requested) THEN 0 ELSE 1 END,
            owner, table_name, object_id FETCH FIRST {} ROWS ONLY",
            TABLE_LIMIT + 1
        ),
        parameters,
    )?;
    if table_rows.is_empty() && object.is_some() {
        return Err("선택한 Oracle 테이블을 현재 스키마에서 찾을 수 없습니다.".into());
    }
    if table_rows.len() > TABLE_LIMIT {
        return Err(if object.is_some() {
            "선택한 Oracle 테이블과 직접 연결된 테이블이 150개를 넘습니다."
        } else {
            "Oracle 관계도 범위의 테이블이 150개를 넘습니다. 객체 탐색에서 테이블을 선택한 뒤 선택 테이블 범위로 여세요."
        }.into());
    }
    let mut tables = table_rows
        .iter()
        .map(new_table)
        .collect::<Result<Vec<_>>>()?;
    if tables.is_empty() {
        return Ok(tables);
    }
    let table_index = tables
        .iter()
        .enumerate()
        .map(|(position, table)| (table.id, position))
        .collect::<HashMap<_, _>>();
    let column_rows = rows(connection, &format!(
        "{SCOPE}, primary_fields AS (
            SELECT k.owner, k.table_name, k.constraint_name, cc.column_name, cc.position
            FROM graph_tables t
            JOIN all_constraints k ON k.owner = t.owner AND k.table_name = t.table_name
                AND k.constraint_type = 'P' AND k.status = 'ENABLED'
            JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
        )
        SELECT c.column_name, c.data_type, c.nullable, c.identity_column,
            c.data_precision, c.data_scale, c.char_length, c.char_used, c.data_length,
            t.object_id, c.data_type_owner, p.constraint_name, p.position, cm.comments, c.virtual_column,
            c.default_on_null, ic.generation_type, ic.identity_options
        FROM graph_tables t
        JOIN all_tab_cols c ON c.owner = t.owner AND c.table_name = t.table_name
        LEFT JOIN primary_fields p ON p.owner = c.owner AND p.table_name = c.table_name AND p.column_name = c.column_name
        LEFT JOIN all_col_comments cm ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
        LEFT JOIN all_tab_identity_cols ic ON ic.owner = c.owner AND ic.table_name = c.table_name AND ic.column_name = c.column_name
        WHERE c.column_id IS NOT NULL AND c.hidden_column = 'NO'
        ORDER BY t.object_id, c.column_id FETCH FIRST {} ROWS ONLY", COLUMN_LIMIT + 1
    ), parameters)?;
    if column_rows.len() > COLUMN_LIMIT {
        return Err("Oracle 관계도 범위의 열이 16,000개를 넘습니다.".into());
    }
    for row in &column_rows {
        let id = row.get::<i64>(9).map_err(query_error)?;
        let table = &mut tables[*table_index.get(&id).ok_or(CHANGED)?].table;
        let column = decode_column(row)?;
        let position = row
            .get::<Option<i64>>(12)
            .map_err(query_error)?
            .unwrap_or_default();
        if position > 0 && table.primary_key_name.is_none() {
            table.primary_key_name = row.get(11).map_err(query_error)?;
        }
        let declared_type = match row.get::<Option<&str>>(10).map_err(query_error)? {
            Some(owner) => format!("{}.{}", ident(owner), ident(&column.native_type)),
            None => column.data_type,
        };
        let comment = row.get::<Option<String>>(13).map_err(query_error)?;
        let supported_comment = comment
            .as_ref()
            .is_none_or(|text| text.len() <= COMMENT_BYTES && !text.contains('\0'));
        let generation = row.get::<Option<&str>>(16).map_err(query_error)?;
        let identity = match generation {
            Some("ALWAYS") => Some(ModelIdentity::Always),
            Some("BY DEFAULT" | "BY DEFAULT ON NULL") => Some(ModelIdentity::ByDefault),
            _ => None,
        };
        let on_null = row.get::<Option<&str>>(15).map_err(query_error)? == Some("YES");
        let virtual_column = row.get::<&str>(14).map_err(query_error)? == "YES";
        let identity_options = row.get::<Option<&str>>(17).map_err(query_error)?;
        let unmodeled_identity = column.identity
            && (identity.is_none()
                || generation == Some("BY DEFAULT ON NULL")
                || !identity_options.is_some_and(model_metadata::standard_identity_options));
        let unmodeled = !supported_comment || on_null || virtual_column || unmodeled_identity;
        table.columns.push(DiagramColumn {
            name: column.name,
            declared_type,
            not_null: !column.nullable,
            primary_key_position: position,
            default_sql: None,
            comment: comment.filter(|_| supported_comment),
            has_unmodeled_options: unmodeled.then_some(true),
            identity,
        });
    }
    if tables.iter().any(|table| table.table.columns.is_empty()) {
        return Err(CHANGED.into());
    }
    model_metadata::read(connection, parameters, &mut tables, &table_index)?;

    let link_rows = rows(
        connection,
        &format!(
            "{SCOPE}
        SELECT t.object_id, DENSE_RANK() OVER (ORDER BY k.owner, k.constraint_name),
            k.constraint_name, dst.object_id, src.column_name, src.position, dst_col.column_name,
            k.delete_rule, k.status, k.validated, k.deferrable,
            k.parent_status, k.parent_validated, k.parent_deferrable
        FROM associated_keys k
        JOIN graph_tables t ON t.owner = k.owner AND t.table_name = k.table_name
        JOIN all_cons_columns src ON src.owner = k.owner AND src.constraint_name = k.constraint_name
        LEFT JOIN graph_tables dst ON dst.owner = k.r_owner AND dst.table_name = k.target_name
        LEFT JOIN all_cons_columns dst_col ON dst_col.owner = dst.owner
            AND dst_col.constraint_name = k.r_constraint_name AND dst_col.position = src.position
        ORDER BY t.object_id, k.owner, k.constraint_name, src.position FETCH FIRST {} ROWS ONLY",
            LINK_LIMIT + 1
        ),
        parameters,
    )?;
    if link_rows.len() > LINK_LIMIT {
        return Err("Oracle 관계도 범위의 외래 키 열 대응이 4,000개를 넘습니다.".into());
    }
    for row in &link_rows {
        let id = row.get::<i64>(0).map_err(query_error)?;
        let table = &mut tables[*table_index.get(&id).ok_or(CHANGED)?];
        let target = row
            .get::<Option<i64>>(3)
            .map_err(query_error)?
            .filter(|id| table_index.contains_key(id));
        let key = row.get::<i64>(1).map_err(query_error)?;
        let position = row.get::<i64>(5).map_err(query_error)?;
        let to_column = row.get::<Option<String>>(6).map_err(query_error)?;
        let disabled = row.get::<&str>(8).map_err(query_error)? == "DISABLED";
        let validated = row.get::<&str>(9).map_err(query_error)? == "VALIDATED";
        let unmodeled = !validated
            || row.get::<&str>(10).map_err(query_error)? != "NOT DEFERRABLE"
            || row.get::<Option<&str>>(11).map_err(query_error)? != Some("ENABLED")
            || row.get::<Option<&str>>(12).map_err(query_error)? != Some("VALIDATED")
            || row.get::<Option<&str>>(13).map_err(query_error)? != Some("NOT DEFERRABLE");
        table.reference_states.entry(key).or_insert(ReferenceState {
            disabled,
            validated,
            unmodeled,
        });
        table.table.foreign_keys.push(ForeignKeyInfo {
            id: key,
            sequence: position - 1,
            target_table: target.map_or_else(|| format!("missing:{key}"), |id| id.to_string()),
            from_column: row.get(4).map_err(query_error)?,
            to_column: to_column.filter(|_| target.is_some()),
            on_delete: row.get(7).map_err(query_error)?,
            on_update: "NO ACTION".into(),
            name: Some(row.get(2).map_err(query_error)?),
        });
    }
    Ok(tables)
}

fn new_table(row: &Row) -> Result<OracleDiagramTable> {
    let id = row.get::<i64>(0).map_err(query_error)?;
    let source = Source {
        schema: row.get(1).map_err(query_error)?,
        name: row.get(2).map_err(query_error)?,
    };
    Ok(OracleDiagramTable {
        id,
        label: format!("{}.{}", ident(&source.schema), ident(&source.name)),
        source,
        table: DiagramTable {
            name: id.to_string(),
            columns: Vec::new(),
            foreign_keys: Vec::new(),
            primary_key_name: None,
            constraints: Vec::new(),
            unmodeled_unique_keys: 0,
            indexes: Vec::new(),
            unmodeled_indexes: 0,
        },
        reference_states: BTreeMap::new(),
        unmodeled_options: usize::from(row.get::<i64>(3).map_err(query_error)? != 0),
        unknown_primary_key: false,
        unknown_checks: false,
    })
}

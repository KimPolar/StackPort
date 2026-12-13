use super::{catalog::{get, ident, type_display}, profiles::valid_identifier, query_error, required_text, Manager, Session, SqlClient};
use crate::{
    model_ddl::{DdlConstraint, DdlIndex, DdlIndexColumn},
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelIdentity, DEFAULT_SQL_LIMIT},
    ForeignKeyInfo, Result,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::sync::Arc;
use tiberius::{Row, ToSql};

const SQL: &str = include_str!("diagram.sql");
const TABLE_LIMIT: i32 = 150;
const COLUMN_LIMIT: i32 = 16_000;
const REFERENCE_LIMIT: i32 = 4_000;
const DEFINITION_LIMIT: i32 = 4_096;
const OBJECT_LIMIT: i32 = 16_000;
const MODEL_SCOPES: &str = "
SELECT DB_NAME(), scope.schema_name, scope.object_name
FROM (SELECT 1 AS row_id) AS context
OUTER APPLY (
    SELECT TOP (@P2) s.name AS schema_name, o.name AS object_name
    FROM sys.schemas AS s
    LEFT JOIN sys.objects AS o ON o.schema_id = s.schema_id
    WHERE (@P1 IS NULL OR s.name = @P1) AND s.name NOT IN (N'sys', N'INFORMATION_SCHEMA')
      AND HAS_PERMS_BY_NAME(QUOTENAME(s.name), 'SCHEMA', 'VIEW DEFINITION') = 1
    ORDER BY s.name, o.name, o.object_id
) AS scope;";

#[derive(Serialize)]
pub struct SqlServerDiagramTable {
    pub(crate) id: i32,
    pub(crate) source: DiagramSource,
    label: String,
    #[serde(flatten)]
    pub(crate) table: DiagramTable,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    reference_states: BTreeMap<i32, ReferenceState>,
    #[serde(skip_serializing_if = "is_zero")]
    unmodeled_options: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) coverage: Option<ComparisonCoverage>,
}

#[derive(Default, Serialize)]
pub(crate) struct ComparisonCoverage {
    pub(crate) definition_visible: bool,
    unknown_primary_key: bool,
    unknown_checks: usize,
    unavailable_index_names: Vec<String>,
    pub(crate) ordinary_table: bool,
    pub(crate) modified: String,
    pub(crate) default_constraints: BTreeMap<String, String>,
    pub(crate) occupied_index_names: Vec<String>,
    pub(crate) protected_index_names: Vec<String>,
    pub(crate) ordinary_column_names: Vec<String>,
}

#[derive(Serialize)]
pub struct SqlServerModelBaseline {
    pub(crate) schema: Option<String>,
    pub(crate) tables: Vec<SqlServerDiagramTable>,
    pub(crate) database: String,
    pub(crate) creation_scopes: BTreeMap<String, Vec<String>>,
    pub(crate) fingerprint: String,
}

#[derive(Serialize)]
pub(crate) struct DiagramSource {
    pub(crate) schema: String,
    pub(crate) name: String,
}

#[derive(Serialize)]
struct ReferenceState {
    disabled: bool,
    validated: bool,
}

#[derive(Deserialize)]
struct Field {
    name: String,
    type_name: String,
    type_schema: Option<String>,
    max_length: i16,
    precision: u8,
    scale: u8,
    is_nullable: bool,
    is_identity: bool,
    default_identity: bool,
    primary_name: Option<String>,
    primary_position: i64,
    default_sql: Option<String>,
    default_constraint: Option<String>,
    comment: Option<String>,
    unmodeled: bool,
}

#[derive(Deserialize)]
struct Reference {
    id: i32,
    name: String,
    target_id: Option<i32>,
    ordinal: i64,
    source_column: String,
    target_column: Option<String>,
    on_delete: String,
    on_update: String,
    disabled: bool,
    untrusted: bool,
}

#[derive(Deserialize)]
struct Index {
    name: String,
    is_unique: bool,
    is_unique_constraint: bool,
    is_primary_key: bool,
    unmodeled: bool,
    specialized: bool,
    #[serde(default)]
    protected_change: bool,
    filter_sql: Option<String>,
    #[serde(default)]
    parts: Vec<IndexPart>,
}

#[derive(Deserialize)]
struct IndexPart {
    column: String,
    descending: bool,
}

#[derive(Deserialize)]
struct Check {
    name: String,
    expression: Option<String>,
    unmodeled: bool,
}

#[derive(Default)]
struct Totals {
    columns: usize,
    references: usize,
    indexes: usize,
    checks: usize,
}

impl Manager {
    pub async fn schema_diagram(&self, id: &str, schema: &str) -> Result<Vec<SqlServerDiagramTable>> {
        if !valid_identifier(schema) {
            return Err("관계도를 열 SQL Server 스키마를 선택하세요.".into());
        }
        self.read_diagram(id, Some(schema), false).await
    }

    pub async fn model_baseline(&self, id: &str, project_id: &str, schema: Option<String>) -> Result<SqlServerModelBaseline> {
        if schema.as_deref().is_some_and(|name| !valid_identifier(name)) {
            return Err("비교할 SQL Server 스키마를 선택하세요.".into());
        }
        self.validate_model_session(id, project_id).await?;
        let tables = self.read_diagram(id, schema.as_deref(), true).await?;
        let rows = self.rows(id, MODEL_SCOPES, &[&schema.as_deref(), &(OBJECT_LIMIT + 1)]).await?;
        baseline(id, schema, tables, rows)
    }

    pub(super) async fn validate_model_session(&self, id: &str, project_id: &str) -> Result<Arc<Session>> {
        let session = self.session(id)?;
        if session.profile.project_id != project_id {
            return Err("같은 프로젝트에서 연결된 SQL Server 데이터베이스를 선택하세요.".into());
        }
        let store = self.store.clone();
        let profile = session.profile.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            let saved = store.sql_server_profile(&profile.id, profile.revision)?;
            if crate::workspace_resume::active_project_name(&store.connect()?, &profile.project_id)?.is_none()
                || saved.project_id != profile.project_id || saved.settings != profile.settings
            {
                return Err("현재 프로젝트의 SQL Server 연결을 다시 여세요.".into());
            }
            Ok(())
        }).await.map_err(|_| "SQL Server 연결 설정을 읽을 수 없습니다.")??;
        Ok(session)
    }

    pub async fn preview_model_changes(
        &self,
        id: &str,
        project_id: &str,
        schema: Option<String>,
        fingerprint: &str,
        document: crate::ModelDefinition,
        changes: Vec<crate::ModelDdlChange>,
    ) -> Result<String> {
        let baseline = self.model_baseline(id, project_id, schema).await?;
        require_fingerprint(&baseline, fingerprint)?;
        tokio::task::spawn_blocking(move || {
            crate::model_ddl_export::sql_server_changes::preview(&document, &changes, &baseline)
        }).await.map_err(|_| "SQL Server 변경 DDL을 준비할 수 없습니다.")?
    }

    async fn read_diagram(&self, id: &str, schema: Option<&str>, comparison: bool) -> Result<Vec<SqlServerDiagramTable>> {
        let rows = self.rows(id, SQL, &diagram_params(&schema)).await?;
        decode_diagram(rows, comparison)
    }
}

fn diagram_params<'a>(schema: &'a Option<&str>) -> [&'a dyn ToSql; 5] {
    [schema, &(TABLE_LIMIT + 1), &(COLUMN_LIMIT + 1), &(REFERENCE_LIMIT + 1), &(DEFINITION_LIMIT + 1)]
}

pub(super) fn require_fingerprint(baseline: &SqlServerModelBaseline, fingerprint: &str) -> Result<()> {
    if baseline.fingerprint == fingerprint {
        Ok(())
    } else {
        Err("비교 이후 SQL Server 구조나 조회 권한이 달라졌습니다. 모델 비교를 다시 실행하세요.".into())
    }
}

pub(super) async fn model_baseline_on(client: &mut SqlClient, id: &str, schema: Option<String>) -> Result<SqlServerModelBaseline> {
    let scope = schema.as_deref();
    let rows = client.query(SQL, &diagram_params(&scope)).await.map_err(query_error)?
        .into_first_result().await.map_err(query_error)?;
    let tables = decode_diagram(rows, true)?;
    let rows = client.query(MODEL_SCOPES, &[&scope, &(OBJECT_LIMIT + 1)]).await.map_err(query_error)?
        .into_first_result().await.map_err(query_error)?;
    baseline(id, schema, tables, rows)
}

fn baseline(id: &str, schema: Option<String>, tables: Vec<SqlServerDiagramTable>, rows: Vec<Row>) -> Result<SqlServerModelBaseline> {
        if rows.len() > OBJECT_LIMIT as usize {
            return Err("SQL Server 비교 범위의 객체가 16,000개를 넘습니다. 기준 스키마 범위를 좁히세요.".into());
        }
        let first = rows.first().ok_or("SQL Server 데이터베이스 정보를 읽을 수 없습니다.")?;
        let database = required_text(first, 0)?.to_owned();
        let mut creation_scopes = BTreeMap::<String, Vec<String>>::new();
        for row in rows {
            if let Some(schema) = row.try_get::<&str, _>(1).map_err(|_| "SQL Server 스키마 이름을 읽을 수 없습니다.")? {
                let names = creation_scopes.entry(schema.into()).or_default();
                if let Some(name) = row.try_get::<&str, _>(2).map_err(|_| "SQL Server 객체 이름을 읽을 수 없습니다.")? {
                    names.push(name.into());
                }
            }
        }
        let serialized = serde_json::to_vec(&(id, &database, &schema, &tables, &creation_scopes))
            .map_err(|_| "SQL Server 비교 기준을 확인할 수 없습니다.")?;
        let fingerprint = format!("{:x}", Sha256::digest(serialized));
        Ok(SqlServerModelBaseline { schema, tables, database, creation_scopes, fingerprint })
}

fn decode_diagram(rows: Vec<Row>, comparison: bool) -> Result<Vec<SqlServerDiagramTable>> {
        if rows.len() > TABLE_LIMIT as usize {
            return Err(if comparison {
                "SQL Server 비교 범위의 테이블이 150개를 넘습니다. 기준 스키마 범위를 좁히세요."
            } else {
                "SQL Server 관계도에 연결된 테이블이 150개를 넘습니다."
            }.into());
        }
        let mut totals = Totals::default();
        let mut tables = Vec::with_capacity(rows.len());
        for row in &rows {
            let source = DiagramSource { schema: required_text(row, 1)?.to_owned(), name: required_text(row, 2)?.to_owned() };
            let mut table = decode(get(row, 0)?, source, json(row, 3)?, json(row, 4)?, json(row, 5)?, json(row, 6)?, &mut totals)?;
            if comparison {
                if let Some(coverage) = &mut table.coverage {
                    coverage.definition_visible = get(row, 7)?;
                    coverage.ordinary_table = get(row, 8)?;
                    coverage.modified = required_text(row, 9)?.to_owned();
                }
            } else {
                table.coverage = None;
            }
            tables.push(table);
        }
        Ok(tables)
}

fn json<T: DeserializeOwned>(row: &Row, index: usize) -> Result<Vec<T>> {
    match row.try_get::<&str, _>(index).map_err(|_| "SQL Server 관계도의 카탈로그 형식을 확인하세요.")? {
        Some(value) => serde_json::from_str(value).map_err(|_| "SQL Server 관계도의 카탈로그 값을 읽을 수 없습니다.".into()),
        None => Ok(Vec::new()),
    }
}

fn decode(id: i32, source: DiagramSource, fields: Vec<Field>, references: Vec<Reference>, indexes: Vec<Index>, checks: Vec<Check>, totals: &mut Totals)
    -> Result<SqlServerDiagramTable>
{
    totals.columns += fields.len();
    totals.references += references.len();
    totals.indexes += indexes.len();
    totals.checks += checks.len();
    if totals.columns > COLUMN_LIMIT as usize || totals.references > REFERENCE_LIMIT as usize
        || totals.indexes > DEFINITION_LIMIT as usize || totals.checks > DEFINITION_LIMIT as usize {
        return Err("SQL Server 관계도의 열·외래 키·인덱스·제약 조건 한도를 초과했습니다.".into());
    }
    let label = format!("{}.{}", ident(&source.schema), ident(&source.name));
    let mut table = DiagramTable { name: id.to_string(), columns: Vec::with_capacity(fields.len()), foreign_keys: Vec::with_capacity(references.len()),
        primary_key_name: None, constraints: Vec::new(), unmodeled_unique_keys: 0, indexes: Vec::new(), unmodeled_indexes: 0 };
    let mut reference_states = BTreeMap::new();
    let mut unmodeled_options = 0;
    let mut coverage = ComparisonCoverage::default();
    for field in fields {
        if table.primary_key_name.is_none() && field.primary_position != 0 {
            table.primary_key_name = field.primary_name;
        }
        let declared_type = match field.type_schema {
            Some(schema) => format!("{}.{}", ident(&schema), ident(&field.type_name)),
            None => type_display(&field.type_name, field.max_length, field.precision, field.scale),
        };
        let default_identity = field.is_identity && field.default_identity;
        let comment = field.comment.filter(|comment| comment.chars().count() <= DEFAULT_SQL_LIMIT && !comment.contains('\0'));
        let unmodeled = field.unmodeled || (field.is_identity && !default_identity);
        if !unmodeled && !field.is_identity {
            coverage.ordinary_column_names.push(field.name.clone());
        }
        if let Some(name) = field.default_constraint {
            coverage.default_constraints.insert(field.name.clone(), name);
        }
        table.columns.push(DiagramColumn { name: field.name, declared_type,
            primary_key_position: field.primary_position, not_null: !field.is_nullable,
            default_sql: field.default_sql, comment, has_unmodeled_options: unmodeled.then_some(true),
            identity: default_identity.then_some(ModelIdentity::ByDefault), snowflake_identity: None });
    }

    for reference in references {
        reference_states.entry(reference.id).or_insert(ReferenceState { disabled: reference.disabled, validated: !reference.untrusted });
        table.foreign_keys.push(ForeignKeyInfo { id: i64::from(reference.id), sequence: reference.ordinal - 1,
            target_table: reference.target_id.map_or_else(|| format!("missing:{}", reference.id), |target| target.to_string()),
            from_column: reference.source_column,
            to_column: reference.target_column.filter(|_| reference.target_id.is_some()),
            on_delete: reference.on_delete.replace('_', " "), on_update: reference.on_update.replace('_', " "), name: Some(reference.name) });
    }

    for index in indexes {
        coverage.occupied_index_names.push(index.name.clone());
        if index.protected_change || index.specialized || index.unmodeled || index.is_unique_constraint || index.is_primary_key {
            coverage.protected_index_names.push(index.name.clone());
        }
        if index.is_primary_key {
            coverage.unknown_primary_key |= index.unmodeled;
            unmodeled_options += usize::from(index.unmodeled || index.specialized || index.parts.iter().any(|part| part.descending));
            continue;
        }
        let supported = !index.unmodeled && !index.parts.is_empty()
            && index.parts.iter().all(|part| table.columns.iter().any(|column| column.name == part.column))
            && index.filter_sql.as_ref().is_none_or(|sql| sql.chars().count() <= DEFAULT_SQL_LIMIT);
        if index.is_unique_constraint {
            if supported {
                unmodeled_options += usize::from(index.specialized || index.parts.iter().any(|part| part.descending));
                table.constraints.push(DdlConstraint::Unique { name: Some(index.name), columns: index.parts.into_iter().map(|part| part.column).collect() });
            } else {
                table.unmodeled_unique_keys += 1;
            }
        } else if supported {
            unmodeled_options += usize::from(index.specialized);
            table.indexes.push(DdlIndex { name: index.name, unique: index.is_unique,
                columns: index.parts.into_iter().map(|part| DdlIndexColumn { column: part.column, descending: part.descending }).collect(),
                where_sql: index.filter_sql, include: Vec::new() });
        } else {
            table.unmodeled_indexes += 1;
            if !coverage.protected_index_names.contains(&index.name) {
                coverage.protected_index_names.push(index.name.clone());
            }
            coverage.unavailable_index_names.push(index.name);
        }
    }
    for check in checks {
        if let Some(expression) = check.expression.filter(|sql| !check.unmodeled && sql.chars().count() <= DEFAULT_SQL_LIMIT) {
            table.constraints.push(DdlConstraint::Check { name: Some(check.name), expression });
        } else {
            unmodeled_options += 1;
            coverage.unknown_checks += 1;
        }
    }
    Ok(SqlServerDiagramTable { id, source, label, table, reference_states, unmodeled_options, coverage: Some(coverage) })
}

fn is_zero(value: &usize) -> bool { *value == 0 }

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    #[test]
    fn diagram_keeps_table_shape_and_reports_unavailable_foreign_keys_and_options() {
        let fields = serde_json::from_value(json!([
            { "name": "id", "type_name": "bigint", "max_length": 8, "precision": 19, "scale": 0,
                "is_nullable": false, "is_identity": true, "default_identity": true,
                "primary_name": "PK_item", "primary_position": 1, "unmodeled": false },
            { "name": "note", "type_name": "nvarchar", "max_length": 80, "precision": 0, "scale": 0,
                "is_nullable": true, "is_identity": false, "default_identity": false,
                "primary_position": 0, "default_sql": "(N'대기')", "comment": "작업 메모", "unmodeled": false },
            { "name": "account", "type_name": "code]type", "type_schema": "lookup", "max_length": 4, "precision": 10, "scale": 0,
                "is_nullable": false, "is_identity": true, "default_identity": false, "primary_position": 0, "unmodeled": false },
        ])).unwrap();
        let references = serde_json::from_value(json!([
            { "id": 9, "name": "fk_account", "target_id": 25, "ordinal": 1, "source_column": "account", "target_column": "id",
                "on_delete": "SET_NULL", "on_update": "CASCADE", "untrusted": true, "disabled": false },
            { "id": 10, "name": "fk_private", "ordinal": 1, "source_column": "id",
                "on_delete": "NO_ACTION", "on_update": "NO_ACTION", "untrusted": true, "disabled": true },
        ])).unwrap();
        let indexes = serde_json::from_value(json!([
            { "name": "PK_item", "is_unique": true, "is_unique_constraint": false, "is_primary_key": true, "unmodeled": false,
                "specialized": true, "parts": [{ "column": "id", "descending": true }] },
            { "name": "uq_note", "is_unique": true, "is_unique_constraint": true, "is_primary_key": false, "unmodeled": false,
                "specialized": false, "parts": [{ "column": "note", "descending": false }] },
            { "name": "ix_filtered", "is_unique": false, "is_unique_constraint": false, "is_primary_key": false, "unmodeled": false,
                "specialized": false, "filter_sql": "([note] IS NOT NULL)", "parts": [{ "column": "note", "descending": true }] },
            { "name": "ix_disabled", "is_unique": false, "is_unique_constraint": false, "is_primary_key": false, "unmodeled": true,
                "specialized": false, "parts": [{ "column": "account", "descending": false }] },
        ])).unwrap();
        let checks = vec![Check { name: "ck_item".into(), expression: Some("([id]>(0))".into()), unmodeled: false },
            Check { name: "ck_disabled".into(), expression: Some("[id]>4".into()), unmodeled: true }];
        let source = DiagramSource { schema: "dbo".into(), name: "item]data".into() };
        let result = to_value(decode(11, source, fields, references, indexes, checks, &mut Totals::default()).unwrap()).unwrap();
        assert_eq!(result["label"], "[dbo].[item]]data]");
        assert_eq!(result["source"], json!({"schema":"dbo", "name":"item]data"}));
        assert_eq!(result["primary_key_name"], "PK_item");
        assert_eq!(result["columns"][0]["identity"], "by_default");
        assert_eq!(result["columns"][1]["declared_type"], "nvarchar(40)");
        assert_eq!(result["columns"][1]["comment"], "작업 메모");
        assert_eq!(result["columns"][2]["declared_type"], "[lookup].[code]]type]");
        assert_eq!(result["columns"][2]["has_unmodeled_options"], true);
        assert_eq!(result["foreign_keys"][0]["on_delete"], "SET NULL");
        assert_eq!(result["foreign_keys"][1]["target_table"], "missing:10");
        assert!(result["foreign_keys"][1]["to_column"].is_null());
        assert_eq!(result["reference_states"]["9"], json!({"disabled":false, "validated":false}));
        assert_eq!(result["reference_states"]["10"]["disabled"], true);
        assert_eq!(result["constraints"].as_array().unwrap().len(), 2);
        assert_eq!(result["indexes"][0]["columns"][0]["descending"], true);
        assert_eq!(result["indexes"][0]["where_sql"], "([note] IS NOT NULL)");
        assert_eq!(result["unmodeled_indexes"], 1);
        assert_eq!(result["unmodeled_options"], 2);
        assert_eq!(result["coverage"]["unknown_checks"], 1);
        assert_eq!(result["coverage"]["unavailable_index_names"], json!(["ix_disabled"]));
    }

    #[test]
    fn model_changes_check_catalog_dependencies_and_generate_transactional_sql() {
        use crate::{model_ddl_export::sql_server_changes::{compile, preview, verify}, ModelDdlChange, ModelDefinition};
        use uuid::Uuid;

        let fields = serde_json::from_value(json!([
            { "name": "id", "type_name": "bigint", "max_length": 8, "precision": 19, "scale": 0,
              "is_nullable": false, "is_identity": false, "default_identity": false,
              "primary_name": "pk_invoice", "primary_position": 1, "unmodeled": false },
            { "name": "status", "type_name": "nvarchar", "max_length": 80, "precision": 0, "scale": 0,
              "is_nullable": true, "is_identity": false, "default_identity": false, "primary_position": 0,
              "default_sql": "(N'보류')", "default_constraint": "df_status]", "unmodeled": false },
        ])).unwrap();
        let index = |name: &str, protected| json!({ "name": name, "is_unique": false, "is_unique_constraint": false,
            "is_primary_key": false, "unmodeled": false, "specialized": false, "protected_change": protected,
            "parts": [{"column": "status", "descending": false}] });
        let indexes = serde_json::from_value(json!([
            index("ix_status", false), index("ix_cleanup", false), index("ix_protected", true),
        ])).unwrap();
        let source = DiagramSource { schema: "dbo".into(), name: "invoice]data".into() };
        let mut table = decode(91, source, fields, vec![], indexes, vec![], &mut Totals::default()).unwrap();
        let coverage = table.coverage.as_mut().unwrap();
        coverage.ordinary_table = true;
        coverage.definition_visible = true;
        coverage.modified = "2026-12-13T11:00:00.123".into();
        let mut baseline = SqlServerModelBaseline {
            schema: Some("dbo".into()), tables: vec![table], database: "review's db".into(),
            creation_scopes: BTreeMap::from([("dbo".into(), vec!["invoice]data".into(), "pk_invoice".into()])]),
            fingerprint: String::new(),
        };
        let invoice = Uuid::new_v4();
        let detail = Uuid::new_v4();
        let invoice_id = Uuid::new_v4();
        let status = Uuid::new_v4();
        let note = Uuid::new_v4();
        let indexed = Uuid::new_v4();
        let parent = Uuid::new_v4();
        let column = |id, name: &str, data_type: &str, required, primary_key| {
            json!({ "id": id, "name": name, "data_type": data_type, "required": required, "primary_key": primary_key })
        };
        let mut state = column(status, "status", "NVARCHAR(40)", false, false);
        state["default_sql"] = json!("N'작업자''검토'");
        let document: ModelDefinition = serde_json::from_value(json!({
            "format": 2, "name": "SQL Server change", "kind": "physical", "engine": "sql_server",
            "entities": [
                { "id": invoice, "name": "invoice]data", "schema": "dbo", "columns": [
                    column(invoice_id, "id", "BIGINT", true, true),
                    state, column(note, "note", "nvarchar(20)", false, false)
                ], "primary_key_name": "pk_invoice", "indexes": [
                    { "id": indexed, "name": "ix_status", "unique": false,
                      "columns": [{ "column": note, "descending": true }], "where_sql": "([note] IS NOT NULL)" }
                ] },
                { "id": detail, "name": "invoice_line", "schema": "dbo", "columns": [
                    column(Uuid::new_v4(), "id", "BIGINT", true, true),
                    column(parent, "parent_id", "BIGINT", false, false)
                ] }
            ],
            "relationships": [{ "id": Uuid::new_v4(), "name": "fk_line", "source": detail, "target": invoice,
                "cardinality": "many_to_one", "identifying": false, "optional": true, "on_delete": "SET NULL",
                "fields": [{ "source": parent, "target": invoice_id }] }]
        })).unwrap();
        let existing_add = ModelDdlChange::AddColumn { entity: invoice, column: note };
        let new_table = ModelDdlChange::CreateTable { entity: detail };
        let new_default = ModelDdlChange::ChangeDefault { entity: invoice, column: status };
        let replace = ModelDdlChange::SetIndex { entity: invoice, index: indexed, replace: true };
        let drop = ModelDdlChange::DropIndex { entity: invoice, name: "ix_cleanup".into() };
        let changes = [replace.clone(), new_default.clone(), new_table.clone(), drop, existing_add.clone()];
        let plan = compile(&document, &changes, &baseline).unwrap();
        assert_eq!(plan.objects, ["[dbo].[invoice]]data]", "[dbo].[invoice_line]"]);
        assert_eq!(plan.lock_tables, ["[dbo].[invoice]]data]"]);
        assert!(plan.statements.iter().all(|statement| !statement.contains("COMMIT TRANSACTION")));
        let sql = plan.script().unwrap();
        assert_eq!(sql, preview(&document, &changes, &baseline).unwrap());
        assert!(verify(&document, &changes, &baseline).is_err());
        assert!(sql.contains("CONVERT(varbinary(256), N'review''s db')"));
        assert_eq!(sql.matches("object_id = 91").count(), 1);
        assert!(sql.contains("CONVERT(nvarchar(30), modify_date, 126) = N'2026-12-13T11:00:00.123'"));
        let add = sql.find("ALTER TABLE [dbo].[invoice]]data] ADD [note] nvarchar(20) NULL").unwrap();
        let drop_default = sql.find("DROP CONSTRAINT [df_status]]]").unwrap();
        let set_default = sql.find("ADD CONSTRAINT [df_status]]] DEFAULT (N''작업자''''검토'') FOR [status]").unwrap();
        let drop_index = sql.find("DROP INDEX [ix_status] ON [dbo].[invoice]]data]").unwrap();
        let create_index = sql.find("CREATE NONCLUSTERED INDEX [ix_status]").unwrap();
        let fk = sql.find("ADD CONSTRAINT [fk_line]").unwrap();
        assert!(add < drop_default && drop_default < set_default && set_default < drop_index && drop_index < create_index && create_index < fk);
        assert!(sql.contains("REFERENCES [dbo].[invoice]]data] ([id]) ON DELETE SET NULL"));
        assert!(sql.contains("DROP INDEX [ix_cleanup]"));
        assert!(preview(&document, &[replace], &baseline).unwrap_err().contains("새 열도 함께"));
        let protected = ModelDdlChange::DropIndex { entity: invoice, name: "ix_protected".into() };
        assert!(preview(&document, &[protected], &baseline).unwrap_err().contains("교체하거나 삭제"));
        baseline.creation_scopes.get_mut("dbo").unwrap().push("INVOICE_LINE".into());
        assert!(preview(&document, &[new_table], &baseline).unwrap_err().contains("이름이 같은 스키마"));
        baseline.tables[0].coverage.as_mut().unwrap().ordinary_table = false;
        assert!(preview(&document, &[existing_add, new_default], &baseline).unwrap_err().contains("일반 테이블"));
        let table = &mut baseline.tables[0];
        table.table.columns[1].default_sql = Some("(N'작업자''검토')".into());
        table.table.columns.push(DiagramColumn {
            name: "note".into(), declared_type: "nvarchar(20)".into(), primary_key_position: 0, not_null: false,
            default_sql: None, comment: None, has_unmodeled_options: None, identity: None, snowflake_identity: None,
        });
        table.table.indexes.retain(|index| index.name != "ix_cleanup");
        let index = table.table.indexes.iter_mut().find(|index| index.name == "ix_status").unwrap();
        index.columns = vec![DdlIndexColumn { column: "note".into(), descending: true }];
        index.where_sql = Some("([note] IS NOT NULL)".into());
        table.coverage.as_mut().unwrap().occupied_index_names.retain(|name| name != "ix_cleanup");
        let fields = serde_json::from_value(json!([
            { "name": "id", "type_name": "bigint", "max_length": 8, "precision": 19, "scale": 0,
              "is_nullable": false, "is_identity": false, "default_identity": false,
              "primary_name": "pk_line", "primary_position": 1, "unmodeled": false },
            { "name": "parent_id", "type_name": "bigint", "max_length": 8, "precision": 19, "scale": 0,
              "is_nullable": true, "is_identity": false, "default_identity": false, "primary_position": 0, "unmodeled": false },
        ])).unwrap();
        let references = serde_json::from_value(json!([{
            "id": 110, "name": "fk_line", "target_id": 91, "ordinal": 1, "source_column": "parent_id",
            "target_column": "id", "on_delete": "SET_NULL", "on_update": "NO_ACTION", "disabled": false, "untrusted": false,
        }])).unwrap();
        let mut line = decode(105, DiagramSource { schema: "dbo".into(), name: "invoice_line".into() },
            fields, references, vec![], vec![], &mut Totals::default()).unwrap();
        line.coverage.as_mut().unwrap().definition_visible = true;
        baseline.tables.push(line);
        verify(&document, &changes, &baseline).unwrap();
        baseline.tables[1].table.foreign_keys[0].on_delete = "NO ACTION".into();
        assert!(verify(&document, &changes, &baseline).unwrap_err().contains("invoice_line"));
    }
}

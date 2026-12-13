use super::{catalog::{get, ident, type_display}, profiles::valid_identifier, required_text, Manager};
use crate::{
    model_ddl::{DdlConstraint, DdlIndex, DdlIndexColumn},
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelIdentity, DEFAULT_SQL_LIMIT},
    ForeignKeyInfo, Result,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::collections::BTreeMap;
use tiberius::Row;

const SQL: &str = include_str!("diagram.sql");
const TABLE_LIMIT: i32 = 150;
const COLUMN_LIMIT: i32 = 16_000;
const REFERENCE_LIMIT: i32 = 4_000;
const DEFINITION_LIMIT: i32 = 4_096;

#[derive(Serialize)]
pub struct SqlServerDiagramTable {
    id: i32,
    source: DiagramSource,
    label: String,
    #[serde(flatten)]
    table: DiagramTable,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    reference_states: BTreeMap<i32, ReferenceState>,
    #[serde(skip_serializing_if = "is_zero")]
    unmodeled_options: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    coverage: Option<ComparisonCoverage>,
}

#[derive(Default, Serialize)]
struct ComparisonCoverage {
    definition_visible: bool,
    unknown_primary_key: bool,
    unknown_checks: usize,
    unavailable_index_names: Vec<String>,
}

#[derive(Serialize)]
pub struct SqlServerModelBaseline {
    schema: Option<String>,
    tables: Vec<SqlServerDiagramTable>,
}

#[derive(Serialize)]
struct DiagramSource {
    schema: String,
    name: String,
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
        let tables = self.read_diagram(id, schema.as_deref(), true).await?;
        Ok(SqlServerModelBaseline { schema, tables })
    }

    async fn read_diagram(&self, id: &str, schema: Option<&str>, comparison: bool) -> Result<Vec<SqlServerDiagramTable>> {
        let rows = self.rows(id, SQL, &[
            &schema, &(TABLE_LIMIT + 1), &(COLUMN_LIMIT + 1), &(REFERENCE_LIMIT + 1), &(DEFINITION_LIMIT + 1),
        ]).await?;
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
                }
            } else {
                table.coverage = None;
            }
            tables.push(table);
        }
        Ok(tables)
    }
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
        table.columns.push(DiagramColumn { name: field.name, declared_type,
            primary_key_position: field.primary_position, not_null: !field.is_nullable,
            default_sql: field.default_sql, comment, has_unmodeled_options: unmodeled.then_some(true),
            identity: default_identity.then_some(ModelIdentity::ByDefault) });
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
                where_sql: index.filter_sql });
        } else {
            table.unmodeled_indexes += 1;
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
}

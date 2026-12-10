use super::{
    catalog::{decode_column, ident, rows, OBJECTS, OBJECT_KIND},
    query_error, Manager,
};
use crate::{
    dictionary_schedule::{require_native_schedule_credential, DictionaryScope, ReviewedDictionarySource},
    schema_dictionary::{
        DictionaryColumn, DictionaryObject, DictionaryRule, DictionarySource, MAX_COLUMNS,
        MAX_RULES,
    },
    schema_document::MAX_OBJECTS,
    Result, SchemaDictionary,
};
use oracledb::{Connection, Row, ToDbValue};
use std::collections::BTreeMap;

const CHANGED: &str =
    "Oracle 객체의 구조 또는 조회 권한이 달라졌습니다. 미리보기를 새로고침하세요.";
const LIMIT: &str =
    "Oracle 데이터 사전이 객체·열 또는 규칙 한도를 넘었습니다. 객체 한 개를 선택하세요.";

impl Manager {
    pub async fn review_dictionary_source(
        &self, id: &str, schema: String, object: Option<String>,
    ) -> Result<ReviewedDictionarySource> {
        let session = self.session(id)?;
        let profile = &session.profile;
        require_native_schedule_credential(&self.store, profile, "Oracle",
            "예약 실행에는 이 연결의 Windows 저장 암호가 필요합니다.").await?;
        let document = self.scheduled_dictionary_by_name(id, &profile.id, &schema, object.as_deref()).await?;
        Ok(ReviewedDictionarySource {
            profile_id: profile.id.clone(),
            revision: profile.revision,
            scope: DictionaryScope::Oracle { schema },
            object,
            document,
        })
    }

    pub(crate) async fn read_scheduled_dictionary(
        &self, profile_id: &str, revision: i64, schema: &str, object: Option<&str>,
    ) -> Result<SchemaDictionary> {
        let connection = self.open(profile_id.to_owned(), revision, super::PasswordAuthentication::Saved, "PROD".into()).await?;
        let document = self.scheduled_dictionary_by_name(&connection.id, profile_id, schema, object).await;
        let closed = self.close(&connection.id);
        document.and_then(|document| closed.map(|()| document))
    }

    async fn scheduled_dictionary_by_name(
        &self, id: &str, profile_id: &str, schema: &str, object: Option<&str>,
    ) -> Result<SchemaDictionary> {
        let object = match object {
            Some(name) => Some(self.resolve_catalog_object(id, profile_id, schema, name).await?.id),
            None => None,
        };
        let document = self.schema_dictionary(id, schema.to_owned(), object).await?;
        if document.objects.is_empty() {
            return Err(CHANGED.into());
        }
        Ok(document)
    }

    pub async fn schema_dictionary(
        &self,
        id: &str,
        schema: String,
        object: Option<i64>,
    ) -> Result<SchemaDictionary> {
        if schema.is_empty() || schema.len() > 128 || schema.contains('\0') {
            return Err("Oracle 스키마 이름을 확인하세요.".into());
        }
        let session = self.session(id)?;
        let profile = &session.profile;
        let source = DictionarySource {
            engine: "Oracle", operation: "Oracle 데이터 사전 내보내기",
            connection: profile.settings.name.clone(), environment: profile.settings.environment.clone(),
            scope: schema.clone(), project: profile.project_id.clone(), profile: profile.id.clone(),
            note: "현재 연결에 공개된 Oracle 카탈로그의 테이블·뷰·구체화 뷰와 제약을 문서에 포함합니다.",
        };
        let objects = self
            .read(id, move |connection| {
                read_dictionary(connection, &schema, object)
            })
            .await?;
        Ok(SchemaDictionary { source, objects })
    }
}

fn read_dictionary(
    connection: &Connection,
    schema: &str,
    object: Option<i64>,
) -> Result<Vec<DictionaryObject>> {
    let scope = format!(
        "SELECT o.owner, o.object_name, o.object_id, {OBJECT_KIND} AS kind
        FROM all_objects o WHERE {OBJECTS} AND o.owner = :owner
        AND o.object_id = COALESCE(:object_id, o.object_id)"
    );
    let cte = format!("WITH scope AS ({scope})");
    let parameters: &[&dyn ToDbValue] = &[&schema, &object];
    let sql = format!(
        "{cte} SELECT o.object_name, o.kind, COALESCE(mc.comments, tc.comments) FROM scope o
        LEFT JOIN all_tab_comments tc ON tc.owner = o.owner AND tc.table_name = o.object_name
          AND tc.table_type = CASE WHEN o.kind = 'VIEW' THEN 'VIEW' ELSE 'TABLE' END
        LEFT JOIN all_mview_comments mc ON mc.owner = o.owner AND mc.mview_name = o.object_name AND o.kind = 'MATERIALIZED VIEW'
        ORDER BY o.object_name, o.object_id FETCH FIRST {} ROWS ONLY",
        MAX_OBJECTS + 1
    );
    let object_rows = rows(connection, &sql, parameters)?;
    if object_rows.len() > MAX_OBJECTS {
        return Err(LIMIT.into());
    }
    let mut objects = BTreeMap::new();
    for row in &object_rows {
        let name: String = row.get(0).map_err(query_error)?;
        let kind = match row.get::<&str>(1).map_err(query_error)? {
            "TABLE" => "테이블",
            "MATERIALIZED VIEW" => "구체화 뷰",
            _ => "뷰",
        };
        objects.insert(
            name.clone(),
            DictionaryObject {
                schema: schema.into(),
                name,
                kind,
                comment: text(row, 2)?,
                ..Default::default()
            },
        );
    }

    let sql = format!("{cte} SELECT c.column_name, c.data_type, c.nullable, c.identity_column,
        c.data_precision, c.data_scale, c.char_length, c.char_used, c.data_length,
        c.table_name, cm.comments, c.virtual_column, c.data_type_owner
        FROM scope o JOIN all_tab_cols c ON c.owner = o.owner AND c.table_name = o.object_name
        LEFT JOIN all_col_comments cm ON cm.owner = c.owner AND cm.table_name = c.table_name AND cm.column_name = c.column_name
        WHERE c.column_id IS NOT NULL AND c.hidden_column = 'NO'
        ORDER BY c.table_name, c.column_id FETCH FIRST {} ROWS ONLY", MAX_COLUMNS + 1);
    let column_rows = rows(connection, &sql, parameters)?;
    if column_rows.len() > MAX_COLUMNS {
        return Err(LIMIT.into());
    }
    for row in &column_rows {
        let column = decode_column(row)?;
        let object = objects
            .get_mut(row.get::<&str>(9).map_err(query_error)?)
            .ok_or(CHANGED)?;
        let mut attributes = Vec::new();
        if column.identity {
            attributes.push("IDENTITY");
        }
        if row.get::<&str>(11).map_err(query_error)? == "YES" {
            attributes.push("가상 열");
        }
        let declared_type = match row.get::<Option<&str>>(12).map_err(query_error)? {
            Some(owner) => format!("{}.{}", ident(owner), ident(&column.data_type)),
            None => column.data_type,
        };
        object.columns.push(DictionaryColumn {
            name: column.name,
            declared_type,
            not_null: !column.nullable,
            default: String::new(),
            key_position: None,
            comment: text(row, 10)?,
            attributes: attributes.join(" · "),
        });
    }

    // DATA_DEFAULT is LONG on older supported servers. Select it directly, with no ordering or aggregation.
    let sql = format!("SELECT c.table_name, c.column_name, c.data_default FROM all_tab_columns c
        WHERE c.owner = :column_owner AND c.column_id IS NOT NULL AND c.default_length > 0
          AND c.table_name IN (SELECT o.object_name FROM all_objects o WHERE {OBJECTS} AND o.owner = :owner
            AND o.object_id = COALESCE(:object_id, o.object_id)) AND ROWNUM <= {}", MAX_COLUMNS + 1);
    let defaults = rows(connection, &sql, &[&schema, &schema, &object])?;
    if defaults.len() > MAX_COLUMNS {
        return Err(LIMIT.into());
    }
    for row in &defaults {
        let object = objects
            .get_mut(row.get::<&str>(0).map_err(query_error)?)
            .ok_or(CHANGED)?;
        let name = row.get::<&str>(1).map_err(query_error)?;
        let column = object
            .columns
            .iter_mut()
            .find(|column| column.name == name)
            .ok_or(CHANGED)?;
        column.default = text(row, 2)?.trim_end().into();
    }

    let sql = format!("{cte} SELECT k.table_name, k.constraint_name, k.constraint_type, cc.column_name,
        cc.position, parent.owner, parent.table_name, pc.column_name, k.delete_rule,
        k.search_condition_vc, k.status, k.validated, k.deferrable, k.deferred
        FROM scope o JOIN all_constraints k ON k.owner = o.owner AND k.table_name = o.object_name
        LEFT JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
        LEFT JOIN all_constraints parent ON parent.owner = k.r_owner AND parent.constraint_name = k.r_constraint_name
        LEFT JOIN all_cons_columns pc ON pc.owner = parent.owner AND pc.constraint_name = parent.constraint_name AND pc.position = cc.position
        WHERE k.constraint_type IN ('P', 'U', 'R', 'C', 'V', 'O')
        ORDER BY k.table_name, k.constraint_type, k.constraint_name, cc.position, cc.column_name
        FETCH FIRST {} ROWS ONLY", MAX_RULES + MAX_COLUMNS + 1);
    let rule_rows = rows(connection, &sql, parameters)?;
    if rule_rows.len() > MAX_RULES + MAX_COLUMNS {
        return Err(LIMIT.into());
    }
    let mut groups = rule_rows.chunk_by(|left, right| {
        [0, 1]
            .into_iter()
            .all(|index| left.get::<&str>(index).ok() == right.get::<&str>(index).ok())
    });
    for group in &mut groups {
        let row = &group[0];
        let object = objects
            .get_mut(row.get::<&str>(0).map_err(query_error)?)
            .ok_or(CHANGED)?;
        let name = row.get::<String>(1).map_err(query_error)?;
        let code = row.get::<&str>(2).map_err(query_error)?;
        let mut columns = Vec::new();
        let mut referenced = Vec::new();
        for entry in group {
            if let Some(name) = entry.get::<Option<&str>>(3).map_err(query_error)? {
                columns.push(ident(name));
                if code == "P" {
                    let position = entry.get::<Option<i64>>(4).map_err(query_error)?;
                    let column = object
                        .columns
                        .iter_mut()
                        .find(|column| column.name == name)
                        .ok_or(CHANGED)?;
                    column.key_position =
                        position.and_then(|position| usize::try_from(position).ok());
                }
            }
            if let Some(name) = entry.get::<Option<&str>>(7).map_err(query_error)? {
                referenced.push(ident(name));
            }
        }
        let (kind, mut detail) = match code {
            "P" => ("기본 키", columns.join(", ")),
            "U" => ("고유 키", columns.join(", ")),
            "R" => {
                let owner = text(row, 5)?;
                let table = text(row, 6)?;
                let target = if table.is_empty() {
                    "참조 대상 조회 불가".into()
                } else {
                    format!(
                        "{}.{} ({})",
                        ident(&owner),
                        ident(&table),
                        referenced.join(", ")
                    )
                };
                (
                    "외래 키",
                    format!(
                        "({}) → {target} · ON DELETE {}",
                        columns.join(", "),
                        text(row, 8)?
                    ),
                )
            }
            "V" => ("뷰 CHECK OPTION", text(row, 9)?),
            "O" => ("읽기 전용 뷰", text(row, 9)?),
            _ => {
                let mut condition = text(row, 9)?;
                if condition.len() >= 3999 {
                    condition.push_str(" · 카탈로그 표시 한도");
                }
                ("CHECK", condition)
            }
        };
        if text(row, 10)? == "DISABLED" {
            detail.push_str(" · 비활성");
        }
        if text(row, 11)? == "NOT VALIDATED" {
            detail.push_str(" · 미검증");
        }
        if text(row, 12)? == "DEFERRABLE" {
            detail.push_str(&format!(" · DEFERRABLE INITIALLY {}", text(row, 13)?));
        }
        object.rules.push(DictionaryRule { kind, name, detail });
    }
    let objects: Vec<_> = objects.into_values().collect();
    if objects.iter().any(|object| object.columns.is_empty()) {
        return Err(CHANGED.into());
    }
    Ok(objects)
}

fn text(row: &Row, index: usize) -> Result<String> {
    Ok(row
        .get::<Option<String>>(index)
        .map_err(query_error)?
        .unwrap_or_default())
}

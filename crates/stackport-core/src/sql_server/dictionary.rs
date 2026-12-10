use super::{catalog::decode_column, required_text, Manager};
use crate::{
    dictionary_schedule::{require_native_schedule_credential, DictionaryScope, ReviewedDictionarySource},
    schema_dictionary::{
        DictionaryColumn, DictionaryObject, DictionaryRule, DictionarySource, MAX_COLUMNS,
        MAX_RULES,
    },
    schema_document::MAX_OBJECTS,
    Result, SchemaDictionary,
};
use serde::Deserialize;
use std::collections::BTreeMap;
use tiberius::{Row, ToSql};

const SCOPE: &str = "WITH scope AS (
    SELECT o.object_id, o.name, o.type FROM sys.objects o
    JOIN sys.schemas s ON s.schema_id = o.schema_id
    WHERE s.name = @P1 AND (@P2 IS NULL OR o.object_id = @P2)
      AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0
)";
const CHANGED: &str =
    "SQL Server 객체의 구조 또는 조회 권한이 달라졌습니다. 미리보기를 새로고침하세요.";
const LIMIT: &str =
    "SQL Server 데이터 사전이 객체·열 또는 규칙 한도를 넘었습니다. 객체 한 개를 선택하세요.";

#[derive(Deserialize)]
struct KeyMember {
    source: Option<String>,
    target: Option<String>,
}

impl Manager {
    pub async fn review_dictionary_source(
        &self, id: &str, schema: String, object: Option<String>,
    ) -> Result<ReviewedDictionarySource> {
        let session = self.session(id)?;
        let profile = &session.profile;
        if !matches!(profile.settings.authentication, super::Authentication::Windows) {
            require_native_schedule_credential(&self.store, profile, "SQL Server",
                "예약 실행에는 이 연결의 Windows 저장 암호가 필요합니다.").await?;
        }
        let document = self.scheduled_dictionary_by_name(id, &profile.id, &schema, object.as_deref()).await?;
        Ok(ReviewedDictionarySource {
            profile_id: profile.id.clone(),
            revision: profile.revision,
            scope: DictionaryScope::SqlServer { schema },
            object,
            document,
        })
    }

    pub(crate) async fn read_scheduled_dictionary(
        &self, profile_id: &str, revision: i64, schema: &str, object: Option<&str>,
    ) -> Result<SchemaDictionary> {
        let store = self.store.clone();
        let requested = profile_id.to_owned();
        let integrated = tokio::task::spawn_blocking(move || {
            let profile = store.sql_server_profile(&requested, revision)?;
            Ok::<_, String>(matches!(profile.settings.authentication, super::Authentication::Windows))
        }).await.map_err(|_| "SQL Server 연결 설정을 읽을 수 없습니다.")??;
        let authentication = if integrated {
            super::Password(zeroize::Zeroizing::new(String::new())).into()
        } else {
            super::PasswordAuthentication::Saved
        };
        let connection = self.open(profile_id.to_owned(), revision, authentication, "PROD").await?;
        let document = self.scheduled_dictionary_by_name(&connection.id, profile_id, schema, object).await;
        let closed = self.close(&connection.id);
        document.and_then(|document| closed.map(|()| document))
    }

    async fn scheduled_dictionary_by_name(
        &self, id: &str, profile_id: &str, schema: &str, object: Option<&str>,
    ) -> Result<SchemaDictionary> {
        if !super::profiles::valid_identifier(schema) {
            return Err(CHANGED.into());
        }
        if !self.rows(id, "SELECT name FROM sys.schemas WHERE name = @P1", &[&schema]).await?
            .iter().any(|row| required_text(row, 0).is_ok_and(|name| name == schema)) {
            return Err(CHANGED.into());
        }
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
        object: Option<i32>,
    ) -> Result<SchemaDictionary> {
        if schema.is_empty() || schema.encode_utf16().count() > 128 || schema.contains('\0') {
            return Err("SQL Server 스키마 이름을 확인하세요.".into());
        }
        let session = self.session(id)?;
        let parameters: &[&dyn ToSql] = &[&schema, &object];
        let sql = format!(
            "{SCOPE} SELECT TOP ({}) o.object_id, o.name, RTRIM(o.type),
            TRY_CONVERT(nvarchar(4000), description.value)
            FROM scope o LEFT JOIN sys.extended_properties description ON description.class = 1
                AND description.major_id = o.object_id AND description.minor_id = 0
                AND description.name = N'MS_Description'
            ORDER BY o.name, o.object_id",
            MAX_OBJECTS + 1
        );
        let rows = self.rows(id, &sql, parameters).await?;
        if rows.len() > MAX_OBJECTS {
            return Err(LIMIT.into());
        }
        let mut objects = BTreeMap::new();
        for row in &rows {
            let object_id = row
                .try_get::<i32, _>(0)
                .map_err(super::query_error)?
                .ok_or(CHANGED)?;
            objects.insert(
                object_id,
                DictionaryObject {
                    schema: schema.clone(),
                    name: required_text(row, 1)?.into(),
                    kind: if required_text(row, 2)? == "U" {
                        "테이블"
                    } else {
                        "뷰"
                    },
                    comment: text(row, 3)?,
                    ..Default::default()
                },
            );
        }

        let sql = format!("{SCOPE} SELECT TOP ({})
            c.name, t.name, COALESCE(bt.name, t.name), c.is_nullable, c.is_identity,
            c.max_length, c.precision, c.scale, c.object_id,
            OBJECT_DEFINITION(c.default_object_id), TRY_CONVERT(nvarchar(4000), description.value),
            pk.key_ordinal, computed.definition, ic.seed_value, ic.increment_value,
            c.is_computed, c.generated_always_type_desc, SCHEMA_NAME(t.schema_id), t.is_user_defined
            FROM scope o JOIN sys.columns c ON c.object_id = o.object_id
            JOIN sys.types t ON t.user_type_id = c.user_type_id
            LEFT JOIN sys.types bt ON bt.user_type_id = c.system_type_id AND bt.user_type_id = bt.system_type_id
            LEFT JOIN sys.extended_properties description ON description.class = 1
                AND description.major_id = c.object_id AND description.minor_id = c.column_id
                AND description.name = N'MS_Description'
            LEFT JOIN sys.computed_columns computed ON computed.object_id = c.object_id AND computed.column_id = c.column_id
            LEFT JOIN sys.identity_columns identity_col ON identity_col.object_id = c.object_id AND identity_col.column_id = c.column_id
            OUTER APPLY (SELECT CONVERT(nvarchar(64), identity_col.seed_value) AS seed_value,
                CONVERT(nvarchar(64), identity_col.increment_value) AS increment_value) ic
            OUTER APPLY (SELECT idx_col.key_ordinal FROM sys.indexes idx
                JOIN sys.index_columns idx_col ON idx_col.object_id = idx.object_id AND idx_col.index_id = idx.index_id
                WHERE idx.object_id = c.object_id AND idx.is_primary_key = 1
                  AND idx_col.column_id = c.column_id AND idx_col.key_ordinal > 0) pk
            WHERE c.is_hidden = 0 ORDER BY c.object_id, c.column_id", MAX_COLUMNS + 1);
        let rows = self.rows(id, &sql, parameters).await?;
        if rows.len() > MAX_COLUMNS {
            return Err(LIMIT.into());
        }
        for row in &rows {
            let decoded = decode_column(row)?;
            let object = object_for_row(&mut objects, row, 8)?;
            let mut attributes = Vec::new();
            if decoded.identity {
                let seed = text(row, 13)?;
                let step = text(row, 14)?;
                attributes.push(if seed.is_empty() || step.is_empty() {
                    "IDENTITY".into()
                } else {
                    format!("IDENTITY({seed},{step})")
                });
            }
            if row.try_get::<bool, _>(15).map_err(super::query_error)? == Some(true) {
                let expression = text(row, 12)?;
                attributes.push(if expression.is_empty() {
                    "계산 열".into()
                } else {
                    format!("AS {expression}")
                });
            }
            let generated = text(row, 16)?;
            if !generated.is_empty() && generated != "NOT_APPLICABLE" {
                attributes.push(generated);
            }
            let declared_type =
                if row.try_get::<bool, _>(18).map_err(super::query_error)? == Some(true) {
                    format!(
                        "{}.{}",
                        bracket(&text(row, 17)?),
                        bracket(&decoded.data_type)
                    )
                } else {
                    decoded.data_type
                };
            object.columns.push(DictionaryColumn {
                name: decoded.name,
                declared_type,
                not_null: !decoded.nullable,
                default: text(row, 9)?,
                comment: text(row, 10)?,
                key_position: row
                    .try_get::<u8, _>(11)
                    .map_err(super::query_error)?
                    .map(usize::from),
                attributes: attributes.join(" · "),
            });
        }

        let sql = format!("{SCOPE}, rules AS (
            SELECT k.parent_object_id AS object_id, k.name, RTRIM(k.type) AS kind,
                CAST(NULL AS nvarchar(max)) AS expression, CAST(0 AS bit) AS disabled, CAST(0 AS bit) AS untrusted,
                (SELECT c.name AS source
                 FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
                 WHERE ic.object_id = o.object_id AND ic.index_id = k.unique_index_id AND ic.key_ordinal > 0
                 ORDER BY ic.key_ordinal FOR JSON PATH) AS key_columns,
                CAST(NULL AS nvarchar(517)) AS target, CAST(NULL AS nvarchar(60)) AS on_update,
                CAST(NULL AS nvarchar(60)) AS on_delete
            FROM scope o JOIN sys.key_constraints k ON k.parent_object_id = o.object_id
            UNION ALL
            SELECT o.object_id, c.name, 'C', c.definition, c.is_disabled, c.is_not_trusted, NULL, NULL, NULL, NULL
            FROM scope o JOIN sys.check_constraints c ON c.parent_object_id = o.object_id
            UNION ALL
            SELECT o.object_id, f.name, 'F', NULL, f.is_disabled, f.is_not_trusted,
                (SELECT src.name AS source, dc.name AS target FROM sys.foreign_key_columns fc
                 LEFT JOIN sys.columns src ON src.object_id = fc.parent_object_id AND src.column_id = fc.parent_column_id
                 LEFT JOIN sys.columns dc ON dc.object_id = fc.referenced_object_id AND dc.column_id = fc.referenced_column_id
                 WHERE fc.constraint_object_id = f.object_id ORDER BY fc.constraint_column_id FOR JSON PATH, INCLUDE_NULL_VALUES),
                COALESCE(QUOTENAME(ds.name) + N'.' + QUOTENAME(dst.name), N'참조 대상 조회 불가'),
                f.update_referential_action_desc, f.delete_referential_action_desc
            FROM scope o JOIN sys.foreign_keys f ON f.parent_object_id = o.object_id
            LEFT JOIN sys.objects dst ON dst.object_id = f.referenced_object_id
            LEFT JOIN sys.schemas ds ON ds.schema_id = dst.schema_id
            ) SELECT TOP ({}) object_id, name, kind, expression, disabled, untrusted, key_columns, target, on_update, on_delete FROM rules
            ORDER BY object_id, kind, name", MAX_RULES + 1);
        let rows = self.rows(id, &sql, parameters).await?;
        if rows.len() > MAX_RULES {
            return Err(LIMIT.into());
        }
        for row in &rows {
            let object = object_for_row(&mut objects, row, 0)?;
            let (kind, mut detail) = match required_text(row, 2)? {
                "PK" => ("기본 키", key_columns(row, false)?),
                "UQ" => ("고유 키", key_columns(row, false)?),
                "F" => ("외래 키", key_columns(row, true)?),
                _ => ("CHECK", text(row, 3)?),
            };
            if row.try_get::<bool, _>(4).map_err(super::query_error)? == Some(true) {
                detail.push_str(" · 비활성");
            }
            if row.try_get::<bool, _>(5).map_err(super::query_error)? == Some(true) {
                detail.push_str(" · 미검증");
            }
            object.rules.push(DictionaryRule {
                kind,
                name: required_text(row, 1)?.into(),
                detail,
            });
        }
        let mut objects: Vec<_> = objects.into_values().collect();
        if objects.iter().any(|object| object.columns.is_empty()) {
            return Err(CHANGED.into());
        }
        objects.sort_by(|left, right| left.name.cmp(&right.name));
        let profile = &session.profile;
        Ok(SchemaDictionary {
            source: DictionarySource {
                engine: "SQL Server",
                operation: "SQL Server 데이터 사전 내보내기",
                connection: profile.settings.name.clone(),
                environment: profile.settings.environment.clone(),
                scope: format!("{}.{}", profile.settings.database, schema),
                project: profile.project_id.clone(),
                profile: profile.id.clone(),
                note:
                    "현재 연결에 공개된 SQL Server 카탈로그의 테이블·뷰와 제약을 문서에 포함합니다.",
            },
            objects,
        })
    }
}

fn bracket(name: &str) -> String {
    format!("[{}]", name.replace(']', "]]"))
}

fn key_columns(row: &Row, foreign: bool) -> Result<String> {
    let json = text(row, 6)?;
    let members: Vec<KeyMember> = if json.is_empty() {
        Vec::new()
    } else {
        serde_json::from_str(&json).map_err(|_| "SQL Server 키의 열 목록을 읽을 수 없습니다.")?
    };
    let names = members
        .iter()
        .map(|member| member.source.as_deref().map_or_else(|| "?".into(), bracket))
        .collect::<Vec<_>>()
        .join(", ");
    if !foreign {
        return Ok(names);
    }
    let referenced = members
        .iter()
        .map(|member| member.target.as_deref().map_or_else(|| "?".into(), bracket))
        .collect::<Vec<_>>()
        .join(", ");
    Ok(format!(
        "({names}) → {} ({referenced}) · ON UPDATE {} · ON DELETE {}",
        text(row, 7)?,
        text(row, 8)?,
        text(row, 9)?
    ))
}

fn text(row: &Row, index: usize) -> Result<String> {
    Ok(row
        .try_get::<&str, _>(index)
        .map_err(super::query_error)?
        .unwrap_or_default()
        .into())
}

fn object_for_row<'a>(
    objects: &'a mut BTreeMap<i32, DictionaryObject>,
    row: &Row,
    index: usize,
) -> Result<&'a mut DictionaryObject> {
    let id = row
        .try_get::<i32, _>(index)
        .map_err(super::query_error)?
        .ok_or(CHANGED)?;
    objects.get_mut(&id).ok_or_else(|| CHANGED.into())
}

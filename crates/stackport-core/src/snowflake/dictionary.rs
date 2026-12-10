use super::{
    catalog::{exact, identifier, object_names, quote},
    profiles::valid_identifier,
    Manager, Session,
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
use std::collections::BTreeMap;

const CHANGED: &str =
    "Snowflake 객체의 구조 또는 조회 권한이 달라졌습니다. 미리보기를 새로고침하세요.";
const LIMIT: &str =
    "Snowflake 데이터 사전이 객체·열 또는 규칙 한도를 넘었습니다. 객체 한 개를 선택하세요.";

impl Manager {
    pub async fn review_dictionary_source(
        &self, id: &str, schema: String, object: Option<String>,
    ) -> Result<ReviewedDictionarySource> {
        let session = self.session(id)?;
        let profile = &session.profile;
        require_native_schedule_credential(&self.store, profile, "Snowflake",
            "예약 실행에는 이 연결의 Windows 저장 토큰이 필요합니다.").await?;
        let (role, warehouse) = session.api.context()?;
        let (role, warehouse) = (role.to_owned(), warehouse.to_owned());
        let document = self.scheduled_dictionary_by_name(id, &profile.id, &schema, object.as_deref()).await?;
        Ok(ReviewedDictionarySource {
            profile_id: profile.id.clone(),
            revision: profile.revision,
            scope: DictionaryScope::Snowflake { schema, role, warehouse },
            object,
            document,
        })
    }

    pub(crate) async fn read_scheduled_dictionary(
        &self, profile_id: &str, revision: i64, schema: &str, object: Option<&str>,
        context: (&str, &str),
    ) -> Result<SchemaDictionary> {
        self.read_scheduled_dictionary_with(profile_id, revision, schema, object, context, super::Api::new).await
    }

    pub(super) async fn read_scheduled_dictionary_with(
        &self, profile_id: &str, revision: i64, schema: &str, object: Option<&str>,
        context: (&str, &str),
        make_api: impl FnOnce(super::ProfileSettings, super::AccessToken) -> Result<super::Api>,
    ) -> Result<SchemaDictionary> {
        let connection = self.open_with(profile_id.to_owned(), revision, super::TokenAuthentication::Saved, "PROD".into(), make_api).await?;
        let document = async {
            if self.session(&connection.id)?.api.context()? != context {
                return Err("Snowflake 역할 또는 웨어하우스가 바뀌었습니다. 예약을 다시 검토하세요.".into());
            }
            self.scheduled_dictionary_by_name(&connection.id, profile_id, schema, object).await
        }.await;
        let closed = self.close(&connection.id);
        document.and_then(|document| closed.map(|()| document))
    }

    async fn scheduled_dictionary_by_name(
        &self, id: &str, profile_id: &str, schema: &str, object: Option<&str>,
    ) -> Result<SchemaDictionary> {
        if !valid_identifier(schema) {
            return Err(CHANGED.into());
        }
        let session = self.session(id)?;
        let statement = format!("SELECT SCHEMA_NAME FROM {}.INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?",
            quote(&session.database));
        {
            let _operation = session.operation()?;
            let rows = session.api.query(&statement, &[schema], 1).await?;
            if rows.first().and_then(|row| row.first()).and_then(Option::as_deref) != Some(schema) {
                return Err(CHANGED.into());
            }
        }
        let object = match object {
            Some(name) => Some(self.resolve_catalog_object(id, profile_id, schema, name).await?.id),
            None => None,
        };
        self.schema_dictionary(id, schema.to_owned(), object).await
    }

    pub async fn schema_dictionary(
        &self,
        id: &str,
        schema: String,
        object: Option<String>,
    ) -> Result<SchemaDictionary> {
        if !valid_identifier(&schema) {
            return Err("Snowflake 스키마 이름을 확인하세요.".into());
        }
        let object = object.as_deref().map(object_names).transpose()?;
        if object.as_ref().is_some_and(|[owner, _]| owner != &schema) {
            return Err(CHANGED.into());
        }
        let table = object.as_ref().map(|[_, name]| name.as_str());
        let session = self.session(id)?;
        let _operation = session.operation()?;
        let objects = read_dictionary(&session, &schema, table).await?;
        let profile = &session.profile;
        Ok(SchemaDictionary { source: DictionarySource {
            engine: "Snowflake", operation: "Snowflake 데이터 사전 내보내기",
            connection: profile.settings.name.clone(), environment: profile.settings.environment.clone(),
            scope: format!("{}.{}", session.database, schema), project: profile.project_id.clone(), profile: profile.id.clone(),
            note: "현재 역할에 공개된 테이블·뷰와 제약만 포함합니다. Snowflake 표준 테이블의 키는 선언되어 있어도 강제되지 않을 수 있습니다.",
        }, objects })
    }
}

async fn read_dictionary(
    session: &Session,
    schema: &str,
    table: Option<&str>,
) -> Result<Vec<DictionaryObject>> {
    let information = format!("{}.INFORMATION_SCHEMA", quote(&session.database));
    let (suffix, parameters) = match table {
        Some(table) => ("AND TABLE_NAME = ?", vec![schema, table]),
        None => ("", vec![schema]),
    };
    let scope = format!("TABLE_SCHEMA = ? {suffix}");
    let sql = format!(
        "SELECT TABLE_NAME, TABLE_TYPE, COMMENT FROM {information}.TABLES
        WHERE {scope} ORDER BY TABLE_NAME LIMIT {}",
        MAX_OBJECTS + 1
    );
    let rows = session
        .api
        .query(&sql, &parameters, MAX_OBJECTS + 1)
        .await?;
    if rows.len() > MAX_OBJECTS {
        return Err(LIMIT.into());
    }
    let mut objects = BTreeMap::new();
    for row in rows {
        let [name, kind, comment] = exact(row)?;
        let name = identifier(name)?;
        let kind = match kind.as_deref() {
            Some("VIEW") => "뷰",
            Some("MATERIALIZED VIEW") => "구체화 뷰",
            Some(_) => "테이블",
            None => return Err(CHANGED.into()),
        };
        objects.insert(
            name.clone(),
            DictionaryObject {
                schema: schema.into(),
                name,
                kind,
                comment: comment.unwrap_or_default(),
                ..Default::default()
            },
        );
    }
    let sql = format!(
        "SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, IS_NULLABLE, COLUMN_DEFAULT,
            COMMENT, CHARACTER_MAXIMUM_LENGTH, NUMERIC_PRECISION, NUMERIC_SCALE,
            IS_IDENTITY, IDENTITY_START, IDENTITY_INCREMENT
        FROM {information}.COLUMNS WHERE {scope} ORDER BY TABLE_NAME, ORDINAL_POSITION
        LIMIT {}",
        MAX_COLUMNS + 1
    );
    let rows = session
        .api
        .query(&sql, &parameters, MAX_COLUMNS + 1)
        .await?;
    if rows.len() > MAX_COLUMNS {
        return Err(LIMIT.into());
    }
    for row in rows {
        let [table, column, data_type, nullable, default, comment, length, precision, scale, identity, start, step] =
            exact(row)?;
        let object = objects.get_mut(&identifier(table)?).ok_or(CHANGED)?;
        let data_type = data_type.ok_or(CHANGED)?;
        let declared_type = match (data_type.as_str(), precision, scale, length) {
            ("NUMBER", Some(precision), Some(scale), _) => format!("NUMBER({precision},{scale})"),
            ("TEXT" | "VARCHAR" | "BINARY" | "VARBINARY", _, _, Some(length)) => {
                format!("{data_type}({length})")
            }
            _ => data_type,
        };
        let attributes = match (identity.as_deref(), start, step) {
            (Some("YES"), Some(start), Some(step)) => format!("IDENTITY({start},{step})"),
            (Some("YES"), _, _) => "IDENTITY".into(),
            _ => String::new(),
        };
        object.columns.push(DictionaryColumn {
            name: identifier(column)?,
            declared_type,
            not_null: nullable.as_deref() == Some("NO"),
            default: default.unwrap_or_default(),
            key_position: None,
            comment: comment.unwrap_or_default(),
            attributes,
        });
    }

    let sql = format!("WITH scoped_tables AS (SELECT TABLE_NAME FROM {information}.TABLES WHERE {scope})
        SELECT t.TABLE_NAME, t.CONSTRAINT_NAME, t.CONSTRAINT_TYPE, t.ENFORCED, t.COMMENT,
            r.UNIQUE_CONSTRAINT_CATALOG, r.UNIQUE_CONSTRAINT_SCHEMA, r.UNIQUE_CONSTRAINT_NAME, r.UPDATE_RULE, r.DELETE_RULE
        FROM {information}.TABLE_CONSTRAINTS t
        LEFT JOIN {information}.REFERENTIAL_CONSTRAINTS r USING (CONSTRAINT_CATALOG, CONSTRAINT_SCHEMA, CONSTRAINT_NAME)
        WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME IN (SELECT TABLE_NAME FROM scoped_tables)
        UNION ALL
        SELECT c.CONSTRAINT_TABLE, c.CONSTRAINT_NAME, 'CHECK', NULL, c.CHECK_CLAUSE,
            NULL, NULL, NULL, NULL, NULL
        FROM {information}.CHECK_CONSTRAINTS c
        WHERE c.CONSTRAINT_SCHEMA = ? AND c.CONSTRAINT_TABLE IN (SELECT TABLE_NAME FROM scoped_tables)
        ORDER BY 1, 3, 2 LIMIT {}", MAX_RULES + 1);
    let mut rules_parameters = parameters;
    rules_parameters.extend([schema, schema]);
    let rows = session
        .api
        .query(&sql, &rules_parameters, MAX_RULES + 1)
        .await?;
    if rows.len() > MAX_RULES {
        return Err(LIMIT.into());
    }
    for row in rows {
        let [table, name, kind, enforced, comment, database, referenced_schema, referenced_key, update, delete] =
            exact(row)?;
        let object = objects.get_mut(&identifier(table)?).ok_or(CHANGED)?;
        let kind = match kind.as_deref() {
            Some("PRIMARY KEY") => "기본 키",
            Some("UNIQUE") => "고유 키",
            Some("FOREIGN KEY") => "외래 키",
            Some("CHECK") => "CHECK",
            _ => return Err(CHANGED.into()),
        };
        let mut parts = Vec::new();
        if let [Some(database), Some(schema), Some(key)] =
            [database, referenced_schema, referenced_key]
        {
            parts.push(format!(
                "참조 키 {}",
                [&database, &schema, &key].map(|part| quote(part)).join(".")
            ));
        }
        if let Some(rule) = update {
            parts.push(format!("ON UPDATE {rule}"));
        }
        if let Some(rule) = delete {
            parts.push(format!("ON DELETE {rule}"));
        }
        if let Some(comment) = comment.filter(|text| !text.is_empty()) {
            parts.push(comment);
        }
        if let Some(value) = enforced {
            parts.push(
                if value == "YES" {
                    "강제 적용"
                } else {
                    "강제 적용 안 함"
                }
                .into(),
            );
        }
        object.rules.push(DictionaryRule {
            name: identifier(name)?,
            kind,
            detail: parts.join(" · "),
        });
    }

    let qualified_schema = format!("{}.{}", quote(&session.database), quote(schema));
    let show_scope = match table {
        Some(name) => format!("TABLE {qualified_schema}.{}", quote(name)),
        None => format!("SCHEMA {qualified_schema}"),
    };
    if objects
        .values()
        .any(|object| object.rules.iter().any(|rule| rule.kind == "기본 키"))
    {
        let sql = format!("SHOW PRIMARY KEYS IN {show_scope} ->> SELECT \"table_name\", \"constraint_name\", \"column_name\", \"key_sequence\"
            FROM $1 ORDER BY 1, 2, 4 LIMIT {}", MAX_COLUMNS + 1);
        let rows = session.api.query(&sql, &[], MAX_COLUMNS + 1).await?;
        if rows.len() > MAX_COLUMNS {
            return Err(LIMIT.into());
        }
        let mut keys = BTreeMap::<_, Vec<_>>::new();
        for row in rows {
            let [table, key, column, position] = exact(row)?;
            let table = identifier(table)?;
            let key = identifier(key)?;
            let Some(object) = objects.get_mut(&table) else {
                continue;
            };
            if !object
                .rules
                .iter()
                .any(|rule| rule.kind == "기본 키" && rule.name == key)
            {
                continue;
            }
            let name = identifier(column)?;
            let column = object
                .columns
                .iter_mut()
                .find(|column| column.name == name)
                .ok_or(CHANGED)?;
            column.key_position = Some(
                position
                    .and_then(|value| value.parse().ok())
                    .ok_or(CHANGED)?,
            );
            keys.entry((table, key)).or_default().push(quote(&name));
        }
        attach_key_columns(&mut objects, "기본 키", keys);
    }
    if objects
        .values()
        .any(|object| object.rules.iter().any(|rule| rule.kind == "외래 키"))
    {
        let sql = format!("SHOW IMPORTED KEYS IN {show_scope} ->> SELECT \"fk_table_name\", \"fk_name\", \"fk_column_name\",
            \"pk_database_name\", \"pk_schema_name\", \"pk_table_name\", \"pk_column_name\"
            FROM $1 ORDER BY \"fk_table_name\", \"fk_name\", \"key_sequence\" LIMIT {}", MAX_COLUMNS + 1);
        let rows = session.api.query(&sql, &[], MAX_COLUMNS + 1).await?;
        if rows.len() > MAX_COLUMNS {
            return Err(LIMIT.into());
        }
        let mut keys = BTreeMap::<_, Vec<_>>::new();
        for row in rows {
            let [table, key, column, database, schema, target, target_column] = exact(row)?;
            let source = quote(&identifier(column)?);
            let target = if let [Some(database), Some(schema), Some(table), Some(column)] =
                [database, schema, target, target_column]
            {
                [database, schema, table, column]
                    .map(|part| quote(&part))
                    .join(".")
            } else {
                "참조 대상 조회 불가".into()
            };
            keys.entry((identifier(table)?, identifier(key)?))
                .or_default()
                .push(format!("{source} → {target}"));
        }
        attach_key_columns(&mut objects, "외래 키", keys);
    }
    let objects: Vec<_> = objects.into_values().collect();
    if objects.iter().any(|object| object.columns.is_empty()) {
        return Err(CHANGED.into());
    }
    Ok(objects)
}

fn attach_key_columns(
    objects: &mut BTreeMap<String, DictionaryObject>,
    kind: &str,
    keys: BTreeMap<(String, String), Vec<String>>,
) {
    for ((table, name), columns) in keys {
        let Some(object) = objects.get_mut(&table) else {
            continue;
        };
        let Some(rule) = object
            .rules
            .iter_mut()
            .find(|rule| rule.kind == kind && rule.name == name)
        else {
            continue;
        };
        let columns = columns.join(", ");
        rule.detail = if rule.detail.is_empty() {
            columns
        } else {
            format!("{columns} · {}", rule.detail)
        };
    }
}

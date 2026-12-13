use crate::{
    db_error, workspace_resume::active_project_name, ModelDefinition, ModelEngine, Result, Store,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS model_naming_rules (
    project_id TEXT PRIMARY KEY NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    rules TEXT NOT NULL CHECK(json_valid(rules))
);";
pub(crate) const POSTGRES_IDENTIFIER_BYTES: usize = 63;

// PostgreSQL 18 parser categories RESERVED_KEYWORD and TYPE_FUNC_NAME_KEYWORD.
// https://github.com/postgres/postgres/blob/REL_18_STABLE/src/include/parser/kwlist.h
const POSTGRES_KEYWORDS: &[&str] = &[
    "all",
    "analyse",
    "analyze",
    "and",
    "any",
    "array",
    "as",
    "asc",
    "asymmetric",
    "authorization",
    "binary",
    "both",
    "case",
    "cast",
    "check",
    "collate",
    "collation",
    "column",
    "concurrently",
    "constraint",
    "create",
    "cross",
    "current_catalog",
    "current_date",
    "current_role",
    "current_schema",
    "current_time",
    "current_timestamp",
    "current_user",
    "default",
    "deferrable",
    "desc",
    "distinct",
    "do",
    "else",
    "end",
    "except",
    "false",
    "fetch",
    "for",
    "foreign",
    "freeze",
    "from",
    "full",
    "grant",
    "group",
    "having",
    "ilike",
    "in",
    "initially",
    "inner",
    "intersect",
    "into",
    "is",
    "isnull",
    "join",
    "lateral",
    "leading",
    "left",
    "like",
    "limit",
    "localtime",
    "localtimestamp",
    "natural",
    "not",
    "notnull",
    "null",
    "offset",
    "on",
    "only",
    "or",
    "order",
    "outer",
    "overlaps",
    "placing",
    "primary",
    "references",
    "returning",
    "right",
    "select",
    "session_user",
    "similar",
    "some",
    "symmetric",
    "system_user",
    "table",
    "tablesample",
    "then",
    "to",
    "trailing",
    "true",
    "union",
    "unique",
    "user",
    "using",
    "variadic",
    "verbose",
    "when",
    "where",
    "window",
    "with",
];

#[derive(Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum NameCase {
    #[default]
    Any,
    Lower,
    Upper,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields, default)]
struct NameRule {
    prefix: String,
    suffix: String,
    max_chars: Option<u16>,
    letter_case: NameCase,
}

impl NameRule {
    fn validate(&self) -> Result<()> {
        if [&self.prefix, &self.suffix].into_iter().any(|part| {
            part.chars().count() > 256 || part.chars().any(char::is_control) || part.trim() != part
        }) {
            return Err("접두어와 접미어는 양끝 공백 없이 256자까지 지정하세요.".into());
        }
        if self
            .max_chars
            .is_some_and(|limit| !(1..=256).contains(&limit))
        {
            return Err("최대 길이를 1~256자로 지정하세요.".into());
        }
        let affixes = self.prefix.chars().count().max(self.suffix.chars().count());
        if self
            .max_chars
            .is_some_and(|limit| usize::from(limit) < affixes)
            || !case_matches(&self.prefix, self.letter_case)
            || !case_matches(&self.suffix, self.letter_case)
        {
            return Err(
                "접두어와 접미어가 최대 길이와 대소문자 규칙을 충족하도록 수정하세요.".into(),
            );
        }
        Ok(())
    }

    fn requires_key_name(&self) -> bool {
        !self.prefix.is_empty()
            || !self.suffix.is_empty()
            || self.max_chars.is_some()
            || self.letter_case != NameCase::Any
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, default)]
pub struct ModelNamingRules {
    table: NameRule,
    column: NameRule,
    key: NameRule,
    check_keywords: bool,
}

impl Default for ModelNamingRules {
    fn default() -> Self {
        Self {
            table: NameRule::default(),
            column: NameRule::default(),
            key: NameRule::default(),
            check_keywords: true,
        }
    }
}

#[derive(Serialize)]
pub struct ModelNamingPolicy {
    pub revision: i64,
    pub rules: ModelNamingRules,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum NameTarget {
    Schema,
    Table,
    Column,
    PrimaryKey,
    ForeignKey,
}

#[derive(Serialize)]
pub struct ModelNameIssue {
    pub entity: Uuid,
    pub table: String,
    target: NameTarget,
    pub name: Option<String>,
    pub messages: Vec<String>,
}

impl ModelNameIssue {
    pub(crate) fn is_column(&self) -> bool {
        matches!(self.target, NameTarget::Column)
    }
}

fn case_matches(value: &str, style: NameCase) -> bool {
    match style {
        NameCase::Any => true,
        NameCase::Lower => !value.chars().any(char::is_uppercase),
        NameCase::Upper => !value.chars().any(char::is_lowercase),
    }
}

fn keyword(name: &str, engine: ModelEngine) -> bool {
    match engine {
        ModelEngine::Sqlite => {
            // SQLite reads exactly the provided number of UTF-8 bytes.
            i32::try_from(name.len()).is_ok_and(|size| unsafe {
                rusqlite::ffi::sqlite3_keyword_check(name.as_ptr().cast(), size) != 0
            })
        }
        ModelEngine::Postgres => POSTGRES_KEYWORDS
            .binary_search(&name.to_ascii_lowercase().as_str())
            .is_ok(),
        ModelEngine::Mysql | ModelEngine::MariaDb | ModelEngine::SqlServer | ModelEngine::Oracle | ModelEngine::Snowflake => false,
    }
}

fn name_messages(
    rule: &NameRule,
    name: Option<&str>,
    target: NameTarget,
    engine: ModelEngine,
    check_keywords: bool,
) -> Vec<String> {
    let Some(name) = name.filter(|name| !name.trim().is_empty()) else {
        return if matches!(target, NameTarget::PrimaryKey | NameTarget::ForeignKey)
            && !rule.requires_key_name()
        {
            Vec::new()
        } else {
            vec!["이름을 입력하세요.".into()]
        };
    };
    let mut messages = Vec::new();
    if !name.starts_with(&rule.prefix) {
        messages.push(format!("접두어 ‘{}’로 시작해야 합니다.", rule.prefix));
    }
    if !name.ends_with(&rule.suffix) {
        messages.push(format!("접미어 ‘{}’로 끝나야 합니다.", rule.suffix));
    }
    if !case_matches(name, rule.letter_case) {
        messages.push(
            match rule.letter_case {
                NameCase::Lower => "소문자로 작성하세요.",
                NameCase::Upper => "대문자로 작성하세요.",
                NameCase::Any => unreachable!("case check passed"),
            }
            .into(),
        );
    }
    let length = name.chars().count();
    if let Some(limit) = rule.max_chars.filter(|&limit| length > usize::from(limit)) {
        messages.push(format!("최대 {limit}자 · 현재 {length}자"));
    }
    if engine == ModelEngine::Postgres && name.len() > POSTGRES_IDENTIFIER_BYTES {
        messages.push(format!(
            "PostgreSQL 이름 한도 {POSTGRES_IDENTIFIER_BYTES}바이트 · 현재 {}바이트",
            name.len()
        ));
    }
    if engine.mysql_family() && length > 64 {
        messages.push(format!("{} 이름 한도 64자 · 현재 {length}자", engine.label()));
    }
    if engine == ModelEngine::SqlServer && length > 128 {
        messages.push(format!("SQL Server 이름 한도 128자 · 현재 {length}자"));
    }
    if engine == ModelEngine::Oracle {
        if name.len() > crate::model_ddl_export::oracle_generation::IDENTIFIER_BYTES {
            messages.push(format!("Oracle 이름 한도 128바이트 · 현재 {}바이트", name.len()));
        }
        if name.contains('"') || name.chars().any(char::is_control) {
            messages.push("Oracle 식별자에서 큰따옴표와 제어 문자를 제거하세요.".into());
        }
        if matches!(target, NameTarget::Column) && name == "ROWID" {
            messages.push("Oracle 열의 대문자 ROWID 이름을 변경하세요.".into());
        }
    }
    if engine == ModelEngine::Snowflake && !crate::snowflake::valid_identifier(name) {
        messages.push("Snowflake 식별자는 제어 문자 없이 255자까지 사용할 수 있습니다.".into());
    }
    if check_keywords && keyword(name, engine) {
        messages.push(
            match engine {
                ModelEngine::Sqlite => "SQLite 키워드입니다.",
                _ => "PostgreSQL 예약어입니다.",
            }
            .into(),
        );
    }
    if matches!((engine, target), (ModelEngine::Sqlite, NameTarget::Table))
        && name.to_ascii_lowercase().starts_with("sqlite_")
    {
        messages.push("SQLite가 사용하는 sqlite_ 접두어입니다.".into());
    }
    messages
}

fn active(db: &Connection, project: &str) -> Result<()> {
    active_project_name(db, project)?
        .ok_or("활성 프로젝트를 선택하세요.")
        .map(drop)
        .map_err(Into::into)
}

fn read(db: &Connection, project: &str) -> Result<ModelNamingPolicy> {
    let saved = db
        .query_row(
            "SELECT revision, rules FROM model_naming_rules WHERE project_id=?1",
            [project],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(db_error)?;
    match saved {
        Some((revision, text)) => {
            let rules =
                serde_json::from_str(&text).map_err(|_| "저장된 명명 규칙을 읽을 수 없습니다.")?;
            Ok(ModelNamingPolicy { revision, rules })
        }
        None => Ok(ModelNamingPolicy {
            revision: 0,
            rules: ModelNamingRules::default(),
        }),
    }
}

pub(crate) fn copy_rules(db: &Connection, source: &str, destination: &str) -> Result<()> {
    db.execute(
        "INSERT INTO model_naming_rules(project_id, revision, rules)
        SELECT ?1, 1, rules FROM model_naming_rules WHERE project_id=?2",
        [destination, source],
    )
    .map_err(db_error)?;
    Ok(())
}

impl Store {
    pub fn model_naming_rules(&self, project: &str) -> Result<ModelNamingPolicy> {
        let db = self.connect()?;
        active(&db, project)?;
        read(&db, project)
    }

    pub fn save_model_naming_rules(
        &self,
        project: &str,
        expected: i64,
        rules: ModelNamingRules,
    ) -> Result<i64> {
        for rule in [&rules.table, &rules.column, &rules.key] {
            rule.validate()?;
        }
        let json = serde_json::to_string(&rules).map_err(|_| "명명 규칙을 기록할 수 없습니다.")?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        active(&tx, project)?;
        if read(&tx, project)?.revision != expected {
            return Err("명명 규칙이 변경되었습니다. 다시 불러온 뒤 저장하세요.".into());
        }
        let revision = expected
            .checked_add(1)
            .ok_or("명명 규칙 버전 한도에 도달했습니다.")?;
        tx.execute(
            "INSERT INTO model_naming_rules(project_id, revision, rules) VALUES (?1, ?2, ?3)
            ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision, rules=excluded.rules",
            params![project, revision, json],
        )
        .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(revision)
    }

    pub fn propose_model_column_names(&self, project: &str, names: Vec<String>) -> Result<Vec<String>> {
        if names.len() > 65_536 || names.iter().any(|name| name.chars().count() > 256) {
            return Err("명명 규칙을 적용할 열 이름과 범위를 확인하세요.".into());
        }
        let rule = self.model_naming_rules(project)?.rules.column;
        Ok(names.into_iter().map(|name| {
            if name.trim().is_empty() {
                return name;
            }
            let name = match rule.letter_case {
                NameCase::Any => name,
                NameCase::Lower => name.to_lowercase(),
                NameCase::Upper => name.to_uppercase(),
            };
            let prefix = if name.starts_with(&rule.prefix) { "" } else { &rule.prefix };
            let suffix = if name.ends_with(&rule.suffix) { "" } else { &rule.suffix };
            format!("{prefix}{name}{suffix}")
        }).collect())
    }

    pub fn check_model_names(
        &self,
        project: &str,
        model: &ModelDefinition,
        engine: ModelEngine,
    ) -> Result<Vec<ModelNameIssue>> {
        model.encode(true)?;
        let mut db = self.connect()?;
        let snapshot = db.transaction().map_err(db_error)?;
        active(&snapshot, project)?;
        let rules = read(&snapshot, project)?.rules;
        let glossary = crate::model_glossary::GlossaryNames::read(&snapshot, project)?;
        snapshot.commit().map_err(db_error)?;
        let engine = model.engine.unwrap_or(engine);
        let schema_rule = NameRule::default();
        let mut issues = Vec::new();
        let tables: HashMap<_, _> = model
            .entities
            .iter()
            .map(|entity| (entity.id, entity))
            .collect();
        let mut inspect = |entity: Uuid, table: &str, target, rule, name| {
            let mut messages = name_messages(rule, name, target, engine, rules.check_keywords);
            if let Some(name) = name {
                messages.extend(glossary.warnings(name).into_iter().map(str::to_owned));
            }
            if !messages.is_empty() {
                issues.push(ModelNameIssue {
                    entity,
                    table: table.into(),
                    target,
                    name: name.map(str::to_owned),
                    messages,
                });
            }
        };
        for entity in &model.entities {
            let table = entity.schema.as_ref().map_or_else(
                || entity.name.clone(),
                |schema| format!("{schema}.{}", entity.name),
            );
            if let Some(schema) = &entity.schema {
                inspect(
                    entity.id,
                    &table,
                    NameTarget::Schema,
                    &schema_rule,
                    Some(schema.as_str()),
                );
            }
            inspect(
                entity.id,
                &table,
                NameTarget::Table,
                &rules.table,
                Some(entity.name.as_str()),
            );
            for column in &entity.columns {
                inspect(
                    entity.id,
                    &table,
                    NameTarget::Column,
                    &rules.column,
                    Some(column.name.as_str()),
                );
            }
            if entity.columns.iter().any(|column| column.primary_key) {
                inspect(
                    entity.id,
                    &table,
                    NameTarget::PrimaryKey,
                    &rules.key,
                    entity.primary_key_name.as_deref(),
                );
            }
        }
        for relation in &model.relationships {
            if let Some(source) = tables.get(&relation.source) {
                let table = source.schema.as_ref().map_or_else(
                    || source.name.clone(),
                    |schema| format!("{schema}.{}", source.name),
                );
                inspect(
                    source.id,
                    &table,
                    NameTarget::ForeignKey,
                    &rules.key,
                    relation.name.as_deref(),
                );
            }
        }
        Ok(issues)
    }
}

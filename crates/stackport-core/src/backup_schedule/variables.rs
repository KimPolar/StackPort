use crate::{db_error, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Serialize;
use std::{collections::BTreeMap, env};

pub type BackupVariables = BTreeMap<String, String>;

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_variable_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL CHECK(revision>0),
        variables TEXT NOT NULL CHECK(json_type(variables)='object')
    );
    INSERT OR IGNORE INTO backup_variable_settings(id, revision, variables) VALUES (1, 1, '{}');";

#[derive(Serialize)]
pub struct BackupWorkspaceVariables {
    revision: i64,
    variables: BackupVariables,
}

impl Store {
    pub fn backup_workspace_variables(&self) -> Result<BackupWorkspaceVariables> {
        workspace_variables(&self.connect()?)
    }

    pub fn save_backup_workspace_variables(
        &self,
        revision: i64,
        variables: BackupVariables,
    ) -> Result<BackupWorkspaceVariables> {
        validate(&variables)?;
        let encoded = serde_json::to_string(&variables)
            .map_err(|_| "작업 공간 변수를 저장하지 못했습니다.")?;
        self.connect()?.query_row(
            "UPDATE backup_variable_settings SET revision=revision+1, variables=?2 WHERE id=1 AND revision=?1 RETURNING revision, variables",
            params![revision, encoded], from_row,
        ).optional().map_err(db_error)?.ok_or_else(|| "다른 창에서 작업 공간 변수를 변경했습니다. 최신 값을 불러오세요.".into())
    }
}

fn from_row(row: &Row<'_>) -> rusqlite::Result<BackupWorkspaceVariables> {
    let raw: String = row.get(1)?;
    let variables = serde_json::from_str(&raw).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(1, rusqlite::types::Type::Text, Box::new(error))
    })?;
    Ok(BackupWorkspaceVariables {
        revision: row.get(0)?,
        variables,
    })
}

fn workspace_variables(db: &Connection) -> Result<BackupWorkspaceVariables> {
    db.query_row(
        "SELECT revision, variables FROM backup_variable_settings WHERE id=1",
        [],
        from_row,
    )
    .map_err(db_error)
}

pub(super) fn validate_name(name: &str) -> Result<()> {
    if name.len() > 40
        || !name.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        || !name
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return Err(
            "변수 이름은 영문 대문자로 시작하고 대문자·숫자·밑줄 1~40자를 사용하세요.".into(),
        );
    }
    Ok(())
}

fn validate_value(value: &str) -> Result<()> {
    if value.is_empty() || value.len() > 256 || value.chars().any(char::is_control) {
        return Err("변수 값은 제어 문자 없이 1~256바이트로 입력하세요.".into());
    }
    Ok(())
}

pub(super) fn validate(variables: &BackupVariables) -> Result<()> {
    if variables.len() > 64 {
        return Err("일반 변수는 최대 64개까지 지정할 수 있습니다.".into());
    }
    for (name, value) in variables {
        validate_name(name)?;
        validate_value(value)?;
    }
    Ok(())
}

pub(super) fn resolve<'a>(
    db: &Connection,
    overrides: &BackupVariables,
    names: impl IntoIterator<Item = &'a str>,
) -> Result<BackupVariables> {
    validate(overrides)?;
    let mut names = names.into_iter().peekable();
    let mut resolved = BackupVariables::new();
    if names.peek().is_none() {
        return Ok(resolved);
    }
    let workspace = workspace_variables(db)?.variables;
    for name in names {
        validate_name(name)?;
        if resolved.contains_key(name) {
            continue;
        }
        let value = overrides
            .get(name)
            .or_else(|| workspace.get(name))
            .cloned()
            .or_else(|| env::var(format!("STACKPORT_BACKUP_VAR_{name}")).ok())
            .ok_or_else(|| format!("일반 변수 {name}에 값을 지정하세요."))?;
        validate_value(&value)?;
        resolved.insert(name.into(), value);
    }
    Ok(resolved)
}

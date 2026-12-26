//! Explicitly saved commands only. Never include names or command text in diagnostics or audit.

use crate::{
    db_error, insert_audit, require_changed, sql_templates::require_active_project, valid_name,
    AuditRecord, Result, Store,
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

// NULL represents this workspace user's personal collection. SQLite's ordinary
// UNIQUE constraint treats NULLs as distinct, so it needs its own name index.
pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS terminal_snippets (
    id TEXT NOT NULL PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE CHECK(length(name) BETWEEN 1 AND 80),
    shell TEXT NOT NULL CHECK(shell IN ('any','powershell','cmd','posix')),
    body TEXT NOT NULL CHECK(length(CAST(body AS BLOB)) BETWEEN 1 AND 4095),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
    UNIQUE(project_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS terminal_snippets_personal_names
    ON terminal_snippets(name) WHERE project_id IS NULL;";

const STALE: &str = "명령 스니펫이 변경되었거나 삭제되었습니다. 새로 고침 후 다시 시도하세요.";

#[derive(Serialize)]
pub struct TerminalSnippet {
    pub id: String,
    pub name: String,
    pub shell: String,
    pub body: String,
    pub revision: i64,
}

impl fmt::Debug for TerminalSnippet {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TerminalSnippet")
            .field("id", &self.id)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalSnippetInput {
    pub name: String,
    pub shell: String,
    pub body: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TerminalSnippetWrite {
    Create {
        snippet: TerminalSnippetInput,
    },
    Update {
        id: String,
        revision: i64,
        snippet: TerminalSnippetInput,
    },
}

impl Store {
    pub fn list_terminal_snippets(&self, project_id: Option<&str>) -> Result<Vec<TerminalSnippet>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        if let Some(project) = project_id {
            require_active_project(&tx, project)?;
        }
        let snippets = read_scope(&tx, project_id)?;
        tx.commit().map_err(db_error)?;
        Ok(snippets)
    }

    pub fn save_terminal_snippet(
        &self,
        project_id: Option<&str>,
        write: TerminalSnippetWrite,
    ) -> Result<TerminalSnippet> {
        let (id, previous, input) = match write {
            TerminalSnippetWrite::Create { snippet } => (Uuid::new_v4().to_string(), None, snippet),
            TerminalSnippetWrite::Update {
                id,
                revision,
                snippet,
            } => (id, Some(revision), snippet),
        };
        validate(&input)?;
        let saved = TerminalSnippet {
            id,
            name: input.name.trim().to_owned(),
            shell: input.shell,
            body: input.body,
            revision: previous.unwrap_or(0).checked_add(1).ok_or(STALE)?,
        };
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if let Some(project) = project_id {
            require_active_project(&tx, project)?;
        }
        let operation = if let Some(revision) = previous {
            let changed = tx.execute(
                "UPDATE terminal_snippets SET name = ?4, shell = ?5, body = ?6, revision = revision + 1
                 WHERE project_id IS ?1 AND id = ?2 AND revision = ?3",
                params![project_id, saved.id, revision, saved.name, saved.shell, saved.body],
            ).map_err(write_error)?;
            require_changed(changed, STALE)?;
            "terminal_snippet.update"
        } else {
            let count: i64 = tx
                .query_row(
                    "SELECT count(*) FROM terminal_snippets WHERE project_id IS ?1",
                    [project_id],
                    |row| row.get(0),
                )
                .map_err(db_error)?;
            if count >= 128 {
                return Err("저장소마다 명령 스니펫을 최대 128개 저장할 수 있습니다.".into());
            }
            insert(&tx, project_id, &saved)?;
            "terminal_snippet.create"
        };
        record(&tx, project_id, operation)?;
        tx.commit().map_err(db_error)?;
        Ok(saved)
    }

    pub fn delete_terminal_snippet(
        &self,
        project_id: Option<&str>,
        id: &str,
        revision: i64,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if let Some(project) = project_id {
            require_active_project(&tx, project)?;
        }
        let changed = tx.execute(
            "DELETE FROM terminal_snippets WHERE project_id IS ?1 AND id = ?2 AND revision = ?3",
            params![project_id, id, revision],
        ).map_err(db_error)?;
        require_changed(changed, STALE)?;
        record(&tx, project_id, "terminal_snippet.delete")?;
        tx.commit().map_err(db_error)
    }
}

fn read_scope(db: &Connection, project_id: Option<&str>) -> Result<Vec<TerminalSnippet>> {
    let mut statement = db
        .prepare(
            "SELECT id, name, shell, body, revision FROM terminal_snippets
         WHERE project_id IS ?1 ORDER BY name, id",
        )
        .map_err(db_error)?;
    let rows = statement
        .query_map([project_id], |row| {
            Ok(TerminalSnippet {
                id: row.get(0)?,
                name: row.get(1)?,
                shell: row.get(2)?,
                body: row.get(3)?,
                revision: row.get(4)?,
            })
        })
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<_>>().map_err(db_error)
}

fn insert(db: &Connection, project_id: Option<&str>, item: &TerminalSnippet) -> Result<()> {
    db.execute(
        "INSERT INTO terminal_snippets(id, project_id, name, shell, body) VALUES(?1, ?2, ?3, ?4, ?5)",
        params![item.id, project_id, item.name, item.shell, item.body],
    ).map_err(write_error)?;
    Ok(())
}

pub(crate) fn copy_project_snippets(
    db: &Connection,
    source: &str,
    destination: &str,
) -> Result<usize> {
    let items = read_scope(db, Some(source))?;
    let count = items.len();
    for mut item in items {
        item.id = Uuid::new_v4().to_string();
        insert(db, Some(destination), &item)?;
    }
    Ok(count)
}

fn write_error(error: rusqlite::Error) -> String {
    if matches!(&error, rusqlite::Error::SqliteFailure(code, _) if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
    {
        return "이 저장소에 같은 이름의 명령 스니펫이 있습니다.".into();
    }
    "명령 스니펫을 저장할 수 없습니다.".into()
}

fn record(db: &Connection, project_id: Option<&str>, operation: &'static str) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: &Uuid::new_v4().to_string(),
            operation,
            project_id,
            profile_id: None,
            environment: None,
            object_name: None,
            outcome: "succeeded",
            affected_count: Some(1),
        },
    )
}

fn forbidden(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{fffd}'
        )
}

fn validate(input: &TerminalSnippetInput) -> Result<()> {
    if !matches!(input.shell.as_str(), "any" | "powershell" | "cmd" | "posix") {
        return Err("지원하지 않는 셸입니다.".into());
    }
    if input.name.len() > 4095
        || valid_name(&input.name)?.chars().count() > 80
        || input.name.chars().any(forbidden)
    {
        return Err("제어 문자 없이 80자 이내의 스니펫 이름을 입력하세요.".into());
    }
    if input.body.trim().is_empty() || input.body.len() > 4095 || input.body.chars().any(forbidden)
    {
        return Err("제어 문자 없이 UTF-8 기준 4,095바이트 이내의 한 줄 명령을 입력하세요.".into());
    }
    if contains_secret(&input.body) || contains_secret(&input.name) {
        return Err("비밀번호나 토큰은 저장할 수 없습니다. 값 대신 {{변수}}를 사용하세요.".into());
    }
    Ok(())
}

// Catch common assignments, CLI options and HTTP credentials without evaluating shell input.
pub(crate) fn contains_secret(text: &str) -> bool {
    let text = text.to_ascii_lowercase();
    if (text.contains("-----begin ") && text.contains("private key"))
        || text.contains("putty-user-key-file-")
    {
        return true;
    }
    let mut words = text.split_whitespace().peekable();
    while let Some(word) = words.next() {
        let user = match word {
            "-u" | "--user" => words.peek().copied(),
            _ => word
                .strip_prefix("-u=")
                .or_else(|| word.strip_prefix("--user=")),
        };
        if user
            .and_then(|v| v.split_once(':'))
            .is_some_and(|(_, password)| literal(password))
        {
            return true;
        }
    }
    for uri in text.split("://").skip(1) {
        let authority = uri
            .split(['/', '?', '#', ' ', '"', '\''])
            .next()
            .unwrap_or("");
        if let Some((_, password)) = authority
            .rsplit_once('@')
            .and_then(|(user, _)| user.split_once(':'))
        {
            if literal(password) {
                return true;
            }
        }
    }
    for key in [
        "password",
        "passwd",
        "passphrase",
        "pass",
        "pgpassword",
        "dbpassword",
        "pwd",
        "pw",
        "token",
        "accesstoken",
        "refreshtoken",
        "authtoken",
        "idtoken",
        "secret",
        "secret_key",
        "secret-key",
        "clientsecret",
        "api_key",
        "api-key",
        "apikey",
        "access_key",
        "private_key",
        "authorization",
        "bearer",
        "identified by",
        "rediscli_auth",
        "비밀번호",
        "암호",
        "토큰",
        "비밀키",
    ] {
        for (index, _) in text.match_indices(key) {
            let before = &text[..index];
            if before.ends_with(|c: char| c.is_ascii_alphanumeric()) {
                continue;
            }
            let tail = text[index + key.len()..].trim_start_matches(['"', '\'', '\\']);
            let mut value = if let Some(value) = tail.trim_start().strip_prefix(['=', ':']) {
                value.trim_start()
            } else if tail.starts_with(' ')
                && (before.ends_with('-')
                    || matches!(key, "bearer" | "identified by")
                    || key == "password" && tail.trim_start().starts_with(['"', '\'']))
            {
                tail.trim_start()
            } else {
                continue;
            };
            if key == "authorization" {
                if let Some((scheme, credential)) = value.split_once(' ') {
                    if matches!(scheme, "bearer" | "basic" | "token") {
                        value = credential.trim_start();
                    }
                }
            }
            if literal(value) {
                return true;
            }
        }
    }
    false
}

fn literal(value: &str) -> bool {
    let value = value.trim_start_matches(['"', '\'', '\\']).trim_start();
    if value.is_empty() {
        return false;
    }
    let Some((parameter, tail)) = value.strip_prefix("{{").and_then(|v| v.split_once("}}")) else {
        return true;
    };
    parameter.trim().is_empty()
        || parameter.contains(['{', '}', '='])
        || !(tail.is_empty() || tail.starts_with([' ', '"', '\'', '\\', '&', ';', '|', ',', '}']))
}

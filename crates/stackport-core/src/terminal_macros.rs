//! Personal macro definitions only. Targets, resolved arguments and run output
//! belong to the active terminal and never enter the workspace or its audit log.

use crate::{
    db_error, insert_audit, require_changed, terminal_snippets::contains_secret, valid_name,
    AuditRecord, Result, Store,
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::fmt;
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS terminal_macros (
    id TEXT NOT NULL PRIMARY KEY,
    name TEXT NOT NULL COLLATE NOCASE CHECK(length(name) BETWEEN 1 AND 80),
    shell TEXT NOT NULL CHECK(shell IN ('cmd','powershell','posix')),
    steps TEXT NOT NULL CHECK(json_valid(steps) AND json_type(steps)='array'
        AND json_array_length(steps) BETWEEN 1 AND 256),
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS terminal_macro_names ON terminal_macros(name);";

const STALE: &str = "매크로가 변경되었거나 삭제되었습니다. 새로 고침 후 다시 시도하세요.";
const INVALID_STEPS: &str = "저장된 매크로의 단계 형식을 확인할 수 없습니다.";
const SENSITIVE: &str =
    "민감한 정보가 포함된 것으로 보입니다. 매크로에서 암호, 토큰, 인증 관련 옵션을 제거하세요.";

#[derive(Serialize)]
pub struct TerminalMacro {
    pub id: String,
    pub revision: i64,
    pub name: String,
    pub shell: String,
    pub steps: Vec<TerminalMacroStep>,
}

impl fmt::Debug for TerminalMacro {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TerminalMacro")
            .field("id", &self.id)
            .field("revision", &self.revision)
            .field("step_count", &self.steps.len())
            .finish_non_exhaustive()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "snake_case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum TerminalMacroStep {
    Command {
        text: String,
        wait_for: String,
        timeout_seconds: u64,
    },
    Key {
        key: String,
        timeout_seconds: u64,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TerminalMacroInput {
    pub name: String,
    pub shell: String,
    pub steps: Vec<TerminalMacroStep>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TerminalMacroWrite {
    Create {
        input: TerminalMacroInput,
    },
    Update {
        id: String,
        revision: i64,
        input: TerminalMacroInput,
    },
}

fn forbidden(c: char) -> bool {
    c.is_control()
        || matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{fffd}')
}

// Check the utility as well as the switch. Preserve unrelated options like
// ssh -p, unzip -p or sudo -s. Match quoted Windows executables and POSIX paths.
fn uses_password_switch(text: &str) -> bool {
    let redirected = text.contains(['|', '<']);
    for segment in text.split([';', '|', '&', '(', ')']) {
        let (mut zip, mut seven_zip, mut sudo) = (false, false, false);
        for raw in segment.split_whitespace() {
            let word = raw.trim_matches(['"', '\'']);
            if let Some(flags) = word.strip_prefix('-') {
                if zip
                    && flags
                        .bytes()
                        .take_while(u8::is_ascii_alphanumeric)
                        .any(|c| c == b'P')
                {
                    return true;
                }
                if seven_zip && flags.starts_with(['p', 'P']) {
                    return true;
                }
                if sudo
                    && (word == "--stdin"
                        || flags
                            .bytes()
                            .take_while(u8::is_ascii_alphabetic)
                            .any(|c| c == b'S'))
                {
                    return true;
                }
            } else if !redirected {
                sudo = false;
            }
            let program = word
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            match program.strip_suffix(".exe").unwrap_or(&program) {
                "zip" | "unzip" => zip = true,
                "7z" | "7za" | "7zr" | "7zz" | "7zzs" => seven_zip = true,
                "sudo" => sudo = true,
                _ => {}
            }
        }
    }
    false
}

pub(crate) fn sensitive(text: &str) -> bool {
    contains_secret(text)
        || uses_password_switch(text)
        || text
            .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-'))
            .any(|word| {
                [
                    "github_pat_",
                    "ghp_",
                    "glpat-",
                    "sk-",
                    "xoxb-",
                    "xoxp-",
                    "AKIA",
                    "ASIA",
                ]
                .iter()
                .any(|&prefix| {
                    word.strip_prefix(prefix)
                        .is_some_and(|value| value.len() >= 16)
                })
            })
}

impl TerminalMacroInput {
    fn checked(self, id: String, revision: i64) -> Result<TerminalMacro> {
        if !matches!(self.shell.as_str(), "cmd" | "powershell" | "posix") {
            return Err("매크로를 실행할 셸을 선택하세요.".into());
        }
        let name = valid_name(&self.name)?;
        if name.chars().count() > 80 || self.name.chars().any(forbidden) {
            return Err("제어 문자 없이 80자 이내의 매크로 이름을 입력하세요.".into());
        }
        if sensitive(name) {
            return Err(SENSITIVE.into());
        }
        if !(1..=256).contains(&self.steps.len()) {
            return Err("매크로 하나에 1~256단계를 지정하세요.".into());
        }
        for step in &self.steps {
            let timeout = match step {
                TerminalMacroStep::Command {
                    text,
                    wait_for,
                    timeout_seconds,
                } => {
                    if text.trim().is_empty() || text.len() > 4095 || text.chars().any(forbidden) {
                        return Err("명령은 제어 문자 없이 UTF-8 기준 4,095바이트 이내의 한 줄로 입력하세요.".into());
                    }
                    if wait_for.len() > 4095 || wait_for.chars().any(forbidden) {
                        return Err("기다릴 텍스트는 제어 문자 없이 UTF-8 기준 4,095바이트 이내로 입력하세요.".into());
                    }
                    if sensitive(text) || sensitive(wait_for) {
                        return Err(SENSITIVE.into());
                    }
                    timeout_seconds
                }
                TerminalMacroStep::Key {
                    key,
                    timeout_seconds,
                } => {
                    if !matches!(key.as_str(), "Ctrl+L" | "Ctrl+C") {
                        return Err("매크로 키는 Ctrl+L 또는 Ctrl+C만 사용할 수 있습니다.".into());
                    }
                    timeout_seconds
                }
            };
            if !(1..=300).contains(timeout) {
                return Err("단계별 제한 시간은 1초부터 300초까지 지정하세요.".into());
            }
        }
        Ok(TerminalMacro {
            id,
            revision,
            name: name.to_owned(),
            shell: self.shell,
            steps: self.steps,
        })
    }
}

impl Store {
    pub fn terminal_macro_is_current(&self, id: &str, revision: i64) -> Result<bool> {
        self.connect()?
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM terminal_macros WHERE id=?1 AND revision=?2)",
                params![id, revision],
                |row| row.get(0),
            )
            .map_err(db_error)
    }

    pub fn list_terminal_macros(&self) -> Result<Vec<TerminalMacro>> {
        let db = self.connect()?;
        let mut statement = db
            .prepare(
                "SELECT id, revision, name, shell, steps FROM terminal_macros ORDER BY name, id",
            )
            .map_err(db_error)?;
        let mut rows = statement.query([]).map_err(db_error)?;
        let mut items = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let raw: String = row.get(4).map_err(db_error)?;
            let input = TerminalMacroInput {
                name: row.get(2).map_err(db_error)?,
                shell: row.get(3).map_err(db_error)?,
                steps: serde_json::from_str(&raw).map_err(|_| INVALID_STEPS)?,
            };
            items
                .push(input.checked(row.get(0).map_err(db_error)?, row.get(1).map_err(db_error)?)?);
        }
        Ok(items)
    }

    pub fn save_terminal_macro(&self, write: TerminalMacroWrite) -> Result<TerminalMacro> {
        let (id, previous, input) = match write {
            TerminalMacroWrite::Create { input } => (Uuid::new_v4().to_string(), None, input),
            TerminalMacroWrite::Update {
                id,
                revision,
                input,
            } => (id, Some(revision), input),
        };
        let revision = previous.unwrap_or(0).checked_add(1).ok_or(STALE)?;
        let saved = input.checked(id, revision)?;
        let steps = serde_json::to_string(&saved.steps).map_err(|_| INVALID_STEPS)?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let operation =
            if let Some(previous) = previous {
                let changed = tx.execute(
                "UPDATE terminal_macros SET name=?3, shell=?4, steps=?5, revision=revision+1
                 WHERE id=?1 AND revision=?2",
                params![saved.id, previous, saved.name, saved.shell, steps],
            ).map_err(write_error)?;
                require_changed(changed, STALE)?;
                "terminal_macro.update"
            } else {
                tx.execute(
                    "INSERT INTO terminal_macros(id, name, shell, steps) VALUES (?1, ?2, ?3, ?4)",
                    params![saved.id, saved.name, saved.shell, steps],
                )
                .map_err(write_error)?;
                "terminal_macro.create"
            };
        record(&tx, operation)?;
        tx.commit().map_err(db_error)?;
        Ok(saved)
    }

    pub fn delete_terminal_macro(&self, id: &str, revision: i64) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let changed = tx
            .execute(
                "DELETE FROM terminal_macros WHERE id=?1 AND revision=?2",
                params![id, revision],
            )
            .map_err(db_error)?;
        require_changed(changed, STALE)?;
        record(&tx, "terminal_macro.delete")?;
        tx.commit().map_err(db_error)
    }
}

fn write_error(error: rusqlite::Error) -> String {
    if matches!(error, rusqlite::Error::SqliteFailure(code, _) if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
    {
        return "같은 이름의 개인 매크로가 있습니다.".into();
    }
    "매크로를 저장할 수 없습니다.".into()
}

fn record(db: &Connection, operation: &'static str) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: &Uuid::new_v4().to_string(),
            operation,
            project_id: None,
            profile_id: None,
            environment: None,
            object_name: None,
            outcome: "succeeded",
            affected_count: Some(1),
        },
    )
}

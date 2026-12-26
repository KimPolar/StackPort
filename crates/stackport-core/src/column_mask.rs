//! Desktop display policy. A process opens a single workspace. Its grids,
//! detached windows and streaming writers must use the same immutable rules,
//! including when a saved change is pending and a query is still running.
use crate::{db_error, Result, Store};
use rusqlite::{params, OptionalExtension};
use serde::Serialize;
use std::{collections::HashSet, env, sync::OnceLock};

pub(crate) const MASKED: &str = "••••";
pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS column_mask_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL CHECK(revision>0),
        names TEXT NOT NULL CHECK(json_type(names)='array')
    );
    INSERT OR IGNORE INTO column_mask_settings(id,revision,names) VALUES (1,1,'[]');";

#[derive(Default)]
pub(crate) struct ColumnMask {
    names: HashSet<String>,
    locked: Vec<String>,
    workspace: Vec<String>,
}

static ACTIVE: OnceLock<ColumnMask> = OnceLock::new();

impl ColumnMask {
    pub(crate) fn current() -> &'static Self {
        // Library callers that do not start the desktop have no workspace display policy.
        static EMPTY: std::sync::LazyLock<ColumnMask> = std::sync::LazyLock::new(ColumnMask::default);
        ACTIVE.get().unwrap_or_else(|| &EMPTY)
    }

    #[cfg(test)]
    pub(crate) fn new(columns: &[&str]) -> Self {
        Self::compile(
            Vec::new(),
            columns.iter().map(|name| name.to_string()).collect(),
        )
    }

    fn compile(locked: Vec<String>, workspace: Vec<String>) -> Self {
        let names = locked
            .iter()
            .chain(&workspace)
            .map(|s| s.trim().to_lowercase())
            .collect();
        Self {
            names,
            locked,
            workspace,
        }
    }

    pub(crate) fn matches(&self, name: &str) -> bool {
        if self.names.is_empty() {
            return false;
        }
        let folded = name.trim().to_lowercase();
        // SQLite's SELECT * FROM (...) wrapper renames duplicate labels to
        // name:1, name:2, etc. Protect every occurrence of a configured name.
        self.names.contains(&folded)
            || folded.rsplit_once(':').is_some_and(|(base, suffix)| {
                !suffix.is_empty()
                    && suffix.bytes().all(|b| b.is_ascii_digit())
                    && self.names.contains(base.trim_end())
            })
    }

    pub(crate) fn any<'a>(&self, names: impl IntoIterator<Item = &'a str>) -> bool {
        !self.names.is_empty() && names.into_iter().any(|name| self.matches(name))
    }
}

#[derive(Serialize)]
pub struct ColumnMaskSettings {
    pub revision: i64,
    pub columns: Vec<String>,
    pub locked: Vec<String>,
    pub active: Vec<String>,
}

fn validate(columns: Vec<String>) -> Result<Vec<String>> {
    if columns.len() > 128 {
        return Err("마스킹할 열은 128개까지 지정할 수 있습니다.".into());
    }
    let mut seen = HashSet::new();
    let mut names = Vec::new();
    for column in columns {
        let name = column.trim();
        if name.is_empty() || name.chars().count() > 256 || name.chars().any(char::is_control) {
            return Err("열 이름은 제어 문자를 제외한 1~256자로 입력하세요.".into());
        }
        if seen.insert(name.to_lowercase()) {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

fn decode(json: &str) -> Result<Vec<String>> {
    let names = serde_json::from_str(json).map_err(|_| "마스킹 열 목록을 읽을 수 없습니다.")?;
    validate(names)
}

impl Store {
    fn saved_column_mask(&self) -> Result<(i64, Vec<String>)> {
        let (revision, json): (i64, String) = self
            .connect()?
            .query_row(
                "SELECT revision,names FROM column_mask_settings WHERE id=1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        Ok((revision, decode(&json)?))
    }

    /// Called once before any window, scheduler or connection is started.
    pub fn activate_column_mask(&self) -> Result<()> {
        let locked = match env::var("STACKPORT_MASK_COLUMNS") {
            Err(env::VarError::NotPresent) => Vec::new(),
            Ok(json) => decode(&json)
                .map_err(|_| "STACKPORT_MASK_COLUMNS에 열 이름을 JSON 배열로 지정하세요.")?,
            Err(_) => return Err("STACKPORT_MASK_COLUMNS를 읽을 수 없습니다.".into()),
        };
        let (_, workspace) = self.saved_column_mask()?;
        ACTIVE
            .set(ColumnMask::compile(locked, workspace))
            .map_err(|_| "이 프로세스에는 이미 마스킹 설정이 적용되었습니다.".to_string())
    }

    pub fn column_mask_settings(&self) -> Result<ColumnMaskSettings> {
        let (revision, columns) = self.saved_column_mask()?;
        let mask = ColumnMask::current();
        Ok(ColumnMaskSettings {
            revision,
            columns,
            locked: mask.locked.clone(),
            active: mask.workspace.clone(),
        })
    }

    pub fn save_column_mask_settings(
        &self,
        revision: i64,
        columns: Vec<String>,
    ) -> Result<ColumnMaskSettings> {
        let columns = validate(columns)?;
        let json =
            serde_json::to_string(&columns).map_err(|_| "마스킹 열 목록을 저장하지 못했습니다.")?;
        let revision = self.connect()?.query_row(
            "UPDATE column_mask_settings SET names=?2,revision=revision+1 WHERE id=1 AND revision=?1 RETURNING revision",
            params![revision, json], |row| row.get(0)
        ).optional().map_err(db_error)?.ok_or("다른 창에서 마스킹 설정을 변경했습니다. 최신 설정을 다시 불러오세요.")?;
        let mask = ColumnMask::current();
        Ok(ColumnMaskSettings {
            revision,
            columns,
            locked: mask.locked.clone(),
            active: mask.workspace.clone(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_rules_survive_empty_workspace_and_duplicate_sqlite_labels() {
        let policy = ColumnMask::compile(vec!["EmaiL".into(), "이름".into()], vec![]);
        assert!(policy.matches("email"));
        assert!(policy.matches("EMAIL:1"));
        assert!(policy.matches(" 이름 "));
        assert!(!policy.matches("email:abc"));
        assert!(!policy.matches("email_verified"));
        assert!(!policy.matches("other"));
    }

    #[test]
    fn column_lists_are_bounded_and_validated_without_echoing_input() {
        assert_eq!(
            decode(r#"[" eMail ","EMAIL","상세,주소"]"#).unwrap(),
            ["eMail", "상세,주소"]
        );
        for bad in ["null", "{}", "[1]", r#"[""]"#, r#"["private\nvalue"]"#] {
            assert!(!decode(bad).unwrap_err().contains("private"));
        }
        assert!(validate(vec!["x".into(); 129]).is_err());
        assert!(validate(vec!["가".repeat(257)]).is_err());
    }
}

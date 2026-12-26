use crate::{
    db_error, sql_file::sql_document_path, workspace_favorites::sql_profile_identity,
    DatabaseFolderEngine, RdpRequest, Result, SqlFileEncoding, Store, MAX_SSH_HOPS,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

pub(super) const SCHEMA: &str = "CREATE TABLE workspace_resume (
    slot INTEGER PRIMARY KEY CHECK(slot IN (0, 1)),
    revision INTEGER NOT NULL CHECK(revision > 0),
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    profile_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
    explorer_open INTEGER NOT NULL CHECK(explorer_open IN (0, 1)),
    layout TEXT NOT NULL CHECK(length(layout) <= 4096),
    database_selection TEXT,
    terminal_selection TEXT,
    sftp_selection TEXT,
    rdp_selection TEXT,
    sql_tabs TEXT
);";

pub(super) fn migrate(db: &Connection) -> Result<()> {
    for column in [
        "database_selection",
        "terminal_selection",
        "sftp_selection",
        "rdp_selection",
        "sql_tabs",
    ] {
        let installed: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM pragma_table_info('workspace_resume') WHERE name=?1)",
                [column],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if !installed {
            db.execute_batch(&format!(
                "ALTER TABLE workspace_resume ADD COLUMN {column} TEXT;"
            ))
            .map_err(db_error)?;
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeTool {
    Workspace,
    Terminal,
    Files,
    Rdp,
    Network,
    Models,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeDirection {
    Side,
    Stack,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResumeLayout {
    Tool {
        tool: ResumeTool,
    },
    Split {
        direction: ResumeDirection,
        size: u8,
        first: Box<ResumeLayout>,
        second: Box<ResumeLayout>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceResume {
    pub project_id: Option<String>,
    pub profile_id: Option<String>,
    pub explorer_open: bool,
    pub layout: ResumeLayout,
    pub database_selection: Option<ResumeDatabaseSelection>,
    pub terminal_selection: Option<ResumeTerminalSelection>,
    pub sftp_selection: Option<ResumeSftpSelection>,
    pub rdp_selection: Option<Vec<ResumeRdpClient>>,
    pub sql_tabs: Option<Vec<ResumeSqlTabSet>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeSqlTabSet {
    pub project_id: String,
    pub profile_id: String,
    pub project_name: String,
    pub profile_name: String,
    pub active_number: Option<u32>,
    pub tabs: Vec<ResumeSqlTab>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeSqlTab {
    pub number: u32,
    pub path: String,
    pub encoding: SqlFileEncoding,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeRdpClient {
    pub id: Uuid,
    pub request: RdpRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeSftpSelection {
    pub project_id: String,
    pub profile_id: String,
    pub name: String,
    pub hop_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeTerminalSelection {
    pub active_number: Option<u32>,
    pub tabs: Vec<ResumeTerminalTab>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid: Option<ResumeTerminalGrid>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeTerminalGridMode {
    Side,
    Stack,
    Grid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeTerminalGrid {
    pub mode: ResumeTerminalGridMode,
    // Stable tab numbers in visual order, independent of pinning and tab-strip order.
    pub slots: Vec<u32>,
    pub width: u8,
    pub height: u8,
}

impl ResumeTerminalGrid {
    fn valid_for(&self, selection: &ResumeTerminalSelection) -> bool {
        let count_ok = match self.mode {
            ResumeTerminalGridMode::Side | ResumeTerminalGridMode::Stack => self.slots.len() == 2,
            ResumeTerminalGridMode::Grid => matches!(self.slots.len(), 3 | 4),
        };
        count_ok
            && (20..=80).contains(&self.width)
            && (20..=80).contains(&self.height)
            && selection
                .active_number
                .is_some_and(|active| self.slots.contains(&active))
            && self.slots.iter().enumerate().all(|(index, &number)| {
                number > 0
                    && !self.slots[..index].contains(&number)
                    && selection.tabs.iter().any(|tab| tab.number == number)
            })
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeTerminalTab {
    pub number: u32,
    pub pinned: bool,
    pub launch: ResumeTerminalLaunch,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResumeTerminalLaunch {
    Local {
        shell: ResumeLocalShell,
    },
    Configured {
        shell: ResumeConfiguredShell,
    },
    Ssh {
        project_id: String,
        profile_id: String,
        name: String,
        hop_ids: Vec<String>,
        with_files: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResumeLocalShell {
    Powershell,
    Cmd,
}

// Configured tabs restore a picker, never executable paths or environment data.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ResumeConfiguredShell {
    Powershell,
    Cmd,
    GitBash,
    Wsl,
    Custom,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeDatabaseSelection {
    pub active: Option<ResumeDatabaseRef>,
    pub tabs: Vec<ResumeDatabaseTab>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeDatabaseRef {
    pub engine: DatabaseFolderEngine,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResumeDatabaseTab {
    pub engine: DatabaseFolderEngine,
    pub id: String,
    pub pinned: bool,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceResumeRecord {
    pub revision: i64,
    pub state: Option<WorkspaceResume>,
    pub recovered: bool,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum WorkspaceResumeWrite {
    Saved { revision: i64 },
    Conflict { revision: i64 },
}

struct StoredResume {
    revision: i64,
    project_id: Option<String>,
    profile_id: Option<String>,
    explorer_open: bool,
    layout: String,
    database_selection: Option<String>,
    terminal_selection: Option<String>,
    sftp_selection: Option<String>,
    rdp_selection: Option<String>,
    sql_tabs: Option<String>,
}

impl StoredResume {
    fn decode(&self) -> Option<WorkspaceResume> {
        let layout = serde_json::from_str(&self.layout).ok()?;
        if !valid_layout(&layout, 0, &mut Vec::new()) {
            return None;
        }
        let database_selection = self
            .database_selection
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .ok()?;
        let terminal_selection = match self.terminal_selection.as_deref() {
            None => None,
            Some(raw) => Some(decode_terminal_selection(raw)?),
        };
        let sftp_selection = self
            .sftp_selection
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .ok()?;
        let rdp_selection = self
            .rdp_selection
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .ok()?;
        let sql_tabs = self
            .sql_tabs
            .as_deref()
            .map(serde_json::from_str)
            .transpose()
            .ok()?;
        Some(WorkspaceResume {
            project_id: self.project_id.clone(),
            profile_id: self.profile_id.clone(),
            explorer_open: self.explorer_open,
            layout,
            database_selection,
            terminal_selection,
            sftp_selection,
            rdp_selection,
            sql_tabs,
        })
    }
}

fn decode_terminal_selection(raw: &str) -> Option<ResumeTerminalSelection> {
    serde_json::from_str(raw).ok().or_else(|| {
        // An unreadable optional layout should not revert the entire workspace.
        // Keep IPC input strict and revalidate every other field of the stored snapshot.
        let mut value: serde_json::Value = serde_json::from_str(raw).ok()?;
        value.as_object_mut()?.remove("grid")?;
        serde_json::from_value(value).ok()
    })
}

fn valid_layout(layout: &ResumeLayout, depth: usize, tools: &mut Vec<ResumeTool>) -> bool {
    if depth > 4 {
        return false;
    }
    match layout {
        ResumeLayout::Tool { tool } => {
            if tools.contains(tool) {
                return false;
            }
            tools.push(*tool);
            true
        }
        ResumeLayout::Split {
            size,
            first,
            second,
            ..
        } => {
            (25..=75).contains(size)
                && valid_layout(first, depth + 1, tools)
                && valid_layout(second, depth + 1, tools)
        }
    }
}

fn snapshot(db: &Connection, slot: u8) -> Result<Option<StoredResume>> {
    db.query_row(
        "SELECT revision, project_id, profile_id, explorer_open, layout, database_selection, terminal_selection, sftp_selection, rdp_selection, sql_tabs FROM workspace_resume WHERE slot=?1",
        [slot],
        |row| Ok(StoredResume {
            revision: row.get(0)?,
            project_id: row.get(1)?,
            profile_id: row.get(2)?,
            explorer_open: row.get(3)?,
            layout: row.get(4)?,
            database_selection: row.get(5)?,
            terminal_selection: row.get(6)?,
            sftp_selection: row.get(7)?,
            rdp_selection: row.get(8)?,
            sql_tabs: row.get(9)?,
        }),
    )
    .optional()
    .map_err(db_error)
}

fn retain_live_selection(db: &Connection, state: &mut WorkspaceResume) -> Result<()> {
    if let Some(groups) = &mut state.sql_tabs {
        retain_sql_tabs(db, groups)?;
        if groups.is_empty() {
            state.sql_tabs = None;
        }
    }
    if let Some(clients) = &mut state.rdp_selection {
        let mut seen = HashSet::new();
        clients.retain(|client| client.request.profile().is_ok() && seen.insert(client.id));
        if clients.is_empty() {
            state.rdp_selection = None;
        }
    }
    if let Some(selection) = &mut state.terminal_selection {
        retain_terminal_tabs(db, selection)?;
        if selection.tabs.is_empty() {
            state.terminal_selection = None;
        }
    }
    if let Some(selection) = &mut state.sftp_selection {
        match saved_ssh_name(
            db,
            &selection.project_id,
            &selection.profile_id,
            &selection.hop_ids,
        )? {
            Some(name) => selection.name = name,
            None => state.sftp_selection = None,
        }
    }
    if let Some(project) = &state.project_id {
        if active_project_name(db, project)?.is_none() {
            state.project_id = None;
        }
    }
    let Some(project) = &state.project_id else {
        state.profile_id = None;
        state.database_selection = None;
        return Ok(());
    };
    if let Some(profile) = &state.profile_id {
        if !contains_profile(db, project, DatabaseFolderEngine::Sqlite, profile)? {
            state.profile_id = None;
        }
    }
    if let Some(selection) = &mut state.database_selection {
        let mut seen = HashSet::new();
        let mut tabs = Vec::new();
        for tab in std::mem::take(&mut selection.tabs) {
            if contains_profile(db, project, tab.engine, &tab.id)? && seen.insert(tab.id.clone()) {
                tabs.push(tab);
            }
        }
        if let Some(active) = &selection.active {
            if !contains_profile(db, project, active.engine, &active.id)? {
                selection.active = None;
            }
        }
        if selection.active.is_none() {
            selection.active = tabs.first().map(|tab| ResumeDatabaseRef {
                engine: tab.engine,
                id: tab.id.clone(),
            });
        }
        selection.tabs = tabs;
        if selection.active.is_none() {
            state.database_selection = None;
        }
    }
    Ok(())
}

pub(super) fn active_project_name(db: &Connection, id: &str) -> Result<Option<String>> {
    db.query_row(
        "SELECT p.name FROM projects p WHERE p.id=?1
         AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=p.id)",
        [id],
        |row| row.get(0),
    )
    .optional()
    .map_err(db_error)
}

fn retain_sql_tabs(db: &Connection, groups: &mut Vec<ResumeSqlTabSet>) -> Result<()> {
    let mut profiles = HashSet::new();
    for mut group in std::mem::take(groups) {
        let Some(project_name) = active_project_name(db, &group.project_id)? else {
            continue;
        };
        let Some((engine, profile_name)) =
            sql_profile_identity(db, &group.project_id, &group.profile_id)?
        else {
            continue;
        };
        if !matches!(
            engine.as_str(),
            "sqlite" | "postgres" | "mysql" | "sql_server" | "oracle" | "snowflake"
        ) {
            continue;
        }
        let mut numbers = HashSet::new();
        group.tabs.retain(|tab| {
            tab.number > 0 && sql_document_path(&tab.path).is_ok() && numbers.insert(tab.number)
        });
        if group.tabs.is_empty() || !profiles.insert(group.profile_id.clone()) {
            continue;
        }
        if group
            .active_number
            .is_none_or(|number| !numbers.contains(&number))
        {
            group.active_number = group.tabs.last().map(|tab| tab.number);
        }
        group.project_name = project_name;
        group.profile_name = profile_name;
        groups.push(group);
    }
    Ok(())
}

fn retain_terminal_tabs(db: &Connection, selection: &mut ResumeTerminalSelection) -> Result<()> {
    // Validate references before filtering so only genuinely stale tabs can shrink a grid.
    let grid = selection
        .grid
        .take()
        .filter(|grid| grid.valid_for(selection));
    let mut numbers = HashSet::new();
    for mut tab in std::mem::take(&mut selection.tabs) {
        if tab.number == 0 || numbers.contains(&tab.number) {
            continue;
        }
        if let ResumeTerminalLaunch::Ssh {
            project_id,
            profile_id,
            name,
            hop_ids,
            ..
        } = &mut tab.launch
        {
            let Some(current_name) = saved_ssh_name(db, project_id, profile_id, hop_ids)? else {
                continue;
            };
            *name = current_name;
        }
        numbers.insert(tab.number);
        selection.tabs.push(tab);
    }
    let mut active = selection.active_number.filter(|n| numbers.contains(n));
    if let Some(mut grid) = grid {
        grid.slots.retain(|number| numbers.contains(number));
        active = active.or_else(|| grid.slots.last().copied());
        if grid.slots.len() >= 2 {
            if grid.mode == ResumeTerminalGridMode::Grid && grid.slots.len() == 2 {
                grid.mode = ResumeTerminalGridMode::Side;
            }
            selection.grid = Some(grid);
        }
    }
    selection.active_number = active.or_else(|| selection.tabs.last().map(|tab| tab.number));
    Ok(())
}

fn saved_ssh_name(
    db: &Connection,
    project: &str,
    target: &str,
    hops: &[String],
) -> Result<Option<String>> {
    if hops.len() > MAX_SSH_HOPS {
        return Ok(None);
    }
    let mut statement = db
        .prepare_cached(
            "SELECT s.name, s.host, s.port FROM ssh_profiles s WHERE s.id=?1 AND s.project_id=?2
         AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=s.project_id)",
        )
        .map_err(db_error)?;
    let mut profile = |id: &str| -> Result<Option<(String, String, u16)>> {
        statement
            .query_row(params![id, project], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .optional()
            .map_err(db_error)
    };
    let Some((name, host, port)) = profile(target)? else {
        return Ok(None);
    };
    let mut endpoints = HashSet::from([(host, port)]);
    for hop in hops {
        let Some((_, host, port)) = profile(hop)? else {
            return Ok(None);
        };
        if !endpoints.insert((host, port)) {
            return Ok(None);
        }
    }
    Ok(Some(name))
}

fn contains_profile(
    db: &Connection,
    project: &str,
    engine: DatabaseFolderEngine,
    id: &str,
) -> Result<bool> {
    let (table, discriminator, kind) = engine.table();
    db.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE id=?1 AND project_id=?2 AND {discriminator} IS ?3)"),
        params![id, project, kind],
        |row| row.get(0),
    ).map_err(db_error)
}

impl Store {
    pub fn workspace_resume(&self) -> Result<WorkspaceResumeRecord> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        let current = snapshot(&tx, 0)?;
        let revision = current.as_ref().map_or(0, |saved| saved.revision);
        let mut state = current.as_ref().and_then(StoredResume::decode);
        let recovered = current.is_some() && state.is_none();
        if recovered {
            state = snapshot(&tx, 1)?.and_then(|saved| saved.decode());
        }
        if let Some(state) = &mut state {
            retain_live_selection(&tx, state)?;
        }
        tx.commit().map_err(db_error)?;
        Ok(WorkspaceResumeRecord {
            revision,
            state,
            recovered,
        })
    }

    pub fn save_workspace_resume(
        &self,
        expected_revision: i64,
        mut state: WorkspaceResume,
    ) -> Result<WorkspaceResumeWrite> {
        if !valid_layout(&state.layout, 0, &mut Vec::new()) {
            return Err("잘못된 작업 공간 배치입니다.".into());
        }
        let layout = serde_json::to_string(&state.layout)
            .map_err(|_| "작업 공간 배치를 저장할 수 없습니다.".to_owned())?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let current = snapshot(&tx, 0)?;
        let revision = current.as_ref().map_or(0, |saved| saved.revision);
        if revision != expected_revision {
            return Ok(WorkspaceResumeWrite::Conflict { revision });
        }
        let next = revision
            .checked_add(1)
            .ok_or("작업 공간 저장 버전 한도를 넘었습니다.")?;
        retain_live_selection(&tx, &mut state)?;
        let database_selection = state
            .database_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "데이터베이스 탭을 저장할 수 없습니다.".to_owned())?;
        let terminal_selection = state
            .terminal_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "터미널 탭을 저장할 수 없습니다.".to_owned())?;
        let sftp_selection = state
            .sftp_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "파일 연결을 저장할 수 없습니다.".to_owned())?;
        let rdp_selection = state
            .rdp_selection
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "원격 데스크톱 연결을 저장할 수 없습니다.".to_owned())?;
        let sql_tabs = state
            .sql_tabs
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "SQL 탭을 저장할 수 없습니다.".to_owned())?;
        if current.as_ref().and_then(StoredResume::decode).is_some() {
            tx.execute(
                "INSERT OR REPLACE INTO workspace_resume(slot, revision, project_id, profile_id, explorer_open, layout, database_selection, terminal_selection, sftp_selection, rdp_selection, sql_tabs)
                 SELECT 1, revision, project_id, profile_id, explorer_open, layout, database_selection, terminal_selection, sftp_selection, rdp_selection, sql_tabs FROM workspace_resume WHERE slot=0",
                [],
            )
            .map_err(db_error)?;
        }
        tx.execute(
            "INSERT OR REPLACE INTO workspace_resume(slot, revision, project_id, profile_id, explorer_open, layout, database_selection, terminal_selection, sftp_selection, rdp_selection, sql_tabs)
             VALUES (0, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            params![next, state.project_id, state.profile_id, state.explorer_open, layout, database_selection, terminal_selection, sftp_selection, rdp_selection, sql_tabs],
        )
        .map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(WorkspaceResumeWrite::Saved { revision: next })
    }
}

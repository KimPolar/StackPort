//! Workspace-process history of approved row writes. Only generated statements
//! with placeholders are accepted; values and database errors stay at the caller.
use crate::Store;
use serde::Serialize;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use uuid::Uuid;

const ENTRY_LIMIT: usize = 100;
const STATEMENT_LIMIT: usize = 64;
const SQL_BYTES: usize = 32 * 1024;

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Running,
    Committing,
    Committed,
    Rejected,
    Aborted,
    RolledBack,
    Unknown,
}

#[derive(Clone, Serialize)]
struct Statement {
    sql: String,
    first_row: usize,
    rows: usize,
    repetitions: usize,
    truncated: bool,
}

#[derive(Clone, Serialize)]
pub struct EditHistoryEntry {
    id: String,
    started_at: u64,
    elapsed_ms: u64,
    engine: String,
    profile_id: String,
    environment: String,
    table: String,
    operation: String,
    planned_rows: usize,
    affected_rows: Option<usize>,
    transaction_started: bool,
    commit_attempted: bool,
    status: Status,
    issue: Option<&'static str>,
    first_row: Option<usize>,
    row_count: usize,
    statements: Vec<Statement>,
    omitted: usize,
    #[serde(skip)]
    started: Instant,
    #[serde(skip)]
    remaining_bytes: usize,
}

impl EditHistoryEntry {
    fn active(&self) -> bool {
        matches!(self.status, Status::Running | Status::Committing)
    }

    fn finish(&mut self, status: Status, issue: Option<&'static str>, affected: Option<usize>) {
        self.status = status;
        self.elapsed_ms = self.started.elapsed().as_millis() as u64;
        self.issue = issue;
        self.affected_rows = affected;
    }
}

#[derive(Default)]
pub(crate) struct EditHistory(Mutex<VecDeque<EditHistoryEntry>>);

impl EditHistory {
    fn entries(&self) -> MutexGuard<'_, VecDeque<EditHistoryEntry>> {
        // History must never prevent or change the outcome of a database operation.
        self.0.lock().unwrap_or_else(|poison| poison.into_inner())
    }
}

impl Store {
    pub fn list_edit_history(&self) -> Vec<EditHistoryEntry> {
        let mut result: Vec<_> = self.edit_history.entries().iter().cloned().collect();
        for entry in result.iter_mut().filter(|e| e.active()) {
            entry.elapsed_ms = entry.started.elapsed().as_millis() as u64;
        }
        result
    }

    pub fn clear_edit_history(&self, ids: &[String]) -> Vec<EditHistoryEntry> {
        self.edit_history.entries().retain(|entry| {
            entry.active() || !ids.iter().take(ENTRY_LIMIT).any(|id| id == &entry.id)
        });
        self.list_edit_history()
    }

    pub(crate) fn trace_edit(
        &self,
        engine: &str,
        environment: &str,
        profile_id: &str,
        table: &str,
        operation: &str,
        planned_rows: usize,
    ) -> EditTrace {
        let id = Uuid::new_v4().to_string();
        let entry = EditHistoryEntry {
            id: id.clone(),
            started_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
            elapsed_ms: 0,
            engine: engine.to_owned(),
            environment: environment.to_owned(),
            profile_id: profile_id.to_owned(),
            table: prefix(table, 1024).to_owned(),
            operation: operation.to_owned(),
            planned_rows,
            affected_rows: None,
            transaction_started: false,
            commit_attempted: false,
            status: Status::Running,
            issue: None,
            first_row: None,
            row_count: 0,
            statements: Vec::new(),
            omitted: 0,
            started: Instant::now(),
            remaining_bytes: SQL_BYTES,
        };
        let mut entries = self.edit_history.entries();
        if entries.len() == ENTRY_LIMIT {
            let oldest = entries
                .iter()
                .rposition(|entry| !entry.active())
                .unwrap_or(ENTRY_LIMIT - 1);
            entries.remove(oldest);
        }
        entries.push_front(entry);
        EditTrace {
            history: self.edit_history.clone(),
            id,
        }
    }
}

pub(crate) struct EditTrace {
    history: Arc<EditHistory>,
    id: String,
}

impl EditTrace {
    fn update(&self, change: impl FnOnce(&mut EditHistoryEntry)) {
        if let Some(entry) = self
            .history
            .entries()
            .iter_mut()
            .find(|entry| entry.id == self.id && entry.active())
        {
            change(entry);
        }
    }

    pub(crate) fn begin(&self) {
        self.update(|e| e.transaction_started = true);
    }

    /// One-based ordinal in the input selection; zero clears the context.
    pub(crate) fn row(&self, row: usize) {
        self.update(|e| {
            e.first_row = (row > 0).then_some(row);
            e.row_count = usize::from(row > 0);
        });
    }

    /// Record the prepared template at the DML call site, never expanded SQL.
    pub(crate) fn statement(&self, sql: &str, first_row: usize, rows: usize) {
        self.update(|e| {
            e.first_row = (rows > 0 && first_row > 0).then_some(first_row);
            e.row_count = rows;
            if e.omitted == 0 {
                if let Some(previous) = e.statements.last_mut() {
                    if !previous.truncated
                        && rows != 0
                        && previous.rows == rows
                        && previous.sql == sql
                        && previous.first_row + rows * previous.repetitions == first_row
                    {
                        previous.repetitions += 1;
                        return;
                    }
                }
            }
            if e.statements.len() == STATEMENT_LIMIT || e.remaining_bytes == 0 {
                e.omitted += 1;
                return;
            }
            let visible = prefix(sql, e.remaining_bytes);
            // A multibyte boundary may leave one or two unused bytes. Do not
            // start another statement with that fragment after truncation.
            e.remaining_bytes = e.remaining_bytes.saturating_sub(sql.len());
            e.statements.push(Statement {
                sql: visible.to_owned(),
                first_row,
                rows,
                repetitions: 1,
                truncated: visible.len() != sql.len(),
            });
        });
    }

    pub(crate) fn commit_started(&self) {
        self.update(|e| {
            e.status = Status::Committing;
            e.commit_attempted = true;
            e.first_row = None;
            e.row_count = 0;
        });
    }

    pub(crate) fn committed(&self, rows: usize) {
        self.update(|e| e.finish(Status::Committed, None, Some(rows)));
    }

    pub(crate) fn failed(&self, error: &str) {
        self.update(|e| {
            let status = if e.commit_attempted {
                Status::Unknown
            } else if e.transaction_started {
                Status::Aborted
            } else {
                Status::Rejected
            };
            e.finish(status, Some(issue(error)), None);
        });
    }

    pub(crate) fn rolled_back(&self, error: &str) {
        self.update(|e| e.finish(Status::RolledBack, Some(issue(error)), Some(0)));
    }

    pub(crate) fn unknown(&self) {
        self.update(|e| e.finish(Status::Unknown, Some("commit"), None));
    }
}

impl Drop for EditTrace {
    fn drop(&mut self) {
        // A cancelled future may have been dropped while COMMIT was in flight.
        // Do not infer a rollback from loss of the connection.
        self.failed("");
    }
}

fn prefix(value: &str, limit: usize) -> &str {
    let mut end = value.len().min(limit);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    &value[..end]
}

// Adapters return localized errors, sometimes containing fragments of input.
// Keep a fixed category only. No error strings reach the history or its IPC.
fn issue(error: &str) -> &'static str {
    let lower = error.to_ascii_lowercase();
    let has = |tokens: &[&str]| tokens.iter().any(|token| lower.contains(token));
    if has(&["행이 변경되었거나 편집 권한"]) {
        "stale"
    } else if has(&["제약", "constraint", "외래 키", "고유 키", "not null"]) {
        "constraint"
    } else if has(&["deadlock", "교착", "데드락"]) {
        "deadlock"
    } else if has(&["잠금", "locked", "busy", "사용 중", "충돌"]) {
        "locked"
    } else if has(&["권한", "읽기 전용", "readonly", "permission", "거부"]) {
        "permission"
    } else if has(&["시간이 초과", "시간 초과", "timeout", "timed out"]) {
        "timeout"
    } else if has(&[
        "형식",
        "타입",
        "범위",
        "길이",
        "값 변환",
        "datatype",
        "크기",
        "잘림",
    ]) {
        "type"
    } else if has(&[
        "변경되",
        "바뀌",
        "다시 조회",
        "다시 읽",
        "일치하지",
        "달라",
        "변경된",
        "재조회",
        "대상이 한 행",
    ]) {
        "conflict"
    } else if has(&["연결", "접속", "네트워크", "connection"]) {
        "connection"
    } else {
        "other"
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn trace(store: &Store) -> EditTrace {
        store.trace_edit("postgres", "DEV", "p", "t", "postgres.edit.grid", 2)
    }

    #[test]
    fn a_stale_postgres_row_is_not_a_definite_permission_denial() {
        assert_eq!(
            issue("행이 변경되었거나 편집 권한이 달라졌습니다. 다시 조회하세요."),
            "stale"
        );
        assert_eq!(issue("서버가 행 변경 권한을 거부했습니다."), "permission");
    }

    #[test]
    fn cancellation_commit_ambiguity_and_selective_clear_preserve_running_and_newer_edits() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("db")).unwrap();
        let active = trace(&store);
        active.begin();
        let first_id = store.list_edit_history()[0].id.clone();
        assert_eq!(store.clear_edit_history(&[first_id.clone()]).len(), 1);
        drop(active);
        let uncertain = trace(&store);
        uncertain.begin();
        uncertain.statement("UPDATE t SET x=$1", 4, 1);
        uncertain.commit_started();
        drop(uncertain);
        let records = json!(store.list_edit_history());
        assert_eq!(records[0]["status"], "unknown");
        assert!(records[0]["first_row"].is_null() && records[0]["affected_rows"].is_null());
        assert_eq!(records[1]["status"], "aborted");
        assert_eq!(store.clear_edit_history(&[first_id]).len(), 1);
        let rejected = trace(&store);
        rejected.failed("permission denied: private_test_value");
        let records = json!(store.list_edit_history());
        assert_eq!(records[0]["status"], "rejected");
        assert_eq!(records[0]["issue"], "permission");
        assert!(!records.to_string().contains("private_test_value"));
    }

    #[test]
    fn limits_keep_active_edits_and_group_only_consecutive_rows_with_equal_sql() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path().join("db")).unwrap();
        let active = trace(&store);
        for _ in 0..ENTRY_LIMIT + 1 {
            drop(trace(&store));
        }
        active.begin();
        for i in [1, 2, 4] {
            active.statement("UPDATE t SET v=$1", i, 1);
        }
        active.statement(&"한글".repeat(SQL_BYTES), 5, 1);
        active.statement("UPDATE t SET v=$1", 6, 1);
        active.rolled_back("deadlock detected");
        let records = json!(store.list_edit_history());
        assert_eq!(records.as_array().unwrap().len(), ENTRY_LIMIT);
        let e = &records[ENTRY_LIMIT - 1];
        assert_eq!(e["issue"], "deadlock");
        assert_eq!(e["statements"][0]["repetitions"], 2);
        assert_eq!(e["statements"][1]["first_row"], 4);
        assert_eq!(e["statements"][2]["truncated"], true);
        assert_eq!(e["omitted"], 1);
        assert_eq!(e["first_row"], 6);
    }
}

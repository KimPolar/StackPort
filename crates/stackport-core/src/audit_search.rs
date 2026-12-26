use crate::{db_error, Result, Store};
use rusqlite::params;
use serde::{Deserialize, Serialize};

// These events report an interruption. Other cancellation requests retain their own outcome.
const CANCELLED: &[&str] = &[
    "sql_server.sql.execute.cancel",
    "oracle.sql.execute.cancel",
    "snowflake.sql.execute.cancel",
    "mysql.sql.script.cancel",
    "mysql.sql.file.cancel",
    "sql_server.sql.file.cancel",
    "postgres.sql.script.cancel",
    "postgres.sql.file.cancel",
    "postgres.backup.schedule.cancel",
    "postgres.backup.sql.cancel",
    "sqlite.sql.file.cancel",
    "sqlite.backup.sql.cancel",
    "sqlite.backup.cancel",
    "sqlite.dictionary.schedule.cancel",
    "postgres.dictionary.schedule.cancel",
    "mysql.dictionary.schedule.cancel",
    "sql_server.dictionary.schedule.cancel",
    "oracle.dictionary.schedule.cancel",
    "snowflake.dictionary.schedule.cancel",
    "redis.backup.schedule.cancel",
    "mongo.backup.schedule.cancel",
    "sql_server.backup.schedule.cancel",
    "oracle.backup.schedule.cancel",
];
const TIMED_OUT: &[&str] = &[
    "sqlite.sql.file.timeout",
    "sqlite.backup.sql.timeout",
    "postgres.sql.file.timeout",
    "mysql.sql.file.timeout",
    "sql_server.sql.file.timeout",
    "postgres.backup.schedule.timeout",
    "postgres.backup.sql.timeout",
    "sqlite.backup.timeout",
    "redis.backup.schedule.timeout",
    "mongo.backup.schedule.timeout",
    "sql_server.backup.schedule.timeout",
    "oracle.backup.schedule.timeout",
];

// The audit schema only accepts started, succeeded and failed. A lost COMMIT
// reply proves neither success nor failure. Qualify just these row operations
// so older workspaces can keep their schema and other event families keep
// their own interpretation of ".unconfirmed".
const UNCONFIRMED_EDITS: &[&str] = &[
    "sqlite.cell.update.unconfirmed",
    "sqlite.grid.update.unconfirmed",
    "sqlite.row.update.unconfirmed",
    "sqlite.row.insert.unconfirmed",
    "sqlite.row.delete.unconfirmed",
    "sqlite.row.paste.unconfirmed",
    "sqlite.row.import.unconfirmed",
    "postgres.edit.cell.unconfirmed",
    "postgres.edit.row.unconfirmed",
    "postgres.edit.grid.unconfirmed",
    "postgres.row.insert.unconfirmed",
    "postgres.row.delete.unconfirmed",
    "postgres.row.paste.unconfirmed",
    "postgres.row.import.unconfirmed",
    "postgres.transfer.sqlite.unconfirmed",
    "postgres.transfer.sqlite.create.unconfirmed",
    "mysql.grid.update.unconfirmed",
];

pub(crate) fn stored_event<'a>(operation: &'a str, outcome: &'a str) -> (&'a str, &'a str) {
    if outcome == "unknown" {
        if let Some(event) = UNCONFIRMED_EDITS
            .iter()
            .find(|event| event.strip_suffix(".unconfirmed") == Some(operation))
        {
            return (event, "started");
        }
    }
    (operation, outcome)
}

pub(crate) fn display_outcome<'a>(operation: &str, outcome: &'a str) -> &'a str {
    if CANCELLED.contains(&operation)
        || operation.starts_with("sftp.") && operation.ends_with(".cancel")
    {
        "cancelled"
    } else if TIMED_OUT.contains(&operation) {
        "timed_out"
    } else if outcome == "started" && UNCONFIRMED_EDITS.contains(&operation) {
        "unconfirmed"
    } else {
        outcome
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct AuditSearchTerm {
    text: String,
    operations: Vec<String>,
    outcomes: Vec<String>,
}

#[derive(Serialize)]
pub struct AuditSearchHit {
    pub sequence: i64,
    pub id: String,
    pub operation: String,
    pub occurred_at: String,
    pub environment: Option<String>,
    pub outcome: String,
    pub workspace_wide: bool,
}

impl Store {
    pub fn search_audit_events(
        &self,
        project_id: Option<&str>,
        terms: &[AuditSearchTerm],
    ) -> Result<Vec<AuditSearchHit>> {
        let terms_invalid = terms.iter().any(|term| {
            term.text.is_empty()
                || term.text.len() > 256
                || term.text.contains('\0')
                || term.operations.len() > 512
                || term.outcomes.len() > 6
                || term
                    .operations
                    .iter()
                    .chain(term.outcomes.iter())
                    .any(|value| value.len() > 128 || value.contains('\0'))
        });
        if terms.len() > 16 || terms_invalid {
            return Err("감사 기록 검색어가 너무 길거나 올바르지 않습니다.".into());
        }
        let aliases =
            serde_json::to_string(terms).map_err(|_| "감사 기록 검색어를 읽을 수 없습니다.")?;
        let cancelled =
            serde_json::to_string(CANCELLED).map_err(|_| "감사 기록 상태를 읽을 수 없습니다.")?;
        let timed_out =
            serde_json::to_string(TIMED_OUT).map_err(|_| "감사 기록 상태를 읽을 수 없습니다.")?;
        let unconfirmed = serde_json::to_string(UNCONFIRMED_EDITS)
            .map_err(|_| "감사 기록 상태를 읽을 수 없습니다.")?;
        let db = self.connect()?;
        // Query only the display fields. IDs are used to open the full record after a selection.
        let mut statement = db.prepare(
            "WITH records AS (
                SELECT rowid AS sequence, id, operation, occurred_at, environment, project_id IS NULL AS workspace_wide,
                    CASE WHEN operation IN (SELECT value FROM json_each(?2))
                              OR (substr(operation, 1, 5) = 'sftp.' AND substr(operation, -7) = '.cancel') THEN 'cancelled'
                         WHEN operation IN (SELECT value FROM json_each(?3)) THEN 'timed_out'
                         WHEN outcome = 'started' AND operation IN (SELECT value FROM json_each(?5)) THEN 'unconfirmed'
                         ELSE outcome END AS result
                FROM audit_events WHERE project_id = ?1 OR project_id IS NULL
             )
             SELECT sequence, id, operation, occurred_at, environment, result, workspace_wide FROM records
             WHERE NOT EXISTS (
                 SELECT 1 FROM json_each(?4) AS term
                 WHERE NOT (
                     instr(lower(operation), json_extract(term.value, '$.text')) > 0
                     OR instr(lower(result), json_extract(term.value, '$.text')) > 0
                     OR instr(lower(coalesce(environment, '')), json_extract(term.value, '$.text')) > 0
                     OR instr(lower(occurred_at), json_extract(term.value, '$.text')) > 0
                     OR operation IN (SELECT value FROM json_each(term.value, '$.operations'))
                     OR result IN (SELECT value FROM json_each(term.value, '$.outcomes'))
                 )
             ) ORDER BY sequence DESC LIMIT 50"
        ).map_err(db_error)?;
        let rows = statement
            .query_map(
                params![project_id, cancelled, timed_out, aliases, unconfirmed],
                |row| {
                    Ok(AuditSearchHit {
                        sequence: row.get(0)?,
                        id: row.get(1)?,
                        operation: row.get(2)?,
                        occurred_at: row.get(3)?,
                        environment: row.get(4)?,
                        outcome: row.get(5)?,
                        workspace_wide: row.get(6)?,
                    })
                },
            )
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{insert_audit, AuditRecord};

    #[test]
    fn unknown_edit_commits_survive_reopen_with_original_policy_and_distinct_search_outcome() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace.sqlite");
        let store = Store::open(&path).unwrap();
        let db = store.connect().unwrap();
        let record = |operation: &'static str, outcome: &'static str| {
            insert_audit(
                &db,
                AuditRecord {
                    correlation_id: operation,
                    operation,
                    project_id: Some("selected"),
                    profile_id: Some("profile"),
                    environment: Some("PROD"),
                    object_name: Some("private-table-name"),
                    outcome,
                    affected_count: None,
                },
            )
        };
        for event in UNCONFIRMED_EDITS {
            let operation = event.strip_suffix(".unconfirmed").unwrap();
            record(operation, "started").unwrap();
            record(operation, "unknown").unwrap();
        }
        record("redis.key.edit.unconfirmed", "started").unwrap();
        assert!(record("sqlite.backup", "unknown").is_err());
        drop(db);
        drop(store);

        let store = Store::open_existing(&path).unwrap();
        let events = store.list_audit_events(None).unwrap().events;
        assert_eq!(events.len(), 2 * UNCONFIRMED_EDITS.len() + 1);
        assert_eq!(events[0].display_outcome, "started");
        for pair in events[1..].chunks_exact(2) {
            let (unknown, start) = (&pair[0], &pair[1]);
            assert_eq!(
                unknown.operation,
                format!("{}.unconfirmed", start.operation)
            );
            assert_eq!(unknown.correlation_id, start.correlation_id);
            assert_eq!(unknown.policy, start.policy);
            assert_eq!(unknown.outcome, "started");
            assert_eq!(unknown.display_outcome, "unconfirmed");
            assert_eq!(start.display_outcome, "started");
            assert!(unknown.affected_count.is_none());
        }
        let search = |project: &str, outcome: &str| {
            store
                .search_audit_events(
                    Some(project),
                    &[AuditSearchTerm {
                        text: "미확정".into(),
                        operations: Vec::new(),
                        outcomes: vec![outcome.into()],
                    }],
                )
                .unwrap()
        };
        let hits = search("selected", "unconfirmed");
        assert_eq!(hits.len(), UNCONFIRMED_EDITS.len());
        assert!(hits
            .iter()
            .zip(events[1..].iter().step_by(2))
            .all(|(hit, event)| { hit.id == event.id && hit.outcome == event.display_outcome }));
        assert!(!serde_json::to_string(&hits)
            .unwrap()
            .contains("private-table-name"));
        assert_eq!(
            search("selected", "started").len(),
            UNCONFIRMED_EDITS.len() + 1
        );
        assert!(search("selected", "failed").is_empty());
        assert!(search("other", "unconfirmed").is_empty());
    }
}

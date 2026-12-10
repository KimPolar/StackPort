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

pub(crate) fn display_outcome<'a>(operation: &str, outcome: &'a str) -> &'a str {
    if CANCELLED.contains(&operation)
        || operation.starts_with("sftp.") && operation.ends_with(".cancel")
    {
        "cancelled"
    } else if TIMED_OUT.contains(&operation) {
        "timed_out"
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
                || term.outcomes.len() > 5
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
        let db = self.connect()?;
        // Query only the display fields. IDs are used to open the full record after a selection.
        let mut statement = db.prepare(
            "WITH records AS (
                SELECT rowid AS sequence, id, operation, occurred_at, environment, project_id IS NULL AS workspace_wide,
                    CASE WHEN operation IN (SELECT value FROM json_each(?2))
                              OR (substr(operation, 1, 5) = 'sftp.' AND substr(operation, -7) = '.cancel') THEN 'cancelled'
                         WHEN operation IN (SELECT value FROM json_each(?3)) THEN 'timed_out'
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
            .query_map(params![project_id, cancelled, timed_out, aliases], |row| {
                Ok(AuditSearchHit {
                    sequence: row.get(0)?,
                    id: row.get(1)?,
                    operation: row.get(2)?,
                    occurred_at: row.get(3)?,
                    environment: row.get(4)?,
                    outcome: row.get(5)?,
                    workspace_wide: row.get(6)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
    }
}

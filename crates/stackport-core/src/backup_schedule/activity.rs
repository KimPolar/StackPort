//! Compact, read-only activity for the current workspace across projects.
use super::{PROFILE_JOINS, RUN_ENGINE};
use crate::{Result, Store};
use rusqlite::Connection;
use serde::Serialize;

#[derive(Serialize)]
pub struct BackupActivity {
    pub total: u64,
    pub enabled: u64,
    pub paused: u64,
    pub running: u64,
    pub next_at: Option<String>,
    pub recent: Vec<BackupActivityRun>,
}

#[derive(Serialize)]
pub struct BackupActivityRun {
    pub engine: String,
    pub status: String,
    pub started_at: String,
    pub finished_at: Option<String>,
}

impl Store {
    /// Report persisted runs without claiming slots or recovering interrupted jobs.
    pub fn backup_activity(&self) -> Result<BackupActivity> {
        const ERROR: &str = "백업 현황을 읽을 수 없습니다.";
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect().map_err(|_| ERROR)?;
        read_activity(&mut db, &workspace).map_err(|_| ERROR.into())
    }
}

fn read_activity(db: &mut Connection, workspace: &str) -> rusqlite::Result<BackupActivity> {
    let tx = db.transaction()?;
    // next_excluded_at only produces a skipped record. Count archived, paused and
    // review-blocked plans in the total, but never advertise them as upcoming.
    let (total, enabled, next_at, running) = tx.query_row(
        &format!(
            "WITH plans AS (
                SELECT CASE WHEN archive.project_id IS NULL AND p.server_review_required=0
                       THEN min(coalesce(p.next_at, p.retry_at), coalesce(p.retry_at, p.next_at))
                       END AS due
                FROM backup_plans p {PROFILE_JOINS}
                WHERE p.workspace_path=?1
             )
             SELECT count(*), count(due), strftime('%Y-%m-%dT%H:%M:%SZ', min(due), 'unixepoch'),
                    (SELECT count(*) FROM backup_runs WHERE workspace_path=?1 AND status='running')
             FROM plans"
        ),
        [workspace],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )?;
    let recent = {
        let mut query = tx.prepare(&format!(
            "WITH recent AS (
                SELECT profile_id, status, started_at, finished_at, rowid AS seq
                FROM backup_runs
                WHERE workspace_path=?1 AND status IN
                    ('running','succeeded','failed','interrupted','cancelled','timed_out','skipped')
                ORDER BY status='running' DESC, started_at DESC, rowid DESC LIMIT 8
             )
             SELECT {RUN_ENGINE}, r.status,
                    strftime('%Y-%m-%dT%H:%M:%SZ', r.started_at, 'unixepoch'),
                    strftime('%Y-%m-%dT%H:%M:%SZ', r.finished_at, 'unixepoch')
             FROM recent r JOIN backup_plans p ON p.profile_id=r.profile_id
             ORDER BY r.status='running' DESC, r.started_at DESC, r.seq DESC"
        ))?;
        let rows = query.query_map([workspace], |row| {
            Ok(BackupActivityRun {
                engine: row.get(0)?,
                status: row.get(1)?,
                started_at: row.get(2)?,
                finished_at: row.get(3)?,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    tx.commit()?;
    Ok(BackupActivity {
        total,
        enabled,
        paused: total - enabled,
        running,
        next_at,
        recent,
    })
}

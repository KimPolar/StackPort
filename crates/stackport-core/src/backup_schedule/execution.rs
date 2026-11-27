use crate::{db_error, Result};
use rusqlite::{Connection, TransactionBehavior};
use std::{
    sync::{Arc, Mutex, MutexGuard, PoisonError},
    time::{Duration, Instant},
};

const POLL_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Stop {
    Cancelled,
    TimedOut,
}

impl Stop {
    pub(crate) fn message(self) -> &'static str {
        match self {
            Self::Cancelled => "백업 실행을 취소했습니다.",
            Self::TimedOut => "설정한 최대 백업 실행 시간을 초과했습니다.",
        }
    }
}

#[derive(Clone)]
pub(crate) struct RunControl(Arc<RunState>);

struct RunState {
    execution: Mutex<Execution>,
    id: String,
    deadline: Option<Instant>,
}

struct Execution {
    db: Connection,
    phase: Phase,
    next_poll: Instant,
}

#[derive(Clone, Copy)]
enum Phase {
    Running,
    Stopped(Stop),
    Finishing,
}

impl RunControl {
    pub(super) fn new(db: Connection, id: String, timeout_seconds: u32) -> Result<Self> {
        // Progress callbacks and async workers must not wait on a workspace writer to poll.
        db.busy_timeout(Duration::ZERO).map_err(db_error)?;
        let now = Instant::now();
        let deadline =
            (timeout_seconds > 0).then(|| now + Duration::from_secs(u64::from(timeout_seconds)));
        Ok(Self(Arc::new(RunState {
            execution: Mutex::new(Execution {
                db,
                phase: Phase::Running,
                next_poll: now,
            }),
            id,
            deadline,
        })))
    }

    fn execution(&self) -> MutexGuard<'_, Execution> {
        self.0
            .execution
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }

    fn expired(&self) -> bool {
        self.0.deadline.is_some_and(|at| Instant::now() >= at)
    }

    fn freeze(&self, execution: &mut Execution) -> Result<()> {
        // This write competes with the cancellation request in SQLite across all app processes.
        execution
            .db
            .busy_timeout(Duration::from_secs(5))
            .map_err(db_error)?;
        let requested = (|| {
            let tx = execution
                .db
                .transaction_with_behavior(TransactionBehavior::Immediate)?;
            let requested = tx.query_row(
                "UPDATE backup_runs SET control_phase=CASE control_phase WHEN 'open' THEN 'finishing' ELSE control_phase END
                 WHERE id=?1 AND status='running' AND control_phase IS NOT NULL RETURNING control_phase='requested'",
                [&self.0.id], |row| row.get::<_, bool>(0),
            )?;
            tx.commit()?;
            Ok::<_, rusqlite::Error>(requested)
        })();
        execution
            .db
            .busy_timeout(Duration::ZERO)
            .map_err(db_error)?;
        execution.phase = if requested.map_err(db_error)? {
            Phase::Stopped(Stop::Cancelled)
        } else if self.expired() {
            Phase::Stopped(Stop::TimedOut)
        } else {
            Phase::Finishing
        };
        Ok(())
    }

    pub(crate) fn stopped(&self) -> Option<Stop> {
        let mut execution = self.execution();
        if matches!(execution.phase, Phase::Running) {
            let now = Instant::now();
            if self.expired() {
                if self.freeze(&mut execution).is_err() {
                    execution.phase = Phase::Stopped(Stop::TimedOut);
                }
            } else if now >= execution.next_poll {
                execution.next_poll = now + POLL_INTERVAL;
                let requested = execution.db.query_row(
                    "SELECT control_phase='requested' FROM backup_runs WHERE id=?1 AND status='running'",
                    [&self.0.id], |row| row.get::<_, bool>(0),
                );
                if matches!(requested, Ok(true)) {
                    execution.phase = Phase::Stopped(Stop::Cancelled);
                }
            }
        }
        match execution.phase {
            Phase::Stopped(reason) => Some(reason),
            _ => None,
        }
    }

    pub(crate) fn bounded_wait(&self, max: Duration) -> Duration {
        self.0.deadline.map_or(max, |at| {
            // SQLite accepts whole milliseconds. Round up to avoid ending a deadline-bound wait early.
            max.min(at.saturating_duration_since(Instant::now()) + Duration::from_millis(1))
        })
    }

    pub(crate) fn check(&self) -> Result<()> {
        match self.stopped() {
            Some(reason) => Err(reason.message().into()),
            None => Ok(()),
        }
    }

    pub(crate) async fn wait_stopped(&self) -> Stop {
        loop {
            if let Some(reason) = self.stopped() {
                return reason;
            }
            tokio::time::sleep(POLL_INTERVAL).await;
        }
    }

    pub(crate) fn finish(&self) -> Result<()> {
        let mut execution = self.execution();
        if matches!(execution.phase, Phase::Running) {
            self.freeze(&mut execution)?;
        }
        match execution.phase {
            Phase::Stopped(reason) => Err(reason.message().into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn control(phase: &str) -> RunControl {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE backup_runs (id TEXT PRIMARY KEY, status TEXT, control_phase TEXT);",
        )
        .unwrap();
        db.execute(
            "INSERT INTO backup_runs VALUES ('run', 'running', ?1)",
            [phase],
        )
        .unwrap();
        RunControl::new(db, "run".into(), 0).unwrap()
    }

    #[test]
    fn publication_rechecks_cancellation_without_waiting_for_the_next_poll() {
        let control = control("open");
        assert_eq!(control.stopped(), None);
        control
            .execution()
            .db
            .execute("UPDATE backup_runs SET control_phase='requested'", [])
            .unwrap();
        assert_eq!(control.finish().unwrap_err(), Stop::Cancelled.message());
    }

    #[test]
    fn an_expired_deadline_closes_the_request_gate_and_prevents_publication() {
        let mut control = control("open");
        Arc::get_mut(&mut control.0).unwrap().deadline = Some(Instant::now());
        assert_eq!(control.stopped(), Some(Stop::TimedOut));
        let phase: String = control
            .execution()
            .db
            .query_row("SELECT control_phase FROM backup_runs", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(phase, "finishing");
        assert!(control.finish().is_err());
    }
}

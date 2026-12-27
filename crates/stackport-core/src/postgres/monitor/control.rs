use super::field;
use crate::{insert_audit, AuditRecord, MonitorActionReport, PostgresProfile, Result, Store};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use tokio_postgres::{Client, Row};
use uuid::Uuid;

const EXPIRED: &str =
    "활동 세션이 변경되었거나 확인 시간이 지났습니다. 새로 고침 후 다시 확인하세요.";
const UNKNOWN: &str =
    "서버 응답을 받지 못해 요청 결과를 확인할 수 없습니다. 활동 세션을 다시 조회하세요.";
const TTL: Duration = Duration::from_secs(60);

#[derive(Clone, Copy, PartialEq)]
enum Action {
    Cancel,
    Terminate,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Cancel => "cancel",
            Self::Terminate => "terminate",
        }
    }

    fn event(self, unknown: bool) -> &'static str {
        match (self, unknown) {
            (Self::Cancel, false) => "postgres.monitor.cancel",
            (Self::Cancel, true) => "postgres.monitor.cancel.unconfirmed",
            (Self::Terminate, false) => "postgres.monitor.terminate",
            (Self::Terminate, true) => "postgres.monitor.terminate.unconfirmed",
        }
    }
}

// Keep the identity of this sample in native memory, never the statement text.
#[derive(Clone)]
struct Target {
    pid: i32,
    application: String,
    state: String,
    backend_start: String,
    query_start: Option<String>,
    state_change: String,
    xact_start: Option<String>,
    postmaster_start: String,
    sampled: Instant,
}

struct Review {
    action: Action,
    target: Target,
}

pub(in crate::postgres) struct Control {
    workspace_pid: i32,
    pending: Mutex<HashMap<String, Review>>,
}

type Tokens = (Option<String>, Option<String>);

impl Control {
    pub(in crate::postgres) fn new(workspace_pid: i32) -> Self {
        Self {
            workspace_pid,
            pending: Mutex::default(),
        }
    }

    pub(in crate::postgres) fn clear(&self) -> Result<()> {
        self.pending.lock().map_err(|_| EXPIRED)?.clear();
        Ok(())
    }

    pub(super) fn review(&self, row: &Row) -> Result<Tokens> {
        if field::<Option<bool>>(row, 16)? != Some(true) {
            return Ok((None, None));
        }
        let (Some(backend_start), Some(state_change), Some(state)) = (
            field::<Option<String>>(row, 11)?,
            field::<Option<String>>(row, 13)?,
            field::<Option<String>>(row, 3)?,
        ) else {
            return Ok((None, None));
        };
        let target = Target {
            pid: field(row, 0)?,
            application: field(row, 2)?,
            state,
            backend_start,
            query_start: field(row, 12)?,
            state_change,
            xact_start: field(row, 14)?,
            postmaster_start: field(row, 15)?,
            sampled: Instant::now(),
        };
        self.register(
            target,
            field::<Option<bool>>(row, 17)? == Some(true),
            field::<Option<bool>>(row, 18)? == Some(true),
        )
    }

    fn register(&self, target: Target, can_cancel: bool, can_terminate: bool) -> Result<Tokens> {
        if target.pid <= 0
            || target.pid == self.workspace_pid
            || target
                .application
                .trim_start()
                .to_ascii_lowercase()
                .starts_with("stackport")
            || !matches!(
                target.state.as_str(),
                "active" | "idle" | "idle in transaction" | "idle in transaction (aborted)"
            )
        {
            return Ok((None, None));
        }
        let mut pending = self.pending.lock().map_err(|_| EXPIRED)?;
        let mut issue = |action| {
            let token = Uuid::new_v4().to_string();
            pending.insert(
                token.clone(),
                Review {
                    action,
                    target: target.clone(),
                },
            );
            token
        };
        let active = target.state == "active" && target.query_start.is_some();
        Ok((
            (can_cancel && active).then(|| issue(Action::Cancel)),
            can_terminate.then(|| issue(Action::Terminate)),
        ))
    }

    fn take(
        &self,
        action: &str,
        token: &str,
        approval: &str,
        prod: bool,
        confirmation: &str,
    ) -> Result<Review> {
        let mut pending = self.pending.lock().map_err(|_| EXPIRED)?;
        let item = pending.remove(token).ok_or(EXPIRED)?;
        // Both buttons describe one sample. Consume both even on failed approval.
        pending.retain(|_, other| other.target.pid != item.target.pid);
        if item.target.sampled.elapsed() >= TTL || action != item.action.name() {
            return Err(EXPIRED.into());
        }
        if approval != item.target.pid.to_string() {
            return Err("대상 PID를 정확하게 입력하세요.".into());
        }
        if prod && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        Ok(item)
    }

    #[allow(clippy::too_many_arguments)]
    pub(in crate::postgres) async fn apply(
        &self,
        client: &Client,
        store: &Store,
        profile: &PostgresProfile,
        action: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
        ensure_open: impl FnOnce() -> Result<()>,
    ) -> Result<MonitorActionReport> {
        let review = self.take(
            action,
            token,
            approval,
            profile.settings.environment == "PROD",
            confirmation,
        )?;
        let correlation = Uuid::new_v4().to_string();
        audit(
            store,
            profile,
            &correlation,
            review.action.event(false),
            "started",
            None,
        )
        .await?;
        let result = async {
            ensure_open()?;
            if review.target.sampled.elapsed() >= TTL {
                return Err(EXPIRED.into());
            }
            review.dispatch(client, self.workspace_pid).await
        }
        .await;
        let (unknown, outcome, count) = match &result {
            Ok(ended) => (false, "succeeded", ended.then_some(1)),
            Err(error) if error == UNKNOWN => (true, "started", None),
            Err(_) => (false, "failed", None),
        };
        let audit_warning = audit(
            store,
            profile,
            &correlation,
            review.action.event(unknown),
            outcome,
            count,
        )
        .await
        .is_err();
        match result {
            Ok(ended) => Ok(MonitorActionReport {
                ended,
                audit_warning,
            }),
            Err(error) if audit_warning => {
                Err(format!("{error} 완료 감사 기록도 저장하지 못했습니다."))
            }
            Err(error) => Err(error),
        }
    }
}

impl Review {
    async fn dispatch(&self, client: &Client, owner_pid: i32) -> Result<bool> {
        // One statement in its own transaction reads fresh activity and only calls
        // the selected function for a row still matching the reviewed generation.
        // PostgreSQL itself makes the final EXECUTE and signaling privilege checks.
        let function = match self.action {
            Action::Cancel => "pg_catalog.pg_cancel_backend",
            Action::Terminate => "pg_catalog.pg_terminate_backend",
        };
        let sql = format!(
            "SELECT {function}(a.pid)
            FROM pg_catalog.pg_stat_activity a
            JOIN pg_catalog.pg_roles r ON r.oid = a.usesysid
            WHERE a.pid = $1 AND a.pid <> pg_catalog.pg_backend_pid() AND a.pid <> $9
              AND a.datname = pg_catalog.current_database() AND a.backend_type = 'client backend'
              AND r.rolname = session_user AND current_user = session_user AND NOT r.rolsuper
              AND a.backend_start::text = $2 AND a.state = $3
              AND a.query_start::text IS NOT DISTINCT FROM $4
              AND a.state_change::text = $5 AND a.xact_start::text IS NOT DISTINCT FROM $6
              AND COALESCE(a.application_name, '') = $7
              AND pg_catalog.pg_postmaster_start_time()::text = $8"
        );
        let t = &self.target;
        let sent = timeout(
            Duration::from_secs(10),
            client.query_opt(
                &sql,
                &[
                    &t.pid,
                    &t.backend_start,
                    &t.state,
                    &t.query_start,
                    &t.state_change,
                    &t.xact_start,
                    &t.application,
                    &t.postmaster_start,
                    &owner_pid,
                ],
            ),
        )
        .await
        .map_err(|_| UNKNOWN)?
        .map_err(|error| match error.code().map(|code| code.code()) {
            Some("42501") => "PostgreSQL이 명령 제어 권한을 거부했습니다.",
            Some("42883") => "현재 서버에서 이 명령을 지원하지 않습니다.",
            _ => UNKNOWN,
        })?
        .ok_or(EXPIRED)?;
        if !sent.try_get::<_, bool>(0).map_err(|_| UNKNOWN)? {
            return Err("서버가 요청을 전달하지 못했습니다. 활동 세션을 다시 확인하세요.".into());
        }
        // A true signaling result does not say the original operation stopped.
        Ok(timeout(Duration::from_secs(3), self.observe(client))
            .await
            .unwrap_or(false))
    }

    async fn observe(&self, client: &Client) -> bool {
        let t = &self.target;
        let cancel = self.action == Action::Cancel;
        for pause in [60, 160, 350, 600] {
            sleep(Duration::from_millis(pause)).await;
            let result = client
                .query_one(
                    "SELECT pg_catalog.pg_postmaster_start_time()::text = $1 AND NOT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $2
                    AND (backend_start IS NULL OR backend_start::text = $3)
                    AND (NOT $4::boolean OR state IS NULL OR
                        (state = 'active' AND (query_start IS NULL OR query_start::text = $5))))",
                    &[
                        &t.postmaster_start,
                        &t.pid,
                        &t.backend_start,
                        &cancel,
                        &t.query_start,
                    ],
                )
                .await;
            match result.and_then(|row| row.try_get::<_, bool>(0)) {
                Ok(true) => return true,
                Err(_) => return false,
                Ok(false) => {}
            }
        }
        false
    }
}

async fn audit(
    store: &Store,
    profile: &PostgresProfile,
    correlation: &str,
    operation: &'static str,
    outcome: &'static str,
    affected_count: Option<i64>,
) -> Result<()> {
    let store = store.clone();
    let profile = profile.clone();
    let correlation = correlation.to_owned();
    tokio::task::spawn_blocking(move || {
        if outcome == "started"
            && !operation.ends_with(".unconfirmed")
            && store.postgres_profile(&profile.id)? != profile
        {
            return Err("PostgreSQL 연결 설정이 변경되었습니다. 다시 연결하세요.".into());
        }
        insert_audit(
            &store.connect()?,
            AuditRecord {
                correlation_id: &correlation,
                operation,
                project_id: Some(&profile.project_id),
                profile_id: Some(&profile.id),
                environment: Some(&profile.settings.environment),
                object_name: None,
                outcome,
                affected_count,
            },
        )
    })
    .await
    .map_err(|_| "PostgreSQL 명령 제어 감사 기록을 저장할 수 없습니다.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> Target {
        Target {
            pid: 12,
            application: "external".into(),
            state: "active".into(),
            backend_start: "2026-01-01".into(),
            query_start: Some("2026-01-02".into()),
            state_change: "2026-01-02".into(),
            xact_start: None,
            postmaster_start: "2025-12-01".into(),
            sampled: Instant::now(),
        }
    }

    #[test]
    fn roles_states_and_workspace_boundaries_limit_offered_actions() {
        let control = Control::new(10);
        for candidate in [
            Target {
                pid: 10,
                ..target()
            },
            Target {
                application: "StackPort Monitor".into(),
                ..target()
            },
            Target {
                state: "disabled".into(),
                ..target()
            },
        ] {
            assert_eq!(
                control.register(candidate, true, true).unwrap(),
                (None, None)
            );
        }
        let (cancel, terminate) = control
            .register(
                Target {
                    state: "idle in transaction".into(),
                    ..target()
                },
                true,
                true,
            )
            .unwrap();
        assert!(cancel.is_none() && terminate.is_some());
        let (cancel, terminate) = control.register(target(), true, false).unwrap();
        assert!(cancel.is_some() && terminate.is_none());
        assert_eq!(
            control.register(target(), false, false).unwrap(),
            (None, None)
        );
    }

    #[test]
    fn confirmation_binds_pid_session_action_and_environment_and_expires_both_tokens() {
        let control = Control::new(10);
        for (action, pid, confirmation) in [
            ("terminate", "12", "PROD"),
            ("cancel", "012", "PROD"),
            ("cancel", "12", ""),
        ] {
            let (cancel, terminate) = control.register(target(), true, true).unwrap();
            let token = cancel.unwrap();
            assert!(control
                .take(action, &token, pid, true, confirmation)
                .is_err());
            assert!(control.take("cancel", &token, "12", true, "PROD").is_err());
            assert!(control
                .take("terminate", &terminate.unwrap(), "12", true, "PROD")
                .is_err());
        }
        let expired = Target {
            sampled: Instant::now() - TTL,
            ..target()
        };
        let token = control.register(expired, true, true).unwrap().0.unwrap();
        assert!(control.take("cancel", &token, "12", false, "").is_err());
        let token = control.register(target(), true, true).unwrap().0.unwrap();
        assert!(Control::new(10)
            .take("cancel", &token, "12", true, "PROD")
            .is_err());
        assert!(control.take("cancel", &token, "12", true, "PROD").is_ok());
        assert!(control.take("cancel", &token, "12", true, "PROD").is_err());
        let token = control.register(target(), true, true).unwrap().1.unwrap();
        control.clear().unwrap();
        assert!(control
            .take("terminate", &token, "12", true, "PROD")
            .is_err());
    }
}

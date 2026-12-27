use super::{parse_monitor_id, ActivitySession, MONITOR_BUSY, MONITOR_CLOSED, QUERY_CHARS};
use crate::{
    insert_audit,
    mysql::{query, Conn, Error, MysqlManager, Queryable, ReadError, ReadResult, Session, READ},
    AuditRecord, MonitorActionReport, Result,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

const TTL: Duration = Duration::from_secs(60);
const STALE: &str = "취소할 쿼리가 종료되었거나 대상이 변경되었습니다. 목록을 새로 고치세요.";
const UNKNOWN: &str =
    "쿼리 취소 요청의 결과를 확인하지 못했습니다. 다시 연결해 실행 상태를 확인하세요.";
const EVENT: &str = "mysql.monitor.cancel";

// We insist on a matching *authenticated* account name and client host as
// well as the same login. PROCESS can make unrelated users' SQL visible.
const OWNER: &str = "p.ID <> CONNECTION_ID() AND p.COMMAND = 'Query' AND p.INFO IS NOT NULL
    AND CAST(p.USER AS BINARY) = CAST(SUBSTRING_INDEX(CURRENT_USER(), '@', 1) AS BINARY)
    AND CAST(p.USER AS BINARY) = CAST(SUBSTRING_INDEX(USER(), '@', 1) AS BINARY)
    AND (CAST(p.HOST AS BINARY) = CAST(SUBSTRING_INDEX(USER(), '@', -1) AS BINARY)
      OR (p.HOST REGEXP ':[0-9]+$' AND CAST(p.HOST AS BINARY) =
          CAST(CONCAT(SUBSTRING_INDEX(USER(), '@', -1), ':', SUBSTRING_INDEX(p.HOST, ':', -1)) AS BINARY)))";

// A thread ID alone cannot distinguish successive requests on a pooled
// connection. Resolve the active outer SELECT in the same query as its text.
// In particular never trust a truncated performance_schema SQL_TEXT.
const MYSQL_EVENT: &str = "(SELECT CONCAT(t.THREAD_ID, ':', e.EVENT_ID)
    FROM performance_schema.threads t
    JOIN performance_schema.events_statements_current e ON e.THREAD_ID = t.THREAD_ID
    WHERE t.PROCESSLIST_ID = p.ID AND t.TYPE = 'FOREGROUND' AND t.INSTRUMENTED = 'YES'
      AND e.END_EVENT_ID IS NULL AND e.EVENT_NAME = 'statement/sql/select'
      AND e.OBJECT_TYPE IS NULL AND CAST(e.SQL_TEXT AS BINARY) = CAST(p.INFO AS BINARY))";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Capability {
    Disabled,
    Hidden,
    Restricted,
    Unavailable,
    MysqlThread,
    MariadbQuery,
}

impl Capability {
    pub(super) fn requested(allowed: bool, visible: bool, engine: &str, performance: bool) -> Self {
        match (allowed, visible, engine) {
            (false, _, _) => Self::Disabled,
            (_, false, _) => Self::Hidden,
            (_, _, "MariaDB") => Self::MariadbQuery,
            (_, _, "MySQL") if performance => Self::MysqlThread,
            _ => Self::Unavailable,
        }
    }

    pub(super) fn fallback(self, error: &ReadError) -> Option<Self> {
        if !matches!(self, Self::MysqlThread | Self::MariadbQuery) {
            return None;
        }
        match error {
            ReadError::Server(Error::Server(error)) if !matches!(error.code, 1317 | 3024) => {
                Some(match error.code {
                    1044 | 1142 | 1143 | 1227 => Self::Restricted,
                    _ => Self::Unavailable,
                })
            }
            _ => None,
        }
    }

    pub(super) fn projection(self) -> String {
        let key = match self {
            Self::MysqlThread => MYSQL_EVENT,
            Self::MariadbQuery => "CAST(p.QUERY_ID AS CHAR)",
            _ => return "NULL".into(),
        };
        format!("CASE WHEN {OWNER} THEN {key} END")
    }

    pub(super) fn parse(self, raw: &str) -> Option<Identity> {
        let positive = |v: &str| {
            v.parse::<u64>()
                .ok()
                .filter(|n| *n > 0 && v.bytes().all(|b| b.is_ascii_digit()))
        };
        match self {
            Self::MysqlThread => {
                let (thread, event) = raw.split_once(':')?;
                Some(Identity::MySql {
                    thread: positive(thread)?,
                    event: positive(event)?,
                })
            }
            Self::MariadbQuery => Some(Identity::MariaDb {
                query: positive(raw)?,
            }),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Identity {
    MySql { thread: u64, event: u64 },
    MariaDb { query: u64 },
}

impl Identity {
    fn capability(self) -> Capability {
        match self {
            Self::MySql { .. } => Capability::MysqlThread,
            Self::MariaDb { .. } => Capability::MariadbQuery,
        }
    }

    fn command(self, connection: u64) -> String {
        // Both numbers originate from the reviewed native result, not the UI.
        match self {
            Self::MySql { .. } => format!("KILL QUERY {connection}"),
            Self::MariaDb { query } => format!("KILL QUERY ID {query}"),
        }
    }
}

struct Review {
    at: Instant,
    id: u64,
    identity: Identity,
    database: Option<String>,
    sql_digest: [u8; 32],
}

impl Review {
    fn from_row(row: &ActivitySession, workspace: u64, account: &str) -> Option<Self> {
        let id = row.id.parse::<u64>().ok()?;
        let identity = row.identity?;
        let sql = row.sql.as_deref()?;
        if id == 0
            || id == workspace
            || row.command != "Query"
            || row.sql_truncated
            || row.username != account
            || account.is_empty()
            || account.contains('@')
            || [
                "root",
                "system user",
                "event_scheduler",
                "unauthenticated user",
                "mysql.sys",
                "mysql.session",
                "mysql.infoschema",
                "mariadb.sys",
            ]
            .iter()
            .any(|name| account.eq_ignore_ascii_case(name))
            || row.database.as_deref().is_some_and(|db| {
                ["mysql", "sys", "performance_schema", "information_schema"]
                    .iter()
                    .any(|name| db.eq_ignore_ascii_case(name))
            })
            || !sql
                .split_ascii_whitespace()
                .next()?
                .eq_ignore_ascii_case("SELECT")
        {
            return None;
        }
        Some(Self {
            at: Instant::now(),
            id,
            identity,
            database: row.database.clone(),
            sql_digest: Sha256::digest(sql.as_bytes()).into(),
        })
    }

    async fn current(&self, conn: &mut Conn) -> ReadResult<bool> {
        let capability = self.identity.capability();
        let projection = capability.projection();
        let statement = format!(
            "SELECT p.DB, p.INFO, {projection} FROM information_schema.PROCESSLIST p
             WHERE p.ID = ? AND CHAR_LENGTH(p.INFO) BETWEEN 1 AND {QUERY_CHARS}"
        );
        type Match = (Option<String>, String, Option<String>);
        let rows: Vec<Match> = query(conn, &statement, (self.id,)).await?;
        Ok(matches!(rows.as_slice(), [(database, sql, Some(key))]
            if database == &self.database && capability.parse(key) == Some(self.identity)
                && <[u8; 32]>::from(Sha256::digest(sql.as_bytes())) == self.sql_digest))
    }

    async fn ended(&self, conn: &mut Conn) -> ReadResult<bool> {
        // Don't infer completion from an inaccessible or uninstrumented query.
        let statement = match self.identity {
            Identity::MariaDb { .. } => "SELECT COMMAND, CAST(QUERY_ID AS CHAR)
                FROM information_schema.PROCESSLIST WHERE ID = ?",
            Identity::MySql { .. } => "SELECT p.COMMAND, CONCAT(t.THREAD_ID, ':', e.EVENT_ID)
                FROM information_schema.PROCESSLIST p
                LEFT JOIN performance_schema.threads t ON t.PROCESSLIST_ID = p.ID
                LEFT JOIN performance_schema.events_statements_current e ON e.THREAD_ID = t.THREAD_ID
                    AND e.OBJECT_TYPE IS NULL AND e.END_EVENT_ID IS NULL
                WHERE p.ID = ?",
        };
        let rows: Vec<(String, Option<String>)> = query(conn, statement, (self.id,)).await?;
        Ok(match rows.as_slice() {
            [] => true,
            [(command, key)] => {
                command == "Sleep"
                    || key
                        .as_deref()
                        .and_then(|value| self.identity.capability().parse(value))
                        .is_some_and(|identity| identity != self.identity)
            }
            _ => false,
        })
    }
}

pub(super) struct Reviews {
    enabled: bool,
    pending: HashMap<String, Review>,
}

impl Reviews {
    pub(super) fn new(enabled: bool) -> Self {
        Self {
            enabled,
            pending: HashMap::new(),
        }
    }

    pub(super) fn enabled(&self) -> bool {
        self.enabled
    }

    pub(super) fn clear(&mut self) {
        self.pending.clear();
    }

    pub(super) fn issue(
        &mut self,
        rows: &mut [ActivitySession],
        session: &Session,
        plain_select: impl Fn(&str) -> bool,
    ) {
        if !self.enabled {
            return;
        }
        let Some(account) = session.options.user() else {
            return;
        };
        for row in rows {
            if let Some(review) = Review::from_row(row, session.workspace_connection_id, account) {
                if row.sql.as_deref().is_some_and(&plain_select) {
                    let token = Uuid::new_v4().to_string();
                    self.pending.insert(token.clone(), review);
                    row.cancel_token = Some(token);
                }
            }
        }
    }

    fn take(
        &mut self,
        token: &str,
        approval: &str,
        production: bool,
        confirmation: &str,
    ) -> Result<Review> {
        let review = self
            .pending
            .remove(token)
            .filter(|item| self.enabled && item.at.elapsed() < TTL)
            .ok_or(STALE)?;
        if review.id.to_string() != approval {
            return Err("취소할 쿼리의 연결 ID를 정확히 입력하세요.".into());
        }
        if production && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        Ok(review)
    }
}

impl MysqlManager {
    pub async fn monitor_action(
        &self,
        id: &str,
        monitor_id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<MonitorActionReport> {
        let monitor_id = parse_monitor_id(monitor_id)?;
        let session = self.session(id)?;
        let mut slot = timeout(READ, session.monitor.lock())
            .await
            .map_err(|_| MONITOR_BUSY)?;
        let monitor = slot
            .as_mut()
            .filter(|entry| entry.id == monitor_id)
            .ok_or(MONITOR_CLOSED)?;
        let review =
            monitor
                .reviews
                .take(token, approval, session.environment == "PROD", confirmation)?;
        let correlation = Uuid::new_v4().to_string();
        self.audit_signal(&session, &correlation, EVENT, "started", None)
            .await?;

        // The monitor mutex serializes refresh, close and repeat requests on
        // this same physical connection for the entire identity check and signal.
        let mut drop_connection = false;
        let result = async {
            let conn = &mut monitor.connection;
            match timeout(READ, review.current(conn)).await {
                Ok(Ok(true)) => {}
                Ok(Ok(false)) => return Err(STALE.into()),
                Ok(Err(error)) => {
                    drop_connection = matches!(error, ReadError::Server(ref e) if e.is_fatal());
                    return Err(super::read_message(&error).to_owned());
                }
                Err(_) => {
                    drop_connection = true;
                    return Err("쿼리 확인 시간이 초과되었습니다.".into());
                }
            }
            self.session(id)?;
            if review.at.elapsed() >= TTL {
                return Err(STALE.into());
            }
            // MySQL accepts a connection ID only. Even an immediate recheck
            // cannot make this atomic. The confirmation dialog explains the race.
            let signal = review.identity.command(review.id);
            match timeout(READ, conn.query_drop(signal)).await {
                Ok(Ok(())) => {}
                Ok(Err(Error::Server(error))) if matches!(error.code, 1094 | 1957) => {
                    return Err(STALE.into())
                }
                Ok(Err(Error::Server(error))) if matches!(error.code, 1095 | 1227) => {
                    return Err("현재 계정에 쿼리 취소 권한이 없습니다.".into());
                }
                Ok(Err(Error::Server(_))) => {
                    return Err("서버가 쿼리 취소 요청을 거부했습니다.".into())
                }
                _ => {
                    drop_connection = true;
                    return Err(UNKNOWN.into());
                }
            }
            // KILL QUERY only requests interruption. Loss of the verification
            // channel cannot turn an acknowledgement into a confirmed end.
            let check = async {
                for delay in [50, 150, 300] {
                    sleep(Duration::from_millis(delay)).await;
                    if review.ended(conn).await? {
                        return Ok(true);
                    }
                }
                Ok::<_, ReadError>(false)
            };
            match timeout(Duration::from_secs(3), check).await {
                Ok(Ok(ended)) => Ok(ended),
                _ => {
                    drop_connection = true;
                    Ok(false)
                }
            }
        }
        .await;
        if drop_connection {
            *slot = None;
        }
        drop(slot);
        let (operation, status, affected) = match &result {
            Ok(ended) => (EVENT, "succeeded", ended.then_some(1)),
            Err(error) if error == UNKNOWN => ("mysql.monitor.cancel.unconfirmed", "started", None),
            Err(_) => (EVENT, "failed", None),
        };
        let audit_warning = self
            .audit_signal(&session, &correlation, operation, status, affected)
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

    async fn audit_signal(
        &self,
        session: &Session,
        correlation: &str,
        operation: &'static str,
        outcome: &'static str,
        affected_count: Option<i64>,
    ) -> Result<()> {
        let store = self.store.clone();
        let correlation = correlation.to_owned();
        let profile = session.profile_id.clone();
        let revision = session.profile_revision;
        let environment = session.environment.clone();
        let project = session.project_id.clone();
        tokio::task::spawn_blocking(move || {
            if operation == EVENT && outcome == "started" {
                store.mysql_profile(&profile, revision)?;
            }
            insert_audit(
                &store.connect()?,
                AuditRecord {
                    correlation_id: &correlation,
                    operation,
                    project_id: Some(&project),
                    profile_id: Some(&profile),
                    environment: Some(&environment),
                    object_name: None,
                    outcome,
                    affected_count,
                },
            )
        })
        .await
        .map_err(|_| "MySQL 쿼리 취소 감사 기록을 저장할 수 없습니다.")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> ActivitySession {
        ActivitySession {
            id: "22".into(),
            username: "worker".into(),
            database: Some("reports".into()),
            command: "Query".into(),
            state: None,
            state_seconds: 4,
            lock_wait: false,
            blocker_ids: Vec::new(),
            more_blockers: false,
            hidden_blocker: false,
            sql: Some("SELECT SLEEP(10), 1".into()),
            sql_truncated: false,
            identity: Some(Identity::MySql {
                thread: 451,
                event: 123,
            }),
            cancel_token: None,
        }
    }

    #[test]
    fn opt_in_and_visible_sql_are_both_required_for_statement_metadata() {
        use Capability::*;
        assert_eq!(
            Capability::requested(false, true, "MariaDB", true),
            Disabled
        );
        assert_eq!(Capability::requested(true, false, "MySQL", true), Hidden);
        assert_eq!(
            Capability::requested(true, true, "MySQL", false),
            Unavailable
        );
        assert_eq!(
            Capability::requested(true, true, "MySQL", true),
            MysqlThread
        );
        assert_eq!(
            Capability::requested(true, true, "MariaDB", false),
            MariadbQuery
        );
        for state in [Disabled, Hidden, Restricted, Unavailable] {
            assert_eq!(state.projection(), "NULL");
            assert_eq!(state.parse("1"), None);
            assert_eq!(state.parse("1:2"), None);
        }
        let wire = serde_json::to_string(&sample()).unwrap();
        assert!(!wire.contains("identity") && !wire.contains("451"));
    }

    #[test]
    fn only_known_query_ids_produce_engine_specific_query_signals() {
        use Capability::*;
        for malformed in [
            "",
            "0",
            "-1",
            "1.0",
            "1;4",
            "+4",
            "1:2:3",
            "1:0",
            "0:1",
            "1:+7",
            "18446744073709551616",
        ] {
            assert!(MariadbQuery.parse(malformed).is_none());
            assert!(MysqlThread.parse(malformed).is_none());
        }
        assert!(MariadbQuery.parse("3:7").is_none());
        assert!(MysqlThread.parse("22").is_none());
        let event = MysqlThread.parse("3:7").unwrap();
        assert_ne!(event, MysqlThread.parse("3:8").unwrap());
        assert_ne!(event, MysqlThread.parse("4:7").unwrap());
        assert_eq!(event.command(22), "KILL QUERY 22");
        let exact = MariadbQuery.parse("18446744073709551615").unwrap();
        assert_eq!(exact.command(22), "KILL QUERY ID 18446744073709551615");
    }

    #[test]
    fn protected_accounts_other_users_workspace_and_ambiguous_rows_cannot_be_reviewed() {
        let review = |row: ActivitySession| Review::from_row(&row, 11, "worker");
        assert!(review(sample()).is_some());
        for row in [
            ActivitySession {
                id: "11".into(),
                ..sample()
            },
            ActivitySession {
                username: "other".into(),
                ..sample()
            },
            ActivitySession {
                database: Some("mysql".into()),
                ..sample()
            },
            ActivitySession {
                sql: None,
                ..sample()
            },
            ActivitySession {
                sql: Some("  ".into()),
                ..sample()
            },
            ActivitySession {
                sql: Some("UPDATE t SET c = 3".into()),
                ..sample()
            },
            ActivitySession {
                command: "Sleep".into(),
                ..sample()
            },
            ActivitySession {
                identity: None,
                ..sample()
            },
            ActivitySession {
                sql_truncated: true,
                ..sample()
            },
        ] {
            assert!(review(row).is_none());
        }
        for account in ["root", "event_scheduler", "mysql.session", "system user"] {
            let row = ActivitySession {
                username: account.into(),
                ..sample()
            };
            assert!(Review::from_row(&row, 11, account).is_none());
        }
    }

    #[test]
    fn each_review_is_one_shot_even_after_invalid_approval_and_expires_on_refresh() {
        let mut reviews = Reviews::new(true);
        let create = || Review::from_row(&sample(), 11, "worker").unwrap();
        let take = |reviews: &mut Reviews| reviews.take("key", "22", true, "PROD");
        reviews.pending.insert("key".into(), create());
        assert!(reviews.take("key", "022", true, "PROD").is_err());
        assert!(take(&mut reviews).is_err());
        reviews.pending.insert("key".into(), create());
        assert!(reviews.take("key", "22", true, "").is_err());
        assert!(take(&mut reviews).is_err());
        reviews.pending.insert(
            "key".into(),
            Review {
                at: Instant::now() - TTL,
                ..create()
            },
        );
        assert!(take(&mut reviews).is_err());
        reviews.pending.insert("key".into(), create());
        reviews.clear();
        assert!(take(&mut reviews).is_err());
        reviews.pending.insert("key".into(), create());
        assert!(take(&mut reviews).is_ok());
        assert!(take(&mut reviews).is_err());
    }
}

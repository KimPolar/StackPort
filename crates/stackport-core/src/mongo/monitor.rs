mod metrics;
mod operations;

use super::{Client, ErrorKind, MongoManager, MongoProfile, READ_TIMEOUT, SERVER_TIME};
use crate::Result;
use bson::doc;
use metrics::{Connections, Profiler};
use mongodb::options::{ReadPreference, SelectionCriteria};
use operations::{Operation, Target, LIMIT};
use serde::Serialize;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::time::{sleep, timeout};
use uuid::Uuid;

const CLOSED: &str = "MongoDB 연결이 닫혔습니다. 다시 연결하세요.";
const STALE: &str = "활성 명령이 종료되었거나 대상이 변경되었습니다. 목록을 다시 확인하세요.";
const UNKNOWN: &str = "취소 요청의 결과를 확인하지 못했습니다. 활성 명령을 다시 조회하세요.";
const EVENT: &str = "mongo.operation.cancel";
const TTL: Duration = Duration::from_secs(60);

// Raw run_command and driver find/aggregate have different defaults for a
// profile with a secondary read preference. Keep all monitoring reads on
// the primary (or the explicitly connected node) without changing app queries.
fn monitor_route() -> SelectionCriteria {
    SelectionCriteria::ReadPreference(ReadPreference::Primary)
}

fn safe_namespace(name: &str) -> bool {
    name.len() <= 320 && !name.chars().any(|c| c.is_control() || matches!(c,
        '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{feff}'
    ))
}

#[derive(Serialize)]
pub struct MongoActivity {
    snapshot_id: String,
    connections: Option<Connections>,
    connections_error: Option<String>,
    profiler: Option<Profiler>,
    profiler_error: Option<String>,
    operations: Vec<Operation>,
    truncated: bool,
    operations_error: Option<String>,
}

#[derive(Serialize)]
pub struct MongoCancellation {
    ended: bool,
    audit_warning: bool,
}

struct Review {
    target: Target,
    at: Instant,
}

#[derive(Default)]
pub(super) struct Monitor {
    snapshot: String,
    pending: HashMap<String, Review>,
}

impl Monitor {
    fn begin(&mut self) -> String {
        self.snapshot = Uuid::new_v4().to_string();
        self.pending.clear();
        self.snapshot.clone()
    }

    fn discard(&mut self, snapshot: &str) {
        if self.snapshot == snapshot {
            self.snapshot.clear();
            self.pending.clear();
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
            .filter(|entry| entry.at.elapsed() < TTL)
            .ok_or(STALE)?;
        if review.target.id.to_string() != approval {
            return Err("취소할 명령 ID를 정확하게 입력하세요.".into());
        }
        if production && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        Ok(review)
    }
}

struct Context {
    client: Client,
    profile: MongoProfile,
    auth_database: Option<String>,
    snapshot: String,
}

impl Context {
    fn new(session: &super::Session) -> Self {
        Self {
            client: session.client.clone(),
            profile: session.profile.clone(),
            auth_database: session.auth_database.clone(),
            snapshot: session.monitor.snapshot.clone(),
        }
    }

    async fn owner(&self) -> Option<operations::Owner<'_>> {
        timeout(
            SERVER_TIME,
            operations::owner(&self.client, &self.profile, self.auth_database.as_deref()),
        )
        .await
        .ok()
        .flatten()
    }
}

async fn section<T>(
    read: impl std::future::Future<Output = Result<T>>,
) -> (Option<T>, Option<String>) {
    match timeout(READ_TIMEOUT, read).await {
        Ok(Ok(data)) => (Some(data), None),
        Ok(Err(message)) => (None, Some(message)),
        Err(_) => (
            None,
            Some("MongoDB 모니터 조회 시간이 초과되었습니다.".into()),
        ),
    }
}

impl MongoManager {
    fn with_monitor<T>(
        &self,
        id: &str,
        run: impl FnOnce(&mut super::Session) -> Result<T>,
    ) -> Result<T> {
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "MongoDB 연결 목록을 읽을 수 없습니다.")?;
        run(sessions.get_mut(id).ok_or(CLOSED)?)
    }

    pub fn discard_activity(&self, id: &str, snapshot: &str) -> Result<()> {
        self.with_monitor(id, |session| {
            session.monitor.discard(snapshot);
            Ok(())
        })
    }

    pub async fn activity(
        &self,
        id: &str,
        database: Option<&str>,
        all_users: bool,
    ) -> Result<MongoActivity> {
        let context = self.with_monitor(id, |session| {
            session.monitor.begin();
            Ok(Context::new(session))
        })?;
        let client = &context.client;
        // Finish the active-operation snapshot before reading the counters and
        // history, so this monitor never reports its own profiler reads.
        let (rows, operations_error) = if !all_users && context.auth_database.is_none() {
            (
                None,
                Some(
                    "인증된 계정이 없습니다. 서버 전체를 보려면 ‘모든 사용자’를 선택하세요.".into(),
                ),
            )
        } else {
            section(operations::read(client, all_users, None)).await
        };
        let mut rows = rows.unwrap_or_default();
        let truncated = rows.len() > LIMIT;
        rows.truncate(LIMIT);
        let at = Instant::now();
        let (connections, profiler, owner) = tokio::join!(
            section(metrics::connections(client)),
            async {
                match database {
                    Some(name) => section(metrics::profiler(client, name)).await,
                    None => (None, None),
                }
            },
            async {
                if all_users || rows.is_empty() {
                    None
                } else {
                    context.owner().await
                }
            }
        );
        let mut pending = HashMap::new();
        let operations = rows
            .iter()
            .map(|row| {
                let mut op = operations::operation(row);
                if let Some(target) = owner
                    .as_ref()
                    .and_then(|owner| operations::target(row, owner))
                {
                    let token = Uuid::new_v4().to_string();
                    pending.insert(token.clone(), Review { target, at });
                    op.cancel_token = Some(token);
                }
                op
            })
            .collect();
        self.with_monitor(id, |session| {
            if session.monitor.snapshot != context.snapshot {
                return Err(STALE.into());
            }
            session.monitor.pending = pending;
            Ok(())
        })?;
        Ok(MongoActivity {
            snapshot_id: context.snapshot,
            operations,
            operations_error,
            truncated,
            connections: connections.0,
            connections_error: connections.1,
            profiler: profiler.0,
            profiler_error: profiler.1,
        })
    }

    pub async fn cancel_operation(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<MongoCancellation> {
        let (context, review) = self.with_monitor(id, |session| {
            let production = session.profile.settings.environment == "PROD";
            let review = session
                .monitor
                .take(token, approval, production, confirmation)?;
            Ok((Context::new(session), review))
        })?;
        // Persist a new correlation ID, never a live cancellation capability.
        let correlation = Uuid::new_v4().to_string();
        self.audit_mongo_change(&context.profile, &correlation, EVENT, "started", None, None)
            .await?;
        let result = self.request_cancellation(id, &context, &review).await;
        let (event, outcome, count) = match &result {
            Ok(ended) => (EVENT, "succeeded", ended.then_some(1)),
            Err(error) if error == UNKNOWN => {
                ("mongo.operation.cancel.unconfirmed", "started", None)
            }
            Err(_) => (EVENT, "failed", None),
        };
        let audit_warning = self
            .audit_mongo_change(&context.profile, &correlation, event, outcome, count, None)
            .await
            .is_err();
        match result {
            Ok(ended) => Ok(MongoCancellation {
                ended,
                audit_warning,
            }),
            Err(error) if audit_warning => {
                Err(format!("{error} 완료 감사 기록도 저장하지 못했습니다."))
            }
            Err(error) => Err(error),
        }
    }

    async fn request_cancellation(
        &self,
        id: &str,
        context: &Context,
        review: &Review,
    ) -> Result<bool> {
        let client = &context.client;
        let target = &review.target;
        let owner = context.owner().await.ok_or(STALE)?;
        let rows = timeout(
            READ_TIMEOUT,
            operations::read(client, false, Some(target.id)),
        )
        .await
        .map_err(|_| "명령을 다시 확인하는 중 시간이 초과되었습니다.")??;
        if rows.len() != 1
            || !operations::target(&rows[0], &owner)
                .is_some_and(|current| target.same_read(&current))
        {
            return Err(STALE.into());
        }
        self.with_monitor(id, |session| {
            if session.monitor.snapshot != context.snapshot || review.at.elapsed() >= TTL {
                return Err(STALE.into());
            }
            Ok(())
        })?;
        let admin = client.database("admin");
        match timeout(SERVER_TIME, async {
            admin
                .run_command(doc! { "killOp": 1, "op": target.id })
                .await
        })
        .await
        {
            Ok(Ok(_)) => {}
            Ok(Err(error)) => match error.kind.as_ref() {
                ErrorKind::Command(command) if command.code == 13 => {
                    return Err("현재 MongoDB 계정에 명령 취소 권한이 없습니다.".into())
                }
                ErrorKind::Command(_) => {
                    return Err("MongoDB 서버가 명령 취소를 거부했습니다.".into())
                }
                _ => return Err(UNKNOWN.into()),
            },
            Err(_) => return Err(UNKNOWN.into()),
        }
        // Acknowledgement only means the server accepted the request.
        let check = async {
            for pause in [50, 150, 300] {
                sleep(Duration::from_millis(pause)).await;
                let Ok(rows) = operations::read(client, false, Some(target.id)).await else {
                    return false;
                };
                if rows.is_empty() {
                    return context
                        .owner()
                        .await
                        .is_some_and(|owner| owner.process == target.process);
                }
            }
            false
        };
        Ok(timeout(Duration::from_secs(3), check)
            .await
            .unwrap_or(false))
    }
}

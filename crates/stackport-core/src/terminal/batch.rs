//! Non-interactive exec channels on the authenticated transports of live SSH tabs.
//! Do not type into a PTY, prompt for credentials or reconnect on failure.

mod channel;

use super::{encoded_input, TerminalManager};
use crate::{ssh_transport::SshRoute, Result};
use futures_util::{stream::FuturesUnordered, StreamExt};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{atomic::Ordering, Arc, Mutex},
};
use tokio::sync::watch;
use uuid::Uuid;

const STATE_ERROR: &str = "일괄 실행 상태를 확인할 수 없습니다.";
const UNAVAILABLE: &str = "대상 SSH 탭이 닫혔거나 연결이 종료되었습니다. 대상을 다시 확인하세요.";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SshBatchTarget {
    pub id: String,
    pub endpoint: String,
    pub environment: Option<String>,
    pub encoding: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SshBatchRequest {
    pub run_id: String,
    pub targets: Vec<SshBatchTarget>,
    pub command: String,
    pub timeout_seconds: u64,
    pub confirmation: String,
}

#[derive(Debug, Serialize)]
pub struct SshBatchResult {
    pub id: String,
    pub code: Option<u32>,
    pub elapsed_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub truncated: bool,
    pub error: Option<String>,
}

struct Active {
    ids: HashSet<String>,
    cancel: watch::Sender<bool>,
}

#[derive(Default)]
pub(super) struct Registry {
    active: HashMap<Uuid, Active>,
    recent: VecDeque<Uuid>,
}

// Hold a reservation until every exec channel has finished, including when
// the invoking window goes away and the future is dropped. Retain only IDs.
struct Reservation<'a> {
    registry: &'a Mutex<Registry>,
    key: Uuid,
    cancel: watch::Receiver<bool>,
}

impl Drop for Reservation<'_> {
    fn drop(&mut self) {
        if let Ok(mut registry) = self.registry.lock() {
            registry.active.remove(&self.key);
            registry.recent.push_back(self.key);
            if registry.recent.len() > 128 {
                registry.recent.pop_front();
            }
        }
    }
}

fn run_key(id: &str) -> Result<Uuid> {
    Uuid::parse_str(id)
        .ok()
        .filter(|key| !key.is_nil())
        .ok_or_else(|| "일괄 실행 식별자가 올바르지 않습니다.".into())
}

fn privileged(endpoint: &str) -> bool {
    endpoint.split_once('@').is_some_and(|(user, _)| {
        user.eq_ignore_ascii_case("root") || user.eq_ignore_ascii_case("administrator")
    })
}

fn verify_confirmation(targets: &[SshBatchTarget], confirmation: &str) -> Result<()> {
    let required = if targets
        .iter()
        .any(|t| t.environment.as_deref() == Some("PROD"))
    {
        "PROD"
    } else if targets.iter().any(|t| privileged(&t.endpoint)) {
        "ADMIN"
    } else {
        ""
    };
    if confirmation != required {
        return Err("확인 문구가 일치하지 않습니다. 계정과 환경을 다시 확인하세요.".into());
    }
    Ok(())
}

fn validate_request(request: &SshBatchRequest) -> Result<()> {
    if !(2..=32).contains(&request.targets.len()) {
        return Err("일괄 실행은 SSH 탭 2개부터 32개까지 선택하세요.".into());
    }
    if !(1..=300).contains(&request.timeout_seconds) {
        return Err("제한 시간은 1초부터 300초까지 지정하세요.".into());
    }
    let text = &request.command;
    if text.len() > 4095
        || text.trim().is_empty()
        || text
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}' | '\u{fffd}'))
    {
        return Err(
            "명령은 제어 문자가 없는 한 줄로 UTF-8 기준 4,095바이트까지 입력하세요.".into(),
        );
    }
    let mut ids = HashSet::new();
    for target in &request.targets {
        if target.id.is_empty() || !ids.insert(&target.id) {
            return Err("실행할 SSH 탭을 중복 없이 선택하세요.".into());
        }
    }
    Ok(())
}

struct Job {
    id: String,
    route: Arc<SshRoute>,
    command: Vec<u8>,
    encoding: String,
}

impl TerminalManager {
    fn reserve_batch(&self, request: &SshBatchRequest) -> Result<Reservation<'_>> {
        let key = run_key(&request.run_id)?;
        let mut registry = self.batches.lock().map_err(|_| STATE_ERROR)?;
        if registry.active.contains_key(&key) || registry.recent.contains(&key) {
            return Err("이미 처리한 일괄 실행 요청입니다.".into());
        }
        let ids: HashSet<String> = request.targets.iter().map(|t| t.id.clone()).collect();
        if registry
            .active
            .values()
            .any(|run| !run.ids.is_disjoint(&ids))
        {
            return Err("다른 일괄 실행이 진행 중인 SSH 탭이 있습니다.".into());
        }
        let (tx, cancel) = watch::channel(false);
        registry.active.insert(key, Active { ids, cancel: tx });
        Ok(Reservation {
            registry: &self.batches,
            key,
            cancel,
        })
    }

    pub fn cancel_ssh_batch(&self, run_id: &str) -> Result<()> {
        let key = run_key(run_id)?;
        let registry = self.batches.lock().map_err(|_| STATE_ERROR)?;
        if let Some(run) = registry.active.get(&key) {
            run.cancel.send_replace(true);
        } else if !registry.recent.contains(&key) {
            return Err("진행 중인 일괄 실행을 찾을 수 없습니다.".into());
        }
        Ok(())
    }

    fn prepare_job(&self, target: &SshBatchTarget, command: &str) -> Result<Job> {
        let session = self.session(&target.id)?;
        let remote = session.remote.lock().map_err(|_| STATE_ERROR)?;
        let remote = remote
            .as_ref()
            .ok_or("StackPort에서 직접 연결한 SSH 탭을 선택하세요.")?;
        let (route, environment) = remote.batch_connection();
        if session.closing.load(Ordering::SeqCst)
            || session
                .state
                .exit
                .lock()
                .map_err(|_| STATE_ERROR)?
                .is_some()
            || route.is_closed()
        {
            return Err(UNAVAILABLE.into());
        }
        // The remote's pinned target and environment are authoritative. Never
        // accept a client-side downgrade of a production or privileged tab.
        if route.target != target.endpoint || environment != target.environment.as_deref() {
            return Err("검토한 호스트 또는 환경이 현재 연결과 다릅니다.".into());
        }
        let bytes = match target.encoding.as_str() {
            "utf-8" => command.as_bytes().to_vec(),
            encoding => encoded_input::encode(command, encoding)?,
        };
        Ok(Job {
            id: target.id.clone(),
            route: Arc::clone(route),
            command: bytes,
            encoding: target.encoding.clone(),
        })
    }

    pub async fn run_ssh_batch(
        &self,
        request: SshBatchRequest,
        mut progress: impl FnMut(usize) -> bool + Send,
    ) -> Result<Vec<SshBatchResult>> {
        validate_request(&request)?;
        let reservation = self.reserve_batch(&request)?;
        // No channel opens until every tab and every byte has been checked.
        let jobs = request
            .targets
            .iter()
            .map(|target| self.prepare_job(target, &request.command))
            .collect::<Result<Vec<_>>>()?;
        verify_confirmation(&request.targets, &request.confirmation)?;
        if !progress(0) {
            return Err("실행 창을 확인할 수 없어 시작하지 않았습니다.".into());
        }
        let mut pending = FuturesUnordered::new();
        let timeout_seconds = request.timeout_seconds;
        for (index, job) in jobs.into_iter().enumerate() {
            let cancel = reservation.cancel.clone();
            pending.push(async move {
                let result = channel::execute(
                    job.id,
                    job.route,
                    job.command,
                    job.encoding,
                    timeout_seconds,
                    cancel,
                )
                .await;
                (index, result)
            });
        }
        let mut results = Vec::with_capacity(pending.len());
        while let Some(completed) = pending.next().await {
            results.push(completed);
            if !progress(results.len()) {
                let _ = self.cancel_ssh_batch(&request.run_id);
            }
        }
        results.sort_unstable_by_key(|(index, _)| *index);
        Ok(results.into_iter().map(|(_, result)| result).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request() -> SshBatchRequest {
        SshBatchRequest {
            run_id: Uuid::new_v4().to_string(),
            targets: ["a", "b"]
                .map(|id| SshBatchTarget {
                    id: id.into(),
                    endpoint: format!("operator@{id}:22"),
                    environment: Some("DEV".into()),
                    encoding: "utf-8".into(),
                })
                .into(),
            command: "hostname".into(),
            timeout_seconds: 30,
            confirmation: String::new(),
        }
    }

    #[test]
    fn validates_target_set_timeout_and_single_line_byte_limit() {
        let mut req = request();
        for text in [
            "",
            " \t",
            "echo\rnext",
            "line\n",
            "\u{2028}",
            "host\0name",
            "echo\x1b",
        ] {
            req.command = text.into();
            assert!(validate_request(&req).is_err());
        }
        req.command = "한".repeat(1365);
        validate_request(&req).unwrap();
        req.command.push('x');
        assert!(validate_request(&req).is_err());
        req.command = "pwd".into();
        for secs in [0, 301] {
            req.timeout_seconds = secs;
            assert!(validate_request(&req).is_err());
        }
        req.timeout_seconds = 1;
        req.targets[1].id = "a".into();
        assert!(validate_request(&req).is_err());
        req.targets.pop();
        assert!(validate_request(&req).is_err());
        req.targets.extend((1..=32).map(|i| SshBatchTarget {
            id: i.to_string(),
            endpoint: format!("user@host{i}:22"),
            environment: None,
            encoding: "utf-8".into(),
        }));
        assert!(validate_request(&req).is_err());
        req.targets.pop();
        validate_request(&req).unwrap();
    }

    #[test]
    fn confirms_operational_or_privileged_sessions_exactly() {
        let mut targets = request().targets;
        verify_confirmation(&targets, "").unwrap();
        for endpoint in ["Administrator@host:22", "ROOT@[::1]:2222"] {
            targets[0].endpoint = endpoint.into();
            assert!(verify_confirmation(&targets, "").is_err());
            verify_confirmation(&targets, "ADMIN").unwrap();
        }
        targets[1].environment = Some("PROD".into());
        for wrong in ["", "ADMIN", "PROD ", "prod"] {
            assert!(verify_confirmation(&targets, wrong).is_err());
        }
        verify_confirmation(&targets, "PROD").unwrap();
    }

    #[test]
    fn cancellation_and_replay_protection_are_scoped_to_the_reserved_tabs() {
        let manager = TerminalManager::default();
        let first = request();
        let a = manager.reserve_batch(&first).unwrap();
        assert!(manager.reserve_batch(&first).is_err());
        let mut other = request();
        other.targets[1].id = "c".into();
        assert!(manager.reserve_batch(&other).is_err());
        other.targets[0].id = "d".into();
        let b = manager.reserve_batch(&other).unwrap();
        manager.cancel_ssh_batch(&first.run_id).unwrap();
        assert!(*a.cancel.borrow());
        assert!(!*b.cancel.borrow());
        drop(a);
        assert!(manager.reserve_batch(&first).is_err());
        assert!(manager.reserve_batch(&request()).is_ok());
        assert!(manager.cancel_ssh_batch("bad").is_err());
    }

    #[tokio::test]
    async fn missing_session_never_starts_or_leaves_an_active_reservation() {
        let manager = TerminalManager::default();
        let result = manager
            .run_ssh_batch(request(), |_| panic!("must not start"))
            .await;
        assert!(result.is_err());
        assert!(manager.batches.lock().unwrap().active.is_empty());
    }
}

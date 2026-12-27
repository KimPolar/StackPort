//! Opt-in, bounded SSH recovery. Only a previously authenticated terminal
//! can authorize one recovery run. No WebView-supplied destination or input.
use super::{
    ssh_transport, Arc, Mutex, PtySize, Result, SftpReconnect, SshAddress, SshCredentials,
    SshManager, SshProfile, TerminalInfo, TerminalManager,
};
use crate::Store;
use serde::Serialize;
use std::time::Duration;
use tokio::{
    net::TcpStream,
    sync::watch,
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

const STOPPED: &str = "자동 재연결을 중지했습니다.";
const CHANGED: &str = "SSH 연결 설정이나 호스트 키가 변경되었습니다. 다시 확인하세요.";
const MAX_ATTEMPTS: u8 = 5;

#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub enum SshRecoveryProgress {
    Waiting { attempt: u8, seconds: u64 },
    Connecting { attempt: u8 },
    Unreachable { attempt: u8, timed_out: bool },
    Verifying { attempt: u8 },
}

struct Grant {
    host: String,
    port: u16,
    username: String,
    // Saved credentials are retrieved from the vault only after TCP succeeds.
    entered: Option<Zeroizing<String>>,
    files: bool,
}

pub(super) struct Recovery {
    pub(super) attempts: u8,
    grant: Mutex<Option<Grant>>,
    cancelled: watch::Sender<bool>,
}

impl Recovery {
    pub(super) fn new(
        address: &SshAddress<'_>,
        profile: Option<&SshProfile>,
        credentials: &SshCredentials,
        attempts: Option<u8>,
        files: bool,
    ) -> Result<Option<Arc<Self>>> {
        let Some(attempts) = attempts else {
            return Ok(None);
        };
        if !(1..=MAX_ATTEMPTS).contains(&attempts) {
            return Err("자동 재연결 횟수는 1~5회로 지정하세요.".into());
        }
        if profile.is_some_and(|profile| profile.environment == "PROD") {
            return Err("운영 환경은 재연결할 때 직접 확인해야 합니다.".into());
        }
        let entered = match credentials {
            SshCredentials::Password { password } => Some(password.clone()),
            SshCredentials::BoundPassword { .. } if profile.is_some() => None,
            _ => return Err("자동 재연결은 내장 SSH 암호 인증에서만 지원합니다.".into()),
        };
        Ok(Some(Self::armed(
            attempts,
            Grant {
                host: address.host.into(),
                port: address.port,
                username: address.username.into(),
                entered,
                files,
            },
        )))
    }

    fn armed(attempts: u8, grant: Grant) -> Arc<Self> {
        Arc::new(Self {
            attempts,
            grant: Mutex::new(Some(grant)),
            cancelled: watch::channel(false).0,
        })
    }

    pub(super) fn cancel(&self) {
        self.cancelled.send_replace(true);
        if let Ok(mut grant) = self.grant.lock() {
            grant.take();
        }
    }

    fn take(&self) -> Result<Grant> {
        self.grant
            .lock()
            .map_err(|_| STOPPED)?
            .take()
            .ok_or_else(|| STOPPED.into())
    }
}

fn delay(attempt: u8) -> u64 {
    1 << (attempt - 1)
}

struct Original {
    profile: Option<SshProfile>,
    public_key: String,
    size: PtySize,
    recovery: Arc<Recovery>,
}

impl TerminalManager {
    pub fn stop_ssh_recovery(&self, id: &str) -> Result<()> {
        let session = self.session(id)?;
        let remote = session.remote.lock().map_err(|_| STOPPED)?;
        if let Some(recovery) = remote.as_ref().and_then(|r| r.recovery.as_ref()) {
            recovery.cancel();
        }
        Ok(())
    }

    pub async fn recover_ssh_terminal(
        &self,
        store: Store,
        ssh: Arc<SshManager>,
        id: &str,
        with_files: bool,
        progress: impl Fn(SshRecoveryProgress) -> bool + Send + Sync,
    ) -> Result<TerminalInfo> {
        let original = {
            let session = self.session(id)?;
            if !session
                .state
                .exit
                .lock()
                .map_err(|_| STOPPED)?
                .as_ref()
                .is_some_and(|exit| exit.transport_lost)
            {
                return Err("네트워크 단절이 확인된 SSH 탭에서만 재연결할 수 있습니다.".into());
            }
            let remote = session.remote.lock().map_err(|_| STOPPED)?;
            let remote = remote.as_ref().ok_or(STOPPED)?;
            let size = *remote.size.borrow();
            Original {
                profile: remote.profile.clone(),
                public_key: remote.route.public_key.clone(),
                size,
                recovery: Arc::clone(remote.recovery.as_ref().ok_or(STOPPED)?),
            }
        };
        let mut cancel = original.recovery.cancelled.subscribe();
        let grant = original.recovery.take()?;
        let result = tokio::select! {
            biased;
            _ = cancel.wait_for(|cancelled| *cancelled) => Err(STOPPED.into()),
            opened = original.reconnect(self, store, ssh, grant, with_files, progress) => opened,
        };
        if *cancel.borrow() {
            if let Ok(session) = result {
                let _ = self.close(&session.id);
            }
            return Err(STOPPED.into());
        }
        result
    }
}

impl Original {
    // Revalidate before connecting and again before handing over a password.
    async fn check(
        &self,
        store: &Store,
        ssh: &Arc<SshManager>,
        grant: &Grant,
        load: bool,
    ) -> Result<Option<SshCredentials>> {
        let profile = self.profile.clone();
        let ssh = Arc::clone(ssh);
        let store = store.clone();
        let expected = self.public_key.clone();
        let host = grant.host.clone();
        let port = grant.port;
        tokio::task::spawn_blocking(move || {
            if ssh.pinned_public_key(&host, port).map_err(|_| CHANGED)?.as_ref() != Some(&expected) {
                return Err(CHANGED.into());
            }
            if let Some(profile) = profile {
                let credentials = store.check_ssh_recovery(&ssh, &profile, load).map_err(|_| {
                    if load { "저장된 SSH 암호나 연결 설정을 다시 확인하세요." } else { CHANGED }
                })?;
                if load && !matches!(&credentials, Some(SshCredentials::BoundPassword { public_key, .. }) if public_key == &expected) {
                    return Err(CHANGED.into());
                }
                return Ok(credentials);
            }
            Ok(None)
        }).await.map_err(|_| CHANGED)?
    }

    async fn reconnect(
        &self,
        terminals: &TerminalManager,
        store: Store,
        ssh: Arc<SshManager>,
        grant: Grant,
        with_files: bool,
        progress: impl Fn(SshRecoveryProgress) -> bool,
    ) -> Result<TerminalInfo> {
        use SshRecoveryProgress::*;
        let emit = |event| progress(event).then_some(()).ok_or(STOPPED);
        let address = SshAddress {
            host: &grant.host,
            port: grant.port,
            username: &grant.username,
        };
        for attempt in 1..=self.recovery.attempts {
            let seconds = delay(attempt);
            emit(Waiting { attempt, seconds })?;
            sleep(Duration::from_secs(seconds)).await;
            self.check(&store, &ssh, &grant, false).await?;
            emit(Connecting { attempt })?;
            let socket = match timeout(
                Duration::from_secs(8),
                TcpStream::connect((address.host, address.port)),
            )
            .await
            {
                Ok(Ok(stream)) => stream,
                failure => {
                    emit(Unreachable {
                        attempt,
                        timed_out: failure.is_err(),
                    })?;
                    continue;
                }
            };
            // Never loop on handshake, host verification, user authentication,
            // PTY or shell errors. No authentication attempt is replayed.
            emit(Verifying { attempt })?;
            let credential = SshCredentials::BoundPassword {
                public_key: self.public_key.clone(),
                password: Zeroizing::default(),
            };
            let mut route = timeout(
                ssh_transport::CONNECT_TIMEOUT,
                ssh_transport::handshake_pinned_socket(
                    Arc::clone(&ssh),
                    address,
                    &credential,
                    socket,
                ),
            )
            .await
            .map_err(|_| "SSH 키 교환 응답 시간이 초과되었습니다.")??;
            let stored = self
                .check(&store, &ssh, &grant, grant.entered.is_none())
                .await?;
            let credentials = match &grant.entered {
                Some(password) => SshCredentials::BoundPassword {
                    public_key: self.public_key.clone(),
                    password: password.clone(),
                },
                None => stored.ok_or(CHANGED)?,
            };
            let files = (grant.files && with_files)
                .then(|| SftpReconnect::new(&ssh, &address, &credentials));
            timeout(
                ssh_transport::CONNECT_TIMEOUT,
                ssh_transport::authenticate(&mut route.connection, address.username, credentials),
            )
            .await
            .map_err(|_| "SSH 인증 시간이 초과되었습니다.")??;
            self.check(&store, &ssh, &grant, false).await?;
            let target = address.target();
            let remaining = self.recovery.attempts - attempt;
            let next = (remaining > 0).then(|| Recovery::armed(remaining, grant));
            return terminals
                .start_remote(self.profile.clone(), target, route, self.size, files, next)
                .await;
        }
        Err("자동 재연결 횟수를 모두 사용했습니다. 네트워크와 서버 상태를 확인하세요.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_explicit_bounded_password_recovery_can_issue_a_single_grant() {
        let address = SshAddress {
            host: "localhost",
            port: 22,
            username: "tester",
        };
        let auth = SshCredentials::Password {
            password: Zeroizing::new("test".into()),
        };
        assert!(Recovery::new(&address, None, &auth, None, true)
            .unwrap()
            .is_none());
        for attempts in [0, 6, 255] {
            assert!(Recovery::new(&address, None, &auth, Some(attempts), true).is_err());
        }
        let key = SshCredentials::PrivateKey {
            path: "key".into(),
            passphrase: Zeroizing::default(),
        };
        assert!(Recovery::new(&address, None, &key, Some(3), true).is_err());
        let agent = SshCredentials::Agent { fingerprint: "selected".into() };
        assert!(Recovery::new(&address, None, &agent, Some(3), true).is_err());
        let interactive = SshCredentials::interactive(|_| async { Ok(vec![]) });
        assert!(Recovery::new(&address, None, &interactive, Some(3), true).is_err());
        let plan = || {
            Recovery::new(&address, None, &auth, Some(3), true)
                .unwrap()
                .unwrap()
        };
        let cancelled = plan();
        cancelled.cancel();
        assert!(cancelled.take().is_err());
        let used = plan();
        assert!(used.take().is_ok());
        assert!(used.take().is_err());
        assert_eq!(
            (1..=MAX_ATTEMPTS).map(delay).collect::<Vec<_>>(),
            [1, 2, 4, 8, 16]
        );
    }
}

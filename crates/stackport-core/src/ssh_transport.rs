use crate::{ssh, Result, SshHostInfo, SshManager, SshProfile};
use russh::{
    client::{self, AuthResult, Handle, KeyboardInteractiveAuthResponse},
    keys::{
        decode_secret_key, key::PrivateKeyWithHashAlg, Algorithm, HashAlg, PublicKey,
        PublicKeyOrCertificate,
    },
    Disconnect, MethodKind, Preferred,
};
use serde::{Deserialize, Deserializer};
use std::{
    borrow::Cow,
    collections::HashSet,
    fs,
    io::Read,
    net::IpAddr,
    path::Path,
    sync::{
        atomic::{AtomicBool, AtomicU16, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tokio::{sync::mpsc, time::{timeout, timeout_at, Instant}};
use zeroize::Zeroizing;

mod agent;
mod interactive;
pub use agent::{list_ssh_agent_keys, SshAgentKey};
pub use interactive::{SshChallenge, SshPrompt};

const MAX_KEY_FILE: u64 = 128 * 1024;
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
pub const MAX_SSH_HOPS: usize = 3;
pub(crate) const FORWARD_LOOPBACK: &str = "127.0.0.1";
pub(crate) type ForwardedChannel = russh::Channel<client::Msg>;

pub(crate) struct RemoteForward {
    port: AtomicU16,
    channels: mpsc::Sender<ForwardedChannel>,
}

impl RemoteForward {
    pub(crate) fn channel() -> (Arc<Self>, mpsc::Receiver<ForwardedChannel>) {
        let (channels, receiver) = mpsc::channel(8);
        (
            Arc::new(Self {
                port: AtomicU16::new(0),
                channels,
            }),
            receiver,
        )
    }

    pub(crate) fn set_port(&self, port: u16) {
        self.port.store(port, Ordering::Release);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SshRouteHop {
    pub profile: SshProfile,
    pub authentication: SshCredentials,
}

#[derive(serde::Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SshRouteResult<T> {
    Open { session: T },
    TrustRequired { stage: String, host: SshHostInfo },
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SshCredentials {
    Password {
        #[serde(deserialize_with = "secret")]
        password: Zeroizing<String>,
    },
    PrivateKey {
        path: String,
        #[serde(default, deserialize_with = "secret")]
        passphrase: Zeroizing<String>,
    },
    Agent {
        fingerprint: String,
    },
    #[serde(skip)]
    BoundPassword {
        password: Zeroizing<String>,
        public_key: String,
    },
    #[serde(skip)]
    Interactive { ask: interactive::Ask },
    #[serde(skip)]
    WithInteractive {
        first: Box<SshCredentials>,
        ask: interactive::Ask,
    },
}

fn secret<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(deserializer).map(Zeroizing::new)
}

pub(crate) struct SshConnection {
    handle: Handle<HostVerifier>,
    transport_lost: Arc<AtomicBool>,
    prompt_disconnect: Option<tokio::sync::oneshot::Receiver<()>>,
    pub(crate) manual_file_method: Option<&'static str>,
    banners: Option<interactive::Banners>,
    first_deadline: Instant,
}

impl std::ops::Deref for SshConnection {
    type Target = Handle<HostVerifier>;

    fn deref(&self) -> &Self::Target {
        &self.handle
    }
}

impl std::ops::DerefMut for SshConnection {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.handle
    }
}

#[derive(Clone, Copy)]
pub(crate) struct SshAddress<'a> {
    pub(crate) host: &'a str,
    pub(crate) port: u16,
    pub(crate) username: &'a str,
}

impl SshAddress<'_> {
    pub(crate) fn target(self) -> String {
        let Self { host, port, username } = self;
        if host.contains(':') {
            format!("{username}@[{host}]:{port}")
        } else {
            format!("{username}@{host}:{port}")
        }
    }
}

impl<'a> From<&'a SshProfile> for SshAddress<'a> {
    fn from(profile: &'a SshProfile) -> Self {
        Self { host: &profile.host, port: profile.port, username: &profile.username }
    }
}

pub(crate) struct SshRoute {
    pub(crate) connection: SshConnection,
    pub(crate) hops: Vec<SshConnection>,
    pub(crate) public_key: String,
    pub(crate) target: String,
    pub(crate) hop_identities: Vec<(String, String, i64)>,
}

pub(crate) async fn connect_route(
    manager: Arc<SshManager>,
    destination: &SshProfile,
    authentication: SshCredentials,
    hops: Vec<SshRouteHop>,
    remote: Option<Arc<RemoteForward>>,
) -> Result<SshRouteResult<SshRoute>> {
    if !(1..=MAX_SSH_HOPS).contains(&hops.len()) {
        return Err(format!("경유 서버를 1~{MAX_SSH_HOPS}개 선택하세요."));
    }
    let mut seen = HashSet::from([(destination.host.as_str(), destination.port)]);
    for hop in &hops {
        if hop.profile.project_id != destination.project_id
            || !seen.insert((&hop.profile.host, hop.profile.port))
        {
            return Err(
                "대상과 다른 같은 프로젝트의 SSH 서버를 순서대로 한 번씩 선택하세요.".into(),
            );
        }
    }
    let mut connections = Vec::with_capacity(hops.len());
    let mut hop_identities = Vec::with_capacity(hops.len());
    for (index, hop) in hops.into_iter().enumerate() {
        let stage = format!("경유 {} · {}", index + 1, hop.profile.name);
        match connect_endpoint(
            Arc::clone(&manager),
            (&hop.profile).into(),
            hop.authentication,
            connections.last(),
            true,
            None,
        )
        .await
        .map_err(|error| format!("{stage} — {error}"))?
        {
            Endpoint::Authenticated { connection, public_key } => {
                connections.push(connection);
                hop_identities.push((
                    SshAddress::from(&hop.profile).target(),
                    public_key,
                    hop.profile.revision,
                ));
            }
            Endpoint::TrustRequired(host) => {
                return Ok(SshRouteResult::TrustRequired { stage, host })
            }
        }
    }
    let stage = format!("대상 · {}", destination.name);
    match connect_endpoint(
        manager,
        destination.into(),
        authentication,
        connections.last(),
        true,
        remote,
    )
    .await
    .map_err(|error| format!("{stage} — {error}"))?
    {
        Endpoint::Authenticated { connection, public_key } => Ok(SshRouteResult::Open {
            session: SshRoute {
                connection,
                hops: connections,
                public_key,
                target: SshAddress::from(destination).target(),
                hop_identities,
            },
        }),
        Endpoint::TrustRequired(host) => Ok(SshRouteResult::TrustRequired { stage, host }),
    }
}

impl SshRoute {
    pub(crate) fn is_closed(&self) -> bool {
        self.connection.is_closed()
    }

    // A closed channel alone is not evidence of a broken transport. Read
    // this after the channel receiver ends without an orderly shell exit.
    pub(crate) fn transport_lost(&self) -> bool {
        self.connection.transport_lost.load(Ordering::Acquire)
    }

    pub(crate) async fn close(&self) {
        let _ = timeout(Duration::from_secs(2), async {
            disconnect(&self.connection).await;
            for hop in self.hops.iter().rev() {
                disconnect(hop).await;
            }
        })
        .await;
    }

    pub(crate) async fn reconnect_destination(
        &self,
        manager: Arc<SshManager>,
        address: SshAddress<'_>,
        credentials: SshCredentials,
    ) -> Result<Self> {
        let endpoint = connect(manager, address, credentials, self.hops.last(), false, None, Some(&self.public_key)).await?;
        match endpoint {
            Endpoint::Authenticated { connection, public_key } => Ok(Self {
                connection,
                hops: Vec::new(),
                public_key,
                target: address.target(),
                hop_identities: self.hop_identities.clone(),
            }),
            Endpoint::TrustRequired(_) => Err("SSH 호스트 키 지문을 다시 확인하세요.".into()),
        }
    }
}

pub(crate) enum Endpoint {
    Authenticated { connection: SshConnection, public_key: String },
    TrustRequired(SshHostInfo),
}

enum HostKeyVerifier {
    Pinned(PublicKey),
    Capture(Arc<Mutex<Option<PublicKey>>>),
}

pub(crate) struct HostVerifier {
    key: HostKeyVerifier,
    banners: Option<interactive::Banners>,
    remote: Option<Arc<RemoteForward>>,
    transport_lost: Arc<AtomicBool>,
}

impl client::Handler for HostVerifier {
    type Error = russh::Error;

    async fn auth_banner(
        &mut self,
        banner: &str,
        _session: &mut client::Session,
    ) -> std::result::Result<(), Self::Error> {
        if let Some(banners) = &self.banners {
            banners.record(banner);
        }
        Ok(())
    }

    async fn disconnected(
        &mut self,
        reason: client::DisconnectReason<Self::Error>,
    ) -> std::result::Result<(), Self::Error> {
        // russh notifies the handler before dropping its channel senders.
        // An explicit disconnect (even ConnectionLost) is a server decision.
        match reason {
            client::DisconnectReason::ReceivedDisconnect(_) => Ok(()),
            client::DisconnectReason::Error(error) => {
                if matches!(error, russh::Error::IO(_) | russh::Error::Disconnect | russh::Error::KeepaliveTimeout) {
                    self.transport_lost.store(true, Ordering::Release);
                }
                Err(error)
            }
        }
    }

    async fn check_server_key(
        &mut self,
        offered: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, russh::Error> {
        let PublicKeyOrCertificate::PublicKey { key, .. } = offered else {
            return Ok(false);
        };
        match &self.key {
            HostKeyVerifier::Pinned(pinned) => Ok(key.key_data() == pinned.key_data()),
            HostKeyVerifier::Capture(slot) => {
                if let Ok(mut slot) = slot.lock() {
                    *slot = Some(key.clone());
                }
                Ok(false)
            }
        }
    }

    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        channel: ForwardedChannel,
        connected_address: &str,
        connected_port: u32,
        originator_address: &str,
        _originator_port: u32,
        reply: client::ChannelOpenHandle,
        _session: &mut client::Session,
    ) -> std::result::Result<(), Self::Error> {
        let Some(remote) = &self.remote else {
            return Ok(());
        };
        let port = remote.port.load(Ordering::Acquire);
        if port == 0
            || connected_port != u32::from(port)
            || connected_address != FORWARD_LOOPBACK
            || !originator_address
                .parse::<IpAddr>()
                .is_ok_and(|ip| ip.to_canonical().is_loopback())
        {
            return Ok(());
        }
        let Ok(slot) = remote.channels.try_reserve() else {
            return Ok(());
        };
        reply.accept().await;
        slot.send(channel);
        Ok(())
    }
}

pub(crate) async fn connect_endpoint(
    manager: Arc<SshManager>,
    address: SshAddress<'_>,
    credentials: SshCredentials,
    previous: Option<&SshConnection>,
    capture_unknown: bool,
    remote: Option<Arc<RemoteForward>>,
) -> Result<Endpoint> {
    connect(manager, address, credentials, previous, capture_unknown, remote, None).await
}

pub(crate) async fn connect_pinned(
    manager: Arc<SshManager>,
    address: SshAddress<'_>,
    authentication: SshCredentials,
) -> Result<SshRoute> {
    match connect_endpoint(manager, address, authentication, None, false, None).await? {
        Endpoint::Authenticated { connection, public_key } => Ok(SshRoute {
            connection, hops: Vec::new(), public_key, target: address.target(), hop_identities: Vec::new(),
        }),
        Endpoint::TrustRequired(_) => Err("먼저 이 서버의 SSH 호스트 키 지문을 확인하고 신뢰하세요.".into()),
    }
}

async fn connect(
    manager: Arc<SshManager>,
    address: SshAddress<'_>,
    credentials: SshCredentials,
    previous: Option<&SshConnection>,
    capture_unknown: bool,
    remote: Option<Arc<RemoteForward>>,
    expected_key: Option<&str>,
) -> Result<Endpoint> {
    let username = ssh::normalize_username(address.username)?;
    let source = previous.map_or(ConnectionSource::Direct, ConnectionSource::Forwarded);
    let expired = if expected_key.is_some() {
        "파일 전용 SSH 연결 시간이 초과되었습니다."
    } else {
        "SSH 연결 시간이 초과되었습니다."
    };
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    match timeout_at(
        deadline,
        handshake(manager, address, &credentials, source, capture_unknown, remote, expected_key),
    ).await.map_err(|_| expired)?? {
        Handshake::Verified { mut connection, public_key } => {
            timeout_at(
                credentials.authentication_deadline(deadline),
                authenticate(&mut connection, &username, credentials),
            ).await.map_err(|_| expired)??;
            Ok(Endpoint::Authenticated { connection, public_key })
        }
        Handshake::TrustRequired(host) => Ok(Endpoint::TrustRequired(host)),
    }
}

enum ConnectionSource<'a> {
    Direct,
    Forwarded(&'a SshConnection),
    OpenSocket(tokio::net::TcpStream),
}

enum Handshake {
    Verified { connection: SshConnection, public_key: String },
    TrustRequired(SshHostInfo),
}

pub(crate) async fn handshake_pinned_socket(
    manager: Arc<SshManager>,
    address: SshAddress<'_>,
    credentials: &SshCredentials,
    socket: tokio::net::TcpStream,
) -> Result<SshRoute> {
    match handshake(manager, address, credentials, ConnectionSource::OpenSocket(socket), false, None, None).await? {
        Handshake::Verified { connection, public_key } => Ok(SshRoute {
            connection, hops: Vec::new(), public_key, target: address.target(), hop_identities: Vec::new(),
        }),
        Handshake::TrustRequired(_) => Err("먼저 이 서버의 SSH 호스트 키 지문을 확인하고 신뢰하세요.".into()),
    }
}

async fn handshake(
    manager: Arc<SshManager>,
    address: SshAddress<'_>,
    credentials: &SshCredentials,
    source: ConnectionSource<'_>,
    capture_unknown: bool,
    remote: Option<Arc<RemoteForward>>,
    expected_key: Option<&str>,
) -> Result<Handshake> {
    let first_deadline = Instant::now() + CONNECT_TIMEOUT;
    let host = ssh::normalize_host(address.host)?;
    let port = address.port;
    ssh::validate_port(port)?;
    let key_host = host.clone();
    let keys = Arc::clone(&manager);
    let pinned = tokio::task::spawn_blocking(move || keys.pinned_public_key(&key_host, port))
        .await
        .map_err(|_| "저장된 SSH 호스트 키를 확인할 수 없습니다.")??;
    if expected_key.is_some_and(|expected| pinned.as_deref() != Some(expected)) {
        return Err("SSH 호스트 키가 변경되었습니다. 지문을 다시 확인하세요.".into());
    }
    if let SshCredentials::BoundPassword { public_key, .. } = credentials.first_method() {
        if pinned.as_ref() != Some(public_key) {
            return Err("SSH 호스트 키가 변경되었습니다. 지문을 다시 확인하세요.".into());
        }
    }
    let capture = Arc::new(Mutex::new(None));
    let mut config = client::Config {
        inactivity_timeout: Some(Duration::from_secs(5 * 60)),
        // Healthy tunnels already receive replies to their 30-second probes.
        // Idle shells should detect an unresponsive peer before the idle limit.
        keepalive_interval: Some(Duration::from_secs(60)),
        keepalive_max: 3,
        nodelay: true,
        ..client::Config::default()
    };
    let key = match pinned.as_ref() {
        Some(pinned) => {
            let key = PublicKey::from_openssh(pinned)
                .map_err(|_| "저장된 SSH 호스트 키 형식을 읽을 수 없습니다.")?;
            let algorithms = match key.algorithm() {
                Algorithm::Rsa { .. } => vec![
                    Algorithm::Rsa {
                        hash: Some(HashAlg::Sha512),
                    },
                    Algorithm::Rsa {
                        hash: Some(HashAlg::Sha256),
                    },
                ],
                algorithm => vec![algorithm],
            };
            config.preferred = Preferred {
                key: Cow::Owned(algorithms),
                ..Preferred::default()
            };
            HostKeyVerifier::Pinned(key)
        }
        None if capture_unknown => HostKeyVerifier::Capture(Arc::clone(&capture)),
        None => return Err("먼저 이 서버의 SSH 호스트 키 지문을 확인하고 신뢰하세요.".into()),
    };
    let transport_lost = Arc::new(AtomicBool::new(false));
    let banners = credentials.is_interactive().then(interactive::Banners::default);
    let verifier = HostVerifier {
        key, remote, transport_lost: Arc::clone(&transport_lost), banners: banners.clone(),
    };
    let config = Arc::new(config);
    let mut prompt_disconnect = None;
    let connection = match source {
        ConnectionSource::Direct if credentials.is_interactive() => {
            let socket = tokio::net::TcpStream::connect((host.as_str(), port))
                .await
                .map_err(|_| "SSH 서버에 연결할 수 없습니다. 주소와 포트를 확인하세요.")?;
            let _ = socket.set_nodelay(config.nodelay);
            let (stream, closed) = interactive::monitor(socket);
            prompt_disconnect = Some(closed);
            client::connect_stream(config, stream, verifier).await
        }
        ConnectionSource::Direct => client::connect(config, (host.as_str(), port), verifier).await,
        ConnectionSource::Forwarded(previous) => {
            let channel = previous
                .channel_open_direct_tcpip(host.as_str(), port.into(), "127.0.0.1", 0)
                .await
                .map_err(|_| "이전 경유 서버가 이 주소로의 TCP 연결을 열지 못했습니다.")?;
            if credentials.is_interactive() {
                let (stream, closed) = interactive::monitor(channel.into_stream());
                prompt_disconnect = Some(closed);
                client::connect_stream(config, stream, verifier).await
            } else {
                client::connect_stream(config, channel.into_stream(), verifier).await
            }
        }
        ConnectionSource::OpenSocket(socket) if credentials.is_interactive() => {
            let (stream, closed) = interactive::monitor(socket);
            prompt_disconnect = Some(closed);
            client::connect_stream(config, stream, verifier).await
        }
        ConnectionSource::OpenSocket(socket) => client::connect_stream(config, socket, verifier).await,
    };
    let connection = match connection {
        Ok(connection) => connection,
        Err(_) => {
            let offered = capture
                .lock()
                .map_err(|_| "서버 지문을 읽을 수 없습니다.")?
                .take();
            if let Some(key) = offered {
                let encoded = key
                    .to_openssh()
                    .map_err(|_| "서버 지문을 읽을 수 없습니다.")?;
                let review = tokio::task::spawn_blocking(move || {
                    manager.record_offered_key(&host, port, &encoded)
                })
                .await
                .map_err(|_| "서버 지문을 검토할 수 없습니다.")??;
                return Ok(Handshake::TrustRequired(review));
            }
            return Err("SSH 연결 또는 호스트 키 검증에 실패했습니다. 서버 주소, 접근 권한과 저장된 지문을 확인하세요.".into());
        }
    };
    let public_key = pinned.ok_or("SSH 호스트 키를 확인할 수 없습니다.")?;
    Ok(Handshake::Verified {
        connection: SshConnection {
            handle: connection, transport_lost, prompt_disconnect, first_deadline, banners,
            manual_file_method: credentials.manual_file_method(),
        },
        public_key,
    })
}

pub(crate) async fn authenticate(
    connection: &mut SshConnection,
    username: &str,
    credentials: SshCredentials,
) -> Result<()> {
    let (first, follow_up) = match credentials {
        SshCredentials::Interactive { ask } => {
            return interactive::authenticate(connection, username, ask).await;
        }
        SshCredentials::WithInteractive { first, ask } => (*first, Some(ask)),
        first => (first, None),
    };
    let additional_method = match &first {
        SshCredentials::PrivateKey { .. } => "개인 키 + 서버 대화형 인증",
        SshCredentials::Agent { .. } => "SSH 에이전트 + 서버 대화형 인증",
        _ => "암호 + 서버 대화형 인증",
    };
    let deadline = connection.first_deadline;
    let attempt = authenticate_first(connection, username, first, follow_up.is_none());
    let result = if follow_up.is_some() {
        // The extra time for human input must not extend the first login attempt.
        timeout_at(deadline, attempt).await.map_err(|_| "SSH 첫 인증 시간이 초과되었습니다.")??
    } else {
        attempt.await?
    };
    if let Some(ask) = follow_up.as_ref().filter(|_| result.success()) {
        // Some servers accept the first factor alone and still send a notice.
        interactive::show_banner(connection, ask).await?;
    }
    if let Some(ask) = interactive::next_prompt(result, additional_method, follow_up)? {
        interactive::authenticate(connection, username, ask).await?;
    }
    Ok(())
}

async fn rsa_hash(connection: &mut SshConnection, algorithm: Algorithm) -> Result<Option<HashAlg>> {
    if !algorithm.is_rsa() {
        return Ok(None);
    }
    let supported = connection.best_supported_rsa_hash().await
        .map_err(|_| "서버의 RSA 서명 방식을 확인할 수 없습니다.")?;
    let hash = supported.flatten()
        .or_else(|| supported.is_none().then_some(HashAlg::Sha256))
        .ok_or("서버가 SHA-2 RSA 서명을 지원하지 않습니다.")?;
    Ok(Some(hash))
}

async fn authenticate_first(
    connection: &mut SshConnection,
    username: &str,
    credentials: SshCredentials,
    allow_password_prompt: bool,
) -> Result<AuthResult> {
    match credentials {
        SshCredentials::Password { password } | SshCredentials::BoundPassword { password, .. } => {
            if password.is_empty() || password.len() > 4096 {
                return Err("SSH 암호를 확인하세요.".into());
            }
            let result = connection
                .authenticate_password(username, password.as_str())
                .await
                .map_err(|_| "SSH 사용자 인증을 완료할 수 없습니다.")?;
            // Fall back only when the server offers interactive authentication in place of password authentication.
            if allow_password_prompt && matches!(&result, AuthResult::Failure { remaining_methods, partial_success: false }
                if !remaining_methods.contains(&MethodKind::Password)
                    && remaining_methods.contains(&MethodKind::KeyboardInteractive))
            {
                authenticate_password_prompt(connection, username, &password).await?;
                return Ok(AuthResult::Success);
            }
            Ok(result)
        }
        SshCredentials::Agent { fingerprint } => {
            agent::authenticate(connection, username, &fingerprint).await
        }
        SshCredentials::PrivateKey { path, passphrase } => {
            let key = tokio::task::spawn_blocking(move || load_key(&path, &passphrase))
                .await
                .map_err(|_| "SSH 개인 키를 읽을 수 없습니다.")??;
            let rsa_hash = rsa_hash(connection, key.algorithm()).await?;
            connection
                .authenticate_publickey(
                    username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), rsa_hash),
                )
                .await
                .map_err(|_| "SSH 사용자 인증을 완료할 수 없습니다.".into())
        }
        SshCredentials::Interactive { .. } | SshCredentials::WithInteractive { .. } => {
            Err("SSH 인증 방식 조합을 확인하세요.".into())
        }
    }
}

async fn authenticate_password_prompt(
    connection: &mut SshConnection,
    username: &str,
    password: &str,
) -> Result<()> {
    let auth_error = "SSH 대화형 인증을 완료할 수 없습니다.";
    let mut response = connection
        .authenticate_keyboard_interactive_start(username, None)
        .await
        .map_err(|_| auth_error)?;
    let mut answered = false;
    for round in 0..=8 {
        let answers = match response {
            KeyboardInteractiveAuthResponse::Success => return Ok(()),
            KeyboardInteractiveAuthResponse::Failure { partial_success: false, .. } => {
                return Err("서버가 SSH 사용자 인증을 거부했습니다.".into());
            }
            KeyboardInteractiveAuthResponse::InfoRequest { .. } if round == 8 => break,
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. } if prompts.is_empty() => {
                Vec::new()
            }
            // A stored or entered password must never be sent as an OTP or another answer.
            KeyboardInteractiveAuthResponse::InfoRequest { prompts, .. }
                if !answered && prompts.len() == 1 && !prompts[0].echo
                    && prompts[0].prompt.trim().trim_end_matches(':').eq_ignore_ascii_case("password") =>
            {
                answered = true;
                vec![password.to_owned()]
            }
            _ => return Err("서버가 추가 SSH 인증을 요구합니다. 서버 대화형 인증을 선택해 다시 연결하세요.".into()),
        };
        response = connection
            .authenticate_keyboard_interactive_respond(answers)
            .await
            .map_err(|_| auth_error)?;
    }
    Err(auth_error.into())
}

pub(crate) async fn disconnect(connection: &SshConnection) {
    let _ = connection
        .disconnect(Disconnect::ByApplication, "", "")
        .await;
}

fn load_key(path: &str, phrase: &str) -> Result<russh::keys::PrivateKey> {
    let path = Path::new(path.trim());
    if !path.is_absolute() || !path.is_file() || phrase.len() > 4096 {
        return Err("SSH 개인 키 파일의 절대 경로와 암호를 확인하세요.".into());
    }
    let mut contents = Zeroizing::new(String::new());
    fs::File::open(path)
        .and_then(|file| file.take(MAX_KEY_FILE + 1).read_to_string(&mut contents))
        .map_err(|_| "SSH 개인 키 파일을 읽을 수 없습니다.")?;
    if contents.is_empty() || contents.len() as u64 > MAX_KEY_FILE {
        return Err("SSH 개인 키 파일 크기를 확인하세요.".into());
    }
    decode_secret_key(&contents, (!phrase.is_empty()).then_some(phrase))
        .map_err(|_| "SSH 개인 키 형식 또는 키 암호를 확인하세요.".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use client::{DisconnectReason, Handler, RemoteDisconnectInfo};
    use russh::Error;

    async fn transport_lost(reason: DisconnectReason<Error>) -> bool {
        let flag = Arc::new(AtomicBool::new(false));
        let mut verifier = HostVerifier {
            key: HostKeyVerifier::Capture(Arc::new(Mutex::new(None))),
            banners: None,
            remote: None,
            transport_lost: Arc::clone(&flag),
        };
        let failed = matches!(reason, DisconnectReason::Error(_));
        assert_eq!(verifier.disconnected(reason).await.is_err(), failed);
        flag.load(Ordering::Acquire)
    }

    #[tokio::test]
    async fn only_unexpected_transport_failures_allow_recovery() {
        for error in [
            Error::Disconnect,
            Error::KeepaliveTimeout,
            Error::IO(std::io::ErrorKind::ConnectionReset.into()),
        ] {
            assert!(transport_lost(DisconnectReason::Error(error)).await);
        }
        for error in [Error::InactivityTimeout, Error::RequestDenied, Error::WrongServerSig] {
            assert!(!transport_lost(DisconnectReason::Error(error)).await);
        }
        let peer = RemoteDisconnectInfo {
            reason_code: Disconnect::ConnectionLost,
            message: "timeout".into(),
            lang_tag: String::new(),
        };
        assert!(!transport_lost(DisconnectReason::ReceivedDisconnect(peer)).await);
    }
}

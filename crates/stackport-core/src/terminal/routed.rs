use super::{
    mpsc, terminal_size, Arc, AtomicBool, Mutex, OutputChunk, Session, TerminalExit, TerminalInfo,
    TerminalManager, TerminalState, CHUNK_SIZE, OUTPUT_CHUNKS,
};
use crate::{
    sftp::{prepare_session, PreparedSftp},
    ssh,
    ssh_transport::{self, SshAddress, SshRoute},
    Result, SftpManager, SftpOpenError, SftpOpened, SshCredentials, SshManager, SshProfile, SshRouteHop, SshRouteResult,
};
use portable_pty::PtySize;
use russh::{client::Msg, Channel, ChannelMsg, ChannelReadHalf, ChannelWriteHalf};
use std::time::Duration;
use tokio::{
    sync::{mpsc as async_mpsc, oneshot, watch, Mutex as AsyncMutex, Semaphore},
    task::JoinHandle,
    time::timeout,
};
use uuid::Uuid;

mod recovery;
use recovery::Recovery;
pub use recovery::SshRecoveryProgress;

const SETUP_TIMEOUT: Duration = Duration::from_secs(10);
const INPUT_CHUNKS: usize = 32;

pub(super) struct RemoteControl {
    input: async_mpsc::Sender<Vec<u8>>,
    size: watch::Sender<PtySize>,
    stop: oneshot::Sender<()>,
    route: Arc<SshRoute>,
    profile: Option<SshProfile>,
    files: Arc<AsyncMutex<RemoteFiles>>,
    recovery: Option<Arc<Recovery>>,
}

struct SftpReconnect {
    manager: Arc<SshManager>,
    host: String,
    port: u16,
    username: String,
    credentials: Option<SshCredentials>,
}

impl SftpReconnect {
    fn new(manager: &Arc<SshManager>, address: &SshAddress<'_>, credentials: &SshCredentials) -> Self {
        Self {
            manager: Arc::clone(manager),
            host: address.host.into(),
            port: address.port,
            username: address.username.into(),
            // A second signature or interactive prompt needs a fresh user action.
            credentials: credentials.manual_file_method().is_none().then(|| credentials.clone()),
        }
    }

    async fn prepare(self, shell: Arc<SshRoute>) -> std::result::Result<InitialFiles, SftpOpenError> {
        let rejection = match prepare_session(&shell).await {
            Ok(prepared) => return Ok(InitialFiles { prepared, separate: None }),
            Err(error) if error.retry_separately() && !shell.is_closed() => error,
            Err(error) => return Err(error),
        };
        let Some(credentials) = self.credentials else {
            return Err(rejection);
        };
        let address = SshAddress { host: &self.host, port: self.port, username: &self.username };
        let route = shell
            .reconnect_destination(self.manager, address, credentials)
            .await;
        let route = match route {
            Ok(route) => route,
            Err(error) => return Err(rejection.with_reconnect_error(error)),
        };
        match prepare_session(&route).await {
            Ok(prepared) => Ok(InitialFiles { prepared, separate: Some(Arc::new(route)) }),
            Err(error) => {
                route.close().await;
                Err(rejection.with_reconnect_error(error.into_message()))
            }
        }
    }
}

struct InitialFiles {
    prepared: PreparedSftp,
    separate: Option<Arc<SshRoute>>,
}

#[derive(Default)]
struct RemoteFiles {
    initial: Option<JoinHandle<std::result::Result<InitialFiles, SftpOpenError>>>,
    separate: Option<Arc<SshRoute>>,
    closed: bool,
}

impl RemoteFiles {
    async fn take_initial_session(&mut self) -> std::result::Result<Option<PreparedSftp>, SftpOpenError> {
        if self.closed {
            return Err("SSH 터미널이 닫혔습니다.".into());
        }
        let Some(initial) = &mut self.initial else { return Ok(None); };
        let result = initial.await;
        self.initial = None;
        let InitialFiles { prepared, separate } = result.map_err(|_| "SSH 터미널이 닫혔습니다.")??;
        self.separate = separate;
        Ok(Some(prepared))
    }

    async fn close(&mut self) {
        self.closed = true;
        if let Some(initial) = self.initial.take() {
            if let Ok(Ok(ready)) = initial.await {
                self.separate = ready.separate;
            }
        }
        if let Some(route) = self.separate.take() {
            route.close().await;
        }
    }
}

impl RemoteControl {
    pub(super) fn batch_connection(&self) -> (&Arc<SshRoute>, Option<&str>) {
        (&self.route, self.profile.as_ref().map(|profile| profile.environment.as_str()))
    }

    pub(super) fn write_encoded(&self, text: &str, encoding: &str) -> Result<()> {
        super::encoded_input::send(&self.input, text, encoding)
    }

    pub(super) fn write(&self, data: &[u8]) -> Result<()> {
        self.input.try_send(data.to_vec()).map_err(|error| {
            match error {
                async_mpsc::error::TrySendError::Full(_) => {
                    "원격 터미널 입력 대기열이 가득 찼습니다. 잠시 뒤 다시 시도하세요."
                }
                async_mpsc::error::TrySendError::Closed(_) => "이미 종료된 터미널입니다.",
            }
            .into()
        })
    }

    pub(super) fn resize(&self, size: PtySize) -> Result<()> {
        self.size
            .send(size)
            .map_err(|_| "이미 종료된 터미널입니다.".into())
    }

    pub(super) fn stop(self) {
        if let Some(recovery) = self.recovery {
            recovery.cancel();
        }
        let _ = self.stop.send(());
    }
}

impl TerminalManager {
    pub async fn open_native_ssh(
        &self,
        manager: Arc<SshManager>,
        destination: SshRouteHop,
        rows: u16,
        cols: u16,
        with_files: bool,
    ) -> Result<TerminalInfo> {
        self.open_native_ssh_with_recovery(manager, destination, rows, cols, with_files, None).await
    }

    pub async fn open_native_ssh_with_recovery(
        &self,
        manager: Arc<SshManager>,
        destination: SshRouteHop,
        rows: u16,
        cols: u16,
        with_files: bool,
        attempts: Option<u8>,
    ) -> Result<TerminalInfo> {
        let size = terminal_size(rows, cols)?;
        let profile = destination.profile;
        let address = SshAddress::from(&profile);
        let target = address.target();
        let recovery = Recovery::new(&address, Some(&profile), &destination.authentication, attempts, with_files)?;
        let reconnect = with_files.then(|| SftpReconnect::new(&manager, &address, &destination.authentication));
        let route = ssh_transport::connect_pinned(manager, address, destination.authentication).await?;
        self.start_remote(Some(profile), target, route, size, reconnect, recovery).await
    }

    pub async fn open_direct_native_ssh(
        &self,
        manager: Arc<SshManager>,
        host: &str,
        port: u16,
        username: &str,
        authentication: SshCredentials,
        rows: u16,
        cols: u16,
        with_files: bool,
    ) -> Result<TerminalInfo> {
        self.open_direct_native_ssh_with_recovery(manager, host, port, username, authentication, rows, cols, with_files, None).await
    }

    pub async fn open_direct_native_ssh_with_recovery(
        &self,
        manager: Arc<SshManager>,
        host: &str,
        port: u16,
        username: &str,
        authentication: SshCredentials,
        rows: u16,
        cols: u16,
        with_files: bool,
        attempts: Option<u8>,
    ) -> Result<TerminalInfo> {
        let size = terminal_size(rows, cols)?;
        let host = ssh::normalize_host(host)?;
        let username = ssh::normalize_username(username)?;
        let address = SshAddress { host: &host, port, username: &username };
        let target = address.target();
        let recovery = Recovery::new(&address, None, &authentication, attempts, with_files)?;
        let reconnect = with_files.then(|| SftpReconnect::new(&manager, &address, &authentication));
        let route = ssh_transport::connect_pinned(manager, address, authentication).await?;
        self.start_remote(None, target, route, size, reconnect, recovery).await
    }

    pub async fn open_sftp(&self, files: &SftpManager, id: &str) -> std::result::Result<SftpOpened, SftpOpenError> {
        let (profile, shell, file_state) = {
            let sessions = self.sessions.lock().map_err(|_| "터미널 상태를 사용할 수 없습니다.")?;
            let session = sessions.get(id).ok_or("SSH 터미널이 닫혔습니다.")?;
            let remote = session.remote.lock().map_err(|_| "터미널 상태를 사용할 수 없습니다.")?;
            let remote = remote.as_ref().ok_or("이 터미널에서 공유 SFTP 연결을 열 수 없습니다.")?;
            (remote.profile.clone(), Arc::clone(&remote.route), Arc::clone(&remote.files))
        };
        // A server may reject a later SFTP channel even after accepting the
        // first one. Preserve only the method for either manual login form.
        let method = shell.connection.manual_file_method;
        let advise = |error: SftpOpenError| match method {
            Some(method) if error.retry_separately() => error.with_manual_reconnect(method),
            _ => error,
        };
        let (prepared, route, separate) = {
            let mut file_state = file_state.lock().await;
            let mut prepared = file_state.take_initial_session().await.map_err(advise)?;
            if file_state.separate.as_ref().is_some_and(|route| route.is_closed()) {
                file_state.separate = None;
                prepared = None;
            }
            match &file_state.separate {
                Some(route) => (prepared, Arc::clone(route), true),
                None => (prepared, shell, false),
            }
        };
        files.open_on_terminal(profile, route, prepared, separate).await.map_err(advise)
    }

    pub async fn open_routed_ssh(
        &self,
        manager: Arc<SshManager>,
        destination: SshRouteHop,
        hops: Vec<SshRouteHop>,
        rows: u16,
        cols: u16,
        with_files: bool,
    ) -> Result<SshRouteResult<TerminalInfo>> {
        let size = terminal_size(rows, cols)?;
        let profile = destination.profile;
        let address = SshAddress::from(&profile);
        let target = address.target();
        let reconnect = with_files.then(|| SftpReconnect::new(&manager, &address, &destination.authentication));
        let route = match ssh_transport::connect_route(
            manager,
            &profile,
            destination.authentication,
            hops,
            None,
        )
        .await?
        {
            SshRouteResult::Open { session } => session,
            SshRouteResult::TrustRequired { stage, host } => {
                return Ok(SshRouteResult::TrustRequired { stage, host })
            }
        };
        let session = self.start_remote(Some(profile), target, route, size, reconnect, None).await?;
        Ok(SshRouteResult::Open { session })
    }

    async fn start_remote(
        &self,
        profile: Option<SshProfile>,
        target: String,
        route: SshRoute,
        size: PtySize,
        reconnect: Option<SftpReconnect>,
        recovery: Option<Arc<Recovery>>,
    ) -> Result<TerminalInfo> {
        let channel = match timeout(SETUP_TIMEOUT, open_shell(&route, size)).await {
            Ok(Ok(channel)) => channel,
            result => {
                route.close().await;
                let reason = match result {
                    Ok(Err(reason)) => reason,
                    _ => "원격 터미널 준비 시간이 초과되었습니다.",
                };
                let name = profile.as_ref().map_or(target.as_str(), |profile| &profile.name);
                return Err(format!("대상 · {name} — {reason}"));
            }
        };
        let (output, receiver) = mpsc::channel();
        let (input, input_rx) = async_mpsc::channel(INPUT_CHUNKS);
        let (size, size_rx) = watch::channel(size);
        let (stop, mut stop_rx) = oneshot::channel();
        let state = Arc::new(TerminalState::default());
        let route = Arc::new(route);
        let id = Uuid::new_v4().to_string();
        let reconnect_attempts = recovery.as_ref().map(|plan| plan.attempts);
        let (files, cancel_initial) = {
            let mut sessions = self.sessions.lock().map_err(|_| "터미널 상태를 사용할 수 없습니다.")?;
            let initial = reconnect.map(|reconnect| tokio::spawn(reconnect.prepare(Arc::clone(&route))));
            let cancel_initial = initial.as_ref().map(JoinHandle::abort_handle);
            let files = Arc::new(AsyncMutex::new(RemoteFiles { initial, ..RemoteFiles::default() }));
            let session = Arc::new(Session {
                closing: Arc::new(AtomicBool::new(false)),
                state: Arc::clone(&state),
                receiver: Mutex::new(Some(receiver)),
                writer: Mutex::new(None),
                master: Mutex::new(None),
                job: Mutex::new(None),
                known_hosts: Mutex::new(None),
                remote: Mutex::new(Some(RemoteControl {
                    input, size, stop, route: Arc::clone(&route), profile: profile.clone(), files: Arc::clone(&files),
                    recovery: recovery.clone(),
                })),
            });
            sessions.insert(id.clone(), session);
            (files, cancel_initial)
        };
        tokio::spawn(async move {
            let (reader, writer) = channel.split();
            let exit = tokio::select! {
                biased;
                _ = &mut stop_rx => None,
                exit = read_output(reader, output, &route) => Some(exit),
                error = send_input(writer, input_rx, size_rx) => Some(TerminalExit {
                    code: None, error, transport_lost: route.transport_lost(),
                }),
            };
            if !exit.as_ref().is_some_and(|end| end.transport_lost) {
                if let Some(recovery) = recovery {
                    recovery.cancel();
                }
            }
            if let Ok(mut stored) = state.exit.lock() {
                *stored = exit;
            }
            if let Some(cancel) = cancel_initial {
                cancel.abort();
            }
            files.lock().await.close().await;
            route.close().await;
        });
        Ok(TerminalInfo {
            id,
            shell: "ssh".into(),
            process_id: None,
            target: Some(target),
            environment: profile.map(|profile| profile.environment),
            cwd_authority: None,
            reconnect_attempts,
        })
    }
}

async fn open_shell(
    route: &SshRoute,
    size: PtySize,
) -> std::result::Result<Channel<Msg>, &'static str> {
    let mut channel = route
        .connection
        .channel_open_session()
        .await
        .map_err(|_| "SSH 세션 채널을 열 수 없습니다.")?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            size.cols.into(),
            size.rows.into(),
            0,
            0,
            &[],
        )
        .await
        .map_err(|_| "원격 터미널을 요청할 수 없습니다.")?;
    if !channel_accepted(&mut channel).await {
        return Err("서버가 원격 터미널 요청을 거부했습니다.");
    }
    channel
        .request_shell(true)
        .await
        .map_err(|_| "원격 셸을 요청할 수 없습니다.")?;
    if !channel_accepted(&mut channel).await {
        return Err("서버가 원격 셸 요청을 거부했습니다.");
    }
    Ok(channel)
}

async fn channel_accepted(channel: &mut Channel<Msg>) -> bool {
    while let Some(message) = channel.wait().await {
        match message {
            ChannelMsg::Success => return true,
            ChannelMsg::WindowAdjusted { .. } => continue,
            _ => return false,
        }
    }
    false
}

async fn read_output(
    mut reader: ChannelReadHalf,
    output: mpsc::Sender<OutputChunk>,
    route: &SshRoute,
) -> TerminalExit {
    // Hold one permit per queued chunk until TerminalManager::read takes it.
    // The asynchronous SSH task never blocks a runtime thread on a full queue.
    let capacity = Arc::new(Semaphore::new(OUTPUT_CHUNKS));
    let mut exit = TerminalExit {
        code: None,
        error: None,
        transport_lost: false,
    };
    let mut eof = false;
    while let Some(message) = reader.wait().await {
        match message {
            ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                for chunk in data.chunks(CHUNK_SIZE) {
                    let Ok(permit) = Arc::clone(&capacity).acquire_owned().await else {
                        return exit;
                    };
                    if output
                        .send(OutputChunk {
                            data: chunk.to_vec(),
                            _permit: Some(permit),
                        })
                        .is_err()
                    {
                        return exit;
                    }
                }
            }
            ChannelMsg::ExitStatus { exit_status } => exit.code = Some(exit_status),
            ChannelMsg::ExitSignal { .. } => {
                exit.error = Some("원격 셸이 신호로 종료되었습니다.".into())
            }
            ChannelMsg::Eof => eof = true,
            ChannelMsg::Close => return exit,
            _ => {}
        }
    }
    if exit.code.is_none() && exit.error.is_none() {
        exit.transport_lost = !eof && route.transport_lost();
        exit.error = Some(if exit.transport_lost {
            "SSH 네트워크 연결이 끊겼습니다."
        } else {
            "원격 SSH 연결이 종료되었습니다."
        }.into());
    }
    exit
}

async fn send_input(
    writer: ChannelWriteHalf<Msg>,
    mut input: async_mpsc::Receiver<Vec<u8>>,
    mut size: watch::Receiver<PtySize>,
) -> Option<String> {
    loop {
        tokio::select! {
            data = input.recv() => {
                let data = data?;
                if writer.data_bytes(data).await.is_err() { return Some("원격 터미널 입력을 보낼 수 없습니다.".into()); }
            }
            change = size.changed() => {
                change.ok()?;
                let next = *size.borrow_and_update();
                if writer.window_change(next.cols.into(), next.rows.into(), 0, 0).await.is_err() {
                    return Some("원격 터미널 크기를 변경할 수 없습니다.".into());
                }
            }
        }
    }
}

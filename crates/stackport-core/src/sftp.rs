//! SFTP navigation over a connection authenticated to a previously pinned host key.

mod audit;
mod archive;
mod archive_package;
mod collision;
mod compare;
mod copy;
mod delete;
mod download;
mod diagnostics;
use diagnostics::StartupIssue;
pub use diagnostics::SftpConnectionError;
use crate::{DiagnosticJournal, DiagnosticResponse};
mod editor;
mod folder_tree;
mod inspection;
mod mutation;
mod overwrite;
mod permissions;
mod preview;
mod properties;
mod queue_recovery;
mod remote_stage;
mod sync;
mod sync_delete;
mod sync_profile;
mod sync_replace;
mod transfer;
mod upload;
mod zip_package;
pub use archive::{SftpArchiveInput, SftpArchivePreview};
pub use audit::SftpTransferReport;
pub use collision::SftpCollisionPolicy;
pub use compare::{save_merged_text, ComparedFile, FileContentComparison};
pub use delete::{SftpBatchDeletePreview, SftpBatchDeleteReport, SftpDeletePreview};
pub use editor::{SftpEditDocument, SftpEditSave, SftpRecoveredEdit};
pub use folder_tree::{list_local_branch, list_local_tree, FolderTree};
pub use inspection::SftpFolderInspection;
pub use mutation::{SftpEntrySource, SftpMutationReport};
pub use overwrite::{SftpOverwriteInput, SftpOverwritePreview};
pub use permissions::SftpPermissionChange;
pub use preview::{preview_local_file, FilePreview};
pub use properties::SftpEntryProperties;
pub use queue_recovery::SftpQueueHealth;
pub use sync::{SyncPlan, SyncProgress, SyncReport};
pub use sync_delete::{SyncDeleteInput, SyncDeletePreview};
pub use sync_profile::{SavedSyncProfile, SyncProfileInput};
pub(crate) use sync_profile::SCHEMA as SYNC_PROFILE_SCHEMA;
pub use transfer::SftpTransferProgress;
use transfer::SftpTransferOutcome;
pub(crate) use transfer::Transfer;

pub use crate::ssh_transport::SshCredentials as SftpAuthentication;
pub use crate::ssh_transport::SshRouteHop as SftpHop;
use crate::{ssh_transport::{self, SshAddress, SshRoute}, Result, SshManager, SshProfile, SshRouteResult, Store};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use russh::ChannelMsg;
use russh_sftp::{
    client::{error::Error as SftpError, RawSftpSession},
    protocol::{FileAttributes, SftpString, StatusCode, Version},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use tokio::{
    sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore},
    time::{timeout, timeout_at, Instant},
};
use uuid::Uuid;

const MAX_CONNECTIONS: usize = 8;
const MAX_ITEMS: usize = 2_000;
const MAX_REMOTE_PATH: usize = 4_096;
const START_TIMEOUT: Duration = Duration::from_secs(20);
const BROWSE_TIMEOUT: Duration = Duration::from_secs(18);

#[derive(Deserialize)]
#[serde(tag = "kind", content = "value", rename_all = "snake_case")]
pub enum RemotePath {
    Text(String),
    Token(String),
}

impl RemotePath {
    fn into_path(self) -> Result<SftpString> {
        let bytes = match self {
            Self::Text(path) => path.into_bytes(),
            Self::Token(value) if value.len() <= MAX_REMOTE_PATH.div_ceil(3) * 4 => URL_SAFE_NO_PAD
                .decode(value)
                .map_err(|_| "원격 경로를 읽을 수 없습니다.")?,
            Self::Token(_) => return Err("원격 경로가 너무 깁니다.".into()),
        };
        if bytes.is_empty() || bytes.len() > MAX_REMOTE_PATH || bytes.contains(&0) {
            return Err("유효한 4096바이트 이하의 원격 경로를 입력하세요.".into());
        }
        Ok(SftpString::from(bytes))
    }
}

#[derive(Serialize)]
pub struct BrowseDirectory {
    pub path: String,
    pub location: String,
    pub parent: Option<String>,
    pub entries: Vec<BrowseEntry>,
    pub truncated: bool,
}

#[derive(Serialize)]
pub struct BrowseEntry {
    pub(crate) name: String,
    pub(crate) name_is_lossy: bool,
    pub(crate) kind: &'static str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(crate) type_unknown: bool,
    pub(crate) location: Option<String>,
    pub(crate) size: Option<String>,
    pub(crate) modified: Option<u64>,
    pub(crate) mode: Option<u32>,
    pub(crate) uid: Option<u32>,
    pub(crate) gid: Option<u32>,
    pub(crate) hidden: bool,
}

#[derive(Serialize)]
pub struct SftpOpened {
    pub id: String,
    pub recovery_identity: String,
    pub directory: Option<BrowseDirectory>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initial_directory_error: Option<String>,
    #[serde(skip)]
    initial_issue: Option<StartupIssue>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub separate_transport: bool,
}

#[derive(Debug, Serialize)]
pub struct SftpOpenError {
    retry_separately: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    suggested_authentication: Option<&'static str>,
    message: String,
    #[serde(skip)]
    issue: StartupIssue,
    #[serde(skip)]
    reconnect_failed: bool,
}

impl SftpOpenError {
    fn rejected(message: impl Into<String>) -> Self {
        Self { retry_separately: true, ..Self::from(message.into()) }
    }

    fn at(self, issue: StartupIssue) -> Self {
        Self { issue, ..self }
    }

    pub(crate) fn retry_separately(&self) -> bool {
        self.retry_separately
    }

    pub(crate) fn with_manual_reconnect(mut self, method: &'static str) -> Self {
        self.suggested_authentication = Some(method);
        self.message.push_str(match method {
            "agent" | "agent_interactive" => " 별도 SFTP 연결을 선택해 SSH 에이전트 키를 다시 선택하세요.",
            _ => " 별도 SFTP 연결을 선택해 서버 대화형 인증을 다시 진행하세요.",
        });
        self
    }

    pub(crate) fn with_reconnect_error(mut self, error: String) -> Self {
        self.reconnect_failed = true;
        let detail = if self.message == error { "같은 오류가 발생했습니다." } else { &error };
        self.message = format!("{} 별도 SFTP 연결에 실패했습니다. {detail}", self.message);
        self
    }

    pub(crate) fn into_message(self) -> String {
        self.message
    }
}

impl From<String> for SftpOpenError {
    fn from(message: String) -> Self {
        Self { retry_separately: false, suggested_authentication: None, message,
            issue: StartupIssue::Session, reconnect_failed: false }
    }
}

impl From<&str> for SftpOpenError {
    fn from(message: &str) -> Self {
        message.to_owned().into()
    }
}

pub type RoutedSftpOpened = SshRouteResult<DiagnosticResponse<SftpOpened>>;
type ConnectionResult<T> = std::result::Result<T, SftpConnectionError>;

pub struct SftpManager {
    store: Store,
    journal: Arc<DiagnosticJournal>,
    sessions: Mutex<HashMap<String, Arc<FilesSession>>>,
    permits: Arc<Semaphore>,
    downloads: crate::download_queue::DownloadQueues<download::Checkpoint>,
}

struct FilesSession {
    profile: Option<SshProfile>,
    ssh: Arc<SshRoute>,
    owns_transport: bool,
    files: RawSftpSession,
    operation: AsyncMutex<()>,
    pending_delete: Mutex<Option<delete::PendingDelete>>,
    pending_overwrite: Mutex<Option<overwrite::PendingOverwrite>>,
    pending_sync_delete: Mutex<Option<sync_delete::PendingSyncDelete>>,
    active_sync: Mutex<Option<sync::SyncRun>>,
    pending_edit: Mutex<Option<editor::PendingEdit>>,
    pending_archive: Mutex<Option<archive::PendingArchive>>,
    transfers: Mutex<transfer::TransferState>,
    fsync_supported: bool,
    posix_rename_supported: bool,
    lsetstat_supported: bool,
    _permit: OwnedSemaphorePermit,
}

impl FilesSession {
    fn is_production(&self) -> bool {
        self.profile.as_ref().is_some_and(|profile| profile.environment == "PROD")
    }

    async fn verify_profile(&self, store: &Store, changed: &str) -> Result<()> {
        let Some(profile) = self.profile.clone() else { return Ok(()); };
        let store = store.clone();
        let unchanged = tokio::task::spawn_blocking(move || store.ssh_profile(&profile.id).map(|current| current == profile))
            .await.map_err(|_| "현재 SSH 연결 설정을 확인하지 못했습니다.")??;
        if !unchanged { return Err(changed.into()); }
        Ok(())
    }
}

impl SftpManager {
    pub fn new(store: Store, journal: Arc<DiagnosticJournal>) -> Self {
        Self {
            store,
            journal,
            sessions: Mutex::new(HashMap::new()),
            permits: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            downloads: Default::default(),
        }
    }

    fn session(&self, id: &str) -> Result<Arc<FilesSession>> {
        self.sessions
            .lock()
            .map_err(|_| "SFTP 연결 목록을 열 수 없습니다.")?
            .get(id)
            .cloned()
            .ok_or_else(|| "SFTP 연결이 닫혔습니다. 다시 연결하세요.".into())
    }

    pub async fn open(
        &self,
        ssh: Arc<SshManager>,
        profile: SshProfile,
        auth: SftpAuthentication,
    ) -> ConnectionResult<DiagnosticResponse<SftpOpened>> {
        let permit = self.acquire()?;
        let route = ssh_transport::connect_pinned(ssh, (&profile).into(), auth).await?;
        self.open_standalone(Some(profile), route, permit, None).await
    }

    pub async fn open_direct(
        &self,
        ssh: Arc<SshManager>,
        host: &str,
        port: u16,
        username: &str,
        authentication: SftpAuthentication,
    ) -> ConnectionResult<DiagnosticResponse<SftpOpened>> {
        let permit = self.acquire()?;
        let host = crate::ssh::normalize_host(host)?;
        let username = crate::ssh::normalize_username(username)?;
        let route = ssh_transport::connect_pinned(ssh, SshAddress { host: &host, port, username: &username }, authentication).await?;
        self.open_standalone(None, route, permit, None).await
    }

    pub async fn open_routed(
        &self,
        ssh: Arc<SshManager>,
        destination: SftpHop,
        hops: Vec<SftpHop>,
    ) -> ConnectionResult<RoutedSftpOpened> {
        let permit = self.acquire()?;
        let route = match ssh_transport::connect_route(ssh, &destination.profile, destination.authentication, hops, None).await? {
            SshRouteResult::Open { session } => session,
            SshRouteResult::TrustRequired { stage, host } => return Ok(RoutedSftpOpened::TrustRequired { stage, host }),
        };
        let stage = format!("대상 · {}", destination.profile.name);
        let session = self.open_standalone(Some(destination.profile), route, permit, Some(stage)).await?;
        Ok(RoutedSftpOpened::Open { session })
    }

    async fn open_standalone(
        &self,
        profile: Option<SshProfile>,
        route: SshRoute,
        permit: OwnedSemaphorePermit,
        stage: Option<String>,
    ) -> ConnectionResult<DiagnosticResponse<SftpOpened>> {
        let probe = self.journal.start();
        let component = if stage.is_some() { "경유 SFTP" } else { "파일 전용 SFTP" };
        match start_session(profile, Arc::new(route), true, permit, None).await {
            Ok(ready) => Ok(probe.finish(self.insert_session(ready)?, |opened| opened.diagnostic(component))),
            Err(mut error) => {
                if let Some(stage) = stage {
                    error.message = format!("{stage} — {}", error.message);
                }
                let response = probe.finish(error, |error| error.diagnostic(component));
                Err(SftpConnectionError::Startup(Box::new(response)))
            }
        }
    }

    pub(crate) async fn open_on_terminal(
        &self,
        profile: Option<SshProfile>,
        route: Arc<SshRoute>,
        prepared: Option<PreparedSftp>,
        separate_transport: bool,
    ) -> std::result::Result<SftpOpened, SftpOpenError> {
        let permit = self.acquire()?;
        let ready = start_session(profile, Arc::clone(&route), false, permit, prepared).await?;
        if route.is_closed() {
            return Err("SSH 연결이 종료되었습니다. 다시 연결하세요.".into());
        }
        let mut opened = self.insert_session(ready)?;
        opened.separate_transport = separate_transport;
        Ok(opened)
    }

    fn acquire(&self) -> Result<OwnedSemaphorePermit> {
        self.sessions
            .lock()
            .map_err(|_| "SFTP 연결 목록을 열 수 없습니다.")?
            .retain(|_, session| !session.ssh.is_closed());
        Arc::clone(&self.permits)
            .try_acquire_owned()
            .map_err(|_| "열린 SFTP 연결이 너무 많습니다. 사용하지 않는 연결을 닫으세요.".into())
    }

    fn insert_session(&self, (session, initial): (FilesSession, InitialDirectory)) -> Result<SftpOpened> {
        let id = Uuid::new_v4().to_string();
        let recovery_identity = session.recovery_identity();
        self.sessions
            .lock()
            .map_err(|_| "SFTP 연결 목록을 열 수 없습니다.")?
            .insert(id.clone(), Arc::new(session));
        let (directory, initial_directory_error, initial_issue) = match initial {
            Ok(directory) => (Some(directory), None, None),
            Err(error) => (None, Some(error.message), Some(error.issue)),
        };
        Ok(SftpOpened { id, recovery_identity, directory, initial_directory_error, initial_issue, separate_transport: false })
    }

    pub async fn list(&self, id: &str, requested: RemotePath) -> Result<BrowseDirectory> {
        self.browse(id, requested.into_path()?, DirectoryLookup::Navigate)
            .await
    }

    pub async fn list_branch(&self, id: &str, location: String) -> Result<BrowseDirectory> {
        let path = RemotePath::Token(location).into_path()?;
        self.browse(id, path, DirectoryLookup::Branch).await
    }

    async fn browse(
        &self,
        id: &str,
        path: SftpString,
        lookup: DirectoryLookup,
    ) -> Result<BrowseDirectory> {
        let session = self.session(id)?;
        let _operation = session
            .operation
            .try_lock()
            .map_err(|_| "이 SFTP 연결에서 다른 작업이 진행 중입니다.")?;
        match timeout(BROWSE_TIMEOUT, read_directory(&session.files, path, lookup)).await {
            Ok(result) if !session.ssh.is_closed() => result,
            Ok(_) => {
                self.close(id).await?;
                Err("SFTP 연결이 종료되었습니다. 다시 연결하세요.".into())
            }
            Err(_) => {
                self.close(id).await?;
                Err("SFTP 폴더 응답 시간이 초과되어 연결을 닫았습니다.".into())
            }
        }
    }

    pub async fn close(&self, id: &str) -> Result<()> {
        let session = self
            .sessions
            .lock()
            .map_err(|_| "SFTP 연결 목록을 열 수 없습니다.")?
            .remove(id);
        if let Some(session) = session {
            session.cancel_transfer_on_close();
            let _ = session.files.close_session();
            if session.owns_transport {
                session.ssh.close().await;
            }
        }
        Ok(())
    }
}

pub(crate) struct PreparedSftp {
    files: RawSftpSession,
    version: Version,
}

pub(crate) async fn prepare_session(
    route: &SshRoute,
) -> std::result::Result<PreparedSftp, SftpOpenError> {
    let deadline = Instant::now() + START_TIMEOUT;
    let mut channel = timeout_at(deadline, route.connection.channel_open_session())
        .await
        .map_err(|_| SftpOpenError::from("SFTP용 SSH 채널을 여는 중 응답 시간이 초과되었습니다.").at(StartupIssue::ChannelTimeout))?
        .map_err(|error| match error {
            russh::Error::ChannelOpenFailure(_) => SftpOpenError::rejected(
                "서버가 SFTP용 SSH 채널을 거부했습니다. 서버의 동시 세션 제한을 확인하세요.",
            ),
            _ => SftpOpenError::from("SFTP용 SSH 채널을 열 수 없습니다."),
        }.at(StartupIssue::Channel))?;
    let started = timeout_at(deadline, async {
        channel.request_subsystem(true, "sftp").await
            .map_err(|_| "서버에 SFTP를 요청할 수 없습니다.")?;
        loop {
            match channel.wait().await {
                Some(ChannelMsg::Success) => return Ok(()),
                // The SSH window and stderr are independent of the SFTP protocol stream.
                Some(ChannelMsg::WindowAdjusted { .. } | ChannelMsg::ExtendedData { .. }) => continue,
                Some(ChannelMsg::Failure) => return Err(SftpOpenError::rejected("서버가 SFTP 서브시스템 요청을 거부했습니다.")),
                _ => return Err(SftpOpenError::rejected("SFTP 서브시스템을 시작하기 전에 SSH 채널이 닫혔거나 예상하지 못한 응답을 받았습니다.")),
            }
        }
    }).await.map_or_else(
        |_| Err(SftpOpenError::from("서버의 SFTP 서브시스템 승인 응답 시간이 초과되었습니다.").at(StartupIssue::SubsystemTimeout)),
        |result| result.map_err(|error| error.at(StartupIssue::Subsystem)),
    );
    if let Err(error) = started {
        let _ = timeout(Duration::from_secs(1), channel.close()).await;
        return Err(error);
    }
    let files = RawSftpSession::new(channel.into_stream());
    let version = timeout_at(deadline, transfer::request(files.init())).await
        .map_err(|_| SftpOpenError::from("SFTP 프로토콜 시작 응답 시간이 초과되었습니다.").at(StartupIssue::ProtocolTimeout))?
        .map_err(|error| {
            let timed_out = matches!(error, SftpError::Timeout);
            let message = format!("SFTP 서브시스템은 승인되었지만 프로토콜을 시작하지 못했습니다. {}", file_error(error));
            if timed_out { SftpOpenError::from(message).at(StartupIssue::ProtocolTimeout) }
            else { SftpOpenError::rejected(message).at(StartupIssue::Protocol) }
        })?;
    if version.version != 3 {
        return Err(SftpOpenError::from(format!("서버가 SFTP 버전 {}을 반환했습니다. StackPort는 SFTP 버전 3을 지원합니다.", version.version))
            .at(StartupIssue::Version));
    }
    Ok(PreparedSftp { files, version })
}

type InitialDirectory = std::result::Result<BrowseDirectory, SftpOpenError>;

pub(crate) async fn test_start_directory(prepared: &PreparedSftp) -> std::result::Result<(), SftpOpenError> {
    initial_directory(&prepared.files).await?.map(|_| ())
}

// Both tests and live sessions retain the request that failed. A rejected
// home directory may still leave a usable file channel for another path.
async fn initial_directory(files: &RawSftpSession) -> std::result::Result<InitialDirectory, SftpOpenError> {
    match timeout(BROWSE_TIMEOUT, read_start_directory(files)).await {
        Ok(Ok(directory)) => Ok(Ok(directory)),
        Ok(Err(error)) => {
            let recoverable = error.can_browse_another_path();
            let request = match &error {
                DirectoryError::InvalidCanonicalPath => DirectoryRequest::Resolve,
                DirectoryError::Request(request, _) => *request,
            };
            let mut failure = SftpOpenError::from(error.describe(true)).at(StartupIssue::Directory(request));
            if recoverable { return Ok(Err(failure)); }
            failure.message = format!("SFTP 시작 폴더를 열 수 없습니다. {}", failure.message);
            Err(failure)
        }
        Err(_) => Err(SftpOpenError::from("SFTP 시작 폴더 응답 시간이 초과되었습니다.").at(StartupIssue::DirectoryTimeout)),
    }
}

async fn start_session(
    profile: Option<SshProfile>,
    ssh: Arc<SshRoute>,
    owns_transport: bool,
    permit: OwnedSemaphorePermit,
    prepared: Option<PreparedSftp>,
) -> std::result::Result<(FilesSession, InitialDirectory), SftpOpenError> {
    let PreparedSftp { files, version } = match prepared {
        Some(prepared) => prepared,
        None => prepare_session(&ssh).await?,
    };
    let initial = initial_directory(&files).await?;
    Ok((
        FilesSession {
            profile,
            ssh,
            owns_transport,
            files,
            operation: AsyncMutex::new(()),
            pending_delete: Mutex::new(None),
            pending_overwrite: Mutex::new(None),
            pending_sync_delete: Mutex::new(None),
            active_sync: Mutex::new(None),
            pending_edit: Mutex::new(None),
            pending_archive: Mutex::new(None),
            transfers: Mutex::new(transfer::TransferState::default()),
            fsync_supported: version.extensions.get("fsync@openssh.com").is_some_and(|value| value == "1"),
            posix_rename_supported: version.extensions.get(russh_sftp::extensions::POSIX_RENAME).is_some_and(|value| value == "1"),
            lsetstat_supported: version.extensions.get(permissions::LSETSTAT).is_some_and(|value| value == "1"),
            _permit: permit,
        },
        initial,
    ))
}

#[derive(Clone, Copy, Debug)]
enum DirectoryRequest {
    Resolve,
    Open,
    Read,
    Close,
}

impl DirectoryRequest {
    fn label(self, initial: bool) -> &'static str {
        match (self, initial) {
            (Self::Resolve, true) => "시작 폴더 경로 확인 (REALPATH)",
            (Self::Open, true) => "시작 폴더 열기 (OPENDIR)",
            (Self::Read, true) => "시작 폴더 목록 읽기 (READDIR)",
            (Self::Close, true) => "시작 폴더 닫기 (CLOSE)",
            (Self::Resolve, false) => "경로 확인 (REALPATH)",
            (Self::Open, false) => "폴더 열기 (OPENDIR)",
            (Self::Read, false) => "목록 읽기 (READDIR)",
            (Self::Close, false) => "폴더 닫기 (CLOSE)",
        }
    }
}

enum DirectoryError {
    InvalidCanonicalPath,
    Request(DirectoryRequest, SftpError),
}

impl DirectoryError {
    fn describe(self, initial: bool) -> String {
        let (request, reason) = match self {
            Self::InvalidCanonicalPath => (DirectoryRequest::Resolve, "서버가 올바른 원격 경로를 반환하지 않았습니다.".into()),
            Self::Request(request, error) => (request, file_error(error)),
        };
        format!("{} 실패. {reason}", request.label(initial))
    }

    fn retry_empty_home(&self) -> bool {
        matches!(self, Self::Request(DirectoryRequest::Resolve, SftpError::Status(status)) if matches!(
            status.status_code, StatusCode::NoSuchFile | StatusCode::Failure | StatusCode::OpUnsupported
        ))
    }

    fn can_browse_another_path(&self) -> bool {
        match self {
            Self::InvalidCanonicalPath => true,
            Self::Request(_, SftpError::Status(status)) => matches!(
                status.status_code,
                StatusCode::NoSuchFile | StatusCode::PermissionDenied | StatusCode::Failure | StatusCode::OpUnsupported
            ),
            Self::Request(_, _) => false,
        }
    }
}

impl From<DirectoryError> for String {
    fn from(error: DirectoryError) -> Self {
        error.describe(false)
    }
}

async fn canonical_remote_path(files: &RawSftpSession, requested: SftpString) -> std::result::Result<SftpString, DirectoryError> {
    let mut canonical = transfer::request(files.realpath(requested))
        .await
        .map_err(|error| DirectoryError::Request(DirectoryRequest::Resolve, error))?
        .files;
    if canonical.len() != 1 {
        return Err(DirectoryError::InvalidCanonicalPath);
    }
    let path = canonical.remove(0).filename;
    if path.is_empty() || path.len() > MAX_REMOTE_PATH || path.contains(&0) {
        return Err(DirectoryError::InvalidCanonicalPath);
    }
    Ok(path)
}

enum DirectoryLookup {
    Navigate,
    Branch,
}

async fn read_directory(
    files: &RawSftpSession,
    requested: SftpString,
    lookup: DirectoryLookup,
) -> Result<BrowseDirectory> {
    let path = match lookup {
        DirectoryLookup::Navigate => canonical_remote_path(files, requested).await?,
        DirectoryLookup::Branch => {
            // A cached tree node may have been replaced by a link since it was listed.
            mutation::ensure_current_directory(files, &requested).await?;
            requested
        }
    };
    read_resolved_directory(files, path, MAX_ITEMS)
        .await
        .map_err(String::from)
}

async fn read_start_directory(files: &RawSftpSession) -> std::result::Result<BrowseDirectory, DirectoryError> {
    // Some servers only resolve the login directory for an empty REALPATH.
    // Keep this out of explicit navigation and write-time path verification.
    let path = match canonical_remote_path(files, SftpString::from(".")).await {
        Err(first) if first.retry_empty_home() => {
            match canonical_remote_path(files, SftpString::from("")).await {
                Err(second) if second.retry_empty_home() => return Err(first),
                result => result?,
            }
        }
        result => result?,
    };
    read_resolved_directory(files, path, MAX_ITEMS).await
}

async fn read_resolved_directory(
    files: &RawSftpSession,
    path: SftpString,
    limit: usize,
) -> std::result::Result<BrowseDirectory, DirectoryError> {
    let handle = files.opendir(path.clone()).await
        .map_err(|error| DirectoryError::Request(DirectoryRequest::Open, error))?
        .handle;
    let result = async {
        let mut entries = Vec::new();
        loop {
            let next = match files.readdir(handle.clone()).await {
                Ok(next) if !next.files.is_empty() => next.files,
                Ok(_) => return Ok((entries, false)),
                Err(SftpError::Status(status)) if status.status_code == StatusCode::Eof => {
                    return Ok((entries, false))
                }
                Err(error) => return Err(error),
            };
            for entry in next {
                let name = entry.filename.as_bytes();
                if name.is_empty()
                    || matches!(name, b"." | b"..")
                    || name.contains(&b'/')
                    || name.contains(&0)
                {
                    continue;
                }
                if entries.len() == limit {
                    return Ok((entries, true));
                }
                let location = path.join(name);
                entries.push(remote_entry(
                    &entry.filename,
                    entry.attrs,
                    (location.len() <= MAX_REMOTE_PATH).then(|| token(location.as_bytes())),
                ));
            }
        }
    }
    .await;
    let closed = files.close(handle).await;
    let (mut entries, truncated) = result.map_err(|error| DirectoryError::Request(DirectoryRequest::Read, error))?;
    closed.map_err(|error| DirectoryError::Request(DirectoryRequest::Close, error))?;
    sort_entries(&mut entries);
    let parent = parent_remote(path.as_bytes()).map(token);
    Ok(BrowseDirectory {
        path: path.to_string_lossy().into(),
        location: token(path.as_bytes()),
        parent,
        entries,
        truncated,
    })
}

fn parent_remote(path: &[u8]) -> Option<&[u8]> {
    let normalized = path.strip_suffix(b"/").unwrap_or(path);
    if normalized.is_empty()
        || (normalized.len() == 3 && normalized[0] == b'/' && normalized[2] == b':')
    {
        return None;
    }
    let last = normalized.iter().rposition(|&byte| byte == b'/')?;
    Some(
        &normalized[..if last == 0
            || (last == 2 && normalized[1] == b':')
            || (last == 3 && normalized[0] == b'/' && normalized[2] == b':')
        {
            last + 1
        } else {
            last
        }],
    )
}

fn token(path: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(path)
}

fn remote_entry(name: &SftpString, attrs: FileAttributes, location: Option<String>) -> BrowseEntry {
    let kind = if attrs.is_dir() {
        "directory"
    } else if attrs.is_symlink() {
        "symlink"
    } else if attrs.is_regular() {
        "file"
    } else {
        "other"
    };
    BrowseEntry {
        name: name.to_string_lossy().into(),
        name_is_lossy: std::str::from_utf8(name.as_bytes()).is_err(),
        kind,
        // Some READDIR replies omit the type bits but include access permissions.
        // Distinguish those entries from known special files before masking mode.
        type_unknown: attrs.permissions.unwrap_or_default() & 0o170000 == 0,
        location,
        size: attrs.size.map(|size| size.to_string()),
        modified: attrs.mtime.map(u64::from),
        mode: attrs.permissions.map(|bits| bits & 0o7777),
        uid: attrs.uid,
        gid: attrs.gid,
        hidden: name.starts_with(b"."),
    }
}

fn file_error(error: SftpError) -> String {
    let message = match error {
        SftpError::Timeout => "SFTP 서버 응답 시간이 초과되었습니다.",
        SftpError::Status(status) => match status.status_code {
            StatusCode::NoSuchFile => "원격 경로가 없거나 이미 이동되었습니다.",
            StatusCode::PermissionDenied => "서버가 이 원격 경로에 대한 접근을 거부했습니다.",
            StatusCode::OpUnsupported => "서버가 이 SFTP 요청을 지원하지 않습니다.",
            _ => "서버가 SFTP 요청을 완료하지 못했습니다.",
        },
        _ => "SFTP 서버 연결 또는 응답을 확인할 수 없습니다.",
    };
    message.into()
}

pub fn list_local_directory(value: &str) -> Result<BrowseDirectory> {
    let path = Path::new(value);
    if !path.is_absolute() {
        return Err("로컬 폴더의 절대 경로를 입력하세요.".into());
    }
    let path = path
        .canonicalize()
        .map_err(|_| "로컬 폴더에 접근할 수 없습니다.")?;
    read_local_directory(&path, MAX_ITEMS)
}

#[derive(Serialize)]
pub struct DroppedLocalFiles {
    files: Vec<DroppedLocalFile>,
    ignored: usize,
}

#[derive(Serialize)]
struct DroppedLocalFile {
    name: String,
    location: String,
}

pub fn inspect_dropped_local_files(paths: Vec<String>) -> Result<DroppedLocalFiles> {
    if paths.len() > MAX_ITEMS {
        return Err(format!("한 번에 로컬 항목을 최대 {MAX_ITEMS}개까지 놓을 수 있습니다."));
    }
    let mut seen = std::collections::HashSet::new();
    let mut files = Vec::new();
    let mut ignored = 0;
    for location in paths {
        if !seen.insert(location.clone()) {
            continue;
        }
        let path = Path::new(&location);
        let name = path.file_name().and_then(|name| name.to_str());
        if let Some(name) = name.filter(|_| {
            path.is_absolute()
                && !(cfg!(windows) && location.starts_with("\\\\.\\"))
                && fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file() && !local_link(&meta))
        }) {
            files.push(DroppedLocalFile { name: name.to_owned(), location });
        } else {
            ignored += 1;
        }
    }
    if files.is_empty() {
        return Err("끌어 놓은 항목에 전송할 수 있는 일반 파일이 없습니다.".into());
    }
    Ok(DroppedLocalFiles { files, ignored })
}

fn read_local_directory(path: &Path, limit: usize) -> Result<BrowseDirectory> {
    let mut entries = Vec::new();
    let mut directory = fs::read_dir(path).map_err(|_| "로컬 폴더를 열 수 없습니다.")?;
    for entry in directory.by_ref().take(limit) {
        let entry = entry.map_err(|_| "로컬 폴더 항목을 읽을 수 없습니다.")?;
        let metadata = fs::symlink_metadata(entry.path()).ok();
        let kind = metadata
            .as_ref()
            .map(|data| {
                if data.file_type().is_symlink() || (data.is_dir() && local_link(data)) {
                    "symlink"
                } else if data.is_dir() {
                    "directory"
                } else if data.is_file() {
                    "file"
                } else {
                    "other"
                }
            })
            .unwrap_or("other");
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy().into_owned();
        let name_is_lossy = file_name.to_str().is_none();
        let hidden = name.starts_with('.') || metadata.as_ref().is_some_and(local_hidden);
        entries.push(BrowseEntry {
            kind,
            type_unknown: false,
            location: entry.path().to_str().map(str::to_owned),
            name,
            name_is_lossy,
            hidden,
            size: metadata
                .as_ref()
                .filter(|_| kind == "file")
                .map(|data| data.len().to_string()),
            modified: metadata
                .as_ref()
                .and_then(|data| data.modified().ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_secs()),
            mode: None,
            uid: None,
            gid: None,
        });
    }
    let truncated = directory.next().is_some();
    sort_entries(&mut entries);
    let location = path
        .to_str()
        .ok_or("로컬 경로의 문자를 읽을 수 없습니다.")?
        .to_owned();
    let parent = path.parent().and_then(Path::to_str).map(str::to_owned);
    Ok(BrowseDirectory {
        path: location.clone(),
        location,
        parent,
        entries,
        truncated,
    })
}

fn local_link(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    metadata.file_type().is_symlink()
}

pub(crate) fn open_local_file(value: &str) -> Result<fs::File> {
    let path = Path::new(value);
    if !path.is_absolute() || (cfg!(windows) && value.starts_with("\\\\.\\")) {
        return Err("로컬 파일의 절대 경로를 확인하세요.".into());
    }
    let metadata = fs::symlink_metadata(path).map_err(|_| "로컬 파일을 찾을 수 없습니다.")?;
    if !metadata.is_file() {
        return Err("로컬 경로가 일반 파일인지 확인하세요.".into());
    }
    let mut open = fs::OpenOptions::new();
    open.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        open.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = open.open(path).map_err(|_| "로컬 파일을 열 수 없습니다.")?;
    if !file
        .metadata()
        .map_err(|_| "로컬 파일의 속성을 읽을 수 없습니다.")?
        .is_file()
    {
        return Err("로컬 경로가 일반 파일인지 확인하세요.".into());
    }
    Ok(file)
}

#[cfg(windows)]
fn local_hidden(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes() & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_HIDDEN != 0
}

#[cfg(not(windows))]
fn local_hidden(_metadata: &fs::Metadata) -> bool {
    false
}

fn sort_entries(entries: &mut [BrowseEntry]) {
    entries.sort_by(|a, b| {
        (a.kind != "directory")
            .cmp(&(b.kind != "directory"))
            .then(a.name.cmp(&b.name))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rejected(request: DirectoryRequest, status_code: StatusCode) -> DirectoryError {
        DirectoryError::Request(request, SftpError::Status(russh_sftp::protocol::Status {
            id: 0,
            status_code,
            error_message: "/private/server/path".into(),
            language_tag: String::new(),
        }))
    }

    #[test]
    fn only_selected_home_resolution_errors_allow_an_empty_path_retry() {
        use DirectoryRequest::*;
        for code in [StatusCode::NoSuchFile, StatusCode::Failure, StatusCode::OpUnsupported] {
            assert!(rejected(Resolve, code).retry_empty_home());
        }
        let denied = rejected(Resolve, StatusCode::PermissionDenied);
        assert!(!denied.retry_empty_home());
        assert!(denied.can_browse_another_path());
        assert!(!DirectoryError::InvalidCanonicalPath.retry_empty_home());
        let timeout = DirectoryError::Request(Resolve, SftpError::Timeout);
        assert!(!timeout.retry_empty_home());
        assert!(!timeout.can_browse_another_path());
        for request in [Open, Read, Close] {
            assert!(!rejected(request, StatusCode::Failure).retry_empty_home());
        }
    }

    #[test]
    fn directory_errors_identify_the_request_without_server_details() {
        use DirectoryRequest::*;
        for (request, operation) in [(Resolve, "REALPATH"), (Open, "OPENDIR"), (Read, "READDIR"), (Close, "CLOSE")] {
            let message = String::from(rejected(request, StatusCode::PermissionDenied));
            assert!(message.contains(operation));
            assert!(message.contains("접근을 거부"));
            assert!(!message.contains("/private/"));
        }
    }

    #[test]
    fn missing_type_bits_never_grant_file_or_directory_actions() {
        let name = SftpString::from("item");
        for permissions in [None, Some(0), Some(0o750), Some(0o4755)] {
            let entry = remote_entry(&name, FileAttributes { permissions, ..FileAttributes::empty() }, None);
            assert_eq!(entry.kind, "other");
            assert!(entry.type_unknown);
            assert_eq!(entry.mode, permissions);
        }
        for mode in [0o040750, 0o100600, 0o120777, 0o010644, 0o140600, 0o020000] {
            let entry = remote_entry(&name, FileAttributes { permissions: Some(mode), ..FileAttributes::empty() }, None);
            assert!(!entry.type_unknown);
            assert!(serde_json::to_value(entry).unwrap().get("type_unknown").is_none());
        }
    }

    #[test]
    fn remote_paths_round_trip_raw_filenames_and_drive_roots() {
        let path = b"/home/\xff";
        assert_eq!(
            RemotePath::Token(token(path))
                .into_path()
                .unwrap()
                .as_bytes(),
            path
        );
        assert!(RemotePath::Token(token(b"/home/\0x")).into_path().is_err());
        assert!(RemotePath::Text("x".repeat(MAX_REMOTE_PATH + 1))
            .into_path()
            .is_err());
        assert_eq!(parent_remote(b"/home"), Some(b"/".as_slice()));
        assert_eq!(parent_remote(b"/C:/Users"), Some(b"/C:/".as_slice()));
        assert_eq!(parent_remote(b"C:/Users"), Some(b"C:/".as_slice()));
        assert_eq!(parent_remote(b"/C:/"), None);
        assert_eq!(parent_remote(b"/"), None);
    }

    #[test]
    fn remote_listing_distinguishes_lossy_names_from_literal_replacement_characters() {
        let raw = SftpString::from(b"file-\xff".to_vec());
        let valid = SftpString::from("file-�".as_bytes().to_vec());
        let lossy = remote_entry(&raw, FileAttributes::empty(), None);
        let exact = remote_entry(&valid, FileAttributes::empty(), None);
        assert_eq!(lossy.name, exact.name);
        assert!(lossy.name_is_lossy);
        assert!(!exact.name_is_lossy);
    }

    #[test]
    fn local_browser_reports_directories_sizes_and_hidden_files() {
        let local = tempfile::tempdir().unwrap();
        fs::create_dir(local.path().join("문서")).unwrap();
        fs::write(local.path().join(".숨김"), b"fixture").unwrap();
        let listing = list_local_directory(local.path().to_str().unwrap()).unwrap();
        assert_eq!(listing.entries[0].kind, "directory");
        assert_eq!(listing.entries[0].name, "문서");
        assert_eq!(listing.entries[1].size.as_deref(), Some("7"));
        assert!(listing.entries[1].hidden);
        assert!(list_local_directory("relative").is_err());
    }
}

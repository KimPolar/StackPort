//! FTP and FTPS connections for the file browser.

mod download;
mod mutation;
mod proxy;
mod transfer;

pub use download::FtpDownload;
use crate::download_queue::DownloadQueues;
use download::{Checkpoint, DownloadOrigin};
pub use mutation::FtpMutation;
use proxy::{FtpProxyInput, Proxy};
pub use transfer::{FtpTransferReport, FtpUpload};

use crate::{
    sftp::{BrowseEntry, Transfer},
    BrowseDirectory, Result,
};
use rustls::{
    pki_types::{pem::PemObject, CertificateDer},
    ClientConfig, RootCertStore,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    io,
    net::{IpAddr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, UNIX_EPOCH},
};
use suppaftp::{
    list::{File, ListParser},
    tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream},
    types::FileType,
    Encoding, FtpError, FtpResult, Mode, Status,
};
use tokio::{
    io::AsyncReadExt,
    net::TcpStream,
    sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
use uuid::Uuid;
use zeroize::Zeroizing;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const DATA_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_PATH: usize = 4096;
const MAX_ENTRIES: usize = 2000;
const MAX_LIST_BYTES: u64 = 4 * 1024 * 1024;
type Stream = AsyncRustlsFtpStream;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FtpSecurity {
    Ftp,
    ExplicitTls,
    ImplicitTls,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum FtpEncoding {
    Utf8,
    Korean,
    Windows1252,
}

impl FtpEncoding {
    fn codec(self) -> &'static encoding_rs::Encoding {
        match self {
            Self::Utf8 => encoding_rs::UTF_8,
            Self::Korean => encoding_rs::EUC_KR,
            Self::Windows1252 => encoding_rs::WINDOWS_1252,
        }
    }
}

impl Encoding for FtpEncoding {
    fn decode(&self, bytes: &[u8]) -> String {
        self.codec()
            .decode_without_bom_handling(bytes)
            .0
            .into_owned()
    }

    fn encode(&self, text: &str) -> io::Result<Vec<u8>> {
        let (bytes, _, replaced) = self.codec().encode(text);
        if replaced || self.decode(&bytes) != text {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "FTP encoding"));
        }
        Ok(bytes.into_owned())
    }
}

#[derive(Deserialize)]
pub struct FtpConnectInput {
    host: String,
    port: u16,
    username: String,
    #[serde(deserialize_with = "deserialize_password")]
    password: Zeroizing<String>,
    security: FtpSecurity,
    allow_plaintext: bool,
    active: bool,
    ascii: bool,
    encoding: FtpEncoding,
    ca_file: Option<String>,
    proxy: Option<FtpProxyInput>,
    start_folder: Option<String>,
}

fn deserialize_password<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(input).map(Zeroizing::new)
}

#[derive(Serialize)]
pub struct FtpOpened {
    id: String,
    endpoint: String,
    directory: BrowseDirectory,
    proxied: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_directory_error: Option<String>,
}

pub struct FtpManager {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    permits: Arc<Semaphore>,
    downloads: DownloadQueues<Checkpoint>,
}

struct Session {
    client: AsyncMutex<Option<Client>>,
    state: Mutex<SessionState>,
    _permit: OwnedSemaphorePermit,
}

#[derive(Default)]
struct SessionState {
    closed: bool,
    active: Option<Arc<Transfer>>,
}

struct Client {
    stream: Stream,
    folder: String,
    encoding: FtpEncoding,
    ascii: bool,
    use_mlsd: bool,
    download_origin: DownloadOrigin,
}

impl Default for FtpManager {
    fn default() -> Self {
        Self {
            sessions: Mutex::default(),
            permits: Arc::new(Semaphore::new(8)),
            downloads: DownloadQueues::default(),
        }
    }
}

impl FtpManager {
    pub async fn open(&self, mut input: FtpConnectInput) -> Result<FtpOpened> {
        let host = validate_connection(&input)?;
        if let Some(path) = &input.start_folder {
            validate_path(path)?;
            if !path.starts_with('/') {
                return Err("FTP 시작 폴더의 절대 경로를 입력하세요.".into());
            }
        }
        let proxy = input
            .proxy
            .take()
            .map(Proxy::new)
            .transpose()?
            .map(Arc::new);
        let proxied = proxy.is_some();
        let permit = Arc::clone(&self.permits)
            .try_acquire_owned()
            .map_err(|_| "FTP 연결은 한 번에 최대 8개까지 열 수 있습니다.")?;
        let mut client = timeout(REQUEST_TIMEOUT, connect(&input, &host, proxy))
            .await
            .map_err(|_| "FTP 연결 시간이 초과되었습니다.")??;
        let (directory, initial_directory_error) = timeout(
            REQUEST_TIMEOUT,
            client.start_folder(input.start_folder.as_deref()),
        )
        .await
        .map_err(|_| "FTP 시작 폴더를 읽는 시간이 초과되었습니다.")??;
        let id = Uuid::new_v4().to_string();
        let endpoint = if host.contains(':') {
            format!("[{host}]:{}", input.port)
        } else {
            format!("{host}:{}", input.port)
        };
        let session = Session {
            client: AsyncMutex::new(Some(client)),
            state: Mutex::default(),
            _permit: permit,
        };
        self.sessions
            .lock()
            .map_err(|_| "FTP 연결 상태를 열 수 없습니다.")?
            .insert(id.clone(), Arc::new(session));
        Ok(FtpOpened {
            id,
            endpoint,
            directory,
            proxied,
            initial_directory_error,
        })
    }

    pub async fn list(&self, id: &str, path: &str) -> Result<BrowseDirectory> {
        validate_path(path)?;
        let session = self.session(id)?;
        let mut slot = session
            .client
            .try_lock()
            .map_err(|_| "같은 FTP 연결에서 파일 작업이 진행 중입니다.")?;
        let client = slot
            .as_mut()
            .ok_or("FTP 연결이 닫혔습니다. 다시 연결하세요.")?;
        match timeout(REQUEST_TIMEOUT, client.list(Some(path))).await {
            Ok(result) => result,
            Err(_) => {
                slot.take();
                Err("FTP 폴더를 읽는 시간이 초과되어 연결을 닫았습니다. 다시 연결하세요.".into())
            }
        }
    }

    pub fn close(&self, id: &str) {
        if let Ok(mut sessions) = self.sessions.lock() {
            if let Some(session) = sessions.remove(id) {
                let mut state = session
                    .state
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                state.closed = true;
                if let Some(transfer) = &state.active {
                    transfer.cancel();
                }
            }
        }
    }

    fn session(&self, id: &str) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .map_err(|_| "FTP 연결 상태를 열 수 없습니다.")?
            .get(id)
            .cloned()
            .ok_or_else(|| "FTP 연결이 닫혔습니다. 다시 연결하세요.".into())
    }
}

fn validate_connection(input: &FtpConnectInput) -> Result<String> {
    if input.security == FtpSecurity::Ftp && !input.allow_plaintext {
        return Err("FTP의 암호와 파일은 암호화되지 않습니다. 평문 연결을 확인하세요.".into());
    }
    if input.active && input.proxy.is_some() {
        return Err("SOCKS5 프록시에서는 수동(Passive) 데이터 연결을 선택하세요.".into());
    }
    if input.port == 0 {
        return Err("FTP 호스트와 포트를 확인하세요.".into());
    }
    let host =
        normalized_host(&input.host).ok_or("FTP 서버의 호스트 이름 또는 IP 주소를 입력하세요.")?;
    if input.username.trim().is_empty()
        || input.username.len() > 1024
        || input.password.len() > MAX_PATH
        || input.username.chars().any(char::is_control)
        || input.password.chars().any(char::is_control)
    {
        return Err("FTP 사용자 이름과 암호를 확인하세요.".into());
    }
    input
        .encoding
        .encode(&input.username)
        .and_then(|_| input.encoding.encode(&input.password))
        .map_err(|_| "사용자 이름이나 암호를 선택한 문자 인코딩으로 보낼 수 없습니다.")?;
    Ok(host)
}

fn normalized_host(host: &str) -> Option<String> {
    let host = host.trim();
    if host.is_empty() || host.len() > 253 || host.chars().any(char::is_control) {
        return None;
    }
    if let Ok(address) = host.parse::<IpAddr>() {
        return Some(address.to_string());
    }
    match url::Host::parse(host).ok()? {
        url::Host::Ipv4(address) => Some(address.to_string()),
        url::Host::Ipv6(address) => Some(address.to_string()),
        url::Host::Domain(name) if !name.chars().any(char::is_whitespace) => Some(name),
        _ => None,
    }
}

async fn connect(input: &FtpConnectInput, host: &str, proxy: Option<Arc<Proxy>>) -> Result<Client> {
    let (socket, peer) = if let Some(proxy) = &proxy {
        proxy.connect_control(host, input.port).await?
    } else {
        let socket = TcpStream::connect((host, input.port))
            .await
            .map_err(|_| "FTP 서버에 TCP 연결을 열 수 없습니다.")?;
        let peer = socket
            .peer_addr()
            .map_err(|_| "FTP 서버의 연결 주소를 확인할 수 없습니다.")?;
        (socket, peer)
    };
    let download_origin = DownloadOrigin::new(input, host, peer, proxy.as_deref());
    let mut stream = match input.security {
        FtpSecurity::ImplicitTls => {
            let tls = tls_connector(input.ca_file.as_deref()).await?;
            Stream::connect_secure_implicit_with_stream(socket, tls, host).await
        }
        FtpSecurity::ExplicitTls => {
            let tls = tls_connector(input.ca_file.as_deref()).await?;
            let plain = Stream::connect_with_stream(socket)
                .await
                .map_err(|error| ftp_error("FTP 서버 인사", error))?;
            plain.into_secure(tls, host).await
        }
        FtpSecurity::Ftp => Stream::connect_with_stream(socket).await,
    }
    .map_err(|error| ftp_error("FTP 연결", error))?;

    stream.set_encoding(input.encoding).await;
    stream
        .login(input.username.as_str(), input.password.as_str())
        .await
        .map_err(|error| ftp_error("FTP 로그인", error))?;
    if input.security == FtpSecurity::ImplicitTls {
        stream
            .custom_command("PBSZ 0", &[Status::CommandOk])
            .await
            .map_err(|error| ftp_error("FTPS 데이터 보호", error))?;
        stream
            .custom_command("PROT P", &[Status::CommandOk])
            .await
            .map_err(|error| ftp_error("FTPS 데이터 보호", error))?;
    }
    if matches!(input.encoding, FtpEncoding::Utf8) {
        match stream.opts("UTF8", Some("ON")).await {
            Ok(()) | Err(FtpError::UnexpectedResponse(_)) => {}
            Err(error) => return Err(ftp_error("FTP UTF-8 설정", error)),
        }
    }
    stream = if input.active {
        stream.active_mode(REQUEST_TIMEOUT)
    } else {
        if peer.is_ipv6() {
            stream.set_mode(Mode::ExtendedPassive);
        }
        // Use the control destination, including when the socket's peer is a proxy.
        stream.passive_stream_builder(move |address| {
            let proxy = proxy.clone();
            Box::pin(async move {
                let target = SocketAddr::new(peer.ip(), address.port());
                match proxy {
                    Some(proxy) => proxy.connect(target).await,
                    None => TcpStream::connect(target).await,
                }
                .map_err(FtpError::ConnectionError)
            })
        })
    };
    let transfer_type = if input.ascii {
        // Servers can reject the optional format argument ("TYPE A N"). We handle
        // line endings in our streaming upload and only need the default ASCII type.
        stream
            .custom_command("TYPE A", &[Status::CommandOk])
            .await
            .map(|_| ())
    } else {
        stream.transfer_type(FileType::Binary).await
    };
    transfer_type.map_err(|error| ftp_error("FTP 전송 형식", error))?;
    Ok(Client {
        stream,
        folder: "/".into(),
        encoding: input.encoding,
        ascii: input.ascii,
        use_mlsd: true,
        download_origin,
    })
}

async fn tls_connector(ca_file: Option<&str>) -> Result<AsyncRustlsConnector> {
    let platform = tokio::task::spawn_blocking(rustls_native_certs::load_native_certs)
        .await
        .map_err(|_| "시스템 신뢰 인증서를 읽지 못했습니다.")?;
    let mut roots = RootCertStore::empty();
    roots.add_parsable_certificates(platform.certs);
    if let Some(path) = ca_file {
        let mut bytes = Vec::new();
        tokio::fs::File::open(path)
            .await
            .map_err(|_| "FTPS 인증서 파일을 열 수 없습니다.")?
            .take(256 * 1024 + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(|_| "FTPS 인증서 파일을 읽을 수 없습니다.")?;
        if bytes.len() > 256 * 1024 {
            return Err("FTPS 인증서는 256 KiB 이하의 PEM 또는 DER 파일이어야 합니다.".into());
        }
        let ca =
            CertificateDer::from_pem_slice(&bytes).unwrap_or_else(|_| CertificateDer::from(bytes));
        roots
            .add(ca)
            .map_err(|_| "FTPS 인증서를 PEM 또는 DER 형식으로 읽을 수 없습니다.")?;
    }
    if roots.is_empty() {
        return Err("시스템 신뢰 인증서를 읽지 못했습니다. FTPS CA 인증서를 지정하세요.".into());
    }
    let config =
        ClientConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
            .with_safe_default_protocol_versions()
            .map_err(|_| "FTPS TLS 설정을 초기화할 수 없습니다.")?
            .with_root_certificates(roots)
            .with_no_client_auth();
    Ok(suppaftp::tokio_rustls::TlsConnector::from(Arc::new(config)).into())
}

impl Client {
    async fn start_folder(
        &mut self,
        requested: Option<&str>,
    ) -> Result<(BrowseDirectory, Option<String>)> {
        let Some(requested) = requested else {
            return self.list(None).await.map(|directory| (directory, None));
        };
        let home = self.current_folder().await;
        match self.list(Some(requested)).await {
            Ok(directory) => Ok((directory, None)),
            Err(error) => {
                let home = home.map_err(|_| error.clone())?;
                let fallback = self.list(Some(&home)).await.map_err(|cause| {
                    format!("{error} 기본 폴더를 여는 데도 실패했습니다. {cause}")
                })?;
                Ok((
                    fallback,
                    Some(format!(
                        "요청한 원격 폴더를 열 수 없어 기본 폴더를 표시합니다. {error}"
                    )),
                ))
            }
        }
    }

    async fn current_folder(&mut self) -> Result<String> {
        let path = self
            .stream
            .pwd()
            .await
            .map_err(|error| ftp_error("FTP 현재 폴더", error))?
            .replace("\"\"", "\"");
        if !path.starts_with('/') || path.contains('\u{fffd}') {
            return Err(
                "FTP 서버의 현재 폴더 경로를 해석할 수 없습니다. 문자 인코딩을 확인하세요.".into(),
            );
        }
        validate_path(&path)?;
        Ok(path)
    }

    async fn list(&mut self, path: Option<&str>) -> Result<BrowseDirectory> {
        if let Some(path) = path {
            let absolute = resolve_path(&self.folder, path)?;
            self.stream
                .cwd(absolute)
                .await
                .map_err(|error| ftp_error("FTP 폴더 이동", error))?;
        }
        let path = self.current_folder().await?;

        let response = if self.use_mlsd {
            match self.list_bytes("MLSD").await {
                Err(ListError::Protocol(error)) if unsupported(&error) => {
                    self.use_mlsd = false;
                    self.list_bytes("LIST").await
                }
                result => result,
            }
        } else {
            self.list_bytes("LIST").await
        };
        let bytes = response.map_err(|error| match error {
            ListError::Protocol(error) => ftp_error("FTP 폴더 목록", error),
            ListError::TooLarge => {
                "FTP 폴더 목록이 4 MiB를 넘습니다. 하위 폴더의 경로를 직접 입력하세요.".into()
            }
        })?;
        let (entries, truncated) = parse_listing(&bytes, &path, self.encoding, self.use_mlsd)?;
        let parent = path
            .trim_end_matches('/')
            .rsplit_once('/')
            .map(|(folder, _)| {
                if folder.is_empty() {
                    "/".into()
                } else {
                    folder.into()
                }
            });
        self.folder.clone_from(&path);
        Ok(BrowseDirectory {
            location: path.clone(),
            path,
            parent,
            entries,
            truncated,
        })
    }

    async fn list_bytes(&mut self, command: &str) -> std::result::Result<Vec<u8>, ListError> {
        let (_, mut data) = self
            .stream
            .custom_data_command(command, &[Status::AboutToSend, Status::AlreadyOpen])
            .await?;
        let mut bytes = Vec::new();
        (&mut data)
            .take(MAX_LIST_BYTES + 1)
            .read_to_end(&mut bytes)
            .await
            .map_err(FtpError::ConnectionError)?;
        if bytes.len() as u64 > MAX_LIST_BYTES {
            return Err(ListError::TooLarge);
        }
        data.finish().await?;
        Ok(bytes)
    }
}

enum ListError {
    Protocol(FtpError),
    TooLarge,
}

impl From<FtpError> for ListError {
    fn from(error: FtpError) -> Self {
        Self::Protocol(error)
    }
}

fn parse_listing(
    bytes: &[u8],
    path: &str,
    encoding: FtpEncoding,
    mlsd: bool,
) -> Result<(Vec<BrowseEntry>, bool)> {
    let mut entries = Vec::new();
    let mut names = HashSet::new();
    for line in bytes.split(|byte| *byte == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() {
            continue;
        }
        let (text, lossy) = encoding.codec().decode_without_bom_handling(line);
        let facts = text.split_once(' ').map_or("", |(facts, _)| facts);
        if mlsd
            && facts.split(';').any(|fact| {
                fact.eq_ignore_ascii_case("type=cdir") || fact.eq_ignore_ascii_case("type=pdir")
            })
        {
            continue;
        }
        if !mlsd
            && text
                .strip_prefix("total ")
                .is_some_and(|size| size.bytes().all(|byte| byte.is_ascii_digit()))
        {
            continue;
        }
        let file = if mlsd {
            ListParser::parse_mlsd(&text)
        } else {
            File::try_from(text.as_ref())
        }
        .map_err(|_| "FTP 서버의 파일 목록 형식을 해석할 수 없습니다.")?;
        let name = file.name();
        if name == "." || name == ".." {
            continue;
        }
        let kind = if file.is_directory() {
            "directory"
        } else if file.is_file() {
            "file"
        } else if file.is_symlink() {
            "symlink"
        } else {
            "other"
        };
        let location = file_path(path, name)
            .ok()
            .filter(|_| !lossy && names.insert(name.to_owned()));
        let size_known = !mlsd
            || facts.split(';').any(|fact| {
                fact.get(..5)
                    .is_some_and(|key| key.eq_ignore_ascii_case("size="))
            });
        entries.push(BrowseEntry {
            name: name.into(),
            name_is_lossy: lossy,
            type_unknown: false,
            location,
            kind,
            size: (file.is_file() && size_known).then(|| file.size().to_string()),
            modified: file
                .modified()
                .duration_since(UNIX_EPOCH)
                .ok()
                .filter(|time| !time.is_zero())
                .map(|time| time.as_secs()),
            mode: None,
            uid: file.uid(),
            gid: file.gid(),
            hidden: name.starts_with('.'),
        });
        if entries.len() > MAX_ENTRIES {
            entries.pop();
            return Ok((entries, true));
        }
    }
    Ok((entries, false))
}

fn resolve_path(folder: &str, path: &str) -> Result<String> {
    let path = if path.starts_with('/') {
        path.into()
    } else {
        format!("{}/{path}", folder.trim_end_matches('/'))
    };
    validate_path(&path)?;
    Ok(path)
}

fn validate_path(path: &str) -> Result<()> {
    if path.is_empty() || path.len() > MAX_PATH || path.chars().any(char::is_control) {
        return Err(
            "유효한 FTP 경로를 입력하세요. 경로는 4096바이트까지 입력할 수 있습니다.".into(),
        );
    }
    Ok(())
}

fn file_path(folder: &str, name: &str) -> Result<String> {
    if !folder.starts_with('/') || name.contains(['/', '\\']) || matches!(name, "" | "." | "..") {
        return Err("FTP 폴더와 파일 이름을 확인하세요.".into());
    }
    resolve_path(folder, name)
}

fn unsupported(error: &FtpError) -> bool {
    matches!(error, FtpError::UnexpectedResponse(reply) if matches!(reply.status,
        Status::BadCommand | Status::BadArguments | Status::NotImplemented | Status::NotImplementedParameter))
}

fn ftp_error(operation: &str, error: FtpError) -> String {
    match error {
        FtpError::UnexpectedResponse(reply) => format!("{operation} 요청을 서버가 거부했습니다. FTP {}", reply.status as u32),
        FtpError::SecureError(_) => format!("{operation} 중 TLS 핸드셰이크에 실패했습니다. 인증서와 서버 이름, TLS 설정을 확인하세요."),
        FtpError::ConnectionError(error) if error.kind() == io::ErrorKind::InvalidInput => {
            format!("{operation}에 사용할 경로와 문자 인코딩을 확인하세요.")
        }
        _ => format!("{operation} 중 FTP 연결 또는 응답 오류가 발생했습니다."),
    }
}

async fn request<T>(operation: &str, action: impl Future<Output = FtpResult<T>>) -> Result<T> {
    timeout(REQUEST_TIMEOUT, action)
        .await
        .map_err(|_| format!("{operation} 응답 시간이 초과되었습니다."))?
        .map_err(|error| ftp_error(operation, error))
}

mod backup;
mod catalog;
mod dictionary;
mod definition;
mod export;
mod model_sync;
mod profiles;
mod query;
mod relations;
mod structure;
pub(crate) mod diagram;

pub use crate::result_export::{
    ResultFileOptions as ExportOptions, ResultFileOutcome as ExportOutcome,
};
pub use catalog::{CatalogPage, Column, DataPage, Object};
pub(crate) use catalog::ident as quoted_identifier;
pub(crate) use profiles::valid_identifier;
pub use crate::credential_store::CredentialStatus;
pub use backup::{BackupCapabilities, BackupOptions, BackupOutcome, BackupPreview, BackupProgress, RestoreOptions, RestorePreview, VerifyInput};
pub(crate) use backup::{backup_destination, schedule::{confirm_plan, inspect_plan_source}};
pub use profiles::{Authentication, Encryption, Profile, ProfileSettings};
pub use query::{FileInput, FileProgress, FileReport, QueryInput, QueryOutcome};
pub(crate) use query::split_tsql_batches;
pub use structure::{Structure, StructureSection};
pub use diagram::{SqlServerDiagramTable, SqlServerModelBaseline};
pub use model_sync::{ModelSyncPreview, ModelSyncReport};

use crate::{Result, Store};
use serde::{Deserialize, Deserializer, Serialize};
use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tiberius::{error::Error, AuthMethod, Client, Config, EncryptionLevel, Row, ToSql};
use tokio::{
    io::AsyncReadExt,
    net::TcpStream,
    sync::{Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore},
    time::timeout,
};
use tokio_util::compat::{Compat, TokioAsyncWriteCompatExt};
use uuid::Uuid;
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(12);
const CA_LIMIT: u64 = 256 * 1024;
type SqlClient = Client<Compat<TcpStream>>;

#[derive(Deserialize)]
#[serde(transparent)]
pub struct Password(#[serde(deserialize_with = "deserialize_password")] Zeroizing<String>);

pub type PasswordAuthentication = crate::db_profiles::CredentialAuthentication<Password>;

fn deserialize_password<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(deserializer).map(Zeroizing::new)
}

#[derive(Serialize)]
pub struct SessionInfo {
    id: String,
    database: String,
    version: String,
    credential_warning: Option<String>,
}

struct Session {
    connection: AsyncMutex<SqlClient>,
    closed: AtomicBool,
    profile: Profile,
    password: Mutex<Option<Password>>,
    export: Mutex<export::State>,
    backup: Mutex<backup::State>,
    query: Mutex<Option<query::ActiveQuery>>,
    model_sync: Mutex<model_sync::State>,
    _permit: OwnedSemaphorePermit,
}

pub struct Manager {
    store: Store,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    capacity: Arc<Semaphore>,
}

impl Store {
    pub fn sql_server_credential_status(&self, id: &str, revision: i64) -> Result<CredentialStatus> {
        self.native_db_credential_status::<ProfileSettings>(id, revision, "SQL Server")
    }

    pub fn forget_sql_server_password(&self, id: &str, revision: i64) -> Result<()> {
        self.forget_native_db_password::<ProfileSettings>(id, revision, "sql_server.credential.delete")
    }
}

impl Manager {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            sessions: Mutex::new(HashMap::new()),
            capacity: Arc::new(Semaphore::new(8)),
        }
    }

    pub async fn open(
        &self,
        profile_id: String,
        revision: i64,
        credentials: impl Into<PasswordAuthentication>,
        confirmation: &str,
    ) -> Result<SessionInfo> {
        let store = self.store.clone();
        let credentials = credentials.into();
        let confirmed = confirmation == "PROD";
        let (profile, password, remember) = tokio::task::spawn_blocking(move || {
            let profile = store.sql_server_profile(&profile_id, revision)?;
            if profile.settings.environment == "PROD" && !confirmed {
                return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
            }
            if matches!(profile.settings.authentication, Authentication::Windows)
                && !matches!(&credentials, PasswordAuthentication::Entered { remember: false, .. })
            {
                return Err("Windows 통합 인증은 현재 Windows 계정을 사용합니다.".into());
            }
            let (password, remember) = credentials.resolve(&store, &profile, "SQL Server", Password)?;
            Ok::<_, String>((profile, password, remember))
        })
        .await
        .map_err(|_| "SQL Server 연결 설정을 읽을 수 없습니다.")??;
        let settings = &profile.settings;
        if password.0.encode_utf16().count() > 128 || password.0.contains('\0') {
            return Err("SQL Server 로그인 암호를 확인하세요.".into());
        }
        let permit = Arc::clone(&self.capacity)
            .try_acquire_owned()
            .map_err(|_| "열린 SQL Server 연결이 너무 많습니다.")?;
        let (client, version, database) = timeout(TIMEOUT, async {
            let mut client = connect(settings, authentication(settings, &password)?).await?;
            let row = client
                .simple_query(
                    "SELECT CONVERT(nvarchar(128), SERVERPROPERTY('ProductVersion')), DB_NAME()",
                )
                .await
                .map_err(query_error)?
                .into_row()
                .await
                .map_err(query_error)?
                .ok_or("SQL Server 연결 정보를 읽을 수 없습니다.")?;
            Ok::<_, String>((
                client,
                required_text(&row, 0)?.to_owned(),
                required_text(&row, 1)?.to_owned(),
            ))
        })
        .await
        .map_err(|_| "SQL Server 연결 시간이 초과되었습니다.")??;
        let credential_warning = if remember && !password.0.is_empty() {
            self.store
                .remember_connected_credential(&profile, "SQL Server", &password.0, "sql_server.credential.save")
                .await
        } else {
            None
        };
        let id = Uuid::new_v4().to_string();
        self.sessions
            .lock()
            .map_err(|_| "SQL Server 연결 목록을 읽을 수 없습니다.")?
            .insert(
                id.clone(),
                Arc::new(Session {
                    connection: AsyncMutex::new(client),
                    closed: AtomicBool::new(false),
                    profile,
                    password: Mutex::new(Some(password)),
                    export: Mutex::new(export::State::default()),
                    backup: Mutex::default(),
                    query: Mutex::new(None),
                    model_sync: Mutex::default(),
                    _permit: permit,
                }),
            );
        Ok(SessionInfo {
            id,
            database,
            version,
            credential_warning,
        })
    }

    pub fn close(&self, id: &str) -> Result<()> {
        let session = self
            .sessions
            .lock()
            .map_err(|_| "SQL Server 연결 목록을 읽을 수 없습니다.")?
            .remove(id);
        if let Some(session) = session {
            session.closed.store(true, Ordering::Release);
            session.stop_query();
            session.stop_backup();
            session
                .password
                .lock()
                .map_err(|_| "SQL Server 인증 상태를 읽을 수 없습니다.")?
                .take();
            session.stop_export()?;
        }
        Ok(())
    }

    fn session(&self, id: &str) -> Result<Arc<Session>> {
        self.sessions
            .lock()
            .map_err(|_| "SQL Server 연결 목록을 읽을 수 없습니다.")?
            .get(id)
            .cloned()
            .ok_or_else(|| "SQL Server 연결이 닫혔습니다. 다시 연결하세요.".into())
    }

    async fn rows(&self, id: &str, sql: &str, params: &[&dyn ToSql]) -> Result<Vec<Row>> {
        let session = self.session(id)?;
        let mut client = timeout(TIMEOUT, session.connection.lock())
            .await
            .map_err(|_| "앞선 SQL Server 조회가 아직 끝나지 않았습니다.")?;
        if session.closed.load(Ordering::Acquire) {
            return Err("SQL Server 연결이 닫혔습니다. 다시 연결하세요.".into());
        }
        match timeout(TIMEOUT, async {
            client.query(sql, params).await?.into_first_result().await
        })
        .await
        {
            Ok(Ok(rows)) => Ok(rows),
            Ok(Err(error)) => {
                if matches!(error, Error::Io { .. } | Error::Protocol(_)) {
                    self.close(id)?;
                }
                Err(query_error(error))
            }
            Err(_) => {
                self.close(id)?;
                Err("SQL Server 조회 시간이 초과되어 연결이 닫혔습니다. 다시 연결하세요.".into())
            }
        }
    }
}

impl Session {
    fn operation_auth(&self) -> Result<Option<AuthMethod>> {
        let password = self
            .password
            .lock()
            .map_err(|_| "SQL Server 인증 상태를 읽을 수 없습니다.")?;
        password
            .as_ref()
            .map(|password| authentication(&self.profile.settings, password))
            .transpose()
    }
}

pub(crate) async fn test_connection(settings: ProfileSettings, password: Password) -> crate::database_diagnostics::CheckResult {
    use crate::database_diagnostics::CheckFailure;

    if password.0.encode_utf16().count() > 128 || password.0.contains('\0') {
        return Err(CheckFailure::connection("SQL Server 로그인 암호를 확인하세요."));
    }
    let auth = authentication(&settings, &password).map_err(CheckFailure::connection)?;
    let mut client = timeout(TIMEOUT, connect(&settings, auth))
        .await
        .map_err(|_| CheckFailure::connection("SQL Server 연결 시간이 초과되었습니다."))?
        .map_err(CheckFailure::connection)?;
    timeout(TIMEOUT, async {
        client.simple_query("SELECT 1").await?.into_row().await
    })
    .await
    .map_err(|_| CheckFailure::read("SQL Server 읽기 요청 시간이 초과되었습니다."))?
    .map_err(|error| CheckFailure::read(query_error(error)))?
    .ok_or_else(|| CheckFailure::read("SQL Server 기본 읽기 쿼리 결과를 확인할 수 없습니다."))?;
    Ok(())
}

fn authentication(settings: &ProfileSettings, password: &Password) -> Result<AuthMethod> {
    match settings.authentication {
        Authentication::SqlLogin => {
            let username = settings
                .username
                .as_deref()
                .ok_or("SQL Server 로그인 이름을 입력하세요.")?;
            Ok(AuthMethod::sql_server(username, password.0.as_str()))
        }
        Authentication::Windows if !password.0.is_empty() => {
            Err("Windows 통합 인증에는 암호를 입력하지 않습니다.".into())
        }
        Authentication::Windows => {
            #[cfg(windows)]
            {
                Ok(AuthMethod::Integrated)
            }
            #[cfg(not(windows))]
            {
                Err("이 플랫폼에서 Windows 통합 인증을 사용할 수 없습니다.".into())
            }
        }
    }
}

async fn connect(settings: &ProfileSettings, auth: AuthMethod) -> Result<SqlClient> {
    let mut config = Config::new();
    config.host(&settings.host);
    config.port(settings.port);
    config.database(&settings.database);
    config.application_name("StackPort");
    config.authentication(auth);
    config.encryption(match settings.encryption {
        Encryption::Required => EncryptionLevel::Required,
        Encryption::Strict => EncryptionLevel::Strict,
    });
    if let Some(path) = &settings.ca_path {
        let mut bundle = Vec::new();
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|_| "SQL Server CA 인증서 파일을 읽을 수 없습니다.")?;
        file.take(CA_LIMIT + 1)
            .read_to_end(&mut bundle)
            .await
            .map_err(|_| "SQL Server CA 인증서 파일을 읽을 수 없습니다.")?;
        if bundle.is_empty() || bundle.len() as u64 > CA_LIMIT {
            return Err("SQL Server CA 인증서는 256 KiB 이하의 PEM 파일을 지정하세요.".into());
        }
        config.trust_cert_ca_bundle(bundle);
    }
    let tcp = TcpStream::connect((settings.host.as_str(), settings.port))
        .await
        .map_err(|_| "SQL Server에 연결할 수 없습니다. 호스트와 포트를 확인하세요.")?;
    Client::connect(config, tcp.compat_write())
        .await
        .map_err(connection_error)
}

fn required_text(row: &Row, index: usize) -> Result<&str> {
    row.try_get::<&str, _>(index)
        .map_err(query_error)?
        .ok_or_else(|| "SQL Server 응답에서 필요한 값을 읽을 수 없습니다.".into())
}

fn connection_error(error: Error) -> String {
    match error.code() {
        Some(18452 | 18456) => "SQL Server 인증을 확인하세요. 로그인 계정과 암호를 확인하세요.",
        Some(4060) => "SQL Server 데이터베이스를 열 수 없습니다. 이름과 접근 권한을 확인하세요.",
        _ => "SQL Server 연결을 열 수 없습니다. TLS 모드, 서버 인증서, 호스트와 인증 설정을 확인하세요.",
    }.into()
}

fn query_error(error: Error) -> String {
    match error.code() {
        Some(229 | 230 | 916) => "현재 SQL Server 계정에 조회 권한이 없습니다.",
        Some(208) => "SQL Server 객체를 찾을 수 없습니다. 목록을 새로 고치세요.",
        _ => "SQL Server 조회에 실패했습니다. 연결과 객체를 확인하세요.",
    }
    .into()
}

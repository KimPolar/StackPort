use super::search::{self, PostgresSearchInput, PostgresSearchPage};
use super::{
    backup::{self, PostgresBackupContents, PostgresBackupReport, PostgresBackupTarget},
    catalog::{self, PostgresStructure, PostgresStructureSection},
    diagram::{self, PostgresModelBaseline, PostgresSchemaDiagram},
    edit::{
        self, grid as grid_update, row as row_edit, PostgresCellChange, PostgresEditField, PostgresEditInput,
        PostgresEditOutcome, PostgresEditPreview, PostgresEditSession, PostgresRowEditPreview,
        PostgresRowStamp,
    },
    export::EXPORT_TIMEOUT,
    grid_layout::PostgresGridLayout,
    model_sync::{self, PostgresModelSyncPreview, PostgresModelSyncReport},
    monitor::{self, PostgresActivityInput, PostgresActivitySnapshot},
    parameters::Value,
    restore::{self, PostgresRestorePreview, PostgresRestoreReport},
    sql, sql_file, sql_range,
    statement_stats::{self, PostgresStatementStats, PostgresStatementStatsInput},
    value::{
        self, PostgresValuePage, PostgresValueRepresentation, PostgresValueRow, PostgresValueSave,
        PostgresValueTarget, ValueKind,
    },
    PostgresProfile, PostgresProfileInput, PostgresScriptInput, PostgresScriptOutcome, PostgresSqlInput, PostgresSqlMode, PostgresSqlOutcome,
};
use crate::{
    column_mask::{ColumnMask, MASKED},
    data_search::{DataSearchInput, DataSearchReport},
    edit::{RowChangePreview, RowChangeSession, RowPastePreview},
    foreign_key_picker::{ForeignKeyInput, ForeignKeyPage, ForeignKeyReference},
    insert_audit, quote_identifier,
    relations::{RelatedPage, Relation, RelationInput},
    ssh_tunnel::DatabaseTunnel,
    table_query::bounded_filter_text,
    AuditRecord, LocalTunnelEndpoint, ModelDdlChange, ModelDefinition, Result, SshTunnelManager, Store, TableQueryClauses,
};
use native_tls::TlsConnector;
use postgres_native_tls::MakeTlsConnector;
use serde::{Deserialize, Deserializer, Serialize};
use std::{
    collections::HashMap,
    future::pending,
    net::Ipv4Addr,
    sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    sync::{watch, Mutex as AsyncMutex, OwnedSemaphorePermit, Semaphore},
    task::JoinHandle,
    time::timeout,
};
use tokio_postgres::{config::SslMode, Client, Config, IsolationLevel, Row};
use uuid::Uuid;
use zeroize::Zeroizing;

const CONNECTION_LIMIT: usize = 8;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const QUERY_TIMEOUT: Duration = Duration::from_secs(12);
const CATALOG_SIZE: usize = 100;
pub(super) const ROW_SIZE: usize = 100;
pub(super) const COLUMN_SIZE: usize = 24;
pub(super) const VALUE_LENGTH: usize = 512;
const TUNNEL_CLOSE_GRACE: Duration = Duration::from_millis(1500);

#[derive(Deserialize)]
#[serde(transparent)]
pub struct PostgresPassword(#[serde(deserialize_with = "secret")] pub(super) Zeroizing<String>);

pub enum PostgresAuthentication {
    Entered { password: PostgresPassword, remember: bool },
    Saved,
}

impl From<PostgresPassword> for PostgresAuthentication {
    fn from(password: PostgresPassword) -> Self {
        Self::Entered { password, remember: false }
    }
}

pub(super) fn secret<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Zeroizing<String>, D::Error> {
    String::deserialize(deserializer).map(Zeroizing::new)
}

#[derive(Serialize)]
pub struct PostgresSessionInfo {
    id: String,
    version: String,
    database: String,
    username: String,
    encoding: String,
    timezone: String,
    tunnel: Option<String>,
    tunnel_id: Option<String>,
    grid_edit: bool,
    credential_warning: Option<String>,
}

enum DictionarySelection<'a> {
    Catalog(i64, Option<i64>),
    Review(i64, Option<&'a str>),
    Scheduled(&'a str, Option<&'a str>),
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PostgresDisconnect {
    Closed,
    TunnelStopped,
    TunneledConnectionClosed,
}

impl PostgresDisconnect {
    fn message(self) -> &'static str {
        match self {
            Self::Closed => "PostgreSQL 연결이 닫혔습니다. 다시 연결하세요.",
            Self::TunnelStopped => "SSH 터널이 중단되어 PostgreSQL 연결이 닫혔습니다.",
            Self::TunneledConnectionClosed => "SSH 터널을 통한 PostgreSQL 연결이 끊겼습니다.",
        }
    }
}

#[derive(Serialize)]
struct Schema {
    id: i64,
    name: String,
    accessible: bool,
}

#[derive(Serialize)]
pub struct PostgresSchemaPage {
    schemas: Vec<Schema>,
    has_next: bool,
}

#[derive(Serialize)]
struct Object {
    id: i64,
    name: String,
    kind: &'static str,
    readable: bool,
}

#[derive(Serialize)]
pub struct PostgresObjectPage {
    objects: Vec<Object>,
    has_next: bool,
}

#[derive(Serialize)]
pub struct PostgresCatalogObject {
    id: i64,
    schema_id: i64,
    schema: String,
    name: String,
    kind: &'static str,
}

#[derive(Clone, Serialize)]
struct Column {
    name: String,
    data_type: String,
    not_null: bool,
    primary_key_position: Option<i32>,
    editable: bool,
    value_kind: Option<ValueKind>,
}

#[derive(Serialize)]
pub struct Cell {
    pub(super) value: Option<String>,
    pub(super) truncated: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub(super) masked: bool,
}

#[derive(Serialize)]
pub struct PostgresPage {
    schema: String,
    name: String,
    kind: &'static str,
    columns: Vec<Column>,
    rows: Vec<Vec<Cell>>,
    total_columns: usize,
    visible_columns: usize,
    pinned_columns: usize,
    has_next_columns: bool,
    has_next: bool,
    primary_key_order: bool,
    primary_key_columns: Vec<String>,
    column_names: Vec<String>,
    source: String,
    parameter_types: Vec<u32>,
    row_stamps: Option<Vec<Option<PostgresRowStamp>>>,
    value_rows: Option<Vec<PostgresValueRow>>,
    edit_reason: Option<&'static str>,
    row_update: bool,
    row_insert: bool,
    row_paste: bool,
    row_delete: bool,
    row_delete_reason: Option<&'static str>,
}

pub struct PostgresManager {
    store: Store,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    permits: Arc<Semaphore>,
}

struct Session {
    profile: PostgresProfile,
    client: AsyncMutex<Client>,
    connection: JoinHandle<()>,
    connection_ended: watch::Receiver<bool>,
    tunnel: Option<DatabaseTunnel>,
    monitor_of: Option<String>,
    backend_pid: std::sync::OnceLock<i32>,
    monitor_control: Option<monitor::Control>,
    tls: TlsConnector,
    running_sql: Mutex<Option<sql::RunningSql>>,
    script_notices: sql::script::Notices,
    archive_job: Mutex<Option<(Uuid, Arc<AtomicBool>)>>,
    restore_plan: Mutex<Option<restore::Plan>>,
    model_sync: Mutex<model_sync::State>,
    grid_edit: bool,
    edit: AsyncMutex<Option<edit::Plan>>,
    grid_update: AsyncMutex<Option<grid_update::Plan>>,
    row_edit: AsyncMutex<Option<row_edit::Plan>>,
    _permit: OwnedSemaphorePermit,
}

struct ScriptConnection<'a> {
    connection: &'a JoinHandle<()>,
    reusable: bool,
}

impl Drop for ScriptConnection<'_> {
    fn drop(&mut self) {
        // A dropped invocation can otherwise leave the shared session writable.
        if !self.reusable {
            self.connection.abort();
        }
    }
}

struct MonitorOwner {
    id: String,
    connection_ended: watch::Receiver<bool>,
    control: Option<monitor::Control>,
}

struct ArchiveJob {
    session: Arc<Session>,
    cancelled: Arc<AtomicBool>,
    deadline: Instant,
}

impl ArchiveJob {
    fn start(session: Arc<Session>, request: Uuid) -> Result<Self> {
        let cancelled = Arc::new(AtomicBool::new(false));
        {
            let mut running = session.archive_job.lock().map_err(|_| "아카이브 작업 상태를 확인할 수 없습니다.")?;
            if running.is_some() {
                return Err("이 PostgreSQL 연결에서 이미 백업 또는 복원 작업을 실행하고 있습니다.".into());
            }
            *running = Some((request, Arc::clone(&cancelled)));
        }
        Ok(Self { session, cancelled, deadline: Instant::now() + backup::TIME_LIMIT })
    }

    fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            return Err("PostgreSQL 아카이브 작업을 취소했습니다.".into());
        }
        if let Some(reason) = self.session.closed_reason() {
            return Err(reason.message().into());
        }
        if Instant::now() >= self.deadline {
            return Err("PostgreSQL 아카이브 작업이 30분 제한을 초과했습니다.".into());
        }
        Ok(())
    }
}

impl Drop for ArchiveJob {
    fn drop(&mut self) {
        if let Ok(mut running) = self.session.archive_job.lock() { *running = None; }
    }
}

fn clear_restore_plan(session: &Session, token: Uuid) {
    if let Ok(mut plan) = session.restore_plan.lock() {
        if plan.as_ref().is_some_and(|plan| plan.token == token) { plan.take(); }
    }
}

pub(super) fn connection_config(settings: &PostgresProfileInput, password: &PostgresPassword, tunnel_port: Option<u16>, application: &str) -> Config {
    let mut config = Config::new();
    config.host(&settings.host).user(&settings.username).dbname(&settings.database).password(password.0.as_bytes())
        .application_name(application).ssl_mode(SslMode::Require).connect_timeout(Duration::from_secs(5))
        .port(tunnel_port.unwrap_or(settings.port));
    if tunnel_port.is_some() {
        // Keep the original host for SNI and certificate validation.
        config.hostaddr(Ipv4Addr::LOCALHOST.into());
    }
    config
}

struct JobConnection(JoinHandle<()>);

impl Drop for JobConnection {
    fn drop(&mut self) { self.0.abort(); }
}

async fn restore_client(settings: &PostgresProfileInput, password: &PostgresPassword, tunnel: Option<&DatabaseTunnel>,
    tls: TlsConnector, database: &str, create: bool) -> Result<(Client, JobConnection)> {
    let mut config = connection_config(settings, password, tunnel.map(|route| route.endpoint().port), "StackPort Restore");
    config.dbname(database).options(if create {
        "-c default_transaction_read_only=off -c statement_timeout=60000 -c lock_timeout=5000 -c search_path=pg_catalog"
    } else {
        "-c default_transaction_read_only=on -c statement_timeout=8000 -c search_path=pg_catalog"
    });
    job_client(config, tls, tunnel, "PostgreSQL 복원 연결 시간이 초과되었습니다.").await
}

async fn job_client(config: Config, tls: TlsConnector, tunnel: Option<&DatabaseTunnel>, timeout_message: &str)
    -> Result<(Client, JobConnection)> {
    let connector = timeout(CONNECT_TIMEOUT, config.connect(MakeTlsConnector::new(tls)));
    let opened = if let Some(tunnel) = tunnel {
        tokio::select! {
            biased;
            _ = tunnel.ended() => return Err(PostgresDisconnect::TunnelStopped.message().into()),
            result = connector => result,
        }
    } else { connector.await };
    let (client, connection) = opened.map_err(|_| timeout_message)?.map_err(connect_error)?;
    Ok((client, JobConnection(tokio::spawn(async move { let _ = connection.await; }))))
}

pub(crate) async fn test_connection(
    settings: PostgresProfileInput,
    password: PostgresPassword,
) -> crate::database_diagnostics::CheckResult {
    use crate::database_diagnostics::CheckFailure;

    if password.0.len() > 4096 || password.0.contains('\0') {
        return Err(CheckFailure::connection("PostgreSQL 암호를 확인하세요."));
    }
    let tls = tls_connector(settings.ca_path.as_deref()).map_err(CheckFailure::connection)?;
    let mut config = connection_config(&settings, &password, None, "StackPort Connection Test");
    config.options("-c default_transaction_read_only=on -c statement_timeout=5000");
    let (client, _connection) = job_client(config, tls, None, "PostgreSQL 연결 시간이 초과되었습니다.")
        .await
        .map_err(CheckFailure::connection)?;
    timeout(Duration::from_secs(6), client.query_one("SELECT 1", &[]))
        .await
        .map_err(|_| CheckFailure::read("PostgreSQL 읽기 요청 시간이 초과되었습니다."))?
        .map_err(|_| CheckFailure::read("PostgreSQL 기본 읽기 쿼리를 실행할 수 없습니다."))?;
    Ok(())
}

impl Session {
    fn closed_reason(&self) -> Option<PostgresDisconnect> {
        if self.tunnel.as_ref().is_some_and(|route| !route.running()) {
            return Some(PostgresDisconnect::TunnelStopped);
        }
        (self.connection.is_finished() || *self.connection_ended.borrow()).then_some(
            if self.tunnel.is_some() {
                PostgresDisconnect::TunneledConnectionClosed
            } else {
                PostgresDisconnect::Closed
            },
        )
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        self.connection.abort();
    }
}

impl PostgresManager {
    pub fn new(store: Store) -> Self {
        Self {
            store,
            sessions: Mutex::default(),
            permits: Arc::new(Semaphore::new(CONNECTION_LIMIT)),
        }
    }

    pub async fn open(
        &self,
        tunnels: &SshTunnelManager,
        profile: PostgresProfile,
        authentication: impl Into<PostgresAuthentication>,
        confirmation: &str,
        tunnel_id: Option<&str>,
        grid_edit: bool,
    ) -> Result<PostgresSessionInfo> {
        let tls = self.authorize(&profile, confirmation).await?;
        let settings = &profile.settings;
        let tunnel = tunnel_id
            .map(|id| {
                tunnels.database_tunnel(id, &profile.project_id, &settings.host, settings.port)
            })
            .transpose()?;
        let authentication = authentication.into();
        let remember = matches!(&authentication, PostgresAuthentication::Entered { remember: true, .. });
        let password = self.resolve_password(&profile, authentication).await?;
        let entry = (remember && !password.0.is_empty()).then(|| {
            (profile.clone(), PostgresPassword(password.0.clone()))
        });
        let mut session = self.connect(profile, password, tls, tunnel, grid_edit, None).await?;
        if let Some((profile, secret)) = entry {
            let store = self.store.clone();
            session.credential_warning = match tokio::task::spawn_blocking(move || store.remember_postgres_password(&profile, &secret)).await {
                Ok(Ok(())) => None,
                Ok(Err(error)) => Some(error),
                Err(_) => Some("저장한 암호를 확인할 수 없습니다.".into()),
            };
        }
        Ok(session)
    }

    pub async fn open_monitor(
        &self,
        id: &str,
        authentication: impl Into<PostgresAuthentication>,
        confirmation: &str,
    ) -> Result<PostgresSessionInfo> {
        self.open_monitor_with_control(id, authentication, confirmation, false).await
    }

    pub async fn open_monitor_with_control(
        &self,
        id: &str,
        authentication: impl Into<PostgresAuthentication>,
        confirmation: &str,
        allow_control: bool,
    ) -> Result<PostgresSessionInfo> {
        let workspace = self.session(id)?;
        if workspace.monitor_of.is_some() {
            return Err("데이터베이스 작업 공간에서 서버 모니터를 여세요.".into());
        }
        let profile = workspace.profile.clone();
        let tunnel = workspace.tunnel.clone();
        let owner = MonitorOwner {
            id: id.to_owned(),
            connection_ended: workspace.connection_ended.clone(),
            control: if allow_control {
                Some(monitor::Control::new(*workspace.backend_pid.get().ok_or("작업 공간의 PostgreSQL PID를 확인하지 못했습니다.")?))
            } else { None },
        };
        drop(workspace);
        let tls = self.authorize(&profile, confirmation).await?;
        let password = self.resolve_password(&profile, authentication.into()).await?;
        self.connect(profile, password, tls, tunnel, false, Some(owner))
            .await
    }

    async fn authorize(
        &self,
        profile: &PostgresProfile,
        confirmation: &str,
    ) -> Result<TlsConnector> {
        if profile.settings.environment == "PROD" && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        let store = self.store.clone();
        let expected = profile.clone();
        tokio::task::spawn_blocking(move || {
            if store.postgres_profile(&expected.id)? != expected {
                return Err("PostgreSQL 연결이 변경되었습니다. 새로고침하세요.".into());
            }
            tls_connector(expected.settings.ca_path.as_deref())
        })
        .await
        .map_err(|_| "PostgreSQL 연결 설정을 확인할 수 없습니다.")?
    }

    async fn resolve_password(&self, profile: &PostgresProfile, authentication: PostgresAuthentication) -> Result<PostgresPassword> {
        let password = match authentication {
            PostgresAuthentication::Entered { password, .. } => password,
            PostgresAuthentication::Saved => {
                let store = self.store.clone();
                let expected = profile.clone();
                tokio::task::spawn_blocking(move || store.saved_postgres_password(&expected))
                    .await.map_err(|_| "저장된 PostgreSQL 암호를 읽을 수 없습니다.")??
            }
        };
        if password.0.len() > 4096 || password.0.contains('\0') {
            return Err("PostgreSQL 암호를 확인하세요.".into());
        }
        Ok(password)
    }

    async fn connect(
        &self,
        profile: PostgresProfile,
        password: PostgresPassword,
        tls: TlsConnector,
        tunnel: Option<DatabaseTunnel>,
        grid_edit: bool,
        owner: Option<MonitorOwner>,
    ) -> Result<PostgresSessionInfo> {
        let settings = &profile.settings;
        let application = if owner.is_some() {
            "StackPort Monitor"
        } else {
            "StackPort"
        };
        let endpoint = tunnel.as_ref().map(DatabaseTunnel::endpoint);
        let mut config = connection_config(settings, &password, endpoint.as_ref().map(|route| route.port), application);
        config.options("-c default_transaction_read_only=on -c statement_timeout=8000 -c lock_timeout=2000 -c idle_session_timeout=600000 -c search_path=pg_catalog -c standard_conforming_strings=on");
        self.sessions
            .lock()
            .map_err(|_| "PostgreSQL 연결 목록을 읽을 수 없습니다.")?
            .retain(|_, session| session.closed_reason().is_none());
        let permit = Arc::clone(&self.permits)
            .try_acquire_owned()
            .map_err(|_| "열린 PostgreSQL 연결이 너무 많습니다. 사용하지 않는 연결을 닫으세요.")?;
        let connector = timeout(
            CONNECT_TIMEOUT,
            config.connect(MakeTlsConnector::new(tls.clone())),
        );
        let opened = if let Some(route) = &tunnel {
            tokio::select! {
                biased;
                _ = route.ended() => return Err(PostgresDisconnect::TunnelStopped.message().into()),
                result = connector => result,
            }
        } else {
            connector.await
        };
        if tunnel.as_ref().is_some_and(|route| !route.running()) {
            return Err(PostgresDisconnect::TunnelStopped.message().into());
        }
        let (client, mut connection) = opened
            .map_err(|_| "PostgreSQL 연결 시간이 초과되었습니다.")?
            .map_err(connect_error)?;
        drop(config);
        drop(password);
        let (ended, connection_ended) = watch::channel(false);
        let link = tunnel.clone();
        let owner_ended = owner.as_ref().map(|owner| owner.connection_ended.clone());
        let script_notices = sql::script::Notices::default();
        let notices = script_notices.clone();
        let session = Arc::new(Session {
            profile,
            client: AsyncMutex::new(client),
            connection: tokio::spawn(async move {
                tokio::select! {
                    _ = async {
                        while let Some(Ok(message)) = std::future::poll_fn(|cx| connection.poll_message(cx)).await {
                            if let tokio_postgres::AsyncMessage::Notice(notice) = message {
                                notices.collect(notice);
                            }
                        }
                    } => {}
                    _ = async { match link { Some(route) => route.ended().await, None => pending().await } } => {}
                    _ = async {
                        match owner_ended {
                            Some(mut owner) => { let _ = owner.wait_for(|closed| *closed).await; }
                            None => pending().await,
                        }
                    } => {}
                }
                ended.send_replace(true);
            }),
            connection_ended,
            tunnel,
            backend_pid: std::sync::OnceLock::new(),
            monitor_of: owner.as_ref().map(|owner| owner.id.clone()),
            monitor_control: owner.and_then(|owner| owner.control),
            tls,
            running_sql: Mutex::default(),
            script_notices,
            archive_job: Mutex::default(),
            restore_plan: Mutex::default(),
            model_sync: Mutex::default(),
            grid_edit,
            edit: AsyncMutex::default(),
            grid_update: AsyncMutex::default(),
            row_edit: AsyncMutex::default(),
            _permit: permit,
        });
        let id = Uuid::new_v4().to_string();
        let info = timeout(QUERY_TIMEOUT, server_info(&session, id.clone(), endpoint))
            .await
            .map_err(|_| "PostgreSQL 서버 응답 시간이 초과되었습니다.")?;
        if let Some(reason) = session.closed_reason() {
            return Err(reason.message().into());
        }
        let info = info?;
        let mut sessions = self
            .sessions
            .lock()
            .map_err(|_| "PostgreSQL 연결 목록을 읽을 수 없습니다.")?;
        if let Some(owner) = &session.monitor_of {
            if !sessions
                .get(owner)
                .is_some_and(|workspace| workspace.closed_reason().is_none())
            {
                return Err(PostgresDisconnect::Closed.message().into());
            }
            if sessions.values().any(|other| {
                other.monitor_of.as_ref() == Some(owner) && other.closed_reason().is_none()
            }) {
                return Err("이 데이터베이스 연결의 서버 모니터가 이미 열려 있습니다.".into());
            }
        }
        sessions.insert(id, session);
        Ok(info)
    }

    pub fn close(&self, id: &str) -> Result<()> {
        if let Some(session) = self
            .sessions
            .lock()
            .map_err(|_| "PostgreSQL 연결 목록을 읽을 수 없습니다.")?
            .remove(id)
        {
            sql::RunningSql::stop_session(&session.running_sql);
            session.connection.abort();
        }
        Ok(())
    }

    fn session(&self, id: &str) -> Result<Arc<Session>> {
        let sessions = self
            .sessions
            .lock()
            .map_err(|_| "PostgreSQL 연결 목록을 읽을 수 없습니다.")?;
        let session = sessions
            .get(id)
            .ok_or(PostgresDisconnect::Closed.message())?;
        if let Some(reason) = session.closed_reason() {
            return Err(reason.message().into());
        }
        Ok(Arc::clone(session))
    }

    pub async fn wait_disconnect(&self, id: &str) -> Result<PostgresDisconnect> {
        let (mut ended, route) = {
            let sessions = self
                .sessions
                .lock()
                .map_err(|_| "PostgreSQL 연결 목록을 읽을 수 없습니다.")?;
            let Some(session) = sessions.get(id) else {
                return Ok(PostgresDisconnect::Closed);
            };
            (session.connection_ended.clone(), session.tunnel.clone())
        };
        let _ = ended.wait_for(|closed| *closed).await;
        if let Some(route) = route {
            // The database socket can close just before the SSH worker finishes.
            if route.running() {
                let _ = timeout(TUNNEL_CLOSE_GRACE, route.ended()).await;
            }
            if !route.running() {
                return Ok(PostgresDisconnect::TunnelStopped);
            }
            return Ok(PostgresDisconnect::TunneledConnectionClosed);
        }
        Ok(PostgresDisconnect::Closed)
    }

    pub async fn schemas(&self, id: &str, page: u32) -> Result<PostgresSchemaPage> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            let rows = client.query(
                "SELECT oid::bigint, nspname::text, pg_catalog.has_schema_privilege(oid, 'USAGE')
                 FROM pg_catalog.pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema'
                 ORDER BY nspname, oid LIMIT 101 OFFSET $1", &[&offset(page, CATALOG_SIZE)],
            ).await.map_err(pg_error)?;
            let has_next = rows.len() > CATALOG_SIZE;
            let schemas = rows.iter().take(CATALOG_SIZE).map(|row| Ok(Schema { id: field(row, 0)?, name: field(row, 1)?, accessible: field(row, 2)? })).collect::<Result<_>>()?;
            Ok(PostgresSchemaPage { schemas, has_next })
        }).await.map_err(|_| "스키마 목록을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn objects(
        &self,
        id: &str,
        schema: i64,
        search: &str,
        page: u32,
    ) -> Result<PostgresObjectPage> {
        if search.len() > 1024 || search.contains('\0') || schema <= 0 {
            return Err("찾을 스키마와 검색어를 확인하세요.".into());
        }
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            let rows = client.query(
                "SELECT c.oid::bigint, c.relname::text, c.relkind::text, pg_catalog.has_table_privilege(c.oid, 'SELECT')
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.oid::bigint = $1 AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE') AND c.relkind IN ('r','p','v','m')
                   AND pg_catalog.strpos(pg_catalog.lower(c.relname::text), pg_catalog.lower($2)) > 0
                 ORDER BY c.relname, c.oid LIMIT 101 OFFSET $3", &[&schema, &search, &offset(page, CATALOG_SIZE)],
            ).await.map_err(pg_error)?;
            let has_next = rows.len() > CATALOG_SIZE;
            let objects = rows.iter().take(CATALOG_SIZE).map(|row| Ok(Object { id: field(row, 0)?, name: field(row, 1)?, kind: kind(field::<String>(row, 2)?.as_str())?, readable: field(row, 3)? })).collect::<Result<_>>()?;
            Ok(PostgresObjectPage { objects, has_next })
        }).await.map_err(|_| "객체 목록을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn search_objects(
        &self,
        id: &str,
        input: PostgresSearchInput,
    ) -> Result<PostgresSearchPage> {
        input.validate()?;
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            search::objects(&client, input).await
        })
        .await
        .map_err(|_| "PostgreSQL 객체 검색 시간이 초과되었습니다.")?
    }

    pub async fn search_values(
        &self,
        id: &str,
        request: &str,
        input: DataSearchInput,
    ) -> Result<DataSearchReport> {
        input.validate()?;
        self.search_request(id, request, async |tx| {
            super::value_search::scan(tx, &input).await
        })
        .await
    }

    pub async fn foreign_keys(&self, id: &str, object: i64) -> Result<Vec<ForeignKeyReference>> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            super::foreign_keys::list(&client, object).await
        })
        .await
        .map_err(|_| "PostgreSQL 외래 키 조회 시간이 초과되었습니다.")?
    }

    pub async fn foreign_key_page(
        &self,
        id: &str,
        object: i64,
        request: &str,
        input: ForeignKeyInput,
    ) -> Result<ForeignKeyPage> {
        input.validate()?;
        self.search_request(id, request, async |tx| {
            super::foreign_keys::page(tx, object, &input).await
        })
        .await
    }

    pub async fn relations(&self, id: &str, object: i64) -> Result<Vec<Relation>> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            super::relations::list(&client, object).await
        })
        .await
        .map_err(|_| "PostgreSQL 참조 관계 조회 시간이 초과되었습니다.")?
    }

    pub async fn related_page(
        &self,
        id: &str,
        object: i64,
        request: &str,
        input: RelationInput,
    ) -> Result<RelatedPage> {
        input.validate()?;
        self.search_request(id, request, async |tx| {
            super::relations::page(tx, object, &input).await
        })
        .await
    }

    pub async fn record_count(
        &self,
        id: &str,
        object: i64,
        request: &str,
        clauses: TableQueryClauses,
    ) -> Result<String> {
        self.search_request(id, request, async |tx| {
            let target = catalog::relation(tx, object).await?;
            let names = tx
                .query(
                    "SELECT attname::text FROM pg_catalog.pg_attribute
                     WHERE attrelid::bigint = $1 AND attnum > 0 AND NOT attisdropped",
                    &[&object],
                )
                .await
                .map_err(pg_error)?
                .iter()
                .map(|row| field(row, 0))
                .collect::<Result<Vec<String>>>()?;
            let (sql, values) = record_count_sql(&target, &names, clauses)?;
            let (rows, _) = browse_rows(tx, &sql, &values).await?;
            let row = rows.first().ok_or("PostgreSQL 행 수를 읽을 수 없습니다.")?;
            Ok(field::<i64>(row, 0)?.to_string())
        })
        .await
    }

    async fn search_request<T>(
        &self,
        id: &str,
        request: &str,
        read: impl AsyncFnOnce(&tokio_postgres::Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        const CANCELLED: &str = "PostgreSQL 데이터 검색을 취소했습니다.";
        let request = Uuid::parse_str(request).map_err(|_| "데이터 검색 요청 ID를 확인하세요.")?;
        let session = self.session(id)?;
        let (cancel, mut signal) = watch::channel(false);
        let running = sql::RunningSql::register(&session.running_sql, request, cancel, None)?;
        let mut client = tokio::select! {
            biased;
            _ = signal.wait_for(|stop| *stop) => return Err(CANCELLED.into()),
            result = timeout(QUERY_TIMEOUT, session.client.lock()) =>
                result.map_err(|_| "PostgreSQL 연결 대기 시간이 초과되었습니다.")?,
        };
        let begin = client
            .build_transaction()
            .read_only(true)
            .isolation_level(IsolationLevel::ReadCommitted)
            .start();
        let tx = tokio::select! {
            biased;
            _ = signal.wait_for(|stop| *stop) => return Err(CANCELLED.into()),
            result = timeout(QUERY_TIMEOUT, begin) => result
                .map_err(|_| "PostgreSQL 검색 준비 시간이 초과되었습니다.")?
                .map_err(pg_error)?,
        };
        let search = async {
            tx.batch_execute(
                "SET LOCAL search_path = pg_catalog;
                 SET LOCAL statement_timeout = '2s';
                 SET LOCAL row_security = on;
                 SET LOCAL extra_float_digits = 3",
            )
            .await
            .map_err(pg_error)?;
            read(&tx).await
        };
        let result = tokio::select! {
            biased;
            _ = signal.wait_for(|stop| *stop) => Err(CANCELLED.into()),
            result = timeout(Duration::from_secs(30), search) =>
                result.unwrap_or_else(|_| Err("PostgreSQL 검색 시간이 30초를 초과했습니다. 검색 범위를 좁혀 주세요.".into())),
        };
        // The in-flight statement has a 2 s server limit. Drain it and roll back
        // under the client lock so a late cancellation cannot hit the next query.
        if !matches!(timeout(Duration::from_secs(4), tx.rollback()).await, Ok(Ok(()))) {
            session.connection.abort();
            return Err("검색을 종료하지 못해 PostgreSQL 연결을 닫았습니다. 다시 연결하세요.".into());
        }
        if !running.begin_publication() {
            return Err(CANCELLED.into());
        }
        result
    }

    pub async fn resolve_catalog_object(
        &self, id: &str, profile_id: &str, schema: &str, name: &str,
    ) -> Result<PostgresCatalogObject> {
        if [schema, name].iter().any(|part| part.is_empty() || part.len() > 16 * 1024 || part.contains('\0')) {
            return Err("PostgreSQL 스키마와 객체 이름을 확인하세요.".into());
        }
        let session = self.session(id)?;
        if session.profile.id != profile_id || self.store.postgres_profile(profile_id)?.revision != session.profile.revision {
            return Err("현재 PostgreSQL 연결을 다시 확인하세요.".into());
        }
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            let row = client.query_opt(
                "SELECT c.oid::bigint, n.oid::bigint, n.nspname::text, c.relname::text, c.relkind::text
                 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname::text COLLATE pg_catalog.\"C\" = $1 AND c.relname::text COLLATE pg_catalog.\"C\" = $2
                   AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
                   AND c.relkind IN ('r','p','v','m')
                   AND pg_catalog.has_schema_privilege(n.oid, 'USAGE')
                   AND pg_catalog.has_table_privilege(c.oid, 'SELECT')",
                &[&schema, &name],
            ).await.map_err(pg_error)?.ok_or("PostgreSQL 객체를 찾을 수 없거나 조회 권한이 없습니다.")?;
            Ok(PostgresCatalogObject {
                id: field(&row, 0)?, schema_id: field(&row, 1)?, schema: field(&row, 2)?,
                name: field(&row, 3)?, kind: kind(field::<String>(&row, 4)?.as_str())?,
            })
        }).await.map_err(|_| "PostgreSQL 객체를 확인하는 시간이 초과되었습니다.")?
    }

    pub async fn server_activity(
        &self,
        id: &str,
        input: PostgresActivityInput,
    ) -> Result<PostgresActivitySnapshot> {
        input.validate()?;
        let session = self.monitor_session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            monitor::activity(&mut client, input, session.monitor_control.as_ref()).await
        })
        .await
        .map_err(|_| "PostgreSQL 서버 활동을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn monitor_action(&self, id: &str, action: &str, token: &str, approval: &str, confirmation: &str) -> Result<crate::MonitorActionReport> {
        let session = self.monitor_session(id)?;
        let control = session.monitor_control.as_ref().ok_or("명령 제어를 허용한 모니터 연결이 필요합니다.")?;
        let client = timeout(QUERY_TIMEOUT, session.client.lock()).await
            .map_err(|_| "앞선 모니터 조회가 끝나지 않았습니다. 다시 확인하세요.")?;
        control.apply(&client, &self.store, &session.profile, action, token, approval, confirmation,
            || self.monitor_session(id).map(|_| ())).await
    }

    pub async fn statement_stats(
        &self,
        id: &str,
        input: PostgresStatementStatsInput,
    ) -> Result<PostgresStatementStats> {
        let session = self.monitor_session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            if let Some(control) = &session.monitor_control {
                control.clear()?;
            }
            statement_stats::stats(&client, input).await
        })
        .await
        .map_err(|_| "PostgreSQL 누적 쿼리 통계를 읽는 시간이 초과되었습니다.")?
    }

    fn monitor_session(&self, id: &str) -> Result<Arc<Session>> {
        let session = self.session(id)?;
        let owner = session
            .monitor_of
            .as_deref()
            .ok_or("서버 모니터 연결을 먼저 여세요.")?;
        self.session(owner)?;
        Ok(session)
    }

    pub async fn page(
        &self,
        id: &str,
        object: i64,
        row_page: u32,
        column_page: u32,
        query: Option<TableQueryClauses>,
        layout: Option<PostgresGridLayout>,
    ) -> Result<PostgresPage> {
        let session = self.session(id)?;
        timeout(
            QUERY_TIMEOUT,
            browse(
                &session,
                object,
                row_page,
                column_page,
                query.unwrap_or_default(),
                layout.unwrap_or_default(),
            ),
        )
        .await
        .map_err(|_| "데이터 페이지를 읽는 시간이 초과되었습니다.")?
    }

    pub async fn value_page(
        &self,
        id: &str,
        target: PostgresValueTarget,
        page: u32,
    ) -> Result<PostgresValuePage> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client
                .build_transaction()
                .read_only(true)
                .isolation_level(IsolationLevel::RepeatableRead)
                .start()
                .await
                .map_err(pg_error)?;
            let value = value::preview(&tx, &target, page).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok(value)
        })
        .await
        .map_err(|_| "셀 값을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn value_representation(
        &self,
        id: &str,
        target: PostgresValueTarget,
    ) -> Result<PostgresValueRepresentation> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client
                .build_transaction()
                .read_only(true)
                .isolation_level(IsolationLevel::RepeatableRead)
                .start()
                .await
                .map_err(pg_error)?;
            let value = value::representation(&tx, &target).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok(value)
        })
        .await
        .map_err(|_| "셀 미리보기를 읽는 시간이 초과되었습니다.")?
    }

    pub async fn save_value(
        &self,
        id: &str,
        target: PostgresValueTarget,
        destination: String,
    ) -> Result<PostgresValueSave> {
        let session = self.session(id)?;
        let (file, size_bytes) = timeout(EXPORT_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client
                .build_transaction()
                .read_only(true)
                .isolation_level(IsolationLevel::RepeatableRead)
                .start()
                .await
                .map_err(pg_error)?;
            let staged = value::stage(&tx, &target, destination).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok::<_, String>(staged)
        })
        .await
        .map_err(|_| "셀 값을 저장하는 시간이 초과되었습니다.")??;
        let store = self.store.clone();
        let profile = session.profile.clone();
        tokio::task::spawn_blocking(move || {
            file.publish()?;
            let correlation = Uuid::new_v4().to_string();
            let audit = AuditRecord {
                correlation_id: &correlation,
                operation: "postgres.export.cell",
                project_id: Some(&profile.project_id),
                profile_id: Some(&profile.id),
                environment: Some(&profile.settings.environment),
                object_name: None,
                outcome: "succeeded",
                affected_count: Some(1),
            };
            let audit_warning = store
                .connect()
                .and_then(|db| insert_audit(&db, audit))
                .is_err();
            Ok(PostgresValueSave {
                size_bytes,
                audit_warning,
            })
        })
        .await
        .map_err(|_| "셀 파일 저장 결과를 확인할 수 없습니다.")?
    }

    pub async fn execute_sql(
        &self,
        id: &str,
        request: &str,
        input: PostgresSqlInput,
    ) -> Result<PostgresSqlOutcome> {
        let request = Uuid::parse_str(request).map_err(|_| "SQL 실행 요청 ID를 확인하세요.")?;
        let PostgresSqlInput {
            source,
            scope,
            mode,
            bindings,
            export,
        } = input;
        let span = sql_range::statement(&source, scope)?;
        let source_range = matches!(scope, crate::PostgresSqlScope::Current { .. }).then(|| span.clone());
        if let Some(values) = &bindings {
            values.validate()?;
        }
        if export.is_some() && mode != PostgresSqlMode::Query {
            return Err("PostgreSQL 조회 결과를 내보낼 SQL을 선택하세요.".into());
        }
        let session = self.session(id)?;
        let (cancel, signal) = watch::channel(false);
        let progress = export.as_ref().map(|_| Arc::new(AtomicU64::new(0)));
        let running =
            sql::RunningSql::register(&session.running_sql, request, cancel, progress.clone())?;
        let deadline = if export.is_some() {
            EXPORT_TIMEOUT
        } else {
            QUERY_TIMEOUT
        };
        let operation = async {
            let mut client = session.client.lock().await;
            let query = sql::Request {
                source: &source,
                span,
                bindings: bindings.as_ref(),
                mode,
                export: export
                    .as_ref()
                    .zip(progress)
                    .map(|(options, progress)| sql::ExportRequest { options, progress }),
            };
            let (outcome, reusable) =
                sql::query(&mut client, query, signal, session.tls.clone()).await;
            if !reusable {
                session.connection.abort();
            }
            outcome
        };
        let mut outcome = match timeout(deadline, operation).await {
            Ok(outcome) => outcome
                .publish(&running, &self.store, &session.profile, request)
                .await,
            Err(_) => {
                session.connection.abort();
                PostgresSqlOutcome::interrupted(true, false, true)
            }
        };
        outcome.source_range = source_range;
        Ok(outcome)
    }

    pub fn script_review(&self, id: &str, source: &str, scope: crate::PostgresSqlScope) -> Result<crate::SqlExecutionReview> {
        self.session(id)?;
        let spans = sql_range::script(source, scope)?;
        let mut review = crate::sql_risk::review(crate::sql_risk::Dialect::Postgres, spans.iter().map(|span| {
            let line = sql::script::line_at(source, span.start);
            (&source[span.clone()], line, 1)
        }));
        if matches!(scope, crate::PostgresSqlScope::Current { .. }) {
            review.source_range = spans.into_iter().next();
        }
        Ok(review)
    }

    pub async fn execute_script(
        &self,
        id: &str,
        request: &str,
        input: PostgresScriptInput,
    ) -> Result<PostgresScriptOutcome> {
        use sql::script::Status;

        let request = Uuid::parse_str(request).map_err(|_| "SQL 실행 요청 ID를 확인하세요.")?;
        let plan = sql::script::Plan::new(&input)?;
        let session = self.session(id)?;
        if session.profile.settings.environment == "PROD" && input.confirmation != "PROD" {
            return Err("운영 PostgreSQL 스크립트를 실행하려면 PROD를 입력하세요.".into());
        }
        if let Some(outcome) = plan.request_bindings(&input)? {
            return Ok(outcome);
        }
        let (cancel, signal) = watch::channel(false);
        let export_requested = input.export_destination.is_some();
        let progress = export_requested.then(|| Arc::new(AtomicU64::new(0)));
        let running = sql::RunningSql::register(&session.running_sql, request, cancel, progress.clone())?;
        let writer = match input.export_destination.clone().zip(progress) {
            Some((destination, progress)) => Some(timeout(
                QUERY_TIMEOUT, sql::script::export_io::Writer::open(destination, progress),
            ).await.map_err(|_| "스크립트 결과 파일을 여는 시간이 초과되었습니다.")??),
            None => None,
        };
        let mut queued = signal.clone();
        let locked = tokio::select! {
            biased;
            _ = queued.wait_for(|stop| *stop) => Err(PostgresScriptOutcome::waiting_cancelled()),
            result = timeout(QUERY_TIMEOUT, session.client.lock()) =>
                result.map_err(|_| PostgresScriptOutcome::waiting_timeout()),
        };
        let mut outcome = match locked {
            Ok(client) => {
                let mut guard = ScriptConnection { connection: &session.connection, reusable: false };
                let outcome = sql::script::run(
                    &client, &input, &plan, signal, session.tls.clone(), &session.script_notices, writer.as_ref(),
                ).await;
                guard.reusable = !outcome.connection_closed;
                outcome
            }
            Err(outcome) => outcome,
        };
        if let Some(writer) = writer {
            outcome.finish_export(writer, &running).await;
        }
        drop(running);
        let operation = match outcome.status {
            Status::ParametersRequired | Status::Succeeded | Status::Failed => "postgres.sql.script",
            Status::Cancelled => "postgres.sql.script.cancel",
            Status::TimedOut => "postgres.sql.script.timeout",
        };
        let result = match outcome.status {
            Status::Succeeded => "succeeded",
            Status::ParametersRequired | Status::Failed | Status::Cancelled | Status::TimedOut => "failed",
        };
        let store = self.store.clone();
        let audited_session = Arc::clone(&session);
        let exported_rows = outcome.export_report.as_ref().map(|report| report.rows);
        outcome.audit_warning = !tokio::task::spawn_blocking(move || {
            let correlation = request.to_string();
            let audit = |operation, outcome, affected_count| AuditRecord {
                correlation_id: &correlation,
                operation,
                project_id: Some(&audited_session.profile.project_id),
                profile_id: Some(&audited_session.profile.id),
                environment: Some(&audited_session.profile.settings.environment),
                object_name: None,
                outcome,
                affected_count,
            };
            store.connect().and_then(|db| {
                insert_audit(&db, audit(operation, result, None))?;
                if export_requested {
                    insert_audit(&db, audit(
                        "postgres.sql.script.export.json",
                        if exported_rows.is_some() { "succeeded" } else { "failed" },
                        exported_rows.and_then(|rows| i64::try_from(rows).ok()),
                    ))?;
                }
                Ok(())
            }).is_ok()
        }).await.unwrap_or(false);
        Ok(outcome)
    }

    pub async fn execute_sql_file(
        &self, id: &str, request: &str, input: sql_file::PostgresSqlFileInput, authentication: PostgresAuthentication,
        progress: impl Fn(sql_file::PostgresSqlFileProgress),
    ) -> Result<sql_file::PostgresSqlFileReport> {
        let request = Uuid::parse_str(request).map_err(|_| "SQL 실행 요청 ID를 확인하세요.")?;
        if !input.confirmed { return Err("SQL 파일을 실행할 대상과 파일 출처를 확인하세요.".into()); }
        let owner = self.session(id)?;
        if owner.monitor_of.is_some() { return Err("PostgreSQL 작업 공간에서 SQL 파일을 실행하세요.".into()); }
        let tls = self.authorize(&owner.profile, &input.confirmation).await?;
        let (cancel, mut stop) = watch::channel(false);
        let running = sql::RunningSql::register(&owner.running_sql, request, cancel, None)?;
        let mut owner_ended = owner.connection_ended.clone();
        let open = async {
            let password = self.resolve_password(&owner.profile, authentication).await?;
            let tunnel = owner.tunnel.as_ref();
            let mut config = connection_config(&owner.profile.settings, &password, tunnel.map(|route| route.endpoint().port), "StackPort SQL File");
            config.options("-c default_transaction_read_only=off -c standard_conforming_strings=on -c lock_timeout=5000");
            drop(password);
            job_client(config, tls.clone(), tunnel, "SQL 파일 실행용 PostgreSQL 연결 시간이 초과되었습니다.").await
        };
        let prepared = tokio::select! {
            biased;
            _ = stop.wait_for(|value| *value) => Err(sql_file::PostgresSqlFileReport::before_start("cancelled", "SQL 파일 실행을 중단했습니다.")),
            _ = owner_ended.wait_for(|value| *value) => Err(sql_file::PostgresSqlFileReport::before_start("failed", "PostgreSQL 작업 공간 연결이 닫혔습니다.")),
            opened = open => Ok(opened?),
        };
        let mut report = match prepared {
            Ok((mut client, _connection)) => sql_file::run(&mut client, std::path::Path::new(&input.path), stop, owner_ended, tls, &running, progress).await,
            Err(report) => report,
        };
        drop(running);
        let store = self.store.clone();
        let status = report.status;
        report.audit_warning = !tokio::task::spawn_blocking(move || {
            let record = AuditRecord {
                correlation_id: &request.to_string(),
                operation: match status {
                    "cancelled" => "postgres.sql.file.cancel",
                    "timed_out" => "postgres.sql.file.timeout",
                    _ => "postgres.sql.file",
                },
                project_id: Some(&owner.profile.project_id), profile_id: Some(&owner.profile.id),
                environment: Some(&owner.profile.settings.environment), object_name: None,
                outcome: if status == "succeeded" { "succeeded" } else { "failed" }, affected_count: None,
            };
            store.connect().and_then(|db| insert_audit(&db, record)).is_ok()
        }).await.unwrap_or(false);
        Ok(report)
    }

    pub async fn structure(
        &self,
        id: &str,
        object: i64,
        section: PostgresStructureSection,
        page: u32,
    ) -> Result<PostgresStructure> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client
                .build_transaction()
                .read_only(true)
                .isolation_level(IsolationLevel::RepeatableRead)
                .start()
                .await
                .map_err(pg_error)?;
            let result = catalog::structure(&tx, object, section, page).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok(result)
        })
        .await
        .map_err(|_| "PostgreSQL 객체 구조를 읽는 시간이 초과되었습니다.")?
    }

    pub async fn schema_diagram(&self, id: &str, schema: i64) -> Result<PostgresSchemaDiagram> {
        let session = self.session(id)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client
                .build_transaction()
                .read_only(true)
                .isolation_level(IsolationLevel::RepeatableRead)
                .start()
                .await
                .map_err(pg_error)?;
            let result = diagram::load(&tx, schema).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok(result)
        })
        .await
        .map_err(|_| "PostgreSQL 관계도를 읽는 시간이 초과되었습니다.")?
    }

    pub async fn schema_dictionary(&self, id: &str, schema: i64, object: Option<i64>) -> Result<crate::SchemaDictionary> {
        self.read_dictionary(id, DictionarySelection::Catalog(schema, object)).await.map(|(_, document)| document)
    }

    pub async fn review_dictionary_source(&self, id: &str, schema: i64, object: Option<String>) -> Result<crate::dictionary_schedule::ReviewedDictionarySource> {
        use crate::dictionary_schedule::{DictionaryScope, ReviewedDictionarySource};
        let session = self.session(id)?;
        let profile = session.profile.clone();
        let store = self.store.clone();
        let credential = tokio::task::spawn_blocking(move || store.postgres_credential_status(&profile)).await
            .map_err(|_| "저장된 PostgreSQL 인증 상태를 확인할 수 없습니다.")??;
        if !credential.usable { return Err("예약 실행에는 이 연결의 Windows 저장 암호가 필요합니다.".into()); }
        let (schema, document) = self.read_dictionary(id, DictionarySelection::Review(schema, object.as_deref())).await?;
        Ok(ReviewedDictionarySource { profile_id: session.profile.id.clone(), revision: session.profile.revision,
            scope: DictionaryScope::Postgres { schema, tunnel: session.tunnel.as_ref().map(DatabaseTunnel::backup_route) }, object, document })
    }

    pub(crate) async fn read_scheduled_dictionary(&self, profile_id: &str, revision: i64, schema: &str, object: Option<&str>,
        manager: Option<&SshTunnelManager>, route: Option<&crate::BackupTunnelRoute>) -> Result<crate::SchemaDictionary> {
        let profile = self.store.postgres_profile(profile_id)?;
        if profile.revision != revision { return Err("PostgreSQL 연결이 변경되었습니다. 예약을 다시 검토하세요.".into()); }
        let tls = self.authorize(&profile, "PROD").await?;
        let tunnel = crate::dictionary_schedule::reviewed_tunnel(&self.store, manager, route, &profile.project_id,
            &profile.settings.host, profile.settings.port)?;
        let password = self.resolve_password(&profile, PostgresAuthentication::Saved).await?;
        let session = self.connect(profile, password, tls, tunnel, false, None).await?;
        let document = self.read_dictionary(&session.id, DictionarySelection::Scheduled(schema, object)).await;
        let closed = self.close(&session.id);
        document.and_then(|(_, document)| closed.map(|()| document))
    }

    async fn read_dictionary(&self, id: &str, selection: DictionarySelection<'_>) -> Result<(String, crate::SchemaDictionary)> {
        use crate::schema_dictionary::DictionarySource;
        let session = self.session(id)?;
        if session.monitor_of.is_some() { return Err("데이터베이스 작업 공간의 PostgreSQL 연결을 선택하세요.".into()); }
        self.validate_model_profile(&session.profile).await?;
        let (schema_name, scope, objects) = timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client.build_transaction().read_only(true).isolation_level(IsolationLevel::RepeatableRead)
                .start().await.map_err(pg_error)?;
            let (schema, object) = match selection {
                DictionarySelection::Catalog(schema, object) => (schema, object),
                DictionarySelection::Review(schema, object) => (schema, catalog::dictionary_object_id(&tx, schema, object).await?),
                DictionarySelection::Scheduled(name, object) => {
                    let schema = catalog::dictionary_schema_id(&tx, name).await?;
                    (schema, catalog::dictionary_object_id(&tx, schema, object).await?)
                }
            };
            let entries = catalog::dictionary(&tx, schema, object).await?;
            tx.commit().await.map_err(pg_error)?;
            Ok::<_, String>(entries)
        }).await.map_err(|_| "PostgreSQL 데이터 사전을 읽는 시간이 초과되었습니다.")??;
        let profile = &session.profile;
        Ok((schema_name, crate::SchemaDictionary { source: DictionarySource {
            engine: "PostgreSQL", operation: "postgres.schema.export", connection: profile.settings.name.clone(),
            environment: profile.settings.environment.clone(), scope, project: profile.project_id.clone(), profile: profile.id.clone(),
            note: "현재 역할에 SELECT 권한이 있는 테이블과 뷰의 구조입니다.",
        }, objects }))
    }

    pub async fn model_baseline(&self, id: &str, project_id: &str, schema: Option<i64>) -> Result<PostgresModelBaseline> {
        let session = self.session(id)?;
        if session.monitor_of.is_some() || session.profile.project_id != project_id {
            return Err("같은 프로젝트에서 연결된 PostgreSQL 데이터베이스를 선택하세요.".into());
        }
        self.validate_model_profile(&session.profile).await?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client.build_transaction().read_only(true).isolation_level(IsolationLevel::RepeatableRead)
                .start().await.map_err(pg_error)?;
            let mut baseline = diagram::load_model_baseline(&tx, schema).await?;
            tx.commit().await.map_err(pg_error)?;
            session.model_sync.lock().map_err(|_| "PostgreSQL 모델 비교 기준을 보관할 수 없습니다.")?.record_baseline(&mut baseline);
            Ok(baseline)
        }).await.map_err(|_| "PostgreSQL 비교 기준을 읽는 시간이 초과되었습니다.")?
    }

    async fn validate_model_profile(&self, profile: &PostgresProfile) -> Result<()> {
        let store = self.store.clone();
        let profile = profile.clone();
        tokio::task::spawn_blocking(move || -> Result<()> {
            if crate::workspace_resume::active_project_name(&store.connect()?, &profile.project_id)?.is_none()
                || store.postgres_profile(&profile.id)? != profile
            {
                return Err("현재 프로젝트의 PostgreSQL 연결을 다시 여세요.".into());
            }
            Ok(())
        }).await.map_err(|_| "PostgreSQL 연결 설정을 확인할 수 없습니다.")?
    }

    pub async fn preview_model_sync(
        &self, id: &str, baseline: &str, document: &ModelDefinition, changes: &[ModelDdlChange],
    ) -> Result<PostgresModelSyncPreview> {
        let session = self.session(id)?;
        self.validate_model_profile(&session.profile).await?;
        let mut plan = session.model_sync.lock().map_err(|_| "PostgreSQL 모델 변경을 준비할 수 없습니다.")?
            .prepare(baseline, document, changes)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client.build_transaction().read_only(true).isolation_level(IsolationLevel::RepeatableRead)
                .start().await.map_err(pg_error)?;
            plan.prepare(&tx).await?;
            tx.commit().await.map_err(pg_error)?;
            session.model_sync.lock().map_err(|_| "PostgreSQL 모델 변경을 저장할 수 없습니다.")?
                .review(baseline, plan, session.profile.settings.environment == "PROD")
        }).await.map_err(|_| "PostgreSQL 모델 변경을 검토하는 시간이 초과되었습니다.")?
    }

    pub fn cancel_model_sync(&self, id: &str, token: &str) -> Result<()> {
        if let Ok(session) = self.session(id) {
            session.model_sync.lock().map_err(|_| "PostgreSQL 모델 변경을 취소할 수 없습니다.")?.discard(token);
        }
        Ok(())
    }

    pub async fn apply_model_sync(&self, id: &str, token: &str, confirmed: bool, production: &str) -> Result<PostgresModelSyncReport> {
        let session = self.session(id)?;
        if !confirmed { return Err("검토한 PostgreSQL 모델 변경을 확인하세요.".into()); }
        if session.profile.settings.environment == "PROD" && production != "PROD" {
            return Err("운영 PostgreSQL 변경을 확인하려면 PROD를 입력하세요.".into());
        }
        self.validate_model_profile(&session.profile).await?;
        let plan = session.model_sync.lock().map_err(|_| "PostgreSQL 모델 변경을 열 수 없습니다.")?.take_review(token)?;
        self.audit_model_sync(&session.profile, token, "started", None).await?;
        let result = match timeout(QUERY_TIMEOUT, session.client.lock()).await {
            Ok(mut client) => plan.apply(&mut client).await,
            Err(_) => Err("PostgreSQL 연결을 기다리는 시간이 초과되었습니다.".into()),
        };
        match result {
            Ok(Some(mut report)) => {
                report.audit_warning = self.audit_model_sync(&session.profile, token, "succeeded", Some((report.columns + report.tables + report.indexes) as i64)).await.is_err();
                Ok(report)
            }
            Ok(None) => Err("PostgreSQL 커밋 결과를 확인할 수 없습니다. 다시 비교한 뒤 적용 여부를 확인하세요.".into()),
            Err(error) => {
                let _ = self.audit_model_sync(&session.profile, token, "failed", None).await;
                Err(error)
            }
        }
    }

    async fn audit_model_sync(&self, profile: &PostgresProfile, token: &str, outcome: &'static str, affected_count: Option<i64>) -> Result<()> {
        let store = self.store.clone();
        let profile = profile.clone();
        let correlation = token.to_owned();
        tokio::task::spawn_blocking(move || insert_audit(&store.connect()?, AuditRecord {
            correlation_id: &correlation, operation: "postgres.model.sync", project_id: Some(&profile.project_id),
            profile_id: Some(&profile.id), environment: Some(&profile.settings.environment), object_name: None, outcome, affected_count,
        })).await.map_err(|_| "PostgreSQL 모델 변경 작업 기록을 확인할 수 없습니다.")?
    }

    pub async fn create_backup(
        &self, id: &str, request: &str, target: PostgresBackupTarget, contents: PostgresBackupContents,
        authentication: impl Into<PostgresAuthentication>, confirmation: &str, destination: String,
    ) -> Result<PostgresBackupReport> {
        let session = self.session(id)?;
        if session.monitor_of.is_some() {
            return Err("데이터베이스 작업 공간에서 백업을 시작하세요.".into());
        }
        let request = Uuid::parse_str(request).map_err(|_| "올바른 백업 요청 ID가 필요합니다.")?;
        let job = ArchiveJob::start(Arc::clone(&session), request)?;
        self.authorize(&session.profile, confirmation).await?;
        let password = self.resolve_password(&session.profile, authentication.into()).await?;
        job.check()?;
        let source = timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let tx = client.build_transaction().read_only(true).start().await.map_err(pg_error)?;
            let row = tx.query_one("SELECT pg_catalog.current_setting('server_version_num')::integer", &[]).await.map_err(pg_error)?;
            let major = u32::try_from(field::<i32>(&row, 0)? / 10_000).map_err(|_| "PostgreSQL 서버 버전을 확인할 수 없습니다.")?;
            let selection = match target {
                PostgresBackupTarget::Database => None,
                PostgresBackupTarget::Schema { schema } => {
                    let row = tx.query_opt(
                        "SELECT nspname::text FROM pg_catalog.pg_namespace WHERE oid::bigint = $1
                         AND nspname !~ '^pg_' AND nspname <> 'information_schema'
                         AND pg_catalog.has_schema_privilege(oid, 'USAGE')", &[&schema],
                    ).await.map_err(pg_error)?.ok_or("백업할 수 있는 PostgreSQL 스키마를 찾을 수 없습니다.")?;
                    Some(("--schema", quote_identifier(&field::<String>(&row, 0)?)))
                }
                PostgresBackupTarget::Table { object } => {
                    let relation = catalog::relation(&tx, object).await?;
                    if relation.kind != "table" {
                        return Err("일반 테이블은 개별 백업할 수 있습니다. 파티션 테이블은 스키마 또는 전체 DB에 포함하세요.".into());
                    }
                    Some(("--table", format!("{}.{}", quote_identifier(&relation.schema), quote_identifier(&relation.name))))
                }
            };
            tx.commit().await.map_err(pg_error)?;
            Ok::<_, String>(backup::Source { major, selection, tunnel_port: session.tunnel.as_ref().map(|route| route.endpoint().port) })
        }).await.map_err(|_| "백업 원본을 확인하는 시간이 초과되었습니다.")??;

        let store = self.store.clone();
        tokio::task::spawn_blocking(move || {
            let profile = &job.session.profile;
            let mut result = backup::create(&profile.settings, source, password, contents, destination, || job.check());
            let correlation_id = request.to_string();
            let audit_warning = store.connect().and_then(|db| insert_audit(&db, AuditRecord {
                correlation_id: &correlation_id, operation: "postgres.backup", project_id: Some(&profile.project_id),
                profile_id: Some(&profile.id), environment: Some(&profile.settings.environment), object_name: None,
                outcome: if result.is_ok() { "succeeded" } else { "failed" }, affected_count: None,
            })).is_err();
            if let Ok(report) = &mut result { report.audit_warning = audit_warning; }
            result
        }).await.map_err(|_| "PostgreSQL 백업 결과를 확인할 수 없습니다.")?
    }

    pub fn cancel_archive_job(&self, id: &str, request: &str) -> Result<bool> {
        let session = self.session(id)?;
        let request = Uuid::parse_str(request).map_err(|_| "올바른 백업 요청 ID가 필요합니다.")?;
        let running = session.archive_job.lock().map_err(|_| "아카이브 작업 상태를 확인할 수 없습니다.")?;
        if let Some((_, cancelled)) = running.as_ref().filter(|(id, _)| *id == request) {
            cancelled.store(true, Ordering::Relaxed);
            return Ok(true);
        }
        Ok(false)
    }

    pub async fn preview_restore(&self, id: &str, request: &str, source: String, database: String) -> Result<PostgresRestorePreview> {
        let session = self.session(id)?;
        if session.monitor_of.is_some() {
            return Err("데이터베이스 작업 공간에서 복원을 시작하세요.".into());
        }
        let request = Uuid::parse_str(request).map_err(|_| "올바른 복원 요청 ID가 필요합니다.")?;
        let job = Arc::new(ArchiveJob::start(Arc::clone(&session), request)?);
        session.restore_plan.lock().map_err(|_| "복원 미리보기 상태를 확인할 수 없습니다.")?.take();
        let database = database.trim().to_owned();
        if database.is_empty() || database.len() > 1024 || database.chars().any(char::is_control) {
            return Err("새 데이터베이스 이름을 확인하세요.".into());
        }
        let (version, major) = timeout(QUERY_TIMEOUT, async {
            let client = session.client.lock().await;
            let row = client.query_one(
                "SELECT pg_catalog.current_setting('server_version'),
                        pg_catalog.current_setting('server_version_num')::integer,
                        rolcreatedb OR rolsuper,
                        EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname::text = $1),
                        pg_catalog.octet_length(pg_catalog.convert_to($1, pg_catalog.current_setting('server_encoding')::name))
                            <= pg_catalog.current_setting('max_identifier_length')::integer
                 FROM pg_catalog.pg_roles WHERE rolname = current_user", &[&database],
            ).await.map_err(pg_error)?;
            if !field::<bool>(&row, 2)? { return Err("새 DB를 만들 수 있는 CREATEDB 권한이 필요합니다.".into()); }
            if field::<bool>(&row, 3)? { return Err("이미 같은 이름의 데이터베이스가 있습니다.".into()); }
            if !field::<bool>(&row, 4)? { return Err("서버가 허용하는 길이에 맞춰 새 DB 이름을 줄이세요.".into()); }
            let major = u32::try_from(field::<i32>(&row, 1)? / 10_000).map_err(|_| "PostgreSQL 서버 버전을 확인할 수 없습니다.")?;
            Ok::<_, String>((field::<String>(&row, 0)?, major))
        }).await.map_err(|_| "복원 대상을 확인하는 시간이 초과되었습니다.")??;
        let worker = Arc::clone(&job);
        let plan = tokio::task::spawn_blocking(move || restore::preview(&worker.session.profile.settings, source, database, version, major, || worker.check()))
            .await.map_err(|_| "복원 미리보기를 가져올 수 없습니다.")??;
        job.check()?;
        let preview = plan.preview.clone();
        let token = plan.token;
        *session.restore_plan.lock().map_err(|_| "복원 미리보기 상태를 확인할 수 없습니다.")? = Some(plan);
        let session = Arc::downgrade(&session);
        tokio::spawn(async move {
            tokio::time::sleep(restore::PREVIEW_TTL).await;
            if let Some(session) = session.upgrade() { clear_restore_plan(&session, token); }
        });
        Ok(preview)
    }

    pub fn discard_restore(&self, id: &str, token: &str) -> Result<()> {
        let session = self.session(id)?;
        let token = Uuid::parse_str(token).map_err(|_| "올바른 복원 미리보기가 필요합니다.")?;
        clear_restore_plan(&session, token);
        Ok(())
    }

    pub async fn apply_restore(
        &self, id: &str, request: &str, token: &str, database_confirmation: &str,
        trusted: bool, authentication: impl Into<PostgresAuthentication>, confirmation: &str,
    ) -> Result<PostgresRestoreReport> {
        let session = self.session(id)?;
        let request = Uuid::parse_str(request).map_err(|_| "올바른 복원 요청 ID가 필요합니다.")?;
        let token = Uuid::parse_str(token).map_err(|_| "복원을 다시 미리 보세요.")?;
        let job = Arc::new(ArchiveJob::start(Arc::clone(&session), request)?);
        if !trusted { return Err("백업의 출처와 실행 권한을 확인하세요.".into()); }
        let tls = self.authorize(&session.profile, confirmation).await?;
        let password = self.resolve_password(&session.profile, authentication.into()).await?;
        let plan = {
            let mut plan = session.restore_plan.lock().map_err(|_| "복원 미리보기 상태를 확인할 수 없습니다.")?;
            let preview = plan.as_ref().filter(|item| item.token == token && item.expires > Instant::now())
                .ok_or("복원 미리보기가 만료되었거나 사용되었습니다. 다시 미리 보세요.")?;
            if preview.preview.database != database_confirmation {
                return Err("미리보기와 같은 새 DB 이름을 입력하세요.".into());
            }
            plan.take().ok_or("복원을 다시 미리 보세요.")?
        };
        let database = plan.preview.database.clone();
        let sha256 = plan.preview.sha256.clone();
        let settings = &session.profile.settings;
        let port = session.tunnel.as_ref().map(|route| route.endpoint().port);
        let password = Arc::new(password);
        let result = async {
            job.check()?;
            let (client, driver) = restore_client(settings, &password, session.tunnel.as_ref(), tls.clone(), &settings.database, true).await?;
            job.check()?;
            let exists = timeout(QUERY_TIMEOUT, client.query_one(
                "SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_database WHERE datname::text = $1)", &[&database],
            )).await.map_err(|_| "복원 대상 이름을 확인하는 시간이 초과되었습니다.")?.map_err(pg_error)?;
            if field::<bool>(&exists, 0)? { return Err("이미 같은 이름의 데이터베이스가 있습니다.".into()); }
            // The restore tool connects separately. A unique DB name prevents it from writing to
            // a similarly named database if DNS or a proxy routes it to a different instance.
            let staging = format!("stackport_restore_{}", Uuid::new_v4().simple());
            let staging_identifier = quote_identifier(&staging);
            let create = format!("CREATE DATABASE {staging_identifier} TEMPLATE template0 ALLOW_CONNECTIONS false");
            job.check()?;
            timeout(Duration::from_secs(65), client.batch_execute(&create)).await
                .map_err(|_| format!("임시 DB '{staging}' 생성 응답이 지연되었습니다. 서버에서 생성 여부를 확인하세요."))?
                .map_err(|error| {
                    if error.is_closed() { format!("임시 DB '{staging}'의 생성 결과를 확인할 수 없습니다. 서버에서 생성 여부를 확인하세요.") }
                    else { pg_error(error) }
                })?;
            job.check().map_err(|error| format!("임시 DB '{staging}'의 상태를 확인하세요. {error}"))?;
            let enable = format!("REVOKE CONNECT ON DATABASE {staging_identifier} FROM PUBLIC; ALTER DATABASE {staging_identifier} ALLOW_CONNECTIONS true");
            timeout(QUERY_TIMEOUT, client.batch_execute(&enable)).await
                .map_err(|_| format!("임시 DB '{staging}'의 접속 상태를 확인하세요."))?
                .map_err(|error| format!("임시 DB '{staging}'의 접속 상태를 확인하세요. {}", pg_error(error)))?;

            let worker = Arc::clone(&job);
            let worker_password = Arc::clone(&password);
            let worker_staging = staging.clone();
            let restored = tokio::task::spawn_blocking(move || {
                restore::apply(plan, &worker.session.profile.settings, &worker_password, &worker_staging, port, || worker.check())
            }).await.map_err(|_| "복원 도구의 종료 상태를 확인할 수 없습니다.".to_owned())
                .and_then(|result| result);
            restored.and_then(|()| job.check()).map_err(|error| {
                format!("임시 DB '{staging}'의 상태를 확인하세요. {error}")
            })?;

            let rename = format!("ALTER DATABASE {staging_identifier} RENAME TO {}", quote_identifier(&database));
            timeout(QUERY_TIMEOUT, client.batch_execute(&rename)).await
                .map_err(|_| format!("복원 후 이름 변경 결과를 확인할 수 없습니다. '{staging}' 및 '{database}' 상태를 확인하세요."))?
                .map_err(|error| {
                    if error.is_closed() {
                        format!("복원 후 이름 변경 결과를 확인할 수 없습니다. '{staging}' 및 '{database}' 상태를 확인하세요.")
                    } else if error.code().is_some_and(|code| code.code() == "42P04") {
                        format!("이미 같은 이름의 데이터베이스가 있습니다. 복원한 임시 DB는 '{staging}'입니다.")
                    } else {
                        format!("복원한 임시 DB는 '{staging}'입니다. {}", pg_error(error))
                    }
                })?;
            drop(client);
            drop(driver);

            let tables = async {
                let (client, _driver) = restore_client(settings, &password, session.tunnel.as_ref(), tls, &database, false).await?;
                let row = timeout(QUERY_TIMEOUT, client.query_one(
                    "SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                     WHERE c.relkind IN ('r','p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'", &[],
                )).await.map_err(|_| "복원 DB의 테이블을 확인하는 시간이 초과되었습니다.")?.map_err(pg_error)?;
                field::<i64>(&row, 0)
            }.await.ok();
            Ok::<_, String>(PostgresRestoreReport { database: database.clone(), sha256, tables, audit_warning: false })
        }.await;
        let store = self.store.clone();
        let profile = session.profile.clone();
        let outcome = if result.is_ok() { "succeeded" } else { "failed" };
        let audit_warning = !matches!(tokio::task::spawn_blocking(move || {
            store.connect().and_then(|db| insert_audit(&db, AuditRecord {
                correlation_id: &request.to_string(), operation: "postgres.restore", project_id: Some(&profile.project_id),
                profile_id: Some(&profile.id), environment: Some(&profile.settings.environment), object_name: Some(&database),
                outcome, affected_count: None,
            }))
        }).await, Ok(Ok(())));
        result.map(|mut report| { report.audit_warning = audit_warning; report })
    }

    pub async fn begin_edit(
        &self,
        id: &str,
        object: i64,
        stamp: PostgresRowStamp,
        column: &str,
    ) -> Result<PostgresEditSession> {
        let session = self.edit_session(id)?;
        let mut pending = session.edit.lock().await;
        let (plan, response) = timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            edit::begin(&mut client, object, stamp, column).await
        })
        .await
        .map_err(|_| "편집할 행을 읽는 시간이 초과되었습니다.")??;
        let token = plan.token;
        *pending = Some(plan);
        let session = Arc::downgrade(&session);
        tokio::spawn(async move {
            tokio::time::sleep(edit::LIFETIME).await;
            if let Some(session) = session.upgrade() {
                let mut pending = session.edit.lock().await;
                if pending.as_ref().is_some_and(|plan| plan.token == token) {
                    pending.take();
                }
            }
        });
        Ok(response)
    }

    pub async fn preview_edit(
        &self,
        id: &str,
        token: &str,
        input: PostgresEditInput,
    ) -> Result<PostgresEditPreview> {
        self.preview_changes(id, token, |plan| {
            vec![PostgresCellChange {
                column: plan.first_column(),
                input,
            }]
        })
        .await?
        .single()
    }

    pub async fn open_edit_field(
        &self,
        id: &str,
        token: &str,
        column: &str,
    ) -> Result<PostgresEditField> {
        let session = self.edit_session(id)?;
        let mut pending = session.edit.lock().await;
        let token = edit_token(token)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let plan = checked_edit(&mut pending, token)?;
            edit::open_field(&mut client, plan, column).await
        })
        .await
        .map_err(|_| "편집할 열을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn preview_row_edit(
        &self,
        id: &str,
        token: &str,
        changes: Vec<PostgresCellChange>,
    ) -> Result<PostgresRowEditPreview> {
        self.preview_changes(id, token, |_| changes).await
    }

    async fn preview_changes(
        &self,
        id: &str,
        token: &str,
        inputs: impl FnOnce(&edit::Plan) -> Vec<PostgresCellChange>,
    ) -> Result<PostgresRowEditPreview> {
        let session = self.edit_session(id)?;
        let mut pending = session.edit.lock().await;
        let plan = checked_edit(&mut pending, edit_token(token)?)?;
        plan.clear_preview();
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            if plan.created.elapsed() >= edit::LIFETIME {
                return Err(edit::EXPIRED.into());
            }
            let changes = inputs(plan);
            edit::preview(&mut client, plan, changes).await
        })
        .await
        .map_err(|_| "변경 미리보기 시간이 초과되었습니다.")?
    }

    pub async fn apply_edit(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<PostgresEditOutcome> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        if session.profile.settings.environment == "PROD" && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        let mut pending = session.edit.lock().await;
        if !checked_edit(&mut pending, token)?.approved(edit_token(approval)?) {
            return Err("현재 변경 내용을 다시 미리 보세요.".into());
        }
        let mut client = timeout(QUERY_TIMEOUT, session.client.lock())
            .await
            .map_err(|_| "연결에서 실행 중인 작업이 끝난 뒤 다시 시도하세요.")?;
        checked_edit(&mut pending, token)?;
        let plan = pending.take().ok_or(edit::EXPIRED)?;
        let outcome = edit::apply(&mut client, &self.store, &session.profile, plan).await?;
        if matches!(outcome, PostgresEditOutcome::Unknown) {
            session.connection.abort();
        }
        Ok(outcome)
    }

    pub async fn cancel_edit(&self, id: &str, token: &str) -> Result<()> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        let mut pending = session.edit.lock().await;
        if pending.as_ref().is_some_and(|plan| plan.token == token) {
            pending.take();
        }
        Ok(())
    }

    pub async fn begin_grid_edit(
        &self,
        id: &str,
        object: i64,
        stamps: Vec<PostgresRowStamp>,
    ) -> Result<grid_update::PostgresGridEditSession> {
        let session = self.edit_session(id)?;
        let mut pending = session.grid_update.lock().await;
        let (plan, response) = timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            grid_update::begin(&mut client, object, stamps).await
        })
        .await
        .map_err(|_| "편집할 행을 읽는 시간이 초과되었습니다.")??;
        let token = plan.token;
        *pending = Some(plan);
        let session = Arc::downgrade(&session);
        tokio::spawn(async move {
            tokio::time::sleep(edit::LIFETIME).await;
            if let Some(session) = session.upgrade() {
                let mut pending = session.grid_update.lock().await;
                if pending.as_ref().is_some_and(|plan| plan.token == token) {
                    pending.take();
                }
            }
        });
        Ok(response)
    }

    pub async fn open_grid_edit_column(
        &self,
        id: &str,
        token: &str,
        column: &str,
    ) -> Result<Vec<Option<PostgresEditField>>> {
        let session = self.edit_session(id)?;
        let mut pending = session.grid_update.lock().await;
        let token = edit_token(token)?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let plan = checked_grid_edit(&mut pending, token)?;
            grid_update::open_column(&mut client, plan, column).await
        })
        .await
        .map_err(|_| "편집할 열을 읽는 시간이 초과되었습니다.")?
    }

    pub async fn preview_grid_edit(
        &self,
        id: &str,
        token: &str,
        changes: Vec<grid_update::PostgresGridEditChange>,
    ) -> Result<grid_update::PostgresGridEditPreview> {
        let session = self.edit_session(id)?;
        let mut pending = session.grid_update.lock().await;
        let token = edit_token(token)?;
        checked_grid_edit(&mut pending, token)?.clear_preview();
        timeout(grid_update::TIME_LIMIT, async {
            let mut client = session.client.lock().await;
            let plan = checked_grid_edit(&mut pending, token)?;
            grid_update::preview(&mut client, plan, changes).await
        })
        .await
        .map_err(|_| "변경 미리보기 시간이 초과되었습니다.")?
    }

    pub async fn apply_grid_edit(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<grid_update::PostgresGridEditOutcome> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        if session.profile.settings.environment == "PROD" && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        let mut pending = session.grid_update.lock().await;
        if !checked_grid_edit(&mut pending, token)?.approved(edit_token(approval)?) {
            return Err("현재 변경 내용을 다시 미리 보세요.".into());
        }
        let mut client = timeout(QUERY_TIMEOUT, session.client.lock())
            .await
            .map_err(|_| "연결에서 실행 중인 작업이 끝난 뒤 다시 시도하세요.")?;
        checked_grid_edit(&mut pending, token)?;
        let plan = pending.take().ok_or(edit::EXPIRED)?;
        let outcome = grid_update::apply(&mut client, &self.store, &session.profile, plan).await?;
        if matches!(outcome, grid_update::PostgresGridEditOutcome::Unknown) {
            session.connection.abort();
        }
        Ok(outcome)
    }

    pub async fn cancel_grid_edit(&self, id: &str, token: &str) -> Result<()> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        let mut pending = session.grid_update.lock().await;
        if pending.as_ref().is_some_and(|plan| plan.token == token) {
            pending.take();
        }
        Ok(())
    }

    pub async fn begin_row_change(
        &self,
        id: &str,
        object: i64,
        change: row_edit::PostgresRowChange,
    ) -> Result<RowChangeSession> {
        let session = self.edit_session(id)?;
        let mut pending = session.row_edit.lock().await;
        let (plan, response) = timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            row_edit::begin(&mut client, object, change).await
        })
        .await
        .map_err(|_| "행 작업 정보를 읽는 시간이 초과되었습니다.")??;
        let token = plan.token;
        *pending = Some(plan);
        expire_row_plan(&session, token);
        Ok(response)
    }

    pub async fn preview_row_insert(
        &self,
        id: &str,
        token: &str,
        changes: Vec<PostgresCellChange>,
    ) -> Result<RowChangePreview> {
        let session = self.edit_session(id)?;
        let mut pending = session.row_edit.lock().await;
        let token = edit_token(token)?;
        checked_row_change(&mut pending, token)?.clear_insert_preview()?;
        timeout(QUERY_TIMEOUT, async {
            let mut client = session.client.lock().await;
            let plan = checked_row_change(&mut pending, token)?;
            row_edit::preview(&mut client, plan, changes).await
        })
        .await
        .map_err(|_| "행 추가 미리보기 시간이 초과되었습니다.")?
    }

    pub async fn apply_row_change(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<row_edit::PostgresRowChangeOutcome> {
        self.apply_row_plan(id, token, approval, confirmation, false)
            .await
    }

    pub async fn preview_row_paste(
        &self,
        id: &str,
        token: &str,
        columns: Vec<String>,
        rows: Vec<Vec<PostgresCellChange>>,
    ) -> Result<RowPastePreview> {
        let session = self.edit_session(id)?;
        let mut pending = session.row_edit.lock().await;
        let token = edit_token(token)?;
        let plan = checked_row_change(&mut pending, token)?;
        if plan.sqlite_transfer {
            return Err("SQLite 원본에서 전송 미리보기를 다시 여세요.".into());
        }
        plan.clear_paste_preview()?;
        let deadline = plan.batch_preview_timeout(QUERY_TIMEOUT);
        timeout(deadline, async {
            let mut client = session.client.lock().await;
            let plan = checked_row_change(&mut pending, token)?;
            row_edit::paste::preview(&mut client, plan, columns, rows).await
        })
        .await
        .map_err(|_| "여러 행의 미리보기 시간이 초과되었습니다.")?
    }

    pub async fn preview_sqlite_transfer(
        &self, id: &str, token: &str, input: super::SqlitePostgresTransferInput,
    ) -> Result<super::SqlitePostgresTransferPreview> {
        let session = self.edit_session(id)?;
        let mut pending = session.row_edit.lock().await;
        let token = edit_token(token)?;
        let plan = checked_row_change(&mut pending, token)?;
        if !plan.sqlite_transfer {
            return Err("SQLite 데이터 전송 세션을 다시 여세요.".into());
        }
        plan.clear_paste_preview()?;
        let store = self.store.clone();
        timeout(Duration::from_secs(30), async {
            let source = tokio::task::spawn_blocking(move || row_edit::sqlite_transfer::read_source(&store, input))
                .await.map_err(|_| "SQLite 원본을 읽지 못했습니다.")??;
            let mut client = session.client.lock().await;
            let plan = checked_row_change(&mut pending, token)?;
            row_edit::sqlite_transfer::preview(&mut client, plan, source).await
        }).await.map_err(|_| "SQLite 데이터 전송 검토 시간이 초과되었습니다.")?
    }

    pub async fn preview_sqlite_create_transfer(
        &self, id: &str, input: super::SqlitePostgresCreateInput,
    ) -> Result<super::SqlitePostgresCreatePreview> {
        use row_edit::sqlite_transfer::create;
        let session = self.edit_session(id)?;
        let mut pending = session.row_edit.lock().await;
        pending.take();
        let store = self.store.clone();
        let (preview, plan) = timeout(Duration::from_secs(30), async {
            let draft = tokio::task::spawn_blocking(move || create::read_draft(&store, input))
                .await.map_err(|_| "SQLite 원본을 읽지 못했습니다.")??;
            let mut client = session.client.lock().await;
            create::preview(&mut client, draft).await
        }).await.map_err(|_| "새 테이블의 전송 검토 시간이 초과되었습니다.")??;
        if let Some(plan) = plan {
            let token = plan.token;
            *pending = Some(plan);
            expire_row_plan(&session, token);
        }
        Ok(preview)
    }

    pub async fn apply_row_paste(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
    ) -> Result<row_edit::PostgresRowChangeOutcome> {
        self.apply_row_plan(id, token, approval, confirmation, true)
            .await
    }

    async fn apply_row_plan(
        &self,
        id: &str,
        token: &str,
        approval: &str,
        confirmation: &str,
        paste: bool,
    ) -> Result<row_edit::PostgresRowChangeOutcome> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        if session.profile.settings.environment == "PROD" && confirmation != "PROD" {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
        }
        let mut pending = session.row_edit.lock().await;
        let plan = checked_row_change(&mut pending, token)?;
        if plan.is_paste() != paste || !plan.approved(edit_token(approval)?) {
            return Err("현재 행 작업을 다시 미리 보세요.".into());
        }
        let mut client = timeout(QUERY_TIMEOUT, session.client.lock())
            .await
            .map_err(|_| "연결에서 실행 중인 작업이 끝난 뒤 다시 시도하세요.")?;
        checked_row_change(&mut pending, token)?;
        let plan = pending.take().ok_or(edit::EXPIRED)?;
        let outcome = row_edit::apply(&mut client, &self.store, &session.profile, plan).await?;
        if matches!(outcome, row_edit::PostgresRowChangeOutcome::Unknown) {
            session.connection.abort();
        }
        Ok(outcome)
    }

    pub async fn cancel_row_change(&self, id: &str, token: &str) -> Result<()> {
        let session = self.edit_session(id)?;
        let token = edit_token(token)?;
        let mut pending = session.row_edit.lock().await;
        if pending.as_ref().is_some_and(|plan| plan.token == token) {
            pending.take();
        }
        Ok(())
    }

    fn edit_session(&self, id: &str) -> Result<Arc<Session>> {
        let session = self.session(id)?;
        if !session.grid_edit {
            return Err("연결할 때 데이터 그리드 편집을 허용하세요.".into());
        }
        Ok(session)
    }

    pub fn export_progress(&self, id: &str, request: &str) -> Result<Option<u64>> {
        let request = Uuid::parse_str(request).map_err(|_| "SQL 실행 요청 ID를 확인하세요.")?;
        match self.session(id) {
            Ok(session) => sql::RunningSql::export_progress(&session.running_sql, request),
            Err(_) => Ok(None),
        }
    }

    pub fn cancel_sql(&self, id: &str, request: &str) -> Result<bool> {
        let request = Uuid::parse_str(request).map_err(|_| "SQL 실행 요청 ID를 확인하세요.")?;
        let session = self.session(id)?;
        sql::RunningSql::cancel(&session.running_sql, request)
    }
}

fn checked_edit(pending: &mut Option<edit::Plan>, token: Uuid) -> Result<&mut edit::Plan> {
    pending
        .as_mut()
        .filter(|plan| plan.token == token && plan.created.elapsed() < edit::LIFETIME)
        .ok_or_else(|| edit::EXPIRED.into())
}

fn checked_grid_edit(
    pending: &mut Option<grid_update::Plan>,
    token: Uuid,
) -> Result<&mut grid_update::Plan> {
    pending.as_mut()
        .filter(|plan| plan.token == token && plan.created.elapsed() < edit::LIFETIME)
        .ok_or_else(|| edit::EXPIRED.into())
}

fn expire_row_plan(session: &Arc<Session>, token: Uuid) {
    let session = Arc::downgrade(session);
    tokio::spawn(async move {
        tokio::time::sleep(edit::LIFETIME).await;
        if let Some(session) = session.upgrade() {
            let mut pending = session.row_edit.lock().await;
            if pending.as_ref().is_some_and(|plan| plan.token == token) {
                pending.take();
            }
        }
    });
}

fn checked_row_change(
    pending: &mut Option<row_edit::Plan>,
    token: Uuid,
) -> Result<&mut row_edit::Plan> {
    pending
        .as_mut()
        .filter(|plan| plan.active(token))
        .ok_or_else(|| edit::EXPIRED.into())
}

fn edit_token(token: &str) -> Result<Uuid> {
    Uuid::parse_str(token).map_err(|_| edit::EXPIRED.into())
}

async fn server_info(
    session: &Session,
    id: String,
    endpoint: Option<LocalTunnelEndpoint>,
) -> Result<PostgresSessionInfo> {
    let client = session.client.lock().await;
    let row = client.query_one(
        "SELECT pg_catalog.current_setting('server_version'), current_database()::text, current_user::text,
                pg_catalog.current_setting('server_encoding'), pg_catalog.current_setting('TimeZone'), pg_catalog.current_setting('transaction_read_only'),
                pg_catalog.pg_backend_pid()", &[],
    ).await.map_err(pg_error)?;
    if field::<String>(&row, 5)? != "on" {
        return Err("서버에서 읽기 전용 설정을 확인할 수 없습니다.".into());
    }
    session.backend_pid.set(field(&row, 6)?).map_err(|_| "PostgreSQL 서버 식별 정보를 중복 수신했습니다.")?;
    Ok(PostgresSessionInfo {
        id,
        version: field(&row, 0)?,
        database: field(&row, 1)?,
        username: field(&row, 2)?,
        encoding: field(&row, 3)?,
        timezone: field(&row, 4)?,
        tunnel_id: endpoint.as_ref().map(|route| route.id.clone()),
        tunnel: endpoint.map(|route| route.name),
        grid_edit: session.grid_edit,
        credential_warning: None,
    })
}

fn record_count_sql(
    target: &catalog::Relation,
    columns: &[String],
    clauses: TableQueryClauses,
) -> Result<(String, Vec<Value>)> {
    clauses.validate_saved(false)?;
    clauses.validate_sort(|name| columns.iter().any(|column| column == name))?;
    let (from, values) = browse_source(
        &target.schema,
        &target.name,
        columns,
        &[],
        &clauses.without_sort(),
    )?;
    Ok((format!("SELECT pg_catalog.count(*){from}"), values))
}

fn browse_source(
    schema: &str,
    name: &str,
    column_names: &[String],
    primary_key_columns: &[String],
    query: &TableQueryClauses,
) -> Result<(String, Vec<Value>)> {
    let table = quote_identifier(name);
    let mut values = Vec::new();
    let suffix = query.suffix(
        crate::table_query::TableQueryDialect::Postgres,
        &table,
        column_names.iter().map(String::as_str),
        primary_key_columns.iter().map(String::as_str),
        |_, value, _| {
            let value = value.text();
            bounded_filter_text(value)?;
            values.push(Value::Text {
                value: Zeroizing::new(value.to_owned()),
            });
            Ok(format!("${}", values.len()))
        },
    )?;
    let from = format!("\nFROM {}.{table}{suffix}", quote_identifier(schema));
    Ok((from, values))
}

async fn browse_rows(
    tx: &tokio_postgres::Transaction<'_>,
    sql: &str,
    values: &[Value],
) -> Result<(Vec<Row>, Vec<u32>)> {
    let statement =
        tx.prepare(sql)
            .await
            .map_err(|error| match error.code().map(|code| code.code()) {
                Some("42883" | "42P18" | "42804") => {
                    "선택한 열에서 해당 필터 또는 정렬을 사용할 수 없습니다.".into()
                }
                _ => pg_error(error),
            })?;
    let portal = tx
        .bind_raw(&statement, values.iter())
        .await
        .map_err(|error| match error.code().map(|code| code.code()) {
            Some(code) if code.starts_with("22") => "필터 값의 형식이나 범위를 확인하세요.".into(),
            _ => pg_error(error),
        })?;
    let result = tx.query_portal(&portal, 0).await.map_err(pg_error)?;
    let parameter_types = statement.params().iter().map(|ty| ty.oid()).collect();
    Ok((result, parameter_types))
}

async fn browse(
    session: &Session,
    object: i64,
    row_page: u32,
    column_page: u32,
    query: TableQueryClauses,
    layout: PostgresGridLayout,
) -> Result<PostgresPage> {
    let mut client = session.client.lock().await;
    let tx = client
        .build_transaction()
        .read_only(true)
        .isolation_level(IsolationLevel::RepeatableRead)
        .start()
        .await
        .map_err(pg_error)?;
    let catalog::Relation { schema, name, kind } = catalog::relation(&tx, object).await?;
    let (edit_table, edit_reason) = if session.grid_edit {
        match edit::access(&tx, object, kind).await? {
            edit::Access::Allowed(table) => {
                let reason = table.update_reason();
                (Some(table), reason)
            }
            edit::Access::Blocked(reason) => (None, Some(reason)),
        }
    } else {
        (None, None)
    };
    let row_update = edit_table.is_some() && edit_reason.is_none();
    let row_insert = edit_table
        .as_ref()
        .is_some_and(edit::EditTable::allow_insert);
    let row_paste = edit_table
        .as_ref()
        .is_some_and(edit::EditTable::allow_paste);
    let row_delete = edit_table
        .as_ref()
        .is_some_and(edit::EditTable::allow_delete);
    let row_delete_reason = edit_table.as_ref().and_then(edit::EditTable::delete_reason);
    let stamp_table = edit_table
        .as_ref()
        .filter(|_| edit_reason.is_none() || row_delete);
    let details = tx.query(
        "SELECT a.attname::text, pg_catalog.format_type(a.atttypid, a.atttypmod), a.attnotnull, pk.position, a.atttypid::bigint
         FROM pg_catalog.pg_attribute a
         LEFT JOIN LATERAL (
           SELECT k.ordinality::integer AS position FROM pg_catalog.pg_index i
           CROSS JOIN pg_catalog.unnest(i.indkey::smallint[]) WITH ORDINALITY AS k(attnum, ordinality)
           WHERE i.indrelid = a.attrelid AND i.indisprimary AND k.ordinality <= i.indnkeyatts AND k.attnum = a.attnum
         ) pk ON true
         WHERE a.attrelid::bigint = $1 AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum", &[&object],
    ).await.map_err(pg_error)?;
    let all_columns: Vec<Column> = details
        .iter()
        .map(|row| {
            let name: String = field(row, 0)?;
            Ok(Column {
                editable: edit_table
                    .as_ref()
                    .is_some_and(|table| table.editable(&name)),
                name,
                data_type: field(row, 1)?,
                not_null: field(row, 2)?,
                primary_key_position: field(row, 3)?,
                value_kind: ValueKind::for_type(field(row, 4)?),
            })
        })
        .collect::<Result<_>>()?;
    let total_columns = all_columns.len();
    let primary_key_columns = primary_key_columns(&all_columns);
    let primary_key_order = !primary_key_columns.is_empty();
    let column_names: Vec<_> = all_columns
        .iter()
        .map(|column| column.name.clone())
        .collect();
    let table = quote_identifier(&name);
    let (from, values) = browse_source(&schema, &name, &column_names, &primary_key_columns, &query)?;
    let column_view = layout.page(&column_names, column_page, COLUMN_SIZE)?;
    let mut columns: Vec<_> = column_view
        .indices
        .iter()
        .map(|&index| all_columns[index].clone())
        .collect();
    let mut projection = if columns.is_empty() {
        "NULL::pg_catalog.text".into()
    } else {
        columns
            .iter()
            .map(|column| {
                let field = format!("{table}.{}", quote_identifier(&column.name));
                column.value_kind.map_or_else(
                    || value::grid_text(&field),
                    |kind| kind.grid_preview(&field),
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    // Keep the server-side projection (including privilege checks) intact,
    // but never offer a link to an original value for a protected column.
    for column in &mut columns {
        if ColumnMask::current().matches(&column.name) {
            column.value_kind = None;
        }
    }
    let include_value_rows = columns.iter().any(|column| column.value_kind.is_some())
        && value::supports_row(&tx, object, kind).await?;
    if include_value_rows {
        projection.push_str(", ");
        projection.push_str(PostgresValueRow::PROJECTION);
    }
    if let Some(table) = stamp_table {
        projection.push_str(", ");
        projection.push_str(&table.row_projection());
    }
    let row_offset = offset(row_page, ROW_SIZE);
    let sql = format!("SELECT {projection}{from}\nLIMIT 101 OFFSET {row_offset}");
    let (result, parameter_types) = browse_rows(&tx, &sql, &values).await?;
    let has_next = result.len() > ROW_SIZE;
    let rows = preview_rows(&result, columns.iter().map(|column| column.name.as_str()))?;
    let value_rows = if include_value_rows {
        Some(
            result
                .iter()
                .take(ROW_SIZE)
                .map(|row| PostgresValueRow::from_row(row, columns.len()))
                .collect::<Result<_>>()?,
        )
    } else {
        None
    };
    let edit_offset = columns.len()
        + if include_value_rows {
            PostgresValueRow::FIELD_COUNT
        } else {
            0
        };
    let row_stamps = if let Some(table) = stamp_table {
        Some(
            result
                .iter()
                .take(ROW_SIZE)
                .map(|row| table.stamp(row, edit_offset))
                .collect::<Result<_>>()?,
        )
    } else {
        None
    };
    tx.commit().await.map_err(pg_error)?;
    Ok(PostgresPage {
        schema,
        name,
        kind,
        columns,
        rows,
        total_columns,
        visible_columns: column_view.visible_count,
        pinned_columns: column_view.pinned_count,
        has_next_columns: column_view.has_next,
        has_next,
        primary_key_order,
        primary_key_columns,
        column_names,
        source: format!("SELECT *{from}"),
        parameter_types,
        row_stamps,
        value_rows,
        edit_reason,
        row_update,
        row_insert,
        row_paste,
        row_delete,
        row_delete_reason,
    })
}

pub(super) fn preview_rows<'a>(
    result: &[Row],
    names: impl Iterator<Item = &'a str>,
) -> Result<Vec<Vec<Cell>>> {
    // The projection order can differ from the catalog (hidden or pinned
    // columns). Never inspect auxiliary tuple stamps or other trailing fields.
    let mask = ColumnMask::current();
    let masked: Vec<_> = names.map(|name| mask.matches(name)).collect();
    result
        .iter()
        .take(ROW_SIZE)
        .map(|row| preview_row(&masked, |index| field(row, index)))
        .collect()
}

fn preview_row(
    masked: &[bool],
    mut read: impl FnMut(usize) -> Result<Option<String>>,
) -> Result<Vec<Cell>> {
    masked
        .iter()
        .enumerate()
        .map(|(index, &masked)| {
            let mut value = if masked {
                Some(MASKED.into())
            } else {
                read(index)?
            };
            let mut truncated = false;
            if let Some(text) = value.as_mut() {
                if let Some((last, _)) = text.char_indices().nth(VALUE_LENGTH) {
                    text.truncate(last);
                    truncated = true;
                }
            }
            Ok(Cell {
                value,
                truncated,
                masked,
            })
        })
        .collect()
}

fn primary_key_columns(columns: &[Column]) -> Vec<String> {
    let mut keys: Vec<_> = columns
        .iter()
        .filter_map(|c| {
            c.primary_key_position
                .map(|position| (position, c.name.clone()))
        })
        .collect();
    keys.sort_unstable_by_key(|(position, _)| *position);
    keys.into_iter().map(|(_, name)| name).collect()
}

pub(super) fn kind(code: &str) -> Result<&'static str> {
    match code {
        "r" => Ok("table"),
        "p" => Ok("partitioned"),
        "v" => Ok("view"),
        "m" => Ok("materialized"),
        _ => Err("PostgreSQL 객체 유형을 읽을 수 없습니다.".into()),
    }
}

fn offset(page: u32, size: usize) -> i64 {
    i64::from(page) * size as i64
}

pub(super) fn field<T: for<'a> tokio_postgres::types::FromSql<'a>>(
    row: &Row,
    index: usize,
) -> Result<T> {
    row.try_get(index).map_err(pg_error)
}

pub(super) fn tls_connector(ca_path: Option<&str>) -> Result<TlsConnector> {
    crate::tls::verified_connector(ca_path, "PostgreSQL")
}

pub(super) fn connect_error(error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("28P01" | "28000") => "서버가 PostgreSQL 암호 또는 접속 권한을 거부했습니다.".into(),
        Some("3D000") => "서버에서 지정한 PostgreSQL 데이터베이스를 찾을 수 없습니다.".into(),
        Some(code) => format!("PostgreSQL 연결 설정이 거부되었습니다 (SQLSTATE {code})."),
        None => "PostgreSQL에 연결할 수 없습니다. 네트워크와 TLS 인증서의 호스트 이름·신뢰 체인을 확인하세요.".into(),
    }
}

pub(super) fn pg_error(error: tokio_postgres::Error) -> String {
    match error.code().map(|code| code.code()) {
        Some("42501") => "PostgreSQL이 조회 권한을 거부했습니다.".into(),
        Some("57014") => "PostgreSQL 조회가 중단되었거나 제한 시간을 초과했습니다.".into(),
        Some(code) => format!("PostgreSQL 조회에 실패했습니다 (SQLSTATE {code})."),
        None => "PostgreSQL 응답을 읽을 수 없습니다. 연결 상태를 확인하세요.".into(),
    }
}

#[cfg(test)]
mod mask_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn preview_uses_projected_column_order_and_skips_protected_values_and_stamps() {
        let mask = ColumnMask::new(&["email"]);
        let names = ["hidden".into(), "id".into(), "email".into(), "note".into()];
        let layout: PostgresGridLayout =
            serde_json::from_value(json!({"hidden": ["hidden"], "pinned": ["email"]})).unwrap();
        let page = layout.page(&names, 0, COLUMN_SIZE).unwrap();
        let protected: Vec<_> = page
            .indices
            .iter()
            .map(|&i| mask.matches(&names[i]))
            .collect();
        let row = preview_row(&protected, |index| match index {
            1 => Ok(Some("42".into())),
            2 => Ok(None),
            _ => panic!("unnecessary read"),
        })
        .unwrap();
        assert_eq!(
            serde_json::to_value(row).unwrap(),
            json!([
                {"value": MASKED, "masked": true, "truncated": false},
                {"value":"42", "truncated":false},
                {"value":null, "truncated":false}
            ])
        );
    }
}

#[cfg(test)]
mod record_count_tests {
    use super::*;
    use serde_json::json;

    fn target() -> catalog::Relation {
        catalog::Relation {
            schema: "a.b".into(),
            name: "order\"lines".into(),
            kind: "table",
        }
    }

    #[test]
    fn record_count_binds_the_browse_filter_without_order_or_page_bounds() {
        let target = target();
        let columns = ["id".into(), "고\"객".into()];
        let clauses = || {
            serde_json::from_value(json!({
                "filters": [
                    {"column": "id", "condition": {"kind": "between",
                        "from": {"kind": "integer", "value": "9007199254740993"},
                        "to": {"kind": "integer", "value": "9007199254740997"}}},
                    {"column": "고\"객", "condition": {"kind": "contains", "value": "O'Brien %_"}}
                ],
                "conjunction": "any",
                "sort": [{"column": "고\"객", "direction": "desc", "nulls": "last"}]
            }))
            .unwrap()
        };
        let (from, _) =
            browse_source(&target.schema, &target.name, &columns, &columns, &clauses()).unwrap();
        let (sql, values) = record_count_sql(&target, &columns, clauses()).unwrap();
        let (filtered, _) = from.split_once("\nORDER BY ").unwrap();
        assert_eq!(sql, format!("SELECT pg_catalog.count(*){filtered}"));
        assert!(sql.contains("FROM \"a.b\".\"order\"\"lines\""));
        assert!(sql.contains("BETWEEN $1 AND $2 OR pg_catalog.strpos("));
        assert!(sql.contains("\"고\"\"객\"::pg_catalog.text, $3) > 0"));
        assert!(!sql.contains("O'Brien"));
        let bound: Vec<_> = values
            .iter()
            .map(|value| match value {
                Value::Text { value } => value.as_str(),
                Value::Null => panic!("unexpected null"),
            })
            .collect();
        assert_eq!(
            bound,
            ["9007199254740993", "9007199254740997", "O'Brien %_"]
        );
    }

    #[test]
    fn record_count_checks_removed_columns_even_when_not_sorting() {
        for (filter, sort) in [("missing", "id"), ("id", "missing")] {
            let clauses = serde_json::from_value(json!({
                "filters": [{"column": filter, "condition": {"kind": "is_null"}}],
                "conjunction": "all",
                "sort": [{"column": sort, "direction": "asc", "nulls": "default"}]
            }))
            .unwrap();
            assert!(record_count_sql(&target(), &["id".into()], clauses).is_err());
        }
    }
}

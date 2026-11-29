use super::unix_now;
use crate::{credential_store as vault, db_error, Result, Store};
use reqwest::header::{HeaderValue, AUTHORIZATION};
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use url::{Host, Url};
use uuid::Uuid;
use zeroize::Zeroizing;

const VAULT_KIND: &str = "backup-webhook";
const TIMEOUT: Duration = Duration::from_secs(8);

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_webhook_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL CHECK(revision>0),
        workspace_path TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        token_id TEXT
    );
    INSERT OR IGNORE INTO backup_webhook_settings(id, revision, workspace_path, endpoint, enabled)
        VALUES (1, 1, '', '', 0);
    CREATE TABLE IF NOT EXISTS backup_webhook_deliveries (
        batch_id TEXT PRIMARY KEY NOT NULL REFERENCES backup_batches(id) ON DELETE CASCADE,
        settings_revision INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','sending','delivered','failed','unknown','skipped')),
        http_status INTEGER,
        finished_at INTEGER,
        message TEXT
    );
    CREATE INDEX IF NOT EXISTS backup_pending_webhook ON backup_webhook_deliveries(batch_id)
        WHERE status IN ('pending','sending');";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupWebhookWrite {
    revision: i64,
    endpoint: String,
    enabled: bool,
    token: Option<String>,
    #[serde(default)]
    clear_token: bool,
}

#[derive(Serialize)]
pub struct BackupWebhookSettings {
    revision: i64,
    endpoint: String,
    enabled: bool,
    token_supported: bool,
    token_saved: bool,
    warning: Option<String>,
}

struct Settings {
    revision: i64,
    workspace_path: String,
    endpoint: String,
    enabled: bool,
    token_id: Option<String>,
}

impl Settings {
    fn visible(self, workspace: &str, warning: Option<String>) -> BackupWebhookSettings {
        let owned = self.workspace_path == workspace;
        BackupWebhookSettings {
            revision: self.revision,
            endpoint: self.endpoint,
            enabled: owned && self.enabled,
            token_supported: cfg!(windows),
            token_saved: owned && self.token_id.is_some(),
            warning,
        }
    }
}

#[derive(Serialize)]
pub(super) struct Delivery {
    status: String,
    http_status: Option<u16>,
    finished_at: Option<i64>,
    message: Option<String>,
}

#[derive(Serialize)]
pub(super) struct BatchResult<'a> {
    pub(super) event: &'static str,
    pub(super) batch_id: &'a str,
    pub(super) status: &'a str,
    pub(super) started_at: i64,
    pub(super) finished_at: Option<i64>,
    pub(super) item_count: u32,
    pub(super) succeeded_count: u32,
    pub(super) not_selected_count: u32,
}

impl Store {
    pub fn backup_webhook_settings(&self) -> Result<BackupWebhookSettings> {
        let workspace = self.backup_workspace_path()?;
        Ok(read_settings(&self.connect()?)?.visible(&workspace, None))
    }

    pub fn save_backup_webhook_settings(
        &self,
        input: BackupWebhookWrite,
    ) -> Result<BackupWebhookSettings> {
        let token = input.token.map(Zeroizing::new);
        if input.clear_token && token.is_some() {
            return Err("토큰 저장과 삭제 중 하나를 선택하세요.".into());
        }
        let endpoint = if input.endpoint.trim().is_empty() && !input.enabled && token.is_none() {
            String::new()
        } else {
            approved_endpoint(&input.endpoint)?.to_string()
        };
        if let Some(token) = &token {
            token_header(token)?;
        }
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let current = read_settings(&tx)?;
        if current.revision != input.revision {
            return Err("다른 창에서 Webhook 설정을 변경했습니다. 최신 값을 불러오세요.".into());
        }
        let old_token = current
            .token_id
            .filter(|_| current.workspace_path == workspace);
        if old_token.is_some()
            && current.endpoint != endpoint
            && token.is_none()
            && !input.clear_token
        {
            return Err(
                "주소를 바꾸려면 새 토큰을 입력하거나 저장한 토큰 삭제를 선택하세요.".into(),
            );
        }
        let new_token = token.as_ref().map(|_| Uuid::new_v4().to_string());
        let target = new_token
            .as_ref()
            .map(|id| vault::target(self, VAULT_KIND, id))
            .transpose()?;
        let token_id = if input.clear_token {
            None
        } else {
            new_token.clone().or_else(|| old_token.clone())
        };
        let revision = current
            .revision
            .checked_add(1)
            .ok_or("Webhook 설정 버전이 유효하지 않습니다.")?;
        if let (Some(target), Some(token)) = (&target, &token) {
            vault::save(target, &vault::binding(&endpoint, "Webhook")?, token)?;
        }
        let update = tx.execute("UPDATE backup_webhook_settings SET revision=?1, workspace_path=?2, endpoint=?3, enabled=?4, token_id=?5 WHERE id=1",
            params![revision, workspace, endpoint, input.enabled, token_id],
        ).and_then(|_| tx.commit());
        if let Err(error) = update {
            if let Some(target) = target {
                let _ = vault::delete(&target);
            }
            return Err(db_error(error));
        }
        let warning = old_token
            .filter(|old| Some(old) != token_id.as_ref())
            .and_then(|id| {
                vault::target(self, VAULT_KIND, &id)
                    .and_then(|name| vault::delete(&name))
                    .err()
            });
        Ok(Settings {
            revision,
            workspace_path: workspace.clone(),
            endpoint,
            enabled: input.enabled,
            token_id,
        }
        .visible(&workspace, warning))
    }
}

fn approved_endpoint(input: &str) -> Result<Url> {
    let input = input.trim();
    if input.len() > 2048 {
        return Err("Webhook 주소는 2,048바이트 이하여야 합니다.".into());
    }
    let url = Url::parse(input).map_err(|_| "유효한 Webhook 주소를 입력하세요.")?;
    let loopback = matches!(url.host(), Some(Host::Ipv4(ip)) if ip.is_loopback())
        || matches!(url.host(), Some(Host::Ipv6(ip)) if ip.is_loopback());
    if url.host().is_none()
        || (url.scheme() != "https" && !(url.scheme() == "http" && loopback))
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("Webhook 주소는 사용자 정보·쿼리·프래그먼트가 없는 HTTPS 주소 또는 루프백 HTTP 주소여야 합니다.".into());
    }
    Ok(url)
}

fn token_header(token: &str) -> Result<HeaderValue> {
    if token.is_empty() || token.len() > 1024 || !token.bytes().all(|byte| byte.is_ascii_graphic())
    {
        return Err("Webhook 토큰은 공백 없이 영문 ASCII 문자 1~1,024자를 입력하세요.".into());
    }
    let encoded = Zeroizing::new(format!("Bearer {token}"));
    let mut header =
        HeaderValue::from_str(&encoded).map_err(|_| "Webhook 토큰 형식을 확인하세요.")?;
    header.set_sensitive(true);
    Ok(header)
}

fn read_settings(db: &Connection) -> Result<Settings> {
    db.query_row("SELECT revision, workspace_path, endpoint, enabled, token_id FROM backup_webhook_settings WHERE id=1", [], |row| Ok(Settings {
        revision: row.get(0)?, workspace_path: row.get(1)?, endpoint: row.get(2)?, enabled: row.get(3)?, token_id: row.get(4)?,
    })).map_err(db_error)
}

fn receipt(row: &Row<'_>) -> rusqlite::Result<Delivery> {
    Ok(Delivery {
        status: row.get(0)?,
        http_status: row.get(1)?,
        finished_at: row.get(2)?,
        message: row.get(3)?,
    })
}

pub(super) fn read_delivery(db: &Connection, id: &str) -> Result<Option<Delivery>> {
    db.query_row("SELECT status, http_status, finished_at, message FROM backup_webhook_deliveries WHERE batch_id=?1", [id], receipt)
        .optional().map_err(db_error)
}

pub(super) fn queue(db: &Connection, workspace: &str, id: &str) -> Result<()> {
    db.execute("INSERT INTO backup_webhook_deliveries(batch_id, settings_revision, status)
        SELECT ?1, revision, 'pending' FROM backup_webhook_settings WHERE id=1 AND enabled AND workspace_path=?2",
        params![id, workspace],
    ).map_err(db_error)?;
    Ok(())
}

pub(super) fn abandon(db: &Connection, id: &str) -> Result<()> {
    db.execute("UPDATE backup_webhook_deliveries SET finished_at=?2,
        message=CASE status WHEN 'sending' THEN '앱이 종료되어 Webhook 수신 여부를 확인할 수 없습니다.' ELSE '앱이 종료되어 Webhook 전송을 건너뛰었습니다.' END,
        status=CASE status WHEN 'sending' THEN 'unknown' ELSE 'skipped' END
        WHERE batch_id=?1 AND status IN ('pending','sending')", params![id, unix_now()?]).map_err(db_error)?;
    Ok(())
}

pub(super) fn deliver(
    store: &Store,
    db: &mut Connection,
    workspace: &str,
    result: BatchResult<'_>,
) -> Result<Option<Delivery>> {
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let id = result.batch_id;
    let revision = tx.query_row("SELECT settings_revision FROM backup_webhook_deliveries WHERE batch_id=?1 AND status='pending'", [id], |row| row.get::<_, i64>(0))
        .optional().map_err(db_error)?;
    let Some(revision) = revision else {
        return read_delivery(&tx, id);
    };
    let settings = read_settings(&tx)?;
    if !settings.enabled || settings.revision != revision || settings.workspace_path != workspace {
        finish(
            &tx,
            id,
            "skipped",
            None,
            Some("배치 시작 후 Webhook 설정이 변경되었습니다."),
        )?;
        tx.commit().map_err(db_error)?;
        return read_delivery(db, id);
    }
    tx.execute(
        "UPDATE backup_webhook_deliveries SET status='sending' WHERE batch_id=?1",
        [id],
    )
    .map_err(db_error)?;
    tx.commit().map_err(db_error)?;

    let (status, code, message) = match send(store, &settings, &result) {
        Ok(code) if (200..300).contains(&code) => ("delivered", Some(code), None),
        Ok(code) => (
            "failed",
            Some(code),
            Some("수신 서버가 Webhook을 승인하지 않았습니다."),
        ),
        Err(SendError::Setup) => (
            "failed",
            None,
            Some("Webhook 주소 또는 저장된 자격 증명을 확인하세요."),
        ),
        Err(SendError::Network) => (
            "unknown",
            None,
            Some("Webhook 수신 여부를 확인할 수 없습니다."),
        ),
    };
    finish(db, id, status, code, message)?;
    read_delivery(db, id)
}

fn finish(
    db: &Connection,
    id: &str,
    status: &str,
    code: Option<u16>,
    message: Option<&str>,
) -> Result<()> {
    db.execute("UPDATE backup_webhook_deliveries SET status=?2, http_status=?3, finished_at=?4, message=?5 WHERE batch_id=?1",
        params![id, status, code, unix_now()?, message]).map_err(db_error)?;
    Ok(())
}

enum SendError {
    Setup,
    Network,
}

fn send(
    store: &Store,
    settings: &Settings,
    result: &BatchResult<'_>,
) -> std::result::Result<u16, SendError> {
    let setup = |_| SendError::Setup;
    let endpoint = approved_endpoint(&settings.endpoint).map_err(setup)?;
    let authorization = if let Some(id) = &settings.token_id {
        let target = vault::target(store, VAULT_KIND, id).map_err(setup)?;
        let binding = vault::binding(&settings.endpoint, "Webhook").map_err(setup)?;
        let token = vault::load_password(&target, &binding)
            .map_err(setup)?
            .ok_or(SendError::Setup)?;
        Some(token_header(&token).map_err(setup)?)
    } else {
        None
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| SendError::Setup)?;
    runtime.block_on(async {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(TIMEOUT)
            .build()
            .map_err(|_| SendError::Setup)?;
        let mut request = client
            .post(endpoint)
            .header("Idempotency-Key", result.batch_id)
            .json(result);
        if let Some(authorization) = authorization {
            request = request.header(AUTHORIZATION, authorization);
        }
        let response = request.send().await.map_err(|_| SendError::Network)?;
        Ok(response.status().as_u16())
    })
}

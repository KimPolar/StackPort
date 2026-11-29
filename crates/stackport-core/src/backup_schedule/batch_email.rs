mod smtp;

use super::{batch::BatchResult, unix_now};
use crate::{credential_store as vault, db_error, Result, Store};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

const VAULT_KIND: &str = "backup-smtp";

pub(super) const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS backup_email_settings (
        id INTEGER PRIMARY KEY CHECK(id=1),
        revision INTEGER NOT NULL CHECK(revision>0),
        workspace_path TEXT NOT NULL,
        configuration TEXT,
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
        password_id TEXT
    );
    INSERT OR IGNORE INTO backup_email_settings(id, revision, workspace_path, enabled) VALUES (1, 1, '', 0);
    CREATE TABLE IF NOT EXISTS backup_email_deliveries (
        batch_id TEXT PRIMARY KEY NOT NULL REFERENCES backup_batches(id) ON DELETE CASCADE,
        settings_revision INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','sending','delivered','failed','unknown','skipped')),
        finished_at INTEGER,
        message TEXT
    );
    CREATE INDEX IF NOT EXISTS backup_pending_email ON backup_email_deliveries(batch_id)
        WHERE status IN ('pending','sending');";

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Security {
    Tls,
    Starttls,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Configuration {
    host: String,
    port: u16,
    security: Security,
    from: String,
    to: String,
    username: String,
    attach_result: bool,
}

impl Configuration {
    fn validate(mut self) -> Result<Self> {
        self.host = crate::ssh::normalize_host(&self.host)?
            .trim_end_matches('.')
            .to_owned();
        if self.port == 0 {
            return Err("SMTP 포트는 1~65535 범위로 입력하세요.".into());
        }
        self.from = smtp::mailbox(&self.from)?;
        self.to = smtp::mailbox(&self.to)?;
        self.username = self.username.trim().to_owned();
        if self.username.len() > 320 || self.username.chars().any(char::is_control) {
            return Err("SMTP 사용자 이름을 확인하세요.".into());
        }
        Ok(self)
    }

    fn identity(&self) -> (&str, u16, Security, &str) {
        (&self.host, self.port, self.security, &self.username)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BackupEmailWrite {
    revision: i64,
    configuration: Option<Configuration>,
    enabled: bool,
    password: Option<String>,
    #[serde(default)]
    clear_password: bool,
}

#[derive(Serialize)]
pub struct BackupEmailSettings {
    revision: i64,
    configuration: Option<Configuration>,
    enabled: bool,
    password_supported: bool,
    password_saved: bool,
    warning: Option<String>,
}

struct Settings {
    revision: i64,
    workspace_path: String,
    configuration: Option<Configuration>,
    enabled: bool,
    password_id: Option<String>,
}

impl Settings {
    fn visible(self, workspace: &str, warning: Option<String>) -> BackupEmailSettings {
        let owned = self.workspace_path == workspace;
        BackupEmailSettings {
            revision: self.revision,
            configuration: self.configuration,
            enabled: owned && self.enabled,
            password_supported: cfg!(windows),
            password_saved: owned && self.password_id.is_some(),
            warning,
        }
    }
}

impl Store {
    pub fn backup_email_settings(&self) -> Result<BackupEmailSettings> {
        let workspace = self.backup_workspace_path()?;
        Ok(read_settings(&self.connect()?)?.visible(&workspace, None))
    }

    pub fn save_backup_email_settings(
        &self,
        input: BackupEmailWrite,
    ) -> Result<BackupEmailSettings> {
        let password = input.password.map(Zeroizing::new);
        if input.clear_password && password.is_some() {
            return Err("SMTP 암호 저장과 삭제 중 하나를 선택하세요.".into());
        }
        if password
            .as_ref()
            .is_some_and(|value| value.is_empty() || value.len() > 512 || value.contains('\0'))
        {
            return Err("SMTP 암호는 1~512바이트로 입력하세요.".into());
        }
        let configuration = input
            .configuration
            .map(Configuration::validate)
            .transpose()?;
        let identity = configuration.as_ref().map(Configuration::identity);
        let needs_password = configuration
            .as_ref()
            .is_some_and(|config| !config.username.is_empty());
        if input.enabled && configuration.is_none() {
            return Err("이메일을 보내려면 SMTP 서버와 주소를 입력하세요.".into());
        }
        if password.is_some() && !needs_password {
            return Err("SMTP 암호를 저장하려면 사용자 이름을 입력하세요.".into());
        }
        let encoded = configuration
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(|_| "SMTP 설정을 기록할 수 없습니다.")?;
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let mut current = read_settings(&tx)?;
        if current.revision != input.revision {
            return Err("다른 창에서 이메일 설정을 변경했습니다. 최신 값을 불러오세요.".into());
        }
        let old_password = current
            .password_id
            .take()
            .filter(|_| current.workspace_path == workspace);
        if old_password.is_some()
            && current.configuration.as_ref().map(Configuration::identity) != identity
            && password.is_none()
            && !input.clear_password
        {
            return Err(
                "SMTP 서버나 계정을 바꾸려면 새 암호를 입력하거나 저장한 암호를 삭제하세요.".into(),
            );
        }
        let new_password = password.as_ref().map(|_| Uuid::new_v4().to_string());
        let password_id = if input.clear_password {
            None
        } else {
            new_password.clone().or_else(|| old_password.clone())
        };
        if input.enabled && needs_password && password_id.is_none() {
            return Err("SMTP 전송을 켜려면 계정 암호를 저장하세요.".into());
        }
        let revision = current
            .revision
            .checked_add(1)
            .ok_or("이메일 설정 버전이 유효하지 않습니다.")?;
        let target = new_password
            .as_ref()
            .map(|id| vault::target(self, VAULT_KIND, id))
            .transpose()?;
        if let (Some(target), Some(password), Some(identity)) = (&target, &password, identity) {
            vault::save(target, &vault::binding(&identity, "SMTP")?, password)?;
        }
        let update = tx.execute("UPDATE backup_email_settings SET revision=?1, workspace_path=?2, configuration=?3, enabled=?4, password_id=?5 WHERE id=1",
            params![revision, workspace, encoded, input.enabled, password_id]).and_then(|_| tx.commit());
        if let Err(error) = update {
            if let Some(target) = target {
                let _ = vault::delete(&target);
            }
            return Err(db_error(error));
        }
        let warning = old_password
            .filter(|old| Some(old) != password_id.as_ref())
            .and_then(|id| {
                vault::target(self, VAULT_KIND, &id)
                    .and_then(|target| vault::delete(&target))
                    .err()
            });
        Ok(Settings {
            revision,
            workspace_path: workspace.clone(),
            configuration,
            enabled: input.enabled,
            password_id,
        }
        .visible(&workspace, warning))
    }
}

#[derive(Serialize)]
pub(super) struct Delivery {
    pub(super) status: String,
    pub(super) finished_at: Option<i64>,
    message: Option<String>,
}

fn read_settings(db: &Connection) -> Result<Settings> {
    let (revision, workspace_path, encoded, enabled, password_id): (_, _, Option<String>, _, _) = db.query_row(
        "SELECT revision, workspace_path, configuration, enabled, password_id FROM backup_email_settings WHERE id=1", [],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
    ).map_err(db_error)?;
    let configuration = encoded
        .as_deref()
        .map(serde_json::from_str)
        .transpose()
        .map_err(|_| "저장한 SMTP 설정을 읽을 수 없습니다.")?;
    Ok(Settings {
        revision,
        workspace_path,
        configuration,
        enabled,
        password_id,
    })
}

pub(super) fn read_delivery(db: &Connection, id: &str) -> Result<Option<Delivery>> {
    db.query_row(
        "SELECT status, finished_at, message FROM backup_email_deliveries WHERE batch_id=?1",
        [id],
        |row| {
            Ok(Delivery {
                status: row.get(0)?,
                finished_at: row.get(1)?,
                message: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(db_error)
}

pub(super) fn queue(db: &Connection, workspace: &str, id: &str) -> Result<()> {
    db.execute("INSERT INTO backup_email_deliveries(batch_id, settings_revision, status)
        SELECT ?1, revision, 'pending' FROM backup_email_settings WHERE id=1 AND enabled AND workspace_path=?2",
        params![id, workspace]).map_err(db_error)?;
    Ok(())
}

pub(super) fn abandon(db: &Connection, id: &str) -> Result<()> {
    db.execute("UPDATE backup_email_deliveries SET finished_at=?2,
        message=CASE status WHEN 'sending' THEN '앱이 종료되어 이메일 수신 여부를 확인할 수 없습니다.' ELSE '앱이 종료되어 이메일 전송을 건너뛰었습니다.' END,
        status=CASE status WHEN 'sending' THEN 'unknown' ELSE 'skipped' END
        WHERE batch_id=?1 AND status IN ('pending','sending')", params![id, unix_now()?]).map_err(db_error)?;
    Ok(())
}

pub(super) fn deliver(
    store: &Store,
    db: &mut Connection,
    workspace: &str,
    result: &BatchResult<'_>,
) -> Result<Option<Delivery>> {
    let id = result.batch_id;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    let revision = tx.query_row("SELECT settings_revision FROM backup_email_deliveries WHERE batch_id=?1 AND status='pending'", [id], |row| row.get::<_, i64>(0))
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
            Some("배치 시작 후 이메일 설정이 변경되었습니다."),
        )?;
        tx.commit().map_err(db_error)?;
        return read_delivery(db, id);
    }
    tx.execute(
        "UPDATE backup_email_deliveries SET status='sending' WHERE batch_id=?1",
        [id],
    )
    .map_err(db_error)?;
    tx.commit().map_err(db_error)?;

    let (status, message) = match send(store, settings, result) {
        Ok(()) => ("delivered", None),
        Err(smtp::Failure::Setup) => (
            "failed",
            Some("SMTP 서버 설정이나 저장한 암호를 확인하세요."),
        ),
        Err(smtp::Failure::Connection) => (
            "failed",
            Some("SMTP 서버와 TLS 연결 또는 인증을 완료하지 못했습니다."),
        ),
        Err(smtp::Failure::Rejected) => {
            ("failed", Some("SMTP 서버가 이메일을 승인하지 않았습니다."))
        }
        Err(smtp::Failure::Unknown) => (
            "unknown",
            Some("SMTP 서버가 이메일을 수신했는지 확인할 수 없습니다."),
        ),
    };
    finish(db, id, status, message)?;
    read_delivery(db, id)
}

fn finish(db: &Connection, id: &str, status: &str, message: Option<&str>) -> Result<()> {
    db.execute("UPDATE backup_email_deliveries SET status=?2, finished_at=?3, message=?4 WHERE batch_id=?1",
        params![id, status, unix_now()?, message]).map_err(db_error)?;
    Ok(())
}

fn send(
    store: &Store,
    settings: Settings,
    result: &BatchResult<'_>,
) -> std::result::Result<(), smtp::Failure> {
    let configuration = settings
        .configuration
        .ok_or(smtp::Failure::Setup)?
        .validate()
        .map_err(|_| smtp::Failure::Setup)?;
    let password = if configuration.username.is_empty() {
        None
    } else {
        let id = settings.password_id.ok_or(smtp::Failure::Setup)?;
        let setup = |_| smtp::Failure::Setup;
        let target = vault::target(store, VAULT_KIND, &id).map_err(setup)?;
        let binding = vault::binding(&configuration.identity(), "SMTP").map_err(setup)?;
        Some(
            vault::load_password(&target, &binding)
                .map_err(setup)?
                .ok_or(smtp::Failure::Setup)?,
        )
    };
    smtp::deliver(
        &configuration,
        password.as_deref().map(String::as_str),
        result,
    )
}

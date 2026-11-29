use super::unix_now;
use crate::{db_error, insert_audit, AuditRecord, Result, Store};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::str::FromStr;
use subtle::ConstantTimeEq;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(super) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS backup_api_tokens (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    workspace_path TEXT NOT NULL,
    secret_sha256 BLOB NOT NULL CHECK(length(secret_sha256)=32),
    scopes INTEGER NOT NULL CHECK(scopes BETWEEN 1 AND 7),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK(expires_at>issued_at)
);";

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum BackupScope {
    Read = 1,
    Start = 2,
    Cancel = 4,
}

impl FromStr for BackupScope {
    type Err = String;

    fn from_str(value: &str) -> Result<Self> {
        match value {
            "read" => Ok(Self::Read),
            "start" => Ok(Self::Start),
            "cancel" => Ok(Self::Cancel),
            _ => Err("토큰 권한은 read, start, cancel 중에서 선택하세요.".into()),
        }
    }
}

impl BackupScope {
    fn allowed(self, mask: u8) -> bool {
        mask & self as u8 != 0
    }
}

#[derive(Serialize)]
pub struct BackupToken {
    pub id: String,
    pub project_id: String,
    pub scopes: Vec<BackupScope>,
    pub issued_at: i64,
    pub expires_at: i64,
}

pub struct IssuedBackupToken {
    pub metadata: BackupToken,
    secret: Zeroizing<String>,
}

impl IssuedBackupToken {
    pub fn credential(&self) -> &str {
        &self.secret
    }
}

pub struct BackupGrant {
    pub(super) id: String,
    pub(super) project_id: String,
    scopes: u8,
}

impl BackupGrant {
    pub fn allows(&self, scope: BackupScope) -> bool {
        scope.allowed(self.scopes)
    }

    pub(super) fn require(
        &self,
        db: &Connection,
        workspace: &str,
        scope: BackupScope,
    ) -> Result<()> {
        let active: bool = db.query_row(
            "SELECT EXISTS(SELECT 1 FROM backup_api_tokens t
               WHERE t.id=?1 AND t.workspace_path=?2 AND t.project_id=?3 AND t.expires_at>?4 AND (t.scopes & ?5)<>0
               AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=t.project_id))",
            params![self.id, workspace, self.project_id, unix_now()?, scope as u8], |row| row.get(0),
        ).map_err(db_error)?;
        if !active {
            return Err("백업 API 토큰의 승인 또는 유효 기간을 확인하세요.".into());
        }
        Ok(())
    }
}

impl Store {
    pub fn issue_backup_token(
        &self,
        project_id: &str,
        scopes: &[BackupScope],
        lifetime: i64,
    ) -> Result<IssuedBackupToken> {
        if !(60..=2_592_000).contains(&lifetime) || scopes.is_empty() {
            return Err("토큰에는 권한과 60초에서 30일 사이의 유효 기간이 필요합니다.".into());
        }
        let mut mask = 0;
        for scope in scopes {
            if scope.allowed(mask) {
                return Err("토큰 권한을 한 번씩만 지정하세요.".into());
            }
            mask |= *scope as u8;
        }
        let workspace = self.backup_workspace_path()?;
        let id = Uuid::new_v4().to_string();
        let mut secret = Zeroizing::new([0; 32]);
        getrandom::fill(&mut secret[..]).map_err(|_| "백업 API 토큰을 생성할 수 없습니다.")?;
        let hash = Sha256::digest(&secret[..]);
        let issued_at = unix_now()?;
        let expires_at = issued_at + lifetime;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let created = tx.execute(
            "INSERT INTO backup_api_tokens (id, project_id, workspace_path, secret_sha256, scopes, issued_at, expires_at)
             SELECT ?1, p.id, ?3, ?4, ?5, ?6, ?7 FROM projects p WHERE p.id=?2
              AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=p.id)",
            params![id, project_id, workspace, &hash[..], mask, issued_at, expires_at],
        ).map_err(db_error)?;
        if created != 1 {
            return Err("토큰을 승인할 활성 프로젝트를 찾을 수 없습니다.".into());
        }
        token_audit(&tx, "backup.api.token.issue", &id, project_id)?;
        tx.commit().map_err(db_error)?;

        let mut credential = Zeroizing::new(format!("{id}."));
        URL_SAFE_NO_PAD.encode_string(&secret[..], &mut credential);
        Ok(IssuedBackupToken {
            metadata: BackupToken {
                id,
                project_id: project_id.into(),
                scopes: decode_scopes(mask),
                issued_at,
                expires_at,
            },
            secret: credential,
        })
    }

    pub fn list_backup_tokens(&self) -> Result<Vec<BackupToken>> {
        let workspace = self.backup_workspace_path()?;
        let db = self.connect()?;
        let mut query = db
            .prepare(
                "SELECT id, project_id, scopes, issued_at, expires_at FROM backup_api_tokens
             WHERE workspace_path=?1 ORDER BY issued_at DESC, id",
            )
            .map_err(db_error)?;
        let rows = query
            .query_map([workspace], |row| {
                Ok(BackupToken {
                    id: row.get(0)?,
                    project_id: row.get(1)?,
                    scopes: decode_scopes(row.get(2)?),
                    issued_at: row.get(3)?,
                    expires_at: row.get(4)?,
                })
            })
            .map_err(db_error)?;
        rows.collect::<rusqlite::Result<_>>().map_err(db_error)
    }

    pub fn revoke_backup_token(&self, id: &str) -> Result<bool> {
        let workspace = self.backup_workspace_path()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let project: Option<String> = tx.query_row(
            "DELETE FROM backup_api_tokens WHERE id=?1 AND workspace_path=?2 RETURNING project_id",
            params![id, workspace], |row| row.get(0),
        ).optional().map_err(db_error)?;
        let Some(project) = project else {
            return Ok(false);
        };
        token_audit(&tx, "backup.api.token.revoke", id, &project)?;
        tx.commit().map_err(db_error)?;
        Ok(true)
    }

    pub fn authenticate_backup_token(&self, credential: &str) -> Result<Option<BackupGrant>> {
        let Some((id, encoded)) = credential.split_once('.') else {
            return Ok(None);
        };
        if id.len() != 36 || encoded.len() != 43 {
            return Ok(None);
        }
        let Ok(secret) = URL_SAFE_NO_PAD.decode(encoded) else {
            return Ok(None);
        };
        let secret = Zeroizing::new(secret);
        let hash = Sha256::digest(&secret[..]);
        let workspace = self.backup_workspace_path()?;
        let row = self
            .connect()?
            .query_row(
                "SELECT t.secret_sha256, t.project_id, t.scopes FROM backup_api_tokens t
             WHERE t.id=?1 AND t.workspace_path=?2 AND t.expires_at>?3
              AND NOT EXISTS(SELECT 1 FROM project_archives a WHERE a.project_id=t.project_id)",
                params![id, workspace, unix_now()?],
                |row| Ok((row.get::<_, Vec<u8>>(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(db_error)?;
        Ok(row.and_then(|(expected, project_id, scopes)| {
            bool::from(hash[..].ct_eq(&expected)).then(|| BackupGrant {
                id: id.into(),
                project_id,
                scopes,
            })
        }))
    }
}

fn decode_scopes(mask: u8) -> Vec<BackupScope> {
    [BackupScope::Read, BackupScope::Start, BackupScope::Cancel]
        .into_iter()
        .filter(|scope| scope.allowed(mask))
        .collect()
}

fn token_audit(db: &Connection, operation: &'static str, id: &str, project_id: &str) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: id,
            operation,
            project_id: Some(project_id),
            profile_id: None,
            environment: None,
            object_name: None,
            outcome: "succeeded",
            affected_count: Some(1),
        },
    )
}

pub(super) fn run_audit(
    db: &Connection,
    operation: &'static str,
    grant: &BackupGrant,
    profile_id: &str,
    run_id: &str,
    outcome: &'static str,
) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: run_id,
            operation,
            project_id: Some(&grant.project_id),
            profile_id: Some(profile_id),
            environment: None,
            object_name: Some(&grant.id),
            outcome,
            affected_count: Some(1),
        },
    )
}

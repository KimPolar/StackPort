use crate::{db_error, draft_protection::protect, Result, Store, TextLineEnding};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::time::Duration;
use uuid::Uuid;
use zeroize::Zeroizing;

const MAX_DRAFTS: i64 = 128;
const MAX_BYTES: i64 = 64 * 1024 * 1024;
const MAX_TEXT: usize = 16 * 1024 * 1024;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS preference (
    slot INTEGER PRIMARY KEY CHECK(slot=0),
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1))
);
CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY NOT NULL,
    stamp TEXT NOT NULL,
    saved_at INTEGER NOT NULL,
    protected BLOB NOT NULL
);";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SftpRecoverySource {
    pub(crate) target: String,
    pub(crate) path: String,
    pub(crate) parent: String,
    pub(crate) location: String,
    pub(crate) endpoint: [u8; 32],
    pub(crate) digest: [u8; 32],
    pub(crate) line_ending: TextLineEnding,
    pub(crate) bom: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SftpRecoveryContent {
    pub source: SftpRecoverySource,
    pub text: String,
}

#[derive(Serialize)]
pub struct SftpRecoveryStatus {
    supported: bool,
    enabled: bool,
    count: i64,
}

#[derive(Serialize)]
pub struct SftpRecoveryEntry {
    id: String,
    stamp: String,
    target: String,
    path: String,
    saved_at: i64,
}

fn enabled(db: &Connection) -> Result<bool> {
    Ok(db
        .query_row("SELECT enabled FROM preference WHERE slot=0", [], |row| {
            row.get(0)
        })
        .optional()
        .map_err(db_error)?
        .unwrap_or(false))
}

fn decode(protected: &[u8]) -> Result<SftpRecoveryContent> {
    let plaintext = protect(protected, false)?;
    serde_json::from_slice(&plaintext).map_err(|_| "저장된 SFTP 초안을 읽을 수 없습니다.".into())
}

fn valid_id(id: &str) -> Result<()> {
    if id.len() != 36 || Uuid::parse_str(id).is_err() {
        return Err("SFTP 초안 식별자를 확인하세요.".into());
    }
    Ok(())
}

impl Store {
    fn connect_sftp_recovery(&self, create: bool) -> Result<Option<Connection>> {
        if !cfg!(windows) {
            return Ok(None);
        }
        let path = self.path.with_extension("sftp-recovery.sqlite");
        let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
        if create {
            flags |= OpenFlags::SQLITE_OPEN_CREATE;
        } else if !path
            .try_exists()
            .map_err(|_| "SFTP 초안 복구 파일을 확인할 수 없습니다.")?
        {
            return Ok(None);
        }
        let db = Connection::open_with_flags(path, flags).map_err(db_error)?;
        db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
        db.execute_batch(SCHEMA).map_err(db_error)?;
        Ok(Some(db))
    }

    pub fn sftp_recovery_status(&self) -> Result<SftpRecoveryStatus> {
        let mut status = SftpRecoveryStatus {
            supported: cfg!(windows),
            enabled: false,
            count: 0,
        };
        if let Some(db) = self.connect_sftp_recovery(false)? {
            status.enabled = enabled(&db)?;
            status.count = db
                .query_row("SELECT count(*) FROM drafts", [], |row| row.get(0))
                .map_err(db_error)?;
        }
        Ok(status)
    }

    pub fn set_sftp_recovery(&self, enable: bool) -> Result<()> {
        let Some(db) = self.connect_sftp_recovery(enable)? else {
            return if enable {
                Err("보호된 SFTP 초안 복구는 Windows 앱에서 사용할 수 있습니다.".into())
            } else {
                Ok(())
            };
        };
        db.execute(
            "INSERT OR REPLACE INTO preference(slot, enabled) VALUES(0, ?1)",
            [enable],
        )
        .map_err(db_error)?;
        Ok(())
    }

    pub fn save_sftp_recovery(
        &self,
        id: &str,
        content: SftpRecoveryContent,
    ) -> Result<Option<String>> {
        valid_id(id)?;
        let Some(mut db) = self.connect_sftp_recovery(false)? else {
            return Ok(None);
        };
        if !enabled(&db)? {
            return Ok(None);
        }
        if content.text.len() > MAX_TEXT {
            return Err("SFTP 초안은 최대 16 MiB까지 자동 보관할 수 있습니다.".into());
        }
        let bytes = Zeroizing::new(
            serde_json::to_vec(&content).map_err(|_| "SFTP 초안을 기록할 수 없습니다.")?,
        );
        if bytes.len() as i64 > MAX_BYTES {
            return Err("SFTP 초안 복구 공간은 최대 64 MiB입니다.".into());
        }
        let protected = protect(&bytes, true)?;
        let stamp = Uuid::new_v4().to_string();
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        if !enabled(&tx)? {
            return Ok(None);
        }
        let (count, used): (i64, i64) = tx
            .query_row(
                "SELECT count(*), coalesce(sum(length(protected)), 0) FROM drafts WHERE id <> ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(db_error)?;
        if count >= MAX_DRAFTS || used + protected.len() as i64 > MAX_BYTES {
            return Err(
                "SFTP 초안 보관 공간이 찼습니다. 복구 목록에서 이전 초안을 정리하세요.".into(),
            );
        }
        tx.execute("INSERT OR REPLACE INTO drafts(id, stamp, saved_at, protected) VALUES(?1, ?2, unixepoch(), ?3)",
            params![id, stamp, protected.as_slice()]).map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(Some(stamp))
    }

    pub fn list_sftp_recovery(&self) -> Result<Vec<SftpRecoveryEntry>> {
        let Some(db) = self.connect_sftp_recovery(false)? else {
            return Ok(Vec::new());
        };
        let mut query = db
            .prepare("SELECT id, stamp, saved_at, protected FROM drafts ORDER BY saved_at DESC, id")
            .map_err(db_error)?;
        let mut rows = query.query([]).map_err(db_error)?;
        let mut entries = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            let content = decode(
                row.get_ref(3)
                    .map_err(db_error)?
                    .as_blob()
                    .map_err(|_| "SFTP 초안을 읽을 수 없습니다.")?,
            )?;
            entries.push(SftpRecoveryEntry {
                id: row.get(0).map_err(db_error)?,
                stamp: row.get(1).map_err(db_error)?,
                saved_at: row.get(2).map_err(db_error)?,
                target: content.source.target,
                path: content.source.path,
            });
        }
        Ok(entries)
    }

    pub fn read_sftp_recovery(&self, id: &str, stamp: &str) -> Result<SftpRecoveryContent> {
        valid_id(id)?;
        valid_id(stamp)?;
        let db = self
            .connect_sftp_recovery(false)?
            .ok_or("보관된 SFTP 초안이 없습니다.")?;
        let protected: Vec<u8> = db
            .query_row(
                "SELECT protected FROM drafts WHERE id=?1 AND stamp=?2",
                [id, stamp],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?
            .ok_or("SFTP 초안 목록이 변경되었습니다. 다시 불러오세요.")?;
        decode(&protected)
    }

    pub fn discard_sftp_recovery(&self, id: &str, stamp: &str) -> Result<bool> {
        valid_id(id)?;
        valid_id(stamp)?;
        let Some(db) = self.connect_sftp_recovery(false)? else {
            return Ok(false);
        };
        Ok(db
            .execute("DELETE FROM drafts WHERE id=?1 AND stamp=?2", [id, stamp])
            .map_err(db_error)?
            == 1)
    }
}

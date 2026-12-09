use crate::{
    db_error, workspace_favorites::sql_profile_identity, workspace_resume::active_project_name,
    Result, SqlDocument, Store,
};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, path::Path, time::Duration};
use zeroize::Zeroizing;

const MAX_PAYLOAD: usize = 64 * 1024 * 1024;
const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS checkpoint (
    slot INTEGER PRIMARY KEY CHECK(slot=0),
    revision INTEGER NOT NULL CHECK(revision>0),
    enabled INTEGER NOT NULL CHECK(enabled IN (0, 1)),
    protected BLOB
);";

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SqlRecoveryDraft {
    pub id: String,
    pub project_id: String,
    pub profile_id: String,
    pub project_name: String,
    pub profile_name: String,
    pub title: String,
    pub document: SqlDocument,
}

#[derive(Serialize)]
pub struct SqlRecoveryRecord {
    pub supported: bool,
    pub enabled: bool,
    pub revision: i64,
    pub drafts: Vec<SqlRecoveryDraft>,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum SqlRecoveryWrite {
    Saved { revision: i64 },
    Conflict { revision: i64 },
}

#[derive(Serialize)]
pub struct SqlRecoveryTarget {
    pub project_name: String,
    pub profile_name: String,
    pub engine: String,
}

fn connect(path: &Path, create: bool) -> Result<Connection> {
    let mut flags = OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    if create {
        flags |= OpenFlags::SQLITE_OPEN_CREATE;
    }
    let db = Connection::open_with_flags(path, flags).map_err(db_error)?;
    db.busy_timeout(Duration::from_secs(5)).map_err(db_error)?;
    db.execute_batch(SCHEMA).map_err(db_error)?;
    Ok(db)
}

impl Store {
    pub fn sql_recovery(&self) -> Result<SqlRecoveryRecord> {
        let path = self.path.with_extension("sql-recovery.sqlite");
        let mut result = SqlRecoveryRecord {
            supported: cfg!(windows),
            enabled: false,
            revision: 0,
            drafts: Vec::new(),
        };
        if !result.supported
            || !path
                .try_exists()
                .map_err(|_| "SQL 초안 복구 파일을 확인할 수 없습니다.")?
        {
            return Ok(result);
        }
        let db = connect(&path, false)?;
        let checkpoint = db
            .query_row(
                "SELECT enabled, revision, protected FROM checkpoint WHERE slot=0",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get::<_, Option<Vec<u8>>>(2)?)),
            )
            .optional()
            .map_err(db_error)?;
        if let Some((enabled, revision, protected)) = checkpoint {
            result.enabled = enabled;
            result.revision = revision;
            if let Some(protected) = protected {
                let plaintext = protect(&protected, false)?;
                result.drafts = serde_json::from_slice(&plaintext)
                    .map_err(|_| "저장된 SQL 초안을 읽을 수 없습니다.".to_owned())?;
            }
        }
        Ok(result)
    }

    pub fn save_sql_recovery(
        &self,
        expected_revision: i64,
        enabled: bool,
        drafts: Vec<SqlRecoveryDraft>,
    ) -> Result<SqlRecoveryWrite> {
        if !cfg!(windows) {
            return Err("보호된 SQL 초안 복구는 Windows 앱에서 사용할 수 있습니다.".into());
        }
        let mut seen = HashSet::new();
        if drafts
            .iter()
            .any(|draft| draft.id.is_empty() || !seen.insert(&draft.id))
        {
            return Err("SQL 초안 복구 목록의 식별자를 확인하세요.".into());
        }
        let protected = if drafts.is_empty() {
            None
        } else {
            let bytes = Zeroizing::new(
                serde_json::to_vec(&drafts).map_err(|_| "SQL 초안을 기록할 수 없습니다.")?,
            );
            if bytes.len() > MAX_PAYLOAD {
                return Err(
                    "SQL 초안 복구 공간은 최대 64 MiB입니다. 큰 초안은 SQL 파일로 저장하세요."
                        .into(),
                );
            }
            Some(protect(&bytes, true)?)
        };
        let mut db = connect(&self.path.with_extension("sql-recovery.sqlite"), true)?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let revision: i64 = tx
            .query_row("SELECT revision FROM checkpoint WHERE slot=0", [], |row| {
                row.get(0)
            })
            .optional()
            .map_err(db_error)?
            .unwrap_or(0);
        if revision != expected_revision {
            return Ok(SqlRecoveryWrite::Conflict { revision });
        }
        let revision = revision
            .checked_add(1)
            .ok_or("SQL 초안 복구 저장 버전 한도를 넘었습니다.")?;
        tx.execute("INSERT OR REPLACE INTO checkpoint(slot, revision, enabled, protected) VALUES(0, ?1, ?2, ?3)",
            params![revision, enabled, protected.as_deref().map(Vec::as_slice)],
        ).map_err(db_error)?;
        tx.commit().map_err(db_error)?;
        Ok(SqlRecoveryWrite::Saved { revision })
    }

    pub fn sql_recovery_target(
        &self,
        project_id: &str,
        profile_id: &str,
    ) -> Result<Option<SqlRecoveryTarget>> {
        let db = self.connect()?;
        let Some(project_name) = active_project_name(&db, project_id)? else {
            return Ok(None);
        };
        let Some((engine, profile_name)) = sql_profile_identity(&db, project_id, profile_id)?
        else {
            return Ok(None);
        };
        Ok(matches!(
            engine.as_str(),
            "sqlite" | "postgres" | "mysql" | "sql_server" | "oracle" | "snowflake"
        )
        .then_some(SqlRecoveryTarget {
            project_name,
            profile_name,
            engine,
        }))
    }
}

#[cfg(windows)]
fn protect(bytes: &[u8], encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::{ptr, slice};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    use zeroize::Zeroize;

    let input = CRYPT_INTEGER_BLOB {
        cbData: bytes
            .len()
            .try_into()
            .map_err(|_| "SQL 초안 복구 데이터가 너무 큽니다.")?,
        pbData: bytes.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB {
        cbData: 0,
        pbData: ptr::null_mut(),
    };
    // DPAPI allocates the output on success. Copy it before freeing its allocation.
    let success = unsafe {
        if encrypt {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } else {
            CryptUnprotectData(
                &input,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        }
    };
    if success == 0 || output.pbData.is_null() {
        return Err(if encrypt {
            "Windows 사용자 보호로 SQL 초안을 암호화할 수 없습니다."
        } else {
            "현재 Windows 사용자로 저장된 SQL 초안을 열 수 없습니다."
        }
        .into());
    }
    let output_bytes = unsafe { slice::from_raw_parts_mut(output.pbData, output.cbData as usize) };
    let result = Zeroizing::new(output_bytes.to_vec());
    output_bytes.zeroize();
    unsafe { LocalFree(output.pbData.cast()) };
    Ok(result)
}

#[cfg(not(windows))]
fn protect(_bytes: &[u8], _encrypt: bool) -> Result<Zeroizing<Vec<u8>>> {
    Err("이 환경에서는 SQL 초안을 보호할 수 없습니다.".into())
}

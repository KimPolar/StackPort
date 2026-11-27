use super::{
    backup::{self, ArchiveConnection, ArchiveTarget},
    connect_profile, message, tools::Tools, MongoPassword, MongoProfile, MongoSettings, READ_TIMEOUT,
};
use crate::{
    backup_artifact::{file_identity, Evidence},
    backup_schedule::{confirm_backup_directory, RunControl, Stop},
    db_profiles, insert_audit, AuditRecord, Result, Store,
};
use bson::{doc, Bson};
use std::path::{Path, PathBuf};
use tokio::{runtime::Runtime, time::timeout};
use zeroize::Zeroizing;

fn runtime() -> Result<Runtime> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| "MongoDB 백업 실행을 준비할 수 없습니다.".into())
}

pub(crate) fn confirm_backup(profile: &MongoProfile, confirmation: &str, database: &str) -> Result<()> {
    backup::check_production(profile, confirmation)?;
    backup::check_database(database)
}

pub(crate) fn validate_scheduled_authentication(store: &Store, profile: &MongoProfile) -> Result<()> {
    if profile.settings.username.is_some() && !store.mongo_credential_status(&profile.id, profile.revision)?.usable {
        return Err("예약 백업에는 이 MongoDB 연결의 Windows 자격 증명이 필요합니다.".into());
    }
    Ok(())
}

fn backup_password(store: &Store, profile: &MongoProfile) -> Result<MongoPassword> {
    let password = if profile.settings.username.is_some() {
        store.saved_native_db_password(profile, "MongoDB")?
            .ok_or("현재 연결 설정에 저장된 MongoDB 암호가 없습니다.")?
    } else {
        Zeroizing::new(String::new())
    };
    Ok(MongoPassword(password))
}

pub(crate) fn tools_directory(directory: &str) -> Result<PathBuf> {
    let directory = Path::new(directory.trim());
    if !directory.is_absolute() {
        return Err("MongoDB Database Tools의 bin 폴더를 지정하세요.".into());
    }
    directory.canonicalize().ok()
        .filter(|folder| folder.join("mongodump.exe").is_file() && folder.join("mongorestore.exe").is_file())
        .ok_or_else(|| "MongoDB Database Tools의 실행 파일 두 개를 확인하세요.".into())
}

pub(crate) fn scheduled_tools(directory: &str) -> Result<String> {
    Ok(runtime()?.block_on(Tools::open(directory.to_owned()))?.version)
}

pub(crate) fn scheduled_source(store: &Store, profile: &MongoProfile, database: &str) -> Result<(String, u64)> {
    backup::check_database(database)?;
    let password = backup_password(store, profile)?;
    runtime()?.block_on(async {
        let (client, _, _) = connect_profile(profile.settings.clone(), &password, false).await?;
        let db = client.database(database);
        let (version, stats) = tokio::try_join!(backup::server_version(&client), async {
            timeout(READ_TIMEOUT, db.run_command(doc! { "dbStats": 1, "scale": 1 }))
                .await.map_err(|_| "MongoDB 데이터베이스 크기 확인 시간이 초과되었습니다.")?
                .map_err(message)
        })?;
        let size = match stats.get("dataSize") {
            Some(Bson::Int32(size)) => u64::try_from(*size).ok(),
            Some(Bson::Int64(size)) => u64::try_from(*size).ok(),
            Some(Bson::Double(size)) if *size >= 0.0 && *size < u64::MAX as f64 => Some(size.ceil() as u64),
            _ => None,
        }.ok_or("MongoDB 데이터베이스 크기를 확인할 수 없습니다.")?;
        Ok((version, size))
    })
}

impl Store {
    pub(crate) fn execute_mongo_backup(
        &self,
        profile_id: &str,
        revision: i64,
        database: &str,
        directory: &str,
        tools: &str,
        destination: &str,
        run_id: &str,
        control: &RunControl,
    ) -> Result<(u64, Evidence, String, Option<String>)> {
        let db = self.connect()?;
        let profile = db_profiles::current::<MongoSettings>(&db, profile_id, revision)?;
        let audit = |operation, outcome| insert_audit(&db, AuditRecord {
            correlation_id: run_id,
            operation,
            project_id: Some(&profile.project_id),
            profile_id: Some(profile_id),
            environment: Some(&profile.settings.environment),
            object_name: Some(database),
            outcome,
            affected_count: None,
        });
        audit("mongo.backup.schedule", "started")?;
        let result = (|| {
            control.check()?;
            backup::check_database(database)?;
            confirm_backup_directory(directory)?;
            if tools_directory(tools)? != Path::new(tools) {
                return Err("MongoDB 도구 폴더가 변경되었습니다. 계획을 다시 저장하세요.".into());
            }
            let password = backup_password(self, &profile)?;
            let target = ArchiveTarget {
                database: database.to_owned(),
                collection: None,
                directory: tools.to_owned(),
                destination: destination.to_owned(),
            };
            let check = control.clone();
            let (file, report) = runtime()?.block_on(async {
                tokio::select! {
                    biased;
                    reason = control.wait_stopped() => Err(reason.message().into()),
                    result = async {
                        let (client, _, auth_database) = connect_profile(profile.settings.clone(), &password, false).await?;
                        let connection = ArchiveConnection { client, profile: profile.clone(), auth_database, restore: None };
                        backup::stage_backup(&connection, target, password, move || check.check()).await
                    } => result,
                }
            })?;
            db_profiles::current::<MongoSettings>(&db, profile_id, revision)?;
            confirm_backup_directory(directory)?;
            let evidence = Evidence {
                file_id: file_identity(&file.writer()?),
                sha256: report.archive.sha256,
            };
            control.finish()?;
            file.publish()?;
            Ok((report.archive.size_bytes, evidence, report.archive.server_version))
        })();
        let result = control.finish().and(result);
        let operation = match control.stopped() {
            Some(Stop::Cancelled) => "mongo.backup.schedule.cancel",
            Some(Stop::TimedOut) => "mongo.backup.schedule.timeout",
            None => "mongo.backup.schedule",
        };
        let warning = audit(operation, if result.is_ok() { "succeeded" } else { "failed" })
            .err().map(|_| "MongoDB 백업 작업 기록을 저장할 수 없습니다.".into());
        result.map(|(bytes, evidence, version)| (bytes, evidence, version, warning))
    }
}

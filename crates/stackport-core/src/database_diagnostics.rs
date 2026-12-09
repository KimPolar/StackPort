use crate::{
    db_profiles::Settings, mongo, mysql, oracle, postgres, redis, snowflake, sql_server,
    NetworkDiagnostics, NetworkManager, Result,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

const PROBE_NAME: &str = "Connection test";

#[derive(Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case", deny_unknown_fields)]
pub enum DatabaseTestTarget {
    Sqlite {
        path: String,
        environment: String,
    },
    Postgres {
        settings: postgres::PostgresProfileInput,
        secret: postgres::PostgresPassword,
    },
    Mysql {
        settings: mysql::MysqlSettings,
        secret: mysql::MysqlPassword,
    },
    Redis {
        settings: redis::RedisSettings,
        secret: redis::RedisPassword,
    },
    Mongo {
        settings: mongo::MongoSettings,
        secret: mongo::MongoPassword,
    },
    SqlServer {
        settings: sql_server::ProfileSettings,
        secret: sql_server::Password,
    },
    Oracle {
        settings: oracle::ProfileSettings,
        secret: oracle::Password,
    },
    Snowflake {
        settings: snowflake::ProfileSettings,
        secret: snowflake::AccessToken,
    },
}

impl DatabaseTestTarget {
    fn environment(&self) -> &str {
        match self {
            Self::Sqlite { environment, .. } => environment,
            Self::Postgres { settings, .. } => &settings.environment,
            Self::Mysql { settings, .. } => &settings.environment,
            Self::Redis { settings, .. } => &settings.environment,
            Self::Mongo { settings, .. } => &settings.environment,
            Self::SqlServer { settings, .. } => &settings.environment,
            Self::Oracle { settings, .. } => &settings.environment,
            Self::Snowflake { settings, .. } => &settings.environment,
        }
    }

    fn normalize(self) -> Result<Self> {
        match self {
            Self::Sqlite { .. } => Ok(self),
            Self::Postgres {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Postgres {
                    settings: postgres::profiles::normalize(settings)?,
                    secret,
                })
            }
            Self::Mysql {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Mysql {
                    settings: mysql::profiles::normalize(settings)?,
                    secret,
                })
            }
            Self::Redis {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Redis {
                    settings: redis::profiles::normalize(settings)?,
                    secret,
                })
            }
            Self::Mongo {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Mongo {
                    settings: settings.normalize()?,
                    secret,
                })
            }
            Self::SqlServer {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::SqlServer {
                    settings: settings.normalize()?,
                    secret,
                })
            }
            Self::Oracle {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Oracle {
                    settings: settings.normalize()?,
                    secret,
                })
            }
            Self::Snowflake {
                mut settings,
                secret,
            } => {
                settings.name = PROBE_NAME.into();
                Ok(Self::Snowflake {
                    settings: settings.normalize()?,
                    secret,
                })
            }
        }
    }

    fn endpoint(&self) -> Option<(&str, u16)> {
        match self {
            Self::Sqlite { .. } | Self::Mongo { .. } => None,
            Self::Postgres { settings, .. } => Some((&settings.host, settings.port)),
            Self::Mysql { settings, .. } => Some((&settings.host, settings.port)),
            Self::Redis { settings, .. } => Some((&settings.host, settings.port)),
            Self::SqlServer { settings, .. } => Some((&settings.host, settings.port)),
            Self::Oracle { settings, .. } => Some((&settings.host, settings.port)),
            Self::Snowflake { settings, .. } => Some((&settings.host, 443)),
        }
    }

    async fn run(self) -> CheckResult {
        match self {
            Self::Sqlite { path, .. } => test_sqlite(path).await,
            Self::Postgres { settings, secret } => {
                postgres::test_connection(settings, secret).await
            }
            Self::Mysql { settings, secret } => mysql::test_connection(settings, secret).await,
            Self::Redis { settings, secret } => redis::test_connection(settings, secret).await,
            Self::Mongo { settings, secret } => mongo::test_connection(settings, secret).await,
            Self::SqlServer { settings, secret } => {
                sql_server::test_connection(settings, secret).await
            }
            Self::Oracle { settings, secret } => oracle::test_connection(settings, secret).await,
            Self::Snowflake { settings, secret } => {
                snowflake::test_connection(settings, secret).await
            }
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Connection,
    Read,
}

#[derive(Serialize)]
pub(crate) struct CheckFailure {
    phase: Phase,
    detail: String,
}

impl CheckFailure {
    pub(crate) fn connection(detail: impl Into<String>) -> Self {
        Self {
            phase: Phase::Connection,
            detail: detail.into(),
        }
    }

    pub(crate) fn read(detail: impl Into<String>) -> Self {
        Self {
            phase: Phase::Read,
            detail: detail.into(),
        }
    }
}

pub(crate) type CheckResult = std::result::Result<(), CheckFailure>;

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    NotRun,
    Passed,
    Failed {
        #[serde(flatten)]
        error: CheckFailure,
    },
}

#[derive(Serialize)]
pub struct DatabaseDiagnostic {
    network: Option<NetworkDiagnostics>,
    outcome: Outcome,
}

pub async fn test_database_connection(
    network: Arc<NetworkManager>,
    target: DatabaseTestTarget,
    confirmation: &str,
) -> Result<DatabaseDiagnostic> {
    match target.environment() {
        "PROD" if confirmation != "PROD" => {
            return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into())
        }
        "DEV" | "STAGING" | "PROD" => {}
        _ => return Err("유효한 환경을 선택하세요.".into()),
    }
    let target = target.normalize()?;
    let (network, _permit) = if let Some((host, port)) = target.endpoint() {
        let host = host.to_owned();
        let (report, socket, permit) =
            tokio::task::spawn_blocking(move || network.open_diagnostic_socket(&host, port))
                .await
                .map_err(|_| "네트워크 진단을 완료하지 못했습니다.")??;
        if socket.is_none() {
            return Ok(DatabaseDiagnostic {
                network: Some(report),
                outcome: Outcome::NotRun,
            });
        }
        drop(socket);
        (Some(report), permit)
    } else {
        (None, network.reserve_probe()?)
    };
    let outcome = match target.run().await {
        Ok(()) => Outcome::Passed,
        Err(error) => Outcome::Failed { error },
    };
    Ok(DatabaseDiagnostic { network, outcome })
}

async fn test_sqlite(path: String) -> CheckResult {
    tokio::task::spawn_blocking(move || {
        let path = crate::sqlite_profile_path(&path).map_err(CheckFailure::connection)?;
        let db = crate::open_user_db(&path)
            .map_err(|_| CheckFailure::connection("SQLite 파일을 읽기 전용으로 열 수 없습니다."))?;
        db.query_row("SELECT count(*) FROM sqlite_schema", [], |row| {
            row.get::<_, i64>(0)
        })
        .map(|_| ())
        .map_err(|_| {
            CheckFailure::read(
                "SQLite 스키마를 읽을 수 없습니다. 파일 형식과 접근 권한을 확인하세요.",
            )
        })
    })
    .await
    .map_err(|_| CheckFailure::connection("SQLite 파일 진단을 완료하지 못했습니다."))?
}

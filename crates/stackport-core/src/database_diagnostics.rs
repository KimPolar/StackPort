use crate::{
    db_profiles::Settings, mongo, mysql, oracle, postgres, redis, snowflake, sql_server,
    DiagnosticFailure, DiagnosticSample, DiagnosticStage, NetworkDiagnostics, NetworkManager,
    Result,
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
    fn probe(&self) -> Probe {
        let (component, connection, read) = match self {
            Self::Sqlite { .. } => ("SQLite", "파일 열기", "스키마 읽기"),
            Self::Postgres { .. } => ("PostgreSQL", "TLS 및 로그인", "기본 읽기 쿼리"),
            Self::Mysql { .. } => ("MySQL 계열", "프로토콜 및 로그인", "기본 읽기 쿼리"),
            Self::Redis { .. } => ("Redis", "전송 방식 및 인증", "서버 정보 및 DB 선택"),
            Self::Mongo { .. } => ("MongoDB", "서버 검색 및 인증", "DB 또는 컬렉션 목록 조회"),
            Self::SqlServer { .. } => ("SQL Server", "TLS 및 로그인", "기본 읽기 쿼리"),
            Self::Oracle { .. } => ("Oracle Database", "전송 방식 및 로그인", "기본 읽기 쿼리"),
            Self::Snowflake { .. } => (
                "Snowflake",
                "SQL API 및 토큰 인증",
                "DB·역할·웨어하우스 확인",
            ),
        };
        Probe {
            component,
            connection,
            read,
        }
    }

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

struct Probe {
    component: &'static str,
    connection: &'static str,
    read: &'static str,
}

#[derive(Serialize)]
pub struct DatabaseDiagnostic {
    #[serde(skip)]
    probe: Probe,
    network: Option<NetworkDiagnostics>,
    outcome: Outcome,
}

impl DatabaseDiagnostic {
    pub fn diagnostic_sample(&self) -> DiagnosticSample {
        let component = self.probe.component;
        let mut steps = self
            .network
            .as_ref()
            .map(|n| n.diagnostic_steps(true))
            .unwrap_or_default();
        let failed = match &self.outcome {
            Outcome::NotRun => return DiagnosticSample { component, steps },
            Outcome::Passed => None,
            Outcome::Failed { error } => Some(&error.phase),
        };
        // A failed connection may include transport, authentication or initial
        // session setup. Never guess the reason from the driver's message.
        let connection_failed = matches!(failed, Some(Phase::Connection));
        steps.push(DiagnosticStage {
            phase: self.probe.connection,
            elapsed_ms: None,
            failure: connection_failed.then(|| {
                let action = match component {
                    "SQLite" => "파일 경로와 읽기 권한을 확인하세요.",
                    "Snowflake" => "계정 주소와 토큰 유효 기간, 역할 및 웨어하우스 설정을 확인하세요.",
                    _ => "서버 주소와 암호화 설정, 계정 정보를 확인하세요. 로그인 제한이 있다면 해제될 때까지 기다리세요.",
                };
                DiagnosticFailure::new("DB_CONNECTION_FAILED", "연결 설정 확인 필요", action)
            }),
        });
        if !connection_failed {
            steps.push(DiagnosticStage {
                phase: self.probe.read,
                elapsed_ms: None,
                failure: failed.map(|_| {
                    let action = match component {
                        "SQLite" => "SQLite 파일 형식과 스키마를 읽을 수 있는지 확인하세요.",
                        "Redis" => "시작 DB 번호와 서버 정보 조회 및 DB 선택 권한을 확인하세요.",
                        "MongoDB" => "DB와 컬렉션 목록 조회 권한 및 서버 상태를 확인하세요.",
                        _ => "연결에는 성공했습니다. 읽기 요청에 필요한 권한과 서버 응답 상태를 확인하세요.",
                    };
                    DiagnosticFailure::new("DB_READ_FAILED", "읽기 조건 확인 후 재시도", action)
                }),
            });
        }
        DiagnosticSample { component, steps }
    }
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
    let probe = target.probe();
    let (network, _permit) = if let Some((host, port)) = target.endpoint() {
        let host = host.to_owned();
        let (report, socket, permit) =
            tokio::task::spawn_blocking(move || network.open_diagnostic_socket(&host, port))
                .await
                .map_err(|_| "네트워크 진단을 완료하지 못했습니다.")??;
        if socket.is_none() {
            return Ok(DatabaseDiagnostic {
                probe,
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
    Ok(DatabaseDiagnostic {
        probe,
        network,
        outcome,
    })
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostic_sample::tests::{check_privacy, connected, PRIVATE};

    #[test]
    fn database_records_only_executed_stages_and_never_a_driver_message() {
        let mut report = DatabaseDiagnostic {
            network: None,
            probe: DatabaseTestTarget::Sqlite {
                path: PRIVATE.into(),
                environment: "DEV".into(),
            }
            .probe(),
            outcome: Outcome::Failed {
                error: CheckFailure::connection(PRIVATE),
            },
        };
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert_eq!(sample.component, "SQLite");
        assert_eq!(sample.steps.len(), 1);
        assert_eq!(
            sample.steps[0].failure.as_ref().unwrap().code,
            "DB_CONNECTION_FAILED"
        );
        report.outcome = Outcome::Failed {
            error: CheckFailure::read(PRIVATE),
        };
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert!(sample.steps[0].failure.is_none());
        assert_eq!(
            sample.steps[1].failure.as_ref().unwrap().code,
            "DB_READ_FAILED"
        );
        let mut network = connected();
        network.dns.status = "timed_out";
        network.tcp.status = "not_tested";
        report.network = Some(network);
        report.probe = Probe {
            component: "PostgreSQL",
            connection: "TLS 및 로그인",
            read: "기본 읽기 쿼리",
        };
        report.outcome = Outcome::NotRun;
        let sample = report.diagnostic_sample();
        assert_eq!(sample.steps.len(), 1);
        assert_eq!(
            sample.steps[0].failure.as_ref().unwrap().code,
            "DB_DNS_TIMED_OUT"
        );
    }
}

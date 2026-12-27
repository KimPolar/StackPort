use crate::{
    sftp, ssh,
    ssh_transport::{self, SshAddress, CONNECT_TIMEOUT},
    NetworkDiagnostics, NetworkManager, Result, SshCredentials, SshManager,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};
use tokio::time::{timeout, timeout_at, Instant};

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SshDiagnosticAccess {
    Ssh,
    Sftp,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Phase {
    Handshake,
    Authentication,
    Channel,
    Subsystem,
    Directory,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    Passed,
    Failed { code: &'static str, detail: String },
}

#[derive(Serialize)]
struct Step {
    phase: Phase,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Serialize)]
pub struct SshDiagnostic {
    network: NetworkDiagnostics,
    access: SshDiagnosticAccess,
    steps: Vec<Step>,
}

impl SshDiagnostic {
    fn passed(&mut self, phase: Phase) {
        self.steps.push(Step {
            phase,
            outcome: Outcome::Passed,
        });
    }

    fn failed(&mut self, phase: Phase, code: &'static str, detail: impl Into<String>) {
        self.steps.push(Step {
            phase,
            outcome: Outcome::Failed {
                code,
                detail: detail.into(),
            },
        });
    }
}

pub async fn test_ssh_connection(
    network: Arc<NetworkManager>,
    manager: Arc<SshManager>,
    host: String,
    port: u16,
    username: String,
    credentials: SshCredentials,
    access: SshDiagnosticAccess,
) -> Result<SshDiagnostic> {
    let username = ssh::normalize_username(&username)?;
    let (network, socket, _permit) =
        tokio::task::spawn_blocking(move || network.open_diagnostic_socket(&host, port))
            .await
            .map_err(|_| "네트워크 진단을 완료하지 못했습니다.")??;
    let mut report = SshDiagnostic {
        network,
        access,
        steps: Vec::new(),
    };
    let Some(socket) = socket else {
        return Ok(report);
    };
    let socket = (|| {
        socket.set_nonblocking(true)?;
        socket.set_nodelay(true)?;
        tokio::net::TcpStream::from_std(socket)
    })()
    .map_err(|_| "연결한 TCP 소켓을 SSH에서 사용할 수 없습니다.")?;
    let address = SshAddress {
        host: &report.network.host,
        port,
        username: &username,
    };
    let deadline = Instant::now() + CONNECT_TIMEOUT;
    let mut route = match timeout_at(
        deadline,
        ssh_transport::handshake_pinned_socket(manager, address, &credentials, socket),
    )
    .await
    {
        Ok(Ok(route)) => route,
        Ok(Err(detail)) => {
            report.failed(Phase::Handshake, "SSH_HANDSHAKE_FAILED", detail);
            return Ok(report);
        }
        Err(_) => {
            report.failed(
                Phase::Handshake,
                "SSH_HANDSHAKE_TIMEOUT",
                "SSH 키 교환 응답 시간이 초과되었습니다.",
            );
            return Ok(report);
        }
    };
    report.passed(Phase::Handshake);

    match timeout_at(
        credentials.authentication_deadline(deadline),
        ssh_transport::authenticate(&mut route.connection, &username, credentials),
    )
    .await
    {
        Ok(Ok(())) => {
            report.passed(Phase::Authentication);
            match access {
                SshDiagnosticAccess::Ssh => match timeout(
                    Duration::from_secs(10),
                    route.connection.channel_open_session(),
                )
                .await
                {
                    Ok(Ok(_)) => report.passed(Phase::Channel),
                    Ok(Err(_)) => report.failed(
                        Phase::Channel,
                        "SSH_CHANNEL_FAILED",
                        "SSH 세션 채널을 열 수 없습니다.",
                    ),
                    Err(_) => report.failed(
                        Phase::Channel,
                        "SSH_CHANNEL_TIMEOUT",
                        "SSH 세션 채널 응답 시간이 초과되었습니다.",
                    ),
                },
                SshDiagnosticAccess::Sftp => match sftp::prepare_session(&route).await {
                    Ok(prepared) => {
                        report.passed(Phase::Subsystem);
                        match sftp::test_start_directory(&prepared).await {
                            Ok(()) => report.passed(Phase::Directory),
                            Err(detail) => {
                                report.failed(Phase::Directory, "SFTP_DIRECTORY_FAILED", detail)
                            }
                        }
                    }
                    Err(error) => {
                        report.failed(Phase::Subsystem, "SFTP_START_FAILED", error.into_message())
                    }
                },
            }
        }
        Ok(Err(detail)) => report.failed(Phase::Authentication, "SSH_AUTH_FAILED", detail),
        Err(_) => report.failed(
            Phase::Authentication,
            "SSH_AUTH_TIMEOUT",
            "SSH 사용자 인증 응답 시간이 초과되었습니다.",
        ),
    }
    route.close().await;
    Ok(report)
}

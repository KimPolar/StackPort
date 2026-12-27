use crate::{
    sftp, ssh,
    ssh_transport::{self, SshAddress, CONNECT_TIMEOUT},
    DiagnosticFailure, DiagnosticSample, DiagnosticStage, NetworkDiagnostics, NetworkManager,
    Result, SshCredentials, SshManager,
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
    Failed {
        code: &'static str,
        detail: String,
        #[serde(skip)]
        request: Option<&'static str>,
    },
}

#[derive(Serialize)]
struct Step {
    phase: Phase,
    #[serde(skip)]
    elapsed_ms: u64,
    #[serde(flatten)]
    outcome: Outcome,
}

#[derive(Serialize)]
pub struct SshDiagnostic {
    network: NetworkDiagnostics,
    access: SshDiagnosticAccess,
    steps: Vec<Step>,
    #[serde(skip)]
    stage_start: Instant,
}

impl SshDiagnostic {
    pub fn diagnostic_sample(&self) -> DiagnosticSample {
        let component = match self.access {
            SshDiagnosticAccess::Ssh => "SSH",
            SshDiagnosticAccess::Sftp => "SFTP",
        };
        let mut steps = self.network.diagnostic_steps(false);
        steps.extend(self.steps.iter().map(|step| DiagnosticStage {
            phase: match &step.outcome {
                Outcome::Failed {
                    request: Some(name),
                    ..
                } => name,
                _ => match step.phase {
                    Phase::Handshake => "SSH 키 교환 및 지문 검증",
                    Phase::Authentication => "사용자 인증",
                    Phase::Channel => "SSH 세션 채널",
                    Phase::Subsystem => "SFTP 서브시스템",
                    Phase::Directory => "시작 폴더 읽기",
                },
            },
            elapsed_ms: Some(step.elapsed_ms),
            failure: match &step.outcome {
                Outcome::Passed => None,
                Outcome::Failed { code, .. } => Some(ssh_failure(code)),
            },
        }));
        DiagnosticSample { component, steps }
    }

    fn record(&mut self, phase: Phase, outcome: Outcome) {
        let now = Instant::now();
        self.steps.push(Step {
            phase,
            elapsed_ms: (now - self.stage_start).as_millis() as u64,
            outcome,
        });
        self.stage_start = now;
    }

    fn passed(&mut self, phase: Phase) {
        self.record(phase, Outcome::Passed);
    }

    fn failed(&mut self, phase: Phase, code: &'static str, detail: impl Into<String>) {
        self.record(
            phase,
            Outcome::Failed {
                code,
                detail: detail.into(),
                request: None,
            },
        );
    }

    fn sftp_failed(&mut self, phase: Phase, code: &'static str, error: crate::SftpOpenError) {
        self.record(
            phase,
            Outcome::Failed {
                code,
                request: Some(error.diagnostic_phase()),
                detail: error.into_message(),
            },
        );
    }
}

pub(crate) fn ssh_failure(code: &str) -> DiagnosticFailure {
    let (code, retry, action) = match code {
        "SSH_HANDSHAKE_FAILED" => ("SSH_HANDSHAKE_FAILED", "서버 설정·지문 확인 필요",
            "SSH 포트와 키 교환 설정을 확인하세요. 지문이 바뀌었다면 서버 관리자에게 받은 값과 대조하세요."),
        "SSH_HANDSHAKE_TIMEOUT" => ("SSH_HANDSHAKE_TIMEOUT", "서버 응답 확인 후 재시도",
            "SSH 서비스가 해당 포트에서 응답하는지 확인하세요."),
        "SSH_AUTH_FAILED" => ("SSH_AUTH_FAILED", "인증 설정 확인 필요",
            "사용자 이름과 인증 방식을 확인하세요. 서버에 로그인 제한이 있다면 해제될 때까지 기다리세요."),
        "SSH_AUTH_TIMEOUT" => ("SSH_AUTH_TIMEOUT", "인증 응답 확인 후 재시도",
            "인증 요청에 제때 응답했는지, 서버에서 추가 인증을 요구하는지 확인하세요."),
        "SSH_CHANNEL_FAILED" => ("SSH_CHANNEL_FAILED", "세션 정책 확인 필요",
            "SSH 세션 채널이 허용되는지, 동시 세션 한도에 도달했는지 확인하세요."),
        "SSH_CHANNEL_TIMEOUT" => ("SSH_CHANNEL_TIMEOUT", "서버 응답 확인 후 재시도",
            "서버의 SSH 세션 채널 응답이 늦어지고 있습니다. 네트워크와 서버 부하를 확인하세요."),
        "SFTP_START_FAILED" => ("SFTP_START_FAILED", "SFTP 설정 확인 필요",
            "SSH 인증에는 성공했습니다. 계정의 SFTP 사용 권한, 동시 세션 한도와 SFTP 버전 3 지원 여부를 확인하세요."),
        "SFTP_DIRECTORY_FAILED" => ("SFTP_DIRECTORY_FAILED", "시작 폴더 확인 필요",
            "SFTP 인증에는 성공했습니다. 시작 폴더의 읽기 권한을 확인하고 연결 후 접근 가능한 다른 경로를 입력해 보세요."),
        _ => ("SSH_TEST_FAILED", "연결 설정 확인 필요", "연결 테스트 화면에서 실패한 단계와 설정을 확인하세요."),
    };
    DiagnosticFailure::new(code, retry, action)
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
        stage_start: Instant::now(),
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
                            Err(detail) => report.sftp_failed(
                                Phase::Directory,
                                "SFTP_DIRECTORY_FAILED",
                                detail,
                            ),
                        }
                    }
                    Err(error) => report.sftp_failed(Phase::Subsystem, "SFTP_START_FAILED", error),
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostic_sample::tests::{check_privacy, connected, PRIVATE};

    #[test]
    fn distinguishes_sftp_startup_and_directory_failures_without_server_or_path_text() {
        let mut report = SshDiagnostic {
            network: connected(),
            access: SshDiagnosticAccess::Sftp,
            steps: Vec::new(),
            stage_start: Instant::now(),
        };
        report.passed(Phase::Handshake);
        report.passed(Phase::Authentication);
        report.failed(Phase::Subsystem, "SFTP_START_FAILED", PRIVATE);
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert_eq!(sample.component, "SFTP");
        assert_eq!(sample.steps.len(), 5);
        assert_eq!(
            sample.steps[4].failure.as_ref().unwrap().code,
            "SFTP_START_FAILED"
        );
        report.steps.pop();
        report.passed(Phase::Subsystem);
        report.failed(Phase::Directory, "SFTP_DIRECTORY_FAILED", PRIVATE);
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert!(sample.steps[..5].iter().all(|step| step.failure.is_none()));
        assert_eq!(
            sample.steps[5].failure.as_ref().unwrap().code,
            "SFTP_DIRECTORY_FAILED"
        );
        assert_eq!(ssh_failure(PRIVATE).code, "SSH_TEST_FAILED");
    }
}

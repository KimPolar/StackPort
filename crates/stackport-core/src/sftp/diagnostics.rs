use super::{DirectoryRequest, SftpOpenError, SftpOpened};
use crate::{DiagnosticFailure, DiagnosticSample, DiagnosticStage};

// Validation, trust and SSH login still return the original text error.
// Only a pinned, authenticated transport starts an SFTP diagnostic.
#[derive(serde::Serialize)]
#[serde(untagged)]
pub enum SftpConnectionError {
    Setup(String),
    Startup(Box<crate::DiagnosticResponse<SftpOpenError>>),
}

impl From<String> for SftpConnectionError {
    fn from(message: String) -> Self {
        Self::Setup(message)
    }
}

#[derive(Debug, Clone, Copy)]
pub(super) enum StartupIssue {
    Session,
    Channel,
    ChannelTimeout,
    Subsystem,
    SubsystemTimeout,
    Protocol,
    ProtocolTimeout,
    Version,
    Directory(DirectoryRequest),
    DirectoryTimeout,
    Reconnect,
}

impl StartupIssue {
    fn phase(self) -> &'static str {
        match self {
            Self::Session => "SSH 세션 확인",
            Self::Channel | Self::ChannelTimeout => "SFTP 채널 열기",
            Self::Subsystem | Self::SubsystemTimeout => "SFTP 서브시스템",
            Self::Protocol | Self::ProtocolTimeout => "SFTP 프로토콜 시작",
            Self::Version => "SFTP 버전 확인",
            Self::Directory(request) => request.label(true),
            Self::DirectoryTimeout => "시작 폴더 읽기",
            Self::Reconnect => "별도 SFTP 연결",
        }
    }

    fn stage(self) -> DiagnosticStage {
        let advice = match self {
            Self::Session => DiagnosticFailure::new("SFTP_SESSION_FAILED", "열린 세션 확인 필요",
                "SSH가 연결되어 있는지 확인하고 사용하지 않는 파일 세션을 닫으세요."),
            Self::Channel => DiagnosticFailure::new("SFTP_CHANNEL_FAILED", "채널 설정 확인 필요",
                "SSH 서버의 동시 세션 제한을 확인하고, 필요하면 별도 SFTP 연결을 사용하세요."),
            Self::Subsystem => DiagnosticFailure::new("SFTP_SUBSYSTEM_FAILED", "서버 설정 확인 필요",
                "SSH 서버의 SFTP 서브시스템 설정과 이 계정의 파일 접근 권한을 확인하세요."),
            Self::Protocol => DiagnosticFailure::new("SFTP_PROTOCOL_FAILED", "프로토콜 확인 필요",
                "서브시스템 승인 후 통신이 중단됐습니다. 서버의 SFTP 시작 로그와 설정을 확인하세요."),
            Self::Version => DiagnosticFailure::new("SFTP_VERSION_UNSUPPORTED", "지원 버전 확인 필요",
                "서버가 SFTP 버전 3을 지원하는지 확인하세요."),
            Self::Directory(_) => crate::ssh_diagnostics::ssh_failure("SFTP_DIRECTORY_FAILED"),
            Self::Reconnect => DiagnosticFailure::new("SFTP_RECONNECT_FAILED", "별도 연결 확인 필요",
                "추가 연결을 허용하는지 확인하고 파일 전용 연결에서 인증과 SFTP 사용 권한을 테스트하세요."),
            Self::ChannelTimeout | Self::SubsystemTimeout | Self::ProtocolTimeout | Self::DirectoryTimeout =>
                DiagnosticFailure::new("SFTP_TIMEOUT", "서버 응답 확인 후 재시도",
                    "SFTP 응답 시간이 초과됐습니다. 네트워크와 서버 부하를 확인한 뒤 파일 탐색을 다시 여세요."),
        };
        DiagnosticStage {
            phase: self.phase(),
            elapsed_ms: None,
            failure: Some(advice),
        }
    }
}

impl SftpOpenError {
    pub(crate) fn diagnostic_phase(&self) -> &'static str {
        self.issue.phase()
    }

    pub fn linked_diagnostic(&self) -> DiagnosticSample {
        self.diagnostic("SSH 연동 SFTP")
    }

    pub(super) fn diagnostic(&self, component: &'static str) -> DiagnosticSample {
        let mut steps = vec![self.issue.stage()];
        if self.reconnect_failed {
            steps.push(StartupIssue::Reconnect.stage());
        }
        DiagnosticSample { component, steps }
    }
}

impl SftpOpened {
    pub fn linked_diagnostic(&self) -> DiagnosticSample {
        self.diagnostic("SSH 연동 SFTP")
    }

    pub(super) fn diagnostic(&self, component: &'static str) -> DiagnosticSample {
        let passed = |phase| DiagnosticStage {
            phase,
            elapsed_ms: None,
            failure: None,
        };
        let channel = if self.separate_transport {
            "별도 SFTP 연결"
        } else {
            "SFTP 채널 및 프로토콜"
        };
        let directory = self
            .initial_issue
            .map(StartupIssue::stage)
            .unwrap_or_else(|| passed("시작 폴더 읽기"));
        DiagnosticSample {
            component,
            steps: vec![passed(channel), directory],
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn linked_failures_keep_requests_and_retries_without_transport_details() {
        let error = SftpOpenError::rejected("private reason")
            .at(StartupIssue::Subsystem)
            .with_reconnect_error("sensitive server response".into());
        let sample = error.linked_diagnostic();
        assert_eq!(sample.steps.len(), 2);
        assert_eq!(
            sample.steps[0].failure.as_ref().unwrap().code,
            "SFTP_SUBSYSTEM_FAILED"
        );
        assert_eq!(
            sample.steps[1].failure.as_ref().unwrap().code,
            "SFTP_RECONNECT_FAILED"
        );
        let json = serde_json::to_string(&sample).unwrap();
        assert!(!json.contains("private") && !json.contains("sensitive"));
        for (request, name) in [
            (DirectoryRequest::Resolve, "REALPATH"),
            (DirectoryRequest::Open, "OPENDIR"),
            (DirectoryRequest::Read, "READDIR"),
            (DirectoryRequest::Close, "CLOSE"),
        ] {
            assert!(StartupIssue::Directory(request)
                .stage()
                .phase
                .contains(name));
        }
    }
}

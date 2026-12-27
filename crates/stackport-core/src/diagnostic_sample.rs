//! Redacted at the probe boundary. Only product-defined labels, status codes
//! and elapsed times are retained. Never serialize an original probe to filter it.
use crate::{NetworkDiagnostics, RouteDiagnostic, RouteTool, WebDiagnostic, WebResponse};
use serde::Serialize;

#[derive(Clone, Debug, Serialize)]
pub struct DiagnosticSample {
    pub component: &'static str,
    pub steps: Vec<DiagnosticStage>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DiagnosticStage {
    pub phase: &'static str,
    pub elapsed_ms: Option<u64>,
    pub failure: Option<DiagnosticFailure>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DiagnosticFailure {
    pub code: &'static str,
    pub retry: &'static str,
    pub action: &'static str,
}

impl DiagnosticFailure {
    pub(crate) fn new(code: &'static str, retry: &'static str, action: &'static str) -> Self {
        Self {
            code,
            retry,
            action,
        }
    }
}

impl NetworkDiagnostics {
    pub fn diagnostic_sample(&self) -> DiagnosticSample {
        DiagnosticSample {
            component: "DNS·TCP",
            steps: self.diagnostic_steps(false),
        }
    }

    pub(crate) fn diagnostic_steps(&self, database: bool) -> Vec<DiagnosticStage> {
        // DB profile tests use separate DB_* codes for the same transport failures.
        let code = |network, db| if database { db } else { network };
        let failure = match self.dns.status {
            "literal" | "resolved" => None,
            "busy" => Some(DiagnosticFailure::new(
                code("DNS_BUSY", "DB_DNS_BUSY"),
                "진행 중인 조회가 끝난 뒤 재시도",
                "이전 DNS 조회가 끝날 때까지 기다리세요.",
            )),
            "timed_out" => Some(DiagnosticFailure::new(
                code("DNS_TIMED_OUT", "DB_DNS_TIMED_OUT"),
                "네트워크 복구 후 재시도",
                "DNS 서버의 응답과 VPN 연결 상태를 확인하세요.",
            )),
            _ => Some(DiagnosticFailure::new(
                code("DNS_FAILED", "DB_DNS_FAILED"),
                "설정 확인 후 재시도",
                "호스트 이름과 DNS 설정을 확인하세요.",
            )),
        };
        let dns = DiagnosticStage {
            phase: if self.dns.status == "literal" {
                "IP 주소 확인"
            } else {
                "DNS 조회"
            },
            elapsed_ms: Some(self.dns.elapsed_ms),
            failure,
        };
        if dns.failure.is_some() {
            return vec![dns];
        }
        let failure = match self.tcp.status {
            "connected" => None,
            "refused" => Some(DiagnosticFailure::new(
                code("TCP_REFUSED", "DB_TCP_REFUSED"),
                "서비스 확인 후 재시도",
                "대상 서비스가 실행 중인지, 지정한 포트에서 연결을 받는지 확인하세요.",
            )),
            "unreachable" => Some(DiagnosticFailure::new(
                code("TCP_UNREACHABLE", "DB_TCP_UNREACHABLE"),
                "경로 확인 후 재시도",
                "서버까지의 네트워크 경로와 VPN 연결을 확인하세요.",
            )),
            "timed_out" => Some(DiagnosticFailure::new(
                code("TCP_TIMED_OUT", "DB_TCP_TIMED_OUT"),
                "네트워크 확인 후 재시도",
                "포트 응답이 늦거나 차단되었을 수 있습니다. 네트워크와 방화벽 설정을 확인하세요.",
            )),
            _ => Some(DiagnosticFailure::new(
                code("TCP_FAILED", "DB_TCP_FAILED"),
                "설정 확인 후 재시도",
                "서버 주소와 포트, 네트워크 연결을 확인하세요.",
            )),
        };
        vec![
            dns,
            DiagnosticStage {
                phase: "TCP 연결",
                elapsed_ms: Some(self.tcp.elapsed_ms),
                failure,
            },
        ]
    }
}

impl RouteDiagnostic {
    pub fn diagnostic_sample(&self, tool: RouteTool) -> DiagnosticSample {
        // An exit code describes the tool process, not end-to-end reachability.
        let component = match tool {
            RouteTool::Ping => "Ping",
            RouteTool::Trace => "경로 추적",
        };
        let failure = if self.timed_out {
            Some(DiagnosticFailure::new("ROUTE_TIMEOUT", "경로 확인 후 재시도",
                "진단 도구가 제한 시간 안에 끝나지 않았습니다. 네트워크 경로와 ICMP 허용 여부를 확인하세요."))
        } else if self.exit_code != Some(0) {
            Some(DiagnosticFailure::new("ROUTE_FAILED", "설정 확인 후 재시도",
                "진단 도구가 정상 종료되지 않았습니다. 대상 이름과 선택한 IP 버전, 도구의 출력을 확인하세요."))
        } else {
            None
        };
        DiagnosticSample {
            component,
            steps: vec![DiagnosticStage {
                phase: "진단 도구 실행",
                elapsed_ms: Some(self.elapsed_ms),
                failure,
            }],
        }
    }
}

impl WebDiagnostic {
    pub fn diagnostic_sample(&self) -> DiagnosticSample {
        let component = if self.origin.starts_with("https://") {
            "HTTPS"
        } else {
            "HTTP"
        };
        let steps = self
            .samples
            .iter()
            .map(|sample| {
                let (phase, failure) = match &sample.response {
                    WebResponse::Received {
                        status_code: 200..=299,
                        ..
                    } => ("HTTP 2xx 응답", None),
                    WebResponse::Received { status_code, .. } => {
                        ("HTTP 응답 상태", Some(http_status(*status_code)))
                    }
                    WebResponse::Failed { reason, .. } => {
                        let (phase, failure) = web_failure(reason);
                        (phase, Some(failure))
                    }
                };
                DiagnosticStage {
                    phase,
                    elapsed_ms: Some(sample.elapsed_ms),
                    failure,
                }
            })
            .collect();
        DiagnosticSample { component, steps }
    }
}

fn http_status(status: u32) -> DiagnosticFailure {
    match status {
        300..=399 => DiagnosticFailure::new(
            "HTTP_3XX",
            "대상 확인 후 재시도",
            "리디렉션 또는 캐시 관련 응답입니다. 원래 요청과 응답 상태를 확인하세요.",
        ),
        401 | 403 => DiagnosticFailure::new(
            "HTTP_ACCESS",
            "접근 권한 확인 필요",
            "서버가 접근을 허용하지 않았습니다. 대상 경로와 인증 요구 사항을 확인하세요.",
        ),
        405 => DiagnosticFailure::new(
            "HTTP_405",
            "메서드 확인 후 재시도",
            "서버에서 허용하는 HTTP 요청 메서드를 확인하세요.",
        ),
        429 => DiagnosticFailure::new(
            "HTTP_429",
            "요청 제한 해제 후 재시도",
            "요청 횟수를 줄이고 서버가 안내한 대기 시간을 지키세요.",
        ),
        400..=499 => DiagnosticFailure::new(
            "HTTP_4XX",
            "요청 확인 후 재시도",
            "주소의 경로와 요청 메서드, 서버에서 요구하는 접근 조건을 확인하세요.",
        ),
        500..=599 => DiagnosticFailure::new(
            "HTTP_5XX",
            "서비스 복구 후 재시도",
            "서버 또는 게이트웨이에서 오류를 반환했습니다. 서비스 상태를 확인하세요.",
        ),
        _ => DiagnosticFailure::new(
            "HTTP_STATUS",
            "응답 확인 필요",
            "웹 상태 확인 화면에서 HTTP 응답 코드를 확인하세요.",
        ),
    }
}

fn web_failure(reason: &str) -> (&'static str, DiagnosticFailure) {
    let (phase, code, retry, action) = match reason {
        "timeout" => (
            "HTTP 요청",
            "HTTP_TIMEOUT",
            "응답 상태 확인 후 재시도",
            "네트워크 지연이나 서버 부하가 있는지 확인하세요.",
        ),
        "dns" => (
            "DNS 조회",
            "HTTP_DNS",
            "설정 확인 후 재시도",
            "URL의 호스트 이름과 DNS 설정을 확인하세요.",
        ),
        "connection" => (
            "서버 연결",
            "HTTP_CONNECTION",
            "경로 확인 후 재시도",
            "서버 주소와 포트, 네트워크 경로를 확인하세요.",
        ),
        "certificate" => (
            "인증서 검증",
            "HTTPS_CERTIFICATE",
            "인증서 확인 필요",
            "호스트 이름과 인증서의 유효 기간, 신뢰 체인을 확인하세요.",
        ),
        "tls" => (
            "TLS 연결",
            "HTTPS_TLS",
            "설정 확인 후 재시도",
            "서버의 TLS 설정과 클라이언트 인증서 요구 사항을 확인하세요.",
        ),
        "headers" => (
            "응답 헤더",
            "HTTP_HEADERS",
            "서버 설정 확인 필요",
            "응답 헤더의 크기와 개수를 서버 관리자에게 확인하세요.",
        ),
        _ => (
            "HTTP 요청",
            "HTTP_FAILED",
            "요청 확인 필요",
            "대상 URL과 웹 상태 확인 화면의 Windows 오류 번호를 확인하세요.",
        ),
    };
    (phase, DiagnosticFailure::new(code, retry, action))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::{
        network::{DiagnosticStep, TcpAttempt},
        web_check::{WebHeader, WebSample, WebTls},
    };

    pub(crate) const PRIVATE: &str = "private-canary-731";

    pub(crate) fn connected() -> NetworkDiagnostics {
        NetworkDiagnostics {
            host: PRIVATE.into(),
            port: 53567,
            dns: DiagnosticStep {
                status: "resolved",
                elapsed_ms: 12,
            },
            tcp: DiagnosticStep {
                status: "connected",
                elapsed_ms: 8,
            },
            addresses: vec![PRIVATE.into()],
            attempts: vec![TcpAttempt {
                address: PRIVATE.into(),
                status: PRIVATE,
                elapsed_ms: 2,
            }],
            connected_address: Some(PRIVATE.into()),
        }
    }

    pub(crate) fn check_privacy(sample: &DiagnosticSample) {
        let json = serde_json::to_string(sample).unwrap();
        for raw in [PRIVATE, "53567", "192.0.2.43"] {
            assert!(
                !json.contains(raw),
                "private probe information reached a journal sample"
            );
        }
    }

    #[test]
    fn network_retains_stage_times_and_fixed_codes_only_for_attempted_stages() {
        let mut report = connected();
        report.tcp.status = "refused";
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert_eq!(sample.steps[0].elapsed_ms, Some(12));
        assert_eq!(sample.steps[1].elapsed_ms, Some(8));
        assert_eq!(
            sample.steps[1].failure.as_ref().unwrap().code,
            "TCP_REFUSED"
        );
        assert_eq!(
            report.diagnostic_steps(true)[1]
                .failure
                .as_ref()
                .unwrap()
                .code,
            "DB_TCP_REFUSED"
        );
        report.dns.status = "busy";
        let sample = report.diagnostic_sample();
        assert_eq!(sample.steps.len(), 1);
        assert_eq!(sample.steps[0].failure.as_ref().unwrap().code, "DNS_BUSY");
        report.dns.status = PRIVATE;
        check_privacy(&report.diagnostic_sample());
    }

    #[test]
    fn route_keeps_process_status_without_command_output_or_target() {
        let mut route = RouteDiagnostic {
            target: "192.0.2.43".into(),
            output: PRIVATE.into(),
            errors: PRIVATE.into(),
            timed_out: false,
            truncated: true,
            elapsed_ms: 42,
            exit_code: Some(0),
        };
        let sample = route.diagnostic_sample(RouteTool::Trace);
        check_privacy(&sample);
        assert!(sample.steps[0].failure.is_none());
        route.timed_out = true;
        route.exit_code = None;
        let sample = route.diagnostic_sample(RouteTool::Ping);
        assert_eq!(
            sample.steps[0].failure.as_ref().unwrap().code,
            "ROUTE_TIMEOUT"
        );
    }

    #[test]
    fn independent_web_responses_never_export_origin_headers_tls_or_unknown_errors() {
        let report = WebDiagnostic {
            origin: format!("https://{PRIVATE}:53567"),
            samples: vec![
                WebSample {
                    elapsed_ms: 2,
                    response: WebResponse::Received {
                        status_code: 204,
                        headers: vec![WebHeader {
                            name: PRIVATE.into(),
                            value: PRIVATE.into(),
                        }],
                        tls: Some(WebTls {
                            protocol: Some(PRIVATE),
                            cipher_suite: Some(PRIVATE.into()),
                            cipher_bits: Some(53567),
                        }),
                    },
                },
                WebSample {
                    elapsed_ms: 6,
                    response: WebResponse::Received {
                        status_code: 429,
                        headers: vec![],
                        tls: None,
                    },
                },
                WebSample {
                    elapsed_ms: 4,
                    response: WebResponse::Failed {
                        reason: "certificate",
                        os_error: 53567,
                    },
                },
                WebSample {
                    elapsed_ms: 1,
                    response: WebResponse::Failed {
                        reason: PRIVATE,
                        os_error: 53567,
                    },
                },
            ],
        };
        let sample = report.diagnostic_sample();
        check_privacy(&sample);
        assert_eq!(sample.component, "HTTPS");
        let codes: Vec<_> = sample
            .steps
            .iter()
            .map(|step| step.failure.as_ref().map(|f| f.code))
            .collect();
        assert_eq!(
            codes,
            [
                None,
                Some("HTTP_429"),
                Some("HTTPS_CERTIFICATE"),
                Some("HTTP_FAILED")
            ]
        );
    }
}

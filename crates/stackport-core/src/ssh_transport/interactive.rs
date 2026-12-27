use super::{SshConnection, SshCredentials, CONNECT_TIMEOUT};
use crate::Result;
use russh::{
    client::{AuthResult, KeyboardInteractiveAuthResponse as Response, Prompt},
    MethodKind,
};
use serde::Serialize;
use std::{
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{
    io::{self, AsyncRead, AsyncWrite, AsyncWriteExt},
    sync::oneshot,
    time::{timeout, Instant},
};
use zeroize::Zeroize;

const MAX_ROUNDS: usize = 8;
const MAX_PROMPTS: usize = 8;
const ANSWER_TIMEOUT: Duration = Duration::from_secs(120);
const INTERACTIVE_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_BANNER: usize = 8192;

// SSH_MSG_USERAUTH_BANNER is independent of keyboard-interactive questions.
// The handler must not block the SSH reader or issue a protocol response.
#[derive(Default, Clone)]
pub(super) struct Banners(Arc<Mutex<String>>);

impl Banners {
    pub(super) fn record(&self, text: &str) {
        let Ok(mut pending) = self.0.lock() else {
            return;
        };
        let separator = usize::from(!pending.is_empty());
        let remaining = MAX_BANNER.saturating_sub(pending.len() + separator);
        if !valid_text(text, remaining) {
            *pending =
                "서버 공지가 너무 길거나 지원하지 않는 문자가 있어 표시할 수 없습니다.".into();
        } else if !text.trim().is_empty() {
            if !pending.is_empty() {
                pending.push('\n');
            }
            pending.push_str(text.trim());
        }
    }

    fn take(&self) -> Option<String> {
        let mut pending = self.0.lock().ok()?;
        (!pending.is_empty()).then(|| std::mem::take(&mut *pending))
    }
}

#[derive(Serialize)]
pub struct SshChallenge {
    pub name: String,
    pub instructions: String,
    pub prompts: Vec<SshPrompt>,
}

#[derive(Serialize)]
pub struct SshPrompt {
    pub prompt: String,
    pub echo: bool,
}

type Answers = Pin<Box<dyn Future<Output = Result<Vec<String>>> + Send>>;
pub(super) type Ask = Arc<dyn Fn(SshChallenge) -> Answers + Send + Sync>;

// russh waits for AuthInfoResponse without reading the transport. Keep
// reading into a bounded buffer so EOF can dismiss a pending human prompt.
// Dropping the connection also stops a pump blocked on an idle peer.
pub(super) fn monitor<S>(
    stream: S,
) -> (
    impl AsyncRead + AsyncWrite + Unpin + Send,
    oneshot::Receiver<()>,
)
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut source, writer) = io::split(stream);
    let (reader, mut sink) = io::simplex(64 * 1024);
    let (mut ended, closed) = oneshot::channel();
    tokio::spawn(async move {
        tokio::select! {
            _ = ended.closed() => {}
            _ = io::copy(&mut source, &mut sink) => { let _ = ended.send(()); }
        }
        // A split SimplexStream shares its lifetime with the reader. Signal
        // EOF explicitly so russh can drain any final bytes and then exit.
        let _ = sink.shutdown().await;
    });
    (io::join(reader, writer), closed)
}

impl SshCredentials {
    pub fn interactive<F, Fut>(ask: F) -> Self
    where
        F: Fn(SshChallenge) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<Vec<String>>> + Send + 'static,
    {
        Self::Interactive {
            ask: Arc::new(move |challenge| Box::pin(ask(challenge))),
        }
    }

    pub fn with_interactive(self, prompts: Self) -> Result<Self> {
        match (self, prompts) {
            (
                first @ (Self::Password { .. }
                | Self::BoundPassword { .. }
                | Self::Agent { .. }
                | Self::PrivateKey { .. }),
                Self::Interactive { ask },
            ) => Ok(Self::WithInteractive {
                first: Box::new(first),
                ask,
            }),
            _ => Err("SSH 인증 방식 조합을 확인하세요.".into()),
        }
    }

    pub(super) fn first_method(&self) -> &Self {
        match self {
            Self::WithInteractive { first, .. } => first,
            _ => self,
        }
    }

    pub(crate) fn manual_file_method(&self) -> Option<&'static str> {
        match self {
            Self::Interactive { .. } => Some("keyboard_interactive"),
            Self::Agent { .. } => Some("agent"),
            Self::WithInteractive { first, .. } => match first.as_ref() {
                Self::PrivateKey { .. } => Some("private_key_interactive"),
                Self::Agent { .. } => Some("agent_interactive"),
                _ => Some("password_interactive"),
            },
            _ => None,
        }
    }

    pub(crate) fn is_interactive(&self) -> bool {
        matches!(
            self,
            Self::Interactive { .. } | Self::WithInteractive { .. }
        )
    }

    // Only a verified connection that explicitly asks a human for responses
    // gets extra time. Other methods share the original handshake deadline.
    pub(crate) fn authentication_deadline(&self, deadline: Instant) -> Instant {
        if self.is_interactive() {
            Instant::now() + INTERACTIVE_TIMEOUT
        } else {
            deadline
        }
    }
}

// Advertising keyboard-interactive alone is not enough. A rejected first
// factor must never cause another attempt or a prompt for an OTP.
pub(super) fn next_prompt(
    result: AuthResult,
    method: &str,
    follow_up: Option<Ask>,
) -> Result<Option<Ask>> {
    match result {
        AuthResult::Success => Ok(None),
        AuthResult::Failure {
            partial_success: false,
            ..
        } => Err("서버가 SSH 사용자 인증을 거부했습니다.".into()),
        AuthResult::Failure {
            remaining_methods,
            partial_success: true,
        } => {
            if !remaining_methods.contains(&MethodKind::KeyboardInteractive) {
                return Err(
                    "서버가 추가 SSH 인증을 요구하지만 대화형 인증을 허용하지 않습니다.".into(),
                );
            }
            if follow_up.is_none() {
                return Err(format!(
                    "서버가 추가 SSH 인증을 요구합니다. ‘{method}’을 선택해 다시 연결하세요."
                ));
            }
            Ok(follow_up)
        }
    }
}

fn valid_text(text: &str, limit: usize) -> bool {
    text.len() <= limit
        && !text.chars().any(|c| {
            (c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
                || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

async fn answers(
    ask: &Ask,
    name: String,
    instructions: String,
    prompts: Vec<Prompt>,
) -> Result<Vec<String>> {
    let count = prompts.len();
    if count > MAX_PROMPTS
        || !valid_text(&name, 1024)
        || !valid_text(&instructions, 8192)
        || prompts.iter().any(|p| !valid_text(&p.prompt, 1024))
    {
        return Err(
            "서버의 SSH 인증 안내나 질문이 너무 길거나 지원하지 않는 문자를 포함합니다.".into(),
        );
    }
    if count == 0 && name.trim().is_empty() && instructions.trim().is_empty() {
        return Ok(Vec::new());
    }
    let challenge = SshChallenge {
        name,
        instructions,
        prompts: prompts
            .into_iter()
            .map(|p| SshPrompt {
                prompt: p.prompt,
                echo: p.echo,
            })
            .collect(),
    };
    let mut replies = timeout(ANSWER_TIMEOUT, ask(challenge))
        .await
        .map_err(|_| "SSH 대화형 인증 답변 시간이 초과되었습니다.")?
        .map_err(|_| "SSH 대화형 인증을 취소했습니다.")?;
    if replies.len() != count || replies.iter().any(|s| s.len() > 4096 || s.contains('\0')) {
        replies.zeroize();
        return Err("SSH 인증 질문과 답변을 다시 확인하세요.".into());
    }
    Ok(replies)
}

async fn wait_for_input(
    connection: &mut SshConnection,
    ask: &Ask,
    name: String,
    instructions: String,
    prompts: Vec<Prompt>,
) -> Result<Vec<String>> {
    tokio::select! {
        biased;
        _ = connection.prompt_disconnect.as_mut().ok_or("SSH 연결 상태를 확인할 수 없습니다.")? => {
            Err("대화형 인증 중 SSH 연결이 종료되었습니다.".into())
        }
        result = answers(ask, name, instructions, prompts) => result,
    }
}

pub(super) async fn show_banner(connection: &mut SshConnection, ask: &Ask) -> Result<()> {
    if let Some(notice) = connection.banners.as_ref().and_then(Banners::take) {
        wait_for_input(connection, ask, "SSH 서버 공지".into(), notice, vec![]).await?;
    }
    Ok(())
}

pub(super) async fn authenticate(
    connection: &mut SshConnection,
    username: &str,
    ask: Ask,
) -> Result<()> {
    let network_timeout = "SSH 대화형 인증 서버의 응답 시간이 초과되었습니다.";
    let unavailable = "SSH 대화형 인증을 완료할 수 없습니다.";
    let mut response = timeout(
        CONNECT_TIMEOUT,
        connection.authenticate_keyboard_interactive_start(username, None),
    )
    .await
    .map_err(|_| network_timeout)?
    .map_err(|_| unavailable)?;
    for round in 0..=MAX_ROUNDS {
        show_banner(connection, &ask).await?;
        let replies = match response {
            Response::Success => return Ok(()),
            Response::Failure {
                partial_success: true,
                ..
            } => {
                return Err("서버가 대화형 인증 외에 다른 SSH 인증을 추가로 요구합니다.".into());
            }
            Response::Failure { .. } => {
                return Err("서버가 SSH 대화형 인증을 거부했습니다.".into());
            }
            Response::InfoRequest { .. } if round == MAX_ROUNDS => break,
            Response::InfoRequest {
                name,
                instructions,
                prompts,
            } => wait_for_input(connection, &ask, name, instructions, prompts).await?,
        };
        response = timeout(
            CONNECT_TIMEOUT,
            connection.authenticate_keyboard_interactive_respond(replies),
        )
        .await
        .map_err(|_| network_timeout)?
        .map_err(|_| unavailable)?;
    }
    Err("서버의 SSH 대화형 인증 요청이 8회를 초과했습니다.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn banners_are_bounded_plain_text_and_delivered_once_per_connection() {
        let notices = Banners::default();
        let handler = notices.clone();
        handler.record(" \r\n");
        assert_eq!(notices.take(), None);
        handler.record("첫 줄\r\n");
        handler.record("<b>둘째 줄</b>");
        assert_eq!(notices.take().as_deref(), Some("첫 줄\n<b>둘째 줄</b>"));
        assert_eq!(notices.take(), None);
        for unsafe_text in [
            "방향\u{202e}반전",
            "제어\x1b[1m",
            &"A".repeat(MAX_BANNER + 1),
        ] {
            handler.record(unsafe_text);
            assert!(notices.take().unwrap().contains("표시할 수 없습니다"));
        }
    }

    #[tokio::test]
    async fn monitor_reports_disconnect_while_question_blocks_reads_and_preserves_data() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let (mut peer, stream) = io::duplex(64);
        let (mut local, closed) = monitor(stream);
        peer.write_all(b"notice").await.unwrap();
        local.write_all(b"out").await.unwrap();
        let mut outgoing = [0; 3];
        peer.read_exact(&mut outgoing).await.unwrap();
        assert_eq!(&outgoing, b"out");
        drop(peer);
        timeout(Duration::from_secs(2), closed)
            .await
            .unwrap()
            .unwrap();
        let mut received = Vec::new();
        timeout(Duration::from_secs(2), local.read_to_end(&mut received))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(received, b"notice");
    }

    #[tokio::test]
    async fn cancelling_prompt_drops_an_idle_transport() {
        use tokio::io::AsyncReadExt;
        let (mut peer, stream) = io::duplex(64);
        drop(monitor(stream));
        let mut received = [0; 1];
        let read = timeout(Duration::from_secs(2), peer.read(&mut received)).await;
        assert_eq!(read.unwrap().unwrap(), 0);
    }

    fn prompt(text: &str, echo: bool) -> Prompt {
        Prompt {
            prompt: text.into(),
            echo,
        }
    }

    #[test]
    fn only_an_explicit_callback_extends_the_authentication_deadline() {
        let raw = serde_json::json!({ "kind": "interactive", "ask": null });
        assert!(serde_json::from_value::<SshCredentials>(raw).is_err());
        let plain = SshCredentials::Password {
            password: Default::default(),
        };
        let challenge = SshCredentials::interactive(|_| async { Ok(vec![]) });
        let deadline = Instant::now() + CONNECT_TIMEOUT;
        assert_eq!(plain.authentication_deadline(deadline), deadline);
        assert!(challenge.authentication_deadline(deadline) > deadline);
    }

    #[test]
    fn adding_prompts_keeps_the_first_method_and_saved_host_binding() {
        let raw = serde_json::json!({
            "kind": "with_interactive", "first": {"kind": "password", "password": "test"}, "ask": null
        });
        assert!(serde_json::from_value::<SshCredentials>(raw).is_err());
        let prompts = SshCredentials::interactive(|_| async { Ok(vec![]) });
        let password = SshCredentials::Password {
            password: Default::default(),
        };
        let saved = SshCredentials::BoundPassword {
            password: Default::default(),
            public_key: "pinned".into(),
        };
        let key = SshCredentials::PrivateKey {
            path: "id".into(),
            passphrase: Default::default(),
        };
        assert!(key.clone().with_interactive(password.clone()).is_err());
        assert!(prompts.clone().with_interactive(prompts.clone()).is_err());
        assert_eq!(prompts.manual_file_method(), Some("keyboard_interactive"));
        let saved = saved.with_interactive(prompts.clone()).unwrap();
        assert!(matches!(saved.first_method(),
            SshCredentials::BoundPassword { public_key, .. } if public_key == "pinned"
        ));
        assert_eq!(saved.manual_file_method(), Some("password_interactive"));
        assert!(saved.with_interactive(prompts.clone()).is_err());
        let agent = SshCredentials::Agent {
            fingerprint: "selected".into(),
        };
        assert_eq!(agent.manual_file_method(), Some("agent"));
        for (first, method) in [
            (password, "password_interactive"),
            (key, "private_key_interactive"),
            (agent, "agent_interactive"),
        ] {
            assert!(!first.is_interactive());
            let combined = first.with_interactive(prompts.clone()).unwrap();
            assert_eq!(combined.manual_file_method(), Some(method));
            assert!(combined.is_interactive());
        }
    }

    #[test]
    fn only_partial_success_with_an_offered_and_selected_second_method_continues() {
        let ask: Ask = Arc::new(|_| panic!("method selection must not prompt"));
        let failure = |partial_success, methods: &[MethodKind]| AuthResult::Failure {
            remaining_methods: methods.into(),
            partial_success,
        };
        let methods = [MethodKind::Password, MethodKind::KeyboardInteractive];
        for label in [
            "암호 + 서버 대화형 인증",
            "개인 키 + 서버 대화형 인증",
            "SSH 에이전트 + 서버 대화형 인증",
        ] {
            let next = |result| next_prompt(result, label, Some(ask.clone()));
            assert!(next(AuthResult::Success).unwrap().is_none());
            assert!(next(failure(false, &[MethodKind::KeyboardInteractive])).is_err());
            assert!(next(failure(true, &[MethodKind::Password])).is_err());
            assert!(next(failure(true, &[])).is_err());
            let callback = next(failure(true, &methods)).unwrap().unwrap();
            assert!(Arc::ptr_eq(&ask, &callback));
            let plain = next_prompt(failure(true, &methods), label, None);
            assert!(matches!(plain, Err(message) if message.contains(label)));
        }
    }

    #[tokio::test]
    async fn empty_rounds_are_acknowledged_but_banners_and_echo_flags_reach_the_user() {
        let ask: Ask = Arc::new(|challenge| {
            Box::pin(async move {
                assert_eq!(challenge.name, "계정 확인");
                if challenge.prompts.is_empty() {
                    assert_eq!(challenge.instructions, "첫 줄\r\n둘째 줄");
                    return Ok(Vec::new());
                }
                assert_eq!(challenge.prompts.len(), 2);
                assert_eq!(challenge.prompts[0].prompt, "계정");
                assert!(challenge.prompts[0].echo);
                assert_eq!(challenge.prompts[1].prompt, "인증 번호");
                assert!(!challenge.prompts[1].echo);
                Ok(vec!["account".into(), " 0123 ".into()])
            })
        });
        assert!(answers(&ask, "".into(), "".into(), vec![])
            .await
            .unwrap()
            .is_empty());
        let name = "계정 확인".to_owned();
        assert!(
            answers(&ask, name.clone(), "첫 줄\r\n둘째 줄".into(), vec![])
                .await
                .unwrap()
                .is_empty()
        );
        let prompts = vec![prompt("계정", true), prompt("인증 번호", false)];
        let values = answers(&ask, name, "".into(), prompts).await.unwrap();
        assert_eq!(values, ["account", " 0123 "]);
    }

    #[tokio::test]
    async fn unsafe_or_oversized_requests_stop_before_prompting() {
        let ask: Ask = Arc::new(|_| panic!("invalid requests must not be displayed"));
        let too_many = (0..=MAX_PROMPTS).map(|_| prompt("code", false)).collect();
        for (name, instruction, prompts) in [
            ("x".repeat(1025), String::new(), vec![]),
            (String::new(), "x".repeat(8193), vec![]),
            (String::new(), String::new(), too_many),
            (
                String::new(),
                String::new(),
                vec![prompt(&"x".repeat(1025), true)],
            ),
            (
                String::new(),
                String::new(),
                vec![prompt("\u{202e}code", false)],
            ),
            (String::new(), "\u{1b}[0m".into(), vec![]),
        ] {
            assert!(answers(&ask, name, instruction, prompts).await.is_err());
        }
    }

    #[tokio::test]
    async fn cancellation_and_invalid_replies_never_surface_their_contents() {
        for reply in [
            Err("private".into()),
            Ok(vec![]),
            Ok(vec!["private".to_owned(), "extra".to_owned()]),
            Ok(vec!["private\0".to_owned()]),
            Ok(vec!["private".repeat(600)]),
        ] {
            let ask: Ask = Arc::new(move |_| {
                let reply = reply.clone();
                Box::pin(async move { reply })
            });
            let prompt = prompt("private", false);
            let error = answers(&ask, "".into(), "".into(), vec![prompt])
                .await
                .unwrap_err();
            assert!(!error.contains("private"));
        }
    }
}

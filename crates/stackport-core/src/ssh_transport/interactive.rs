use super::{SshConnection, SshCredentials, CONNECT_TIMEOUT};
use crate::Result;
use russh::client::{KeyboardInteractiveAuthResponse as Response, Prompt};
use serde::Serialize;
use std::{future::Future, pin::Pin, sync::Arc, time::Duration};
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

    pub(crate) fn is_interactive(&self) -> bool {
        matches!(self, Self::Interactive { .. })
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
            } => tokio::select! {
                // Drop the pending prompt as soon as its SSH transport ends.
                biased;
                _ = connection.prompt_disconnect.as_mut().ok_or(unavailable)? => {
                    return Err("대화형 인증 중 SSH 연결이 종료되었습니다.".into());
                }
                result = answers(&ask, name, instructions, prompts) => result?,
            },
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

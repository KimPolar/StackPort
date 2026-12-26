use super::SshBatchResult;
use crate::ssh_transport::SshRoute;
use encoding_rs::{Encoding, EUC_KR, UTF_8, WINDOWS_1252};
use russh::ChannelMsg;
use std::{
    future::Future,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};

const STREAM_LIMIT: usize = 64 * 1024;
const CLOSE_LIMIT: Duration = Duration::from_millis(200);
const CANCELLED: &str = "SSH 명령 수신을 중단했습니다. 원격 명령은 계속 실행 중일 수 있습니다.";
const TIMED_OUT: &str = "SSH 명령 실행 시간 초과입니다. 원격 명령은 계속 실행 중일 수 있습니다.";
const DISCONNECTED: &str = "명령 완료를 확인하기 전에 SSH 연결이 끊어졌습니다.";
const REJECTED: &str = "서버가 SSH 명령 실행 요청을 거부했습니다.";
const SIGNAL: &str = "원격 명령이 신호로 종료되었습니다.";
const MISSING_STATUS: &str = "서버가 명령 종료 코드를 보내지 않았습니다.";
const INVALID_REPLY: &str = "SSH 명령 실행 응답을 확인할 수 없습니다.";

type Outcome = Result<u32, &'static str>;

#[derive(Default)]
struct Capture {
    accepted: bool,
    status: Option<u32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    truncated: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Action {
    Wait,
    SendEof,
    Finished(u32),
}

// Continue draining SSH packets after the limit so that the remote command
// can finish and the shared connection can keep serving other channels.
fn append(stream: &mut Vec<u8>, data: &[u8]) -> bool {
    let keep = data.len().min(STREAM_LIMIT - stream.len());
    stream.extend_from_slice(&data[..keep]);
    keep < data.len()
}

fn decode(stream: &[u8], encoding: &'static Encoding, truncated: &mut bool) -> String {
    // Decode only after collecting the stream. One character can span packets.
    let (text, _) = encoding.decode_without_bom_handling(stream);
    let mut end = text.len().min(STREAM_LIMIT);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    *truncated |= end < text.len();
    text[..end].to_owned()
}

impl Capture {
    fn receive(&mut self, message: Option<ChannelMsg>) -> Result<Action, &'static str> {
        match message.ok_or(DISCONNECTED)? {
            ChannelMsg::Success if !self.accepted => {
                self.accepted = true;
                return Ok(Action::SendEof);
            }
            ChannelMsg::Failure | ChannelMsg::OpenFailure(_) => return Err(REJECTED),
            ChannelMsg::Data { data } => self.truncated |= append(&mut self.stdout, &data),
            ChannelMsg::ExtendedData { ext: 1, data } => {
                self.truncated |= append(&mut self.stderr, &data);
            }
            ChannelMsg::ExitSignal { .. } => return Err(SIGNAL),
            ChannelMsg::ExitStatus { exit_status } if self.accepted && self.status.is_none() => {
                self.status = Some(exit_status);
            }
            // Neither EOF nor an exit status proves all output was delivered.
            ChannelMsg::Close if self.accepted => {
                return self.status.map(Action::Finished).ok_or(MISSING_STATUS);
            }
            ChannelMsg::Eof
            | ChannelMsg::WindowAdjusted { .. }
            | ChannelMsg::XonXoff { .. }
            | ChannelMsg::ExtendedData { .. } => {}
            _ => return Err(INVALID_REPLY),
        }
        Ok(Action::Wait)
    }

    fn result(
        mut self,
        id: String,
        started: Instant,
        encoding: &'static Encoding,
        outcome: Outcome,
    ) -> SshBatchResult {
        SshBatchResult {
            id,
            code: outcome.ok(),
            elapsed_ms: started.elapsed().as_millis().try_into().unwrap_or(u64::MAX),
            stdout: decode(&self.stdout, encoding, &mut self.truncated),
            stderr: decode(&self.stderr, encoding, &mut self.truncated),
            truncated: self.truncated,
            error: outcome.err().map(str::to_owned),
        }
    }
}

async fn run_until_stopped(
    cancel: &mut watch::Receiver<bool>,
    limit: Duration,
    work: impl Future<Output = Outcome>,
) -> Outcome {
    if limit.is_zero() {
        return Err(TIMED_OUT);
    }
    tokio::select! {
        biased;
        // A dropped owner also cancels. Check this before starting any SSH work.
        _ = cancel.wait_for(|stopped| *stopped) => Err(CANCELLED),
        _ = sleep(limit) => Err(TIMED_OUT),
        result = work => result,
    }
}

pub(super) async fn execute(
    id: String,
    route: Arc<SshRoute>,
    command: Vec<u8>,
    encoding: String,
    timeout_seconds: u64,
    mut cancel: watch::Receiver<bool>,
) -> SshBatchResult {
    let started = Instant::now();
    let mut capture = Capture::default();
    let codec = match encoding.as_str() {
        "utf-8" => UTF_8,
        "windows-949" => EUC_KR,
        "windows-1252" => WINDOWS_1252,
        _ => {
            return capture.result(
                id,
                started,
                UTF_8,
                Err("지원하지 않는 SSH 명령 인코딩입니다."),
            )
        }
    };
    let open = route.connection.channel_open_session();
    tokio::pin!(open);
    let mut opening = false;
    let mut channel = None;
    let work = async {
        opening = true;
        let session = open.as_mut().await;
        opening = false;
        let exec = channel.insert(session.map_err(|_| "SSH 명령 채널을 열 수 없습니다.")?);
        exec.exec(true, command)
            .await
            .map_err(|_| "SSH 명령을 요청할 수 없습니다.")?;
        loop {
            match capture.receive(exec.wait().await)? {
                Action::Wait => {}
                Action::SendEof => exec.eof().await.map_err(|_| DISCONNECTED)?,
                Action::Finished(code) => return Ok(code),
            }
        }
    };
    let outcome = run_until_stopped(&mut cancel, Duration::from_secs(timeout_seconds), work).await;
    if outcome.is_err() {
        // An interrupted open may still receive confirmation. Give that same
        // request a short cleanup window, without starting an exec or closing the route.
        let _ = timeout(CLOSE_LIMIT, async {
            if opening {
                channel = open.as_mut().await.ok();
            }
            if let Some(exec) = &channel {
                let _ = exec.close().await;
            }
        })
        .await;
    }
    capture.result(id, started, codec, outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use std::future::pending;

    fn stdout(data: &[u8]) -> ChannelMsg {
        ChannelMsg::Data {
            data: Bytes::copy_from_slice(data),
        }
    }

    fn stderr(data: &[u8]) -> ChannelMsg {
        ChannelMsg::ExtendedData {
            ext: 1,
            data: Bytes::copy_from_slice(data),
        }
    }

    fn accepted() -> Capture {
        let mut capture = Capture::default();
        assert_eq!(
            capture.receive(Some(ChannelMsg::Success)),
            Ok(Action::SendEof)
        );
        capture
    }

    #[test]
    fn waits_for_status_and_close_and_keeps_output_after_status() {
        let mut capture = Capture::default();
        assert_eq!(
            capture.receive(Some(ChannelMsg::WindowAdjusted { new_size: 100 })),
            Ok(Action::Wait)
        );
        assert_eq!(
            capture.receive(Some(ChannelMsg::Success)),
            Ok(Action::SendEof)
        );
        for message in [
            stdout(b"abc"),
            ChannelMsg::ExitStatus { exit_status: 17 },
            stderr(b"diagnostic"),
            stdout(b"def"),
            ChannelMsg::Eof,
        ] {
            assert_eq!(capture.receive(Some(message)), Ok(Action::Wait));
        }
        assert_eq!(
            capture.receive(Some(ChannelMsg::Close)),
            Ok(Action::Finished(17))
        );
        let result = capture.result("tab".into(), Instant::now(), UTF_8, Ok(17));
        assert_eq!(result.code, Some(17));
        assert!(result.error.is_none());
        assert_eq!(result.stdout, "abcdef");
        assert_eq!(result.stderr, "diagnostic");
        assert!(!result.truncated);
    }

    #[test]
    fn rejection_signal_disconnect_and_missing_or_duplicate_status_never_succeed() {
        let status = || ChannelMsg::ExitStatus { exit_status: 0 };
        assert_eq!(
            Capture::default().receive(Some(ChannelMsg::Failure)),
            Err(REJECTED)
        );
        assert_eq!(
            Capture::default().receive(Some(status())),
            Err(INVALID_REPLY)
        );
        assert_eq!(
            accepted().receive(Some(ChannelMsg::Close)),
            Err(MISSING_STATUS)
        );
        assert_eq!(
            accepted().receive(Some(ChannelMsg::Success)),
            Err(INVALID_REPLY)
        );
        for (message, error) in [
            (None, DISCONNECTED),
            (Some(status()), INVALID_REPLY),
            (
                Some(ChannelMsg::ExitSignal {
                    signal_name: russh::Sig::TERM,
                    core_dumped: false,
                    error_message: "PRIVATE SERVER DETAIL".into(),
                    lang_tag: "en".into(),
                }),
                SIGNAL,
            ),
        ] {
            let mut capture = accepted();
            capture.receive(Some(stdout(b"partial"))).unwrap();
            capture.receive(Some(status())).unwrap();
            let failure = capture.receive(message).unwrap_err();
            let result = capture.result("tab".into(), Instant::now(), UTF_8, Err(failure));
            assert_eq!(result.code, None);
            assert_eq!(result.error.as_deref(), Some(error));
            assert_eq!(result.stdout, "partial");
        }
    }

    #[test]
    fn limits_each_stream_independently_and_drains_through_close() {
        let mut capture = accepted();
        capture
            .receive(Some(stdout(&vec![b'a'; STREAM_LIMIT])))
            .unwrap();
        assert!(!capture.truncated);
        for _ in 0..16 {
            assert_eq!(capture.receive(Some(stdout(b"excess"))), Ok(Action::Wait));
        }
        assert!(capture.truncated);
        capture
            .receive(Some(stderr(&vec![b'b'; STREAM_LIMIT + 1])))
            .unwrap();
        capture.receive(Some(ChannelMsg::Eof)).unwrap();
        capture
            .receive(Some(ChannelMsg::ExitStatus { exit_status: 0 }))
            .unwrap();
        assert_eq!(
            capture.receive(Some(ChannelMsg::Close)),
            Ok(Action::Finished(0))
        );
        assert_eq!(capture.stdout, vec![b'a'; STREAM_LIMIT]);
        assert_eq!(capture.stderr, vec![b'b'; STREAM_LIMIT]);
    }

    #[test]
    fn decodes_after_packet_join_and_bounds_utf8_expansion_on_character_boundaries() {
        let mut capture = accepted();
        for message in [
            stdout(b"\xc7"),
            stderr(b"\x81"),
            stdout(b"\xd1"),
            stderr(b"\x41"),
        ] {
            capture.receive(Some(message)).unwrap();
        }
        let result = capture.result("tab".into(), Instant::now(), EUC_KR, Err(CANCELLED));
        assert_eq!(result.stdout, "한");
        assert_eq!(result.stderr, "갂");
        assert_eq!(result.error.as_deref(), Some(CANCELLED));
        let mut capture = accepted();
        capture
            .receive(Some(stdout(&vec![0x80; STREAM_LIMIT])))
            .unwrap();
        capture.receive(Some(stderr(b"caf\xe9"))).unwrap();
        let result = capture.result("tab".into(), Instant::now(), WINDOWS_1252, Ok(0));
        assert_eq!(result.stdout, "€".repeat(STREAM_LIMIT / 3));
        assert_eq!(result.stderr, "café");
        assert!(result.truncated);
    }

    #[tokio::test]
    async fn cancellation_before_setup_never_polls_work_even_if_the_owner_disappears() {
        async fn never_start() -> Outcome {
            panic!("cancelled work started")
        }
        let (sender, mut cancel) = watch::channel(false);
        sender.send_replace(true);
        assert_eq!(
            run_until_stopped(&mut cancel, Duration::from_secs(1), never_start()).await,
            Err(CANCELLED)
        );
        let (sender, mut cancel) = watch::channel(false);
        drop(sender);
        assert_eq!(
            run_until_stopped(&mut cancel, Duration::from_secs(1), never_start()).await,
            Err(CANCELLED)
        );
    }

    #[tokio::test]
    async fn cancellation_and_timeout_preserve_output_without_promoting_a_partial_status() {
        for cancel_during_read in [false, true] {
            let (sender, mut cancel) = watch::channel(false);
            let mut capture = accepted();
            let read = async {
                capture.receive(Some(stdout(b"partial")))?;
                capture.receive(Some(stderr(b"error")))?;
                capture.receive(Some(ChannelMsg::ExitStatus { exit_status: 0 }))?;
                if cancel_during_read {
                    sender.send_replace(true);
                }
                pending::<Outcome>().await
            };
            let outcome = run_until_stopped(&mut cancel, Duration::from_millis(20), read).await;
            let result = capture.result("tab".into(), Instant::now(), UTF_8, outcome);
            assert_eq!(
                result.error.as_deref(),
                Some(if cancel_during_read {
                    CANCELLED
                } else {
                    TIMED_OUT
                })
            );
            assert_eq!(result.code, None);
            assert_eq!(result.stdout, "partial");
            assert_eq!(result.stderr, "error");
        }
    }
}

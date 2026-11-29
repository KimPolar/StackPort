use super::{BatchResult, Configuration, Security};
use crate::Result;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use chrono::{DateTime, Utc};
use std::{fmt::Write as _, time::Duration};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    net::TcpStream,
    time::{timeout, timeout_at, Instant},
};
use tokio_native_tls::{TlsConnector, TlsStream};
use uuid::Uuid;
use zeroize::Zeroizing;

const TIMEOUT: Duration = Duration::from_secs(12);
const MAX_REPLY_LINE: u64 = 512;
const MAX_REPLY_LINES: usize = 32;

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Failure {
    Setup,
    Connection,
    Rejected,
    Unknown,
}

type SendResult<T> = std::result::Result<T, Failure>;
type SecureStream = BufReader<TlsStream<TcpStream>>;

pub(super) fn mailbox(input: &str) -> Result<String> {
    let address = input.trim();
    let invalid = || "SMTP 발신자와 수신자에는 이름을 제외한 이메일 주소를 입력하세요.".to_owned();
    let (local, domain) = address.rsplit_once('@').ok_or_else(invalid)?;
    if address.len() > 254
        || local.len() > 64
        || local.split('.').any(|part| {
            part.is_empty()
                || !part.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric() || b"!#$%&'*+-/=?^_`{|}~".contains(&byte)
                })
        })
        || domain.ends_with('.')
        || !domain.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
    {
        return Err(invalid());
    }
    Ok(format!("{local}@{}", domain.to_ascii_lowercase()))
}

pub(super) fn deliver(
    config: &Configuration,
    password: Option<&str>,
    result: &BatchResult<'_>,
) -> SendResult<()> {
    let client = crate::tls::verified_connector(None, "SMTP").map_err(|_| Failure::Setup)?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|_| Failure::Setup)?;
    let message = message(config, result)?;
    let outcome = runtime.block_on(send(config, password, &message, client.into()));
    // An OS DNS lookup may outlive the SMTP timeout.
    runtime.shutdown_background();
    outcome
}

async fn send(
    config: &Configuration,
    password: Option<&str>,
    message: &str,
    connector: TlsConnector,
) -> SendResult<()> {
    let deadline = Instant::now() + TIMEOUT;
    let mut stream = timeout_at(deadline, envelope(config, password, &connector))
        .await
        .map_err(|_| Failure::Connection)??;
    let accepted = timeout_at(deadline, async {
        for line in message.split_terminator("\r\n") {
            if line.starts_with('.') {
                stream.write_all(b".").await.map_err(|_| Failure::Unknown)?;
            }
            stream
                .write_all(line.as_bytes())
                .await
                .map_err(|_| Failure::Unknown)?;
            stream
                .write_all(b"\r\n")
                .await
                .map_err(|_| Failure::Unknown)?;
        }
        stream
            .write_all(b".\r\n")
            .await
            .map_err(|_| Failure::Unknown)?;
        stream.flush().await.map_err(|_| Failure::Unknown)?;
        let reply = read_reply(&mut stream).await.ok_or(Failure::Unknown)?;
        if reply.code == 250 {
            Ok(())
        } else if (400..600).contains(&reply.code) {
            Err(Failure::Rejected)
        } else {
            Err(Failure::Unknown)
        }
    })
    .await
    .unwrap_or(Err(Failure::Unknown));
    if accepted.is_ok() {
        let _ = timeout(Duration::from_secs(1), command(&mut stream, "QUIT\r\n")).await;
    }
    accepted
}

async fn envelope(
    config: &Configuration,
    password: Option<&str>,
    connector: &TlsConnector,
) -> SendResult<SecureStream> {
    let tcp = TcpStream::connect((config.host.as_str(), config.port))
        .await
        .map_err(|_| Failure::Connection)?;
    let tcp = if config.security == Security::Starttls {
        let mut stream = BufReader::new(tcp);
        welcome(&mut stream).await?;
        let reply = ehlo(&mut stream).await?;
        if !reply
            .extensions()
            .any(|line| line.eq_ignore_ascii_case("STARTTLS"))
            || !command(&mut stream, "STARTTLS\r\n")
                .await
                .is_some_and(|reply| reply.code == 220)
            || !stream.buffer().is_empty()
        {
            return Err(Failure::Connection);
        }
        stream.into_inner()
    } else {
        tcp
    };
    let mut stream = BufReader::new(
        connector
            .connect(&config.host, tcp)
            .await
            .map_err(|_| Failure::Connection)?,
    );
    if config.security == Security::Tls {
        welcome(&mut stream).await?;
    }
    let reply = ehlo(&mut stream).await?;
    if let Some(password) = password {
        let plain_offered = reply.extensions().any(|line| {
            let mut fields = line.split_ascii_whitespace();
            fields
                .next()
                .is_some_and(|word| word.eq_ignore_ascii_case("AUTH"))
                && fields.any(|word| word.eq_ignore_ascii_case("PLAIN"))
        });
        if !plain_offered {
            return Err(Failure::Connection);
        }
        let mut plain = Zeroizing::new(Vec::with_capacity(
            config.username.len() + password.len() + 2,
        ));
        plain.push(0);
        plain.extend_from_slice(config.username.as_bytes());
        plain.push(0);
        plain.extend_from_slice(password.as_bytes());
        let mut auth = Zeroizing::new("AUTH PLAIN ".to_owned());
        STANDARD.encode_string(plain.as_slice(), &mut auth);
        auth.push_str("\r\n");
        if !command(&mut stream, &auth)
            .await
            .is_some_and(|reply| reply.code == 235)
        {
            return Err(Failure::Connection);
        }
    }
    require(
        &mut stream,
        &format!("MAIL FROM:<{}>\r\n", config.from),
        &[250],
    )
    .await?;
    require(
        &mut stream,
        &format!("RCPT TO:<{}>\r\n", config.to),
        &[250, 251],
    )
    .await?;
    require(&mut stream, "DATA\r\n", &[354]).await?;
    Ok(stream)
}

async fn welcome(stream: &mut (impl AsyncBufRead + Unpin)) -> SendResult<()> {
    match read_reply(stream).await {
        Some(reply) if reply.code == 220 => Ok(()),
        _ => Err(Failure::Connection),
    }
}

async fn ehlo(stream: &mut (impl AsyncBufRead + AsyncWrite + Unpin)) -> SendResult<Reply> {
    command(stream, "EHLO localhost\r\n")
        .await
        .filter(|reply| reply.code == 250)
        .ok_or(Failure::Connection)
}

async fn require(stream: &mut SecureStream, line: &str, expected: &[u16]) -> SendResult<()> {
    match command(stream, line).await {
        Some(reply) if expected.contains(&reply.code) => Ok(()),
        Some(_) => Err(Failure::Rejected),
        None => Err(Failure::Connection),
    }
}

async fn command(
    stream: &mut (impl AsyncBufRead + AsyncWrite + Unpin),
    line: &str,
) -> Option<Reply> {
    stream.write_all(line.as_bytes()).await.ok()?;
    stream.flush().await.ok()?;
    read_reply(stream).await
}

struct Reply {
    code: u16,
    text: Vec<String>,
}

impl Reply {
    fn extensions(&self) -> impl Iterator<Item = &str> {
        self.text.iter().skip(1).map(String::as_str)
    }
}

async fn read_reply(stream: &mut (impl AsyncBufRead + Unpin)) -> Option<Reply> {
    let mut text = Vec::new();
    let mut continuation_code = None;
    for _ in 0..MAX_REPLY_LINES {
        let mut line = Vec::new();
        (&mut *stream)
            .take(MAX_REPLY_LINE)
            .read_until(b'\n', &mut line)
            .await
            .ok()?;
        let line = line.strip_suffix(b"\r\n")?;
        let digits = line.get(..3)?;
        if !digits.iter().all(u8::is_ascii_digit) {
            return None;
        }
        let code = std::str::from_utf8(digits).ok()?.parse().ok()?;
        if continuation_code.is_some_and(|previous| previous != code) {
            return None;
        }
        match line.get(3) {
            None => return Some(Reply { code, text }),
            Some(b' ') => {
                text.push(String::from_utf8_lossy(&line[4..]).into_owned());
                return Some(Reply { code, text });
            }
            Some(b'-') => {
                text.push(String::from_utf8_lossy(&line[4..]).into_owned());
                continuation_code = Some(code);
            }
            _ => return None,
        }
    }
    None
}

fn message(config: &Configuration, result: &BatchResult<'_>) -> SendResult<String> {
    let id = Uuid::parse_str(result.batch_id).map_err(|_| Failure::Setup)?;
    let date = DateTime::<Utc>::from_timestamp(result.finished_at.unwrap_or(result.started_at), 0)
        .ok_or(Failure::Setup)?
        .to_rfc2822();
    let json = serde_json::to_string_pretty(result).map_err(|_| Failure::Setup)?;
    let mut message = format!("From: <{}>\r\nTo: <{}>\r\nDate: {date}\r\nMessage-ID: <{id}@stackport.local>\r\nSubject: StackPort backup batch result\r\nMIME-Version: 1.0\r\n", config.from, config.to);
    let plain = "Content-Type: text/plain; charset=us-ascii\r\n\r\n";
    let status = match result.status {
        "succeeded" => "Succeeded",
        "partial_success" => "Partially succeeded",
        "failed" => "Failed",
        "cancelled" => "Cancelled",
        "interrupted" => "Interrupted",
        _ => "Unavailable",
    };
    let summary = format!("Batch ID: {id}\r\nResult: {status}\r\nFinished: {date}\r\nItems: {}\r\nSucceeded: {}\r\nBranches not selected: {}",
        result.item_count, result.succeeded_count, result.not_selected_count);
    if !config.attach_result {
        write!(message, "{plain}{summary}\r\n").map_err(|_| Failure::Setup)?;
        return Ok(message);
    }
    let boundary = format!("stackport-{id}");
    write!(message, "Content-Type: multipart/mixed; boundary=\"{boundary}\"\r\n\r\n--{boundary}\r\n{plain}{summary}\r\n\r\n--{boundary}\r\n\
        Content-Type: application/json\r\nContent-Disposition: attachment; filename=\"stackport-backup-result.json\"\r\n\
        Content-Transfer-Encoding: base64\r\n\r\n").map_err(|_| Failure::Setup)?;
    let encoded = STANDARD.encode(json);
    for line in encoded.as_bytes().chunks(76) {
        message.push_str(std::str::from_utf8(line).map_err(|_| Failure::Setup)?);
        message.push_str("\r\n");
    }
    write!(message, "--{boundary}--\r\n").map_err(|_| Failure::Setup)?;
    Ok(message)
}

#[cfg(test)]
mod tests;

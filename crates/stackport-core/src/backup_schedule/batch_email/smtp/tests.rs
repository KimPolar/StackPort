use super::*;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig};
use std::sync::Arc;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

fn configuration(port: u16, security: Security) -> Configuration {
    Configuration {
        host: "localhost".into(),
        port,
        security,
        from: "sender@example.invalid".into(),
        to: "recipient@example.invalid".into(),
        username: "fixture-user".into(),
        attach_result: true,
    }
}

fn batch() -> BatchResult<'static> {
    BatchResult {
        event: "backup.batch.finished",
        batch_id: "1679e74b-adc8-444a-9c12-9c1e135a9a56",
        status: "partial_success",
        started_at: 42,
        finished_at: Some(60),
        item_count: 4,
        succeeded_count: 2,
        not_selected_count: 1,
    }
}

#[test]
fn restricts_envelope_addresses_and_mime_to_the_approved_fields() {
    assert_eq!(
        mailbox("Test+job@EXAMPLE.INVALID").unwrap(),
        "Test+job@example.invalid"
    );
    for invalid in [
        "x@example.invalid\r\nBcc: hidden@example.invalid",
        "a@x/b",
        "a..b@host",
        "a@-host",
        "a,b@host",
        "a>b@host",
    ] {
        assert!(mailbox(invalid).is_err());
    }
    let mut config = configuration(465, Security::Tls);
    let mail = message(&config, &batch()).unwrap();
    assert!(mail.contains("Result: Partially succeeded"));
    assert!(!mail.contains("fixture-user"));
    let (headers, encoded) = mail
        .split_once("Content-Transfer-Encoding: base64\r\n\r\n")
        .unwrap();
    assert!(headers
        .contains("Content-Disposition: attachment; filename=\"stackport-backup-result.json\""));
    let encoded = encoded
        .lines()
        .take_while(|line| !line.starts_with("--"))
        .collect::<String>();
    let report: serde_json::Value =
        serde_json::from_slice(&STANDARD.decode(encoded).unwrap()).unwrap();
    assert_eq!(
        report,
        serde_json::json!({
            "event": "backup.batch.finished", "batch_id": batch().batch_id, "status": "partial_success",
            "started_at": 42, "finished_at": 60, "item_count": 4, "succeeded_count": 2, "not_selected_count": 1,
        })
    );
    config.attach_result = false;
    assert!(!message(&config, &batch())
        .unwrap()
        .contains("Content-Disposition:"));
}

fn fixture_tls() -> (TlsAcceptor, TlsConnector) {
    let mut ca = CertificateParams::new(Vec::new()).unwrap();
    ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca.key_usages.push(KeyUsagePurpose::KeyCertSign);
    ca.distinguished_name
        .push(DnType::CommonName, "StackPort SMTP test CA");
    let key = KeyPair::generate().unwrap();
    let root = ca.self_signed(&key).unwrap();
    let issuer = Issuer::new(ca, key);
    let mut leaf = CertificateParams::new(vec!["localhost".into()]).unwrap();
    leaf.distinguished_name
        .push(DnType::CommonName, "localhost");
    let key = KeyPair::generate().unwrap();
    let leaf = leaf.signed_by(&key, &issuer).unwrap();
    let server =
        ServerConfig::builder_with_provider(rustls::crypto::ring::default_provider().into())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![leaf.der().clone()],
                PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
            )
            .unwrap();
    let client = native_tls::TlsConnector::builder()
        .add_root_certificate(native_tls::Certificate::from_der(root.der()).unwrap())
        .build()
        .unwrap();
    (TlsAcceptor::from(Arc::new(server)), client.into())
}

async fn expect(stream: &mut (impl AsyncBufRead + Unpin), line: &str) {
    let mut received = String::new();
    stream.read_line(&mut received).await.unwrap();
    assert_eq!(received, line);
}

async fn receive_message(
    listener: TcpListener,
    acceptor: TlsAcceptor,
    mode: Security,
    accept_data: bool,
) -> String {
    let (tcp, _) = listener.accept().await.unwrap();
    let tcp = if mode == Security::Starttls {
        let mut plain = BufReader::new(tcp);
        plain.write_all(b"220 fixture\r\n").await.unwrap();
        expect(&mut plain, "EHLO localhost\r\n").await;
        plain
            .write_all(b"250-fixture\r\n250 STARTTLS\r\n")
            .await
            .unwrap();
        expect(&mut plain, "STARTTLS\r\n").await;
        plain.write_all(b"220 ready\r\n").await.unwrap();
        plain.into_inner()
    } else {
        tcp
    };
    let mut stream = BufReader::new(acceptor.accept(tcp).await.unwrap());
    if mode == Security::Tls {
        stream.write_all(b"220 fixture\r\n").await.unwrap();
    }
    expect(&mut stream, "EHLO localhost\r\n").await;
    stream
        .write_all(b"250-fixture\r\n250-AUTH PLAIN\r\n250 SIZE 65536\r\n")
        .await
        .unwrap();
    expect(
        &mut stream,
        &format!(
            "AUTH PLAIN {}\r\n",
            STANDARD.encode(b"\0fixture-user\0fixture-password")
        ),
    )
    .await;
    stream.write_all(b"235 authenticated\r\n").await.unwrap();
    expect(&mut stream, "MAIL FROM:<sender@example.invalid>\r\n").await;
    stream.write_all(b"250 OK\r\n").await.unwrap();
    expect(&mut stream, "RCPT TO:<recipient@example.invalid>\r\n").await;
    stream.write_all(b"250 OK\r\n").await.unwrap();
    expect(&mut stream, "DATA\r\n").await;
    stream.write_all(b"354 send data\r\n").await.unwrap();
    let mut mail = String::new();
    loop {
        let mut line = String::new();
        assert!(stream.read_line(&mut line).await.unwrap() > 0);
        if line == ".\r\n" {
            break;
        }
        mail.push_str(&line);
    }
    if accept_data {
        stream.write_all(b"250 accepted\r\n").await.unwrap();
        expect(&mut stream, "QUIT\r\n").await;
        stream.write_all(b"221 goodbye\r\n").await.unwrap();
    }
    mail
}

#[tokio::test]
async fn sends_only_over_verified_tls_and_distinguishes_lost_acceptance() {
    let (acceptor, connector) = fixture_tls();
    for (mode, accept_data) in [
        (Security::Starttls, true),
        (Security::Tls, true),
        (Security::Tls, false),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = configuration(listener.local_addr().unwrap().port(), mode);
        let receiver = tokio::spawn(receive_message(
            listener,
            acceptor.clone(),
            mode,
            accept_data,
        ));
        let message = message(&config, &batch()).unwrap();
        let status = send(
            &config,
            Some("fixture-password"),
            &message,
            connector.clone(),
        )
        .await;
        assert_eq!(
            status,
            if accept_data {
                Ok(())
            } else {
                Err(Failure::Unknown)
            }
        );
        assert_eq!(timeout(TIMEOUT, receiver).await.unwrap().unwrap(), message);
    }
}

#[tokio::test]
async fn rejects_untrusted_certificates_before_smtp_authentication() {
    let (acceptor, _) = fixture_tls();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = configuration(listener.local_addr().unwrap().port(), Security::Tls);
    let receiver = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        if let Ok(mut stream) = acceptor.accept(tcp).await {
            // Schannel can finish the handshake before checking the certificate.
            let _ = stream.write_all(b"220 fixture\r\n").await;
            let mut byte = [0];
            assert!(!matches!(stream.read(&mut byte).await, Ok(1)));
        }
    });
    let connector = crate::tls::verified_connector(None, "SMTP").unwrap();
    assert_eq!(
        send(
            &config,
            Some("fixture-password"),
            "fixture",
            connector.into()
        )
        .await,
        Err(Failure::Connection)
    );
    timeout(TIMEOUT, receiver).await.unwrap().unwrap();
}

#[tokio::test]
async fn starttls_does_not_send_data_or_credentials_when_upgrade_is_missing() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let config = configuration(listener.local_addr().unwrap().port(), Security::Starttls);
    let receiver = tokio::spawn(async move {
        let (tcp, _) = listener.accept().await.unwrap();
        let mut stream = BufReader::new(tcp);
        stream.write_all(b"220 fixture\r\n").await.unwrap();
        expect(&mut stream, "EHLO localhost\r\n").await;
        stream
            .write_all(b"250-fixture\r\n250 AUTH PLAIN\r\n")
            .await
            .unwrap();
        let mut subsequent = Vec::new();
        stream.read_to_end(&mut subsequent).await.unwrap();
        assert!(subsequent.is_empty());
    });
    let (_, connector) = fixture_tls();
    assert_eq!(
        send(&config, Some("fixture-password"), "fixture", connector).await,
        Err(Failure::Connection)
    );
    timeout(TIMEOUT, receiver).await.unwrap().unwrap();
}

//! SOCKS5 CONNECT routing for the FTP control and passive data sockets.

use super::{deserialize_password, normalized_host};
use crate::Result;
use serde::Deserialize;
use std::{io, net::SocketAddr, time::Duration};
use tokio::{
    net::{lookup_host, TcpStream},
    time::timeout,
};
use tokio_socks::tcp::Socks5Stream;
use zeroize::Zeroizing;

#[derive(Deserialize)]
pub(super) struct FtpProxyInput {
    host: String,
    port: u16,
    authentication: Option<ProxyCredentials>,
}

#[derive(Deserialize)]
struct ProxyCredentials {
    username: String,
    #[serde(deserialize_with = "deserialize_password")]
    password: Zeroizing<String>,
}

pub(super) struct Proxy {
    host: String,
    port: u16,
    authentication: Option<ProxyCredentials>,
}

impl Proxy {
    pub(super) fn identity(&self) -> (String, u16, Option<String>) {
        (
            self.host.clone(),
            self.port,
            self.authentication
                .as_ref()
                .map(|auth| auth.username.clone()),
        )
    }

    pub(super) fn new(input: FtpProxyInput) -> Result<Self> {
        let host = normalized_host(&input.host)
            .ok_or("SOCKS5 프록시의 호스트 이름 또는 IP 주소를 입력하세요.")?;
        if input.port == 0 {
            return Err("SOCKS5 프록시 포트를 입력하세요.".into());
        }
        if input.authentication.as_ref().is_some_and(|credentials| {
            !valid_credential(&credentials.username) || !valid_credential(&credentials.password)
        }) {
            return Err("SOCKS5 프록시 사용자 이름과 암호는 각각 1~255바이트여야 합니다.".into());
        }
        Ok(Self {
            host,
            port: input.port,
            authentication: input.authentication,
        })
    }

    pub(super) async fn connect_control(
        &self,
        target: &str,
        port: u16,
    ) -> Result<(TcpStream, SocketAddr)> {
        // Resolve once so both FTP channels are pinned to the same address, even for a host
        // with multiple records. The TLS name remains the host entered in the connection form.
        let candidates = lookup_host((target, port))
            .await
            .map_err(|_| "SOCKS5로 연결할 FTP 서버 주소를 조회할 수 없습니다.")?;
        for address in candidates.take(4) {
            if let Ok(Ok(socket)) = timeout(Duration::from_secs(3), self.connect(address)).await {
                return Ok((socket, address));
            }
        }
        Err("SOCKS5 프록시를 통한 연결이 거부되었거나 시간이 초과되었습니다. 프록시 주소와 인증을 확인하세요.".into())
    }

    pub(super) async fn connect(&self, target: SocketAddr) -> io::Result<TcpStream> {
        let proxy = (self.host.as_str(), self.port);
        let stream = if let Some(auth) = &self.authentication {
            Socks5Stream::connect_with_password(proxy, target, &auth.username, &auth.password).await
        } else {
            Socks5Stream::connect(proxy, target).await
        }
        .map_err(|_| io::Error::other("SOCKS5 CONNECT"))?;
        Ok(stream.into_inner())
    }
}

fn valid_credential(value: &str) -> bool {
    !value.is_empty() && value.len() <= 255 && !value.chars().any(char::is_control)
}

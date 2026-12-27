use super::{rsa_hash, AuthResult, SshConnection};
use crate::Result;
use russh::keys::{
    agent::{
        client::{AgentClient, AgentStream},
        AgentIdentity,
    },
    ssh_key::Fingerprint,
    Algorithm, Error, HashAlg, PublicKey,
};
use serde::Serialize;
use std::{collections::HashSet, time::Duration};
use tokio::time::timeout;

type Agent = AgentClient<Box<dyn AgentStream + Send + Unpin>>;
const LIST_TIMEOUT: Duration = Duration::from_secs(5);
const UNAVAILABLE: &str = "SSH 에이전트에 연결할 수 없습니다. 에이전트가 실행 중인지 확인하세요.";
const EXPIRED: &str = "SSH 에이전트 응답 시간이 초과되었습니다.";
const GONE: &str = "선택한 키가 SSH 에이전트에 없습니다. 키 목록을 새로고침하세요.";

#[derive(Serialize)]
pub struct SshAgentKey {
    algorithm: String,
    fingerprint: String,
    comment: String,
}

#[cfg(any(windows, test))]
fn pipe_name(configured: Option<&str>) -> Result<&str> {
    const DEFAULT: &str = r"\\.\pipe\openssh-ssh-agent";
    const LOCAL: &str = r"\\.\pipe\";
    let path = configured.filter(|s| !s.is_empty()).unwrap_or(DEFAULT);
    if path.len() <= 256
        && path
            .get(..LOCAL.len())
            .is_some_and(|p| p.eq_ignore_ascii_case(LOCAL))
    {
        let name = &path[LOCAL.len()..];
        if !matches!(name, "" | "." | "..")
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
        {
            return Ok(path);
        }
    }
    Err("SSH_AUTH_SOCK에 로컬 Windows SSH 에이전트 파이프를 지정하세요.".into())
}

#[cfg(windows)]
async fn connect() -> Result<Agent> {
    // The renderer and remote server cannot supply an agent path.
    let configured = std::env::var_os("SSH_AUTH_SOCK")
        .map(|value| {
            value
                .into_string()
                .map_err(|_| "SSH_AUTH_SOCK 경로를 확인하세요.")
        })
        .transpose()?;
    AgentClient::connect_named_pipe(pipe_name(configured.as_deref())?)
        .await
        .map(AgentClient::dynamic)
        .map_err(|_| UNAVAILABLE.into())
}

#[cfg(unix)]
async fn connect() -> Result<Agent> {
    AgentClient::connect_env()
        .await
        .map(AgentClient::dynamic)
        .map_err(|_| UNAVAILABLE.into())
}

#[cfg(not(any(windows, unix)))]
async fn connect() -> Result<Agent> {
    Err(UNAVAILABLE.into())
}

async fn identities(agent: &mut Agent) -> Result<Vec<AgentIdentity>> {
    agent
        .request_identities()
        .await
        .map_err(|_| "SSH 에이전트의 키 목록을 읽을 수 없습니다.".into())
}

// A certificate and a raw public key can have the same underlying key.
// Do not silently strip a certificate or substitute a different identity.
fn supported(keys: Vec<AgentIdentity>) -> impl Iterator<Item = (PublicKey, String)> {
    keys.into_iter().filter_map(|identity| {
        let AgentIdentity::PublicKey { key, comment } = identity else {
            return None;
        };
        match key.algorithm() {
            Algorithm::Ed25519
            | Algorithm::Ecdsa { .. }
            | Algorithm::Rsa { .. }
            | Algorithm::SkEd25519
            | Algorithm::SkEcdsaSha2NistP256 => Some((key, comment)),
            _ => None,
        }
    })
}

fn choices(keys: Vec<AgentIdentity>) -> Vec<SshAgentKey> {
    let mut seen = HashSet::new();
    supported(keys)
        .filter_map(|(key, comment)| {
            let fingerprint = key.fingerprint(HashAlg::Sha256);
            if !seen.insert(fingerprint) {
                return None;
            }
            let comment: String = comment
                .chars()
                .filter(|c| {
                    !c.is_control()
                        && !matches!(*c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                })
                .take(100)
                .collect();
            Some(SshAgentKey {
                algorithm: key.algorithm().to_string(),
                fingerprint: fingerprint.to_string(),
                comment: comment.trim().to_owned(),
            })
        })
        .collect()
}

pub async fn list_ssh_agent_keys() -> Result<Vec<SshAgentKey>> {
    timeout(LIST_TIMEOUT, async {
        let mut agent = connect().await?;
        Ok(choices(identities(&mut agent).await?))
    })
    .await
    .map_err(|_| EXPIRED)?
}

fn selected(keys: Vec<AgentIdentity>, fingerprint: Fingerprint) -> Result<PublicKey> {
    supported(keys)
        .map(|(key, _)| key)
        .find(|key| key.fingerprint(HashAlg::Sha256) == fingerprint)
        .ok_or_else(|| GONE.into())
}

pub(super) async fn authenticate(
    connection: &mut SshConnection,
    username: &str,
    fingerprint: &str,
) -> Result<AuthResult> {
    let Ok(selected_key @ Fingerprint::Sha256(_)) = fingerprint.parse::<Fingerprint>() else {
        return Err("SSH 에이전트 키를 선택하세요.".into());
    };
    let binding = connection
        .agent_session_binding()
        .ok_or("SSH 호스트 확인 정보가 없습니다.")?;
    let (mut agent, key) = timeout(LIST_TIMEOUT, async {
        let mut agent = connect().await?;
        // Older agents answer SSH_AGENT_FAILURE for the optional extension.
        // Keep the same client and let it enforce key availability and signing
        // constraints. Never retry a failed signature or forward the agent.
        match agent.bind_session(binding, false).await {
            Ok(()) | Err(Error::AgentFailure) => {}
            Err(_) => return Err("SSH 에이전트에 서버 연결 정보를 전달할 수 없습니다.".to_owned()),
        }
        let key = selected(identities(&mut agent).await?, selected_key)?;
        Ok((agent, key))
    })
    .await
    .map_err(|_| EXPIRED)??;
    let hash = rsa_hash(connection, key.algorithm()).await?;
    connection
        .authenticate_publickey_with(username, key, hash, &mut agent)
        .await
        .map_err(|_| {
            "SSH 에이전트 서명을 완료할 수 없습니다. 키의 사용 권한과 승인 요청을 확인하세요."
                .into()
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    const ONE: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIIwSD6wqDK8A4hpy0whPm4mw9QtKtwcixmxH1ZkAFXyG";
    const TWO: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJXkfOr48cgipDfU2fPBMisaRG2ft1pnTN8f/bnj7nW1";

    fn key(raw: &str) -> AgentIdentity {
        AgentIdentity::PublicKey {
            key: PublicKey::from_openssh(raw).unwrap(),
            comment: " same\u{202e}\nname ".to_owned(),
        }
    }

    #[test]
    fn only_local_named_pipes_can_override_the_windows_default() {
        assert_eq!(pipe_name(None).unwrap(), r"\\.\pipe\openssh-ssh-agent");
        let local = r"\\.\pipe\stackport-fixture-agent-0";
        assert_eq!(pipe_name(Some(local)).unwrap(), local);
        for other in [
            r"\\server\pipe\auth",
            r"\\?\pipe\auth",
            r"\\.\pipe\..\auth",
            r"\\.\pipe\foo/bar",
            r"\\.\pipe\",
            r"C:\temp\agent",
            "server:22",
            "키",
        ] {
            assert!(pipe_name(Some(other)).is_err());
        }
    }

    #[test]
    fn display_labels_are_bounded_and_never_identify_the_signing_key() {
        let options = choices(vec![key(ONE), key(TWO), key(ONE)]);
        assert_eq!(options.len(), 2);
        assert_eq!(options[0].comment, "samename");
        assert_eq!(options[0].algorithm, "ssh-ed25519");
        let target = options[1].fingerprint.parse().unwrap();
        let chosen = selected(vec![key(TWO), key(ONE)], target).unwrap();
        assert_eq!(chosen, PublicKey::from_openssh(TWO).unwrap());
        assert_eq!(selected(vec![key(ONE)], target).unwrap_err(), GONE);
        assert!(!serde_json::to_string(&options)
            .unwrap()
            .contains(&ONE[12..]));
    }
}

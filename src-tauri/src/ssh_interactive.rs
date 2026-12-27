use stackport_core::{
    SshChallenge, SshCredentials, SshManager, SshPasswordChoice, SshPasswordSave, SshProfile, Store,
};
use std::{
    collections::{hash_map::Entry, HashMap},
    sync::{Arc, Mutex},
};
use tauri::{ipc::JavaScriptChannelId, State, WebviewWindow};
use tokio::sync::oneshot;
use uuid::Uuid;
use zeroize::Zeroizing;

const EXPIRED: &str = "이미 종료되었거나 이 창의 SSH 인증 요청이 아닙니다.";
const CANCELLED: &str = "SSH 대화형 인증을 취소했습니다.";
const UNAVAILABLE: &str = "SSH 인증 요청을 처리할 수 없습니다.";

#[derive(serde::Serialize)]
pub(crate) struct PromptEvent {
    id: Uuid,
    #[serde(flatten)]
    challenge: SshChallenge,
}

// Keep answers out of the event, registry and errors. A dropped receiver also
// clears a reply that was already sent but not yet taken by the SSH client.
type Reply = Option<Zeroizing<Vec<String>>>;

struct Pending {
    window: String,
    count: usize,
    sender: oneshot::Sender<Reply>,
}

#[derive(Clone, Default)]
pub(crate) struct InteractiveRequests(Arc<Mutex<HashMap<Uuid, Pending>>>);

struct Waiting<'a> {
    requests: &'a InteractiveRequests,
    id: Uuid,
    receiver: oneshot::Receiver<Reply>,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        // The core can time out or cancel the future at any await point.
        if let Ok(mut pending) = self.requests.0.lock() {
            pending.remove(&self.id);
        }
    }
}

impl Waiting<'_> {
    async fn wait(mut self) -> Result<Vec<String>, String> {
        let mut reply = (&mut self.receiver)
            .await
            .map_err(|_| UNAVAILABLE)?
            .ok_or(CANCELLED)?;
        Ok(std::mem::take(&mut *reply))
    }
}

// Keep the prompt separate until a saved password has been resolved and
// bound to the trusted host key. Only the primary password may be saved.
pub(crate) struct Login {
    primary: Option<SshCredentials>,
    prompts: Option<SshCredentials>,
}

impl Login {
    pub fn direct(self) -> Result<SshCredentials, String> {
        match (self.primary, self.prompts) {
            (Some(primary), Some(prompts)) => primary.with_interactive(prompts),
            (Some(single), None) | (None, Some(single)) => Ok(single),
            (None, None) => Err("SSH 인증 방법을 선택하세요.".into()),
        }
    }

    pub fn saved(
        mut self,
        store: &Store,
        ssh: &SshManager,
        profile: &SshProfile,
        choice: Option<SshPasswordChoice>,
    ) -> Result<(SshCredentials, Option<SshPasswordSave>), String> {
        let save = if choice.is_some() {
            let (primary, save) = store.prepare_ssh_credentials(ssh, profile, self.primary, choice)?;
            self.primary = Some(primary);
            save
        } else {
            None
        };
        Ok((self.direct()?, save))
    }
}

impl InteractiveRequests {
    pub fn prepare(
        &self,
        window: &WebviewWindow,
        interactive: Option<JavaScriptChannelId>,
        primary: Option<SshCredentials>,
    ) -> Login {
        let prompts = interactive.map(|id| self.bind(window, id));
        Login { primary, prompts }
    }

    fn bind(&self, window: &WebviewWindow, channel_id: JavaScriptChannelId) -> SshCredentials {
        let channel = channel_id.channel_on(window.as_ref().clone());
        let owner = window.label().to_owned();
        let requests = self.clone();
        SshCredentials::interactive(move |challenge| {
            let requests = requests.clone();
            let owner = owner.clone();
            let channel = channel.clone();
            async move {
                let waiting = requests.register(owner, challenge.prompts.len())?;
                channel
                    .send(PromptEvent {
                        id: waiting.id,
                        challenge,
                    })
                    .map_err(|_| "SSH 인증 질문을 창에 표시할 수 없습니다.")?;
                waiting.wait().await
            }
        })
    }

    fn register(&self, window: String, count: usize) -> Result<Waiting<'_>, String> {
        let id = Uuid::new_v4();
        let (sender, receiver) = oneshot::channel();
        let mut pending = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let Entry::Vacant(entry) = pending.entry(id) else {
            return Err(UNAVAILABLE.into());
        };
        entry.insert(Pending {
            window,
            count,
            sender,
        });
        Ok(Waiting {
            requests: self,
            id,
            receiver,
        })
    }

    fn answer(&self, window: &str, id: Uuid, answers: Option<Vec<String>>) -> Result<(), String> {
        let reply = answers.map(Zeroizing::new);
        let sender = {
            let mut pending = self.0.lock().map_err(|_| UNAVAILABLE)?;
            let Entry::Occupied(entry) = pending.entry(id) else {
                return Err(EXPIRED.into());
            };
            if entry.get().window != window {
                return Err(EXPIRED.into());
            }
            if let Some(values) = &reply {
                if values.len() != entry.get().count
                    || values.iter().any(|s| s.len() > 4096 || s.contains('\0'))
                {
                    return Err("SSH 인증 응답 수와 길이를 확인하세요.".into());
                }
            }
            entry.remove().sender
        };
        sender.send(reply).map_err(|_| EXPIRED.into())
    }
}

#[tauri::command]
pub(crate) fn answer_ssh_challenge(
    window: WebviewWindow,
    requests: State<'_, InteractiveRequests>,
    id: Uuid,
    answers: Option<Vec<String>>,
) -> Result<(), String> {
    requests.answer(window.label(), id, answers)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn events_deliver_only_the_challenge_and_its_id() {
        let id = Uuid::new_v4();
        let event = PromptEvent {
            id,
            challenge: SshChallenge {
                name: "인증".into(),
                instructions: "코드를 입력하세요.".into(),
                prompts: vec![stackport_core::SshPrompt {
                    prompt: "코드".into(),
                    echo: false,
                }],
            },
        };
        assert_eq!(
            serde_json::to_value(event).unwrap(),
            serde_json::json!({
                "id": id.to_string(),
                "name": "인증",
                "instructions": "코드를 입력하세요.",
                "prompts": [{ "prompt": "코드", "echo": false }]
            })
        );
    }

    #[tokio::test]
    async fn only_the_originating_window_can_answer_each_round_once() {
        let requests = InteractiveRequests::default();
        let first = requests.register("main".into(), 2).unwrap();
        let next = requests.register("main".into(), 0).unwrap();
        let id = first.id;
        assert_ne!(id, next.id);
        let answers = vec!["user".to_string(), "123456".to_string()];
        assert!(requests.answer("other", id, Some(answers.clone())).is_err());
        assert!(requests.answer("other", id, None).is_err());
        requests.answer("main", id, Some(answers.clone())).unwrap();
        assert!(requests.answer("main", id, None).is_err());
        assert_eq!(first.wait().await.unwrap(), answers);
        requests.answer("main", next.id, Some(vec![])).unwrap();
        assert!(next.wait().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn invalid_replies_leave_the_question_open_until_cancelled() {
        let requests = InteractiveRequests::default();
        let waiting = requests.register("main".into(), 1).unwrap();
        let id = waiting.id;
        for reply in [vec![], vec!["한".repeat(1366)], vec!["test\0value".into()]] {
            assert!(requests.answer("main", id, Some(reply)).is_err());
        }
        requests.answer("main", id, None).unwrap();
        assert_eq!(waiting.wait().await.unwrap_err(), CANCELLED);
        assert!(requests
            .answer("main", id, Some(vec!["late".into()]))
            .is_err());
    }

    #[test]
    fn dropped_questions_do_not_accept_late_answers() {
        let requests = InteractiveRequests::default();
        let waiting = requests.register("main".into(), 1).unwrap();
        let id = waiting.id;
        drop(waiting.wait());
        assert!(requests.0.lock().unwrap().is_empty());
        assert!(requests
            .answer("main", id, Some(vec!["late".into()]))
            .is_err());
    }
}

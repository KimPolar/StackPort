import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { Server } from "lucide-react";
import { Dialog } from "./Dialog";
import type { SshEndpoint } from "./terminalDirectory";
import "./sshInteractive.css";

type Combined = "password_interactive" | "private_key_interactive" | "agent_interactive";
export type NativeSshMethod = "password" | "private_key" | "agent" | "keyboard_interactive" | Combined;

export function combinedLogin(method: string): method is Combined {
  return method === "password_interactive" || method === "private_key_interactive" || method === "agent_interactive";
}

export function firstFactor(method: NativeSshMethod) {
  if (method === "password_interactive") return "password";
  if (method === "private_key_interactive") return "private_key";
  if (method === "agent_interactive") return "agent";
  return method;
}

export function AdditionalAuthOptions() {
  return <optgroup label="추가 인증">
    <option value="password_interactive">암호 + 서버 대화형 인증</option>
    <option value="private_key_interactive">개인 키 + 서버 대화형 인증</option>
    <option value="agent_interactive">SSH 에이전트 + 서버 대화형 인증</option>
  </optgroup>;
}

export function NativeAuthOptions({ password = "SSH 암호" }: { password?: string }) {
  return <>
    <option value="password">{password}</option>
    <option value="private_key">개인 키 파일</option>
    <option value="agent">SSH 에이전트</option>
    <option value="keyboard_interactive">서버 대화형 인증</option>
    <AdditionalAuthOptions />
  </>;
}

export function AdditionalAuthHint({ terminal = false }: { terminal?: boolean }) {
  return <p className="form-note ssh-interactive-hint">
    첫 인증 후 서버가 요청하면 인증 코드를 입력합니다.{terminal && " 자동 재연결은 사용하지 않습니다."}
  </p>;
}
export type SshChallenge = {
  id: string;
  name: string;
  instructions: string;
  prompts: { prompt: string; echo: boolean }[];
};
type Question = SshChallenge & { endpoint: string; stage?: string };

function respond(id: string, answers: string[] | null) {
  return invoke<void>("answer_ssh_challenge", { id, answers });
}

export function useSshInteractive() {
  const [question, setQuestion] = useState<Question | null>(null);
  const generation = useRef(0);
  const pending = useRef<string | null>(null);

  function abandon() {
    generation.current++;
    const id = pending.current;
    pending.current = null;
    if (id) void respond(id, null).catch(() => {});
  }

  useLayoutEffect(() => abandon, []);

  function begin(method: NativeSshMethod, { username, host, port }: SshEndpoint, stage?: string) {
    if (method !== "keyboard_interactive" && !combinedLogin(method)) return {};
    const session = generation.current;
    const address = host.includes(":") ? `[${host}]` : host;
    const endpoint = `${username}@${address}:${port}`;
    return { interactive: new Channel<SshChallenge>(event => {
      if (session !== generation.current) {
        void respond(event.id, null).catch(() => {});
        return;
      }
      pending.current = event.id;
      setQuestion({ ...event, endpoint, stage });
    }) };
  }

  function finish() {
    abandon();
    setQuestion(null);
  }

  function answered(id: string) {
    // A fast server can send the next round before the prior IPC call returns.
    if (pending.current !== id) return;
    pending.current = null;
    setQuestion(null);
  }

  return { begin, finish, dialog: question && <ChallengeDialog key={question.id} question={question} answered={answered} /> };
}

function ChallengeDialog({ question, answered }: { question: Question; answered: (id: string) => void }) {
  const { id, endpoint, stage, name, instructions, prompts } = question;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const first = useRef<HTMLInputElement>(null);
  const next = useRef<HTMLButtonElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const submitted = useRef(false);

  async function send(answers: string[] | null) {
    if (submitted.current) return;
    submitted.current = true;
    setSending(true);
    setError("");
    form.current?.reset();
    try {
      await respond(id, answers);
      answered(id);
    } catch (cause) {
      submitted.current = false;
      setSending(false);
      setError(String(cause));
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const inputs = Array.from(event.currentTarget.querySelectorAll("input"));
    const tooLong = inputs.find(input => new TextEncoder().encode(input.value).length > 4096);
    if (tooLong) {
      setError("한 응답은 UTF-8 기준 4,096바이트까지 입력할 수 있습니다.");
      tooLong.focus();
      return;
    }
    void send(inputs.map(input => input.value));
  }

  return <Dialog className="ssh-interactive" title="SSH 대화형 인증" busy={sending} interceptEscape
    initialFocus={prompts.length ? first : next} onClose={() => void send(null)}>
    <form ref={form} onSubmit={submit} autoComplete="off">
      <div className="ssh-challenge-host">
        <Server size={15} aria-hidden />
        <div>{stage && <strong>{stage}</strong>}<code dir="ltr">{endpoint}</code></div>
      </div>
      <div className="ssh-challenge-body">
        {(name || instructions) && <section aria-label="서버 안내">
          {name && <strong dir="auto">{name}</strong>}
          {instructions && <p dir="auto">{instructions}</p>}
        </section>}
        {prompts.map(({ prompt, echo }, index) => <label key={index} className="field">
          <bdi>{prompt.trim() || `응답 ${index + 1}`}</bdi>
          <input ref={index === 0 ? first : undefined} type={echo ? "text" : "password"} autoComplete="off"
            autoCapitalize="none" spellCheck={false} disabled={sending} maxLength={4096} />
        </label>)}
        {prompts.length > 0 && <p className="form-note">응답은 저장하지 않습니다. 2분 안에 답변을 보내세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <div className="dialog-actions">
        <button type="button" className="secondary small" disabled={sending} onClick={() => void send(null)}>취소</button>
        <button type="submit" className="primary small" disabled={sending} ref={next}>{prompts.length ? "응답 보내기" : "계속"}</button>
      </div>
    </form>
  </Dialog>;
}

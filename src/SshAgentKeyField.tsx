import { useEffect, useId, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { RefreshCw } from "lucide-react";
import "./sshAgentKeyField.css";

type AgentKey = { algorithm: string; fingerprint: string; comment: string };

function keyLabel(key: AgentKey, duplicates: Set<string>) {
  const algorithm = key.algorithm === "ssh-ed25519" ? "Ed25519" : key.algorithm === "ssh-rsa" ? "RSA" : key.algorithm;
  const tag = !key.comment || duplicates.has(key.comment) ? key.fingerprint.slice(-10) : "";
  return [algorithm, tag, key.comment].filter(Boolean).join(" · ");
}

// A route shares one local key list. Each server keeps its own explicit choice.
export function useSshAgentKeys(enabled: boolean) {
  const [keys, setKeys] = useState<AgentKey[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    setKeys([]);
    setError("");
    setLoading(enabled);
    if (!enabled) return;
    void invoke<AgentKey[]>("list_ssh_agent_keys").then(
      result => { if (live) setKeys(result); },
      reason => { if (live) setError(String(reason)); },
    ).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [enabled, revision]);

  function has(fingerprint: string) {
    return enabled && !loading && keys.some(key => key.fingerprint === fingerprint);
  }

  return { keys, error, loading, has, refresh: () => setRevision(previous => previous + 1) };
}

export function SshAgentKeyField({ agent, fingerprint, onChange }: {
  agent: ReturnType<typeof useSshAgentKeys>;
  fingerprint: string;
  onChange: (fingerprint: string) => void;
}) {
  const hint = useId();
  const { keys, loading, error } = agent;
  const selected = agent.has(fingerprint) ? fingerprint : "";
  const empty = !loading && !error && keys.length === 0;
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const key of keys) {
    if (seen.has(key.comment)) duplicates.add(key.comment);
    seen.add(key.comment);
  }
  return <div className="ssh-agent-picker">
    <label className="field">에이전트 키
      <select required aria-label="에이전트 키" disabled={loading || keys.length === 0} value={selected}
        aria-describedby={hint} onChange={event => onChange(event.target.value)}>
        <option value="">{loading ? "키 목록 확인 중…" : "키 선택"}</option>
        {keys.map(key => <option key={key.fingerprint} value={key.fingerprint} title={key.fingerprint}>
          {keyLabel(key, duplicates)}
        </option>)}
      </select>
    </label>
    <button type="button" className="icon-button" aria-label="에이전트 키 새로고침" title="에이전트 키 새로고침"
      disabled={loading} onClick={() => { onChange(""); agent.refresh(); }}>
      <RefreshCw size={15} aria-hidden />
    </button>
    <div id={hint} className={error ? "form-error" : "form-note"} role={error ? "alert" : "status"}>
      {error || (loading ? "에이전트에 연결하는 중…" : empty ? "에이전트에 등록된 키가 없습니다."
        : selected ? <code dir="ltr">SHA256:<wbr />{selected.slice("SHA256:".length)}</code> : "이 서버에 사용할 키를 선택하세요.")}
    </div>
  </div>;
}

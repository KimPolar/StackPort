import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

export type BackupVariables = Record<string, string>;
type Snapshot = { revision: number; variables: BackupVariables };
export const backupVariableName = /^[A-Z][A-Z0-9_]{0,39}$/;

export function formatBackupVariables(variables: BackupVariables = {}) {
  return Object.entries(variables).map(([name, value]) => `${name}=${value}`).join("\n");
}

export function parseBackupVariables(text: string): { variables: BackupVariables; error: string } {
  const variables: BackupVariables = {};
  const encoder = new TextEncoder();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const delimiter = line.indexOf("=");
    const name = line.slice(0, delimiter);
    const value = line.slice(delimiter + 1);
    if (delimiter < 1 || !backupVariableName.test(name)) {
      return { variables, error: `${index + 1}줄에 대문자로 시작하는 이름과 값을 NAME=value로 입력하세요.` };
    }
    if (Object.hasOwn(variables, name)) return { variables, error: `${name} 변수가 중복됐습니다.` };
    if (!value || encoder.encode(value).length > 256 || /\p{Cc}/u.test(value)) {
      return { variables, error: `${index + 1}줄의 값은 제어 문자 없이 1~256바이트여야 합니다.` };
    }
    variables[name] = value;
  }
  return { variables, error: Object.keys(variables).length > 64 ? "일반 변수는 최대 64개까지 지정할 수 있습니다." : "" };
}

export function BackupWorkspaceVariablesDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const draft = parseBackupVariables(text);

  async function load() {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const next = await invoke<Snapshot>("backup_workspace_variables");
      setSnapshot(next);
      setText(formatBackupVariables(next.variables));
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    dialog.current?.showModal();
    void load();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!snapshot || draft.error || busy) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const next = await invoke<Snapshot>("save_backup_workspace_variables", { revision: snapshot.revision, variables: draft.variables });
      setSnapshot(next);
      setText(formatBackupVariables(next.variables));
      setSaved(true);
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="dialog" aria-labelledby="workspace-variable-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="workspace-variable-title">작업 공간 일반 변수</h2>
    <form onSubmit={event => void save(event)}>
      <p className="form-note">한 줄에 NAME=value로 입력합니다. 이 값은 저장되며, 사용한 값은 실행 이력에서 볼 수 있습니다.</p>
      <label className="field">변수 목록<textarea rows={8} spellCheck={false} disabled={busy || !snapshot}
        value={text} onChange={event => { setText(event.target.value); setSaved(false); }} /></label>
      {(error || draft.error) && <p className="form-error" role="alert">{error || draft.error}</p>}
      {saved && <p className="form-note" role="status">작업 공간 변수를 저장했습니다.</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>다시 불러오기</button>
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button>
        <button type="submit" className="primary" disabled={busy || !snapshot || Boolean(draft.error)}>저장</button>
      </div>
    </form>
  </dialog>;
}

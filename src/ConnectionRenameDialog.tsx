import { useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { connectionTargetKey, connectionTargetLabel, type ConnectionProfileTarget } from "./connectionTarget";
import { useNativeRead } from "./usePostgresRead";

export type ConnectionName = { target: ConnectionProfileTarget; name: string; environment: string; revision: number | null };

export function ConnectionRenameDialog({ projectId, targets, checkBusy, onRenamed, onClose }: {
  projectId: string; targets: ConnectionProfileTarget[];
  checkBusy: (targets: ConnectionProfileTarget[]) => boolean;
  onRenamed: (names: ConnectionName[]) => void; onClose: () => void;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const args = useMemo(() => ({ projectId, targets }), [projectId, targets]);
  const { data: current, loading, error: readError } = useNativeRead<ConnectionName[]>("list_connection_names", args, revision);
  const edits = current?.map(item => ({ current: item, name: drafts[connectionTargetKey(item.target)]?.trim() ?? item.name })) ?? [];
  const changed = edits.filter(edit => edit.name !== edit.current.name);
  const invalid = edits.some(edit => !edit.name);
  const reconnect = changed.some(({ current }) => current.target.kind === "database" && current.target.engine !== "sqlite");

  async function rename() {
    if (pending.current || loading || !changed.length || invalid || saved !== null) return;
    if (checkBusy(changed.map(edit => edit.current.target))) {
      setError("변경할 DB 탭에 진행 중인 작업이나 저장하지 않은 데이터 수정이 있습니다.");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const renamed = await invoke<ConnectionName[]>("rename_connections", { projectId, edits });
      setSaved(renamed.length);
      onRenamed(renamed);
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="연결 이름 일괄 변경" className="connection-rename-dialog" busy={busy} onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); void rename(); }} aria-busy={busy || loading}>
      {loading && <p className="form-note" role="status">연결 이름을 불러오는 중…</p>}
      {(error || readError) && <p className="form-error" role="alert">{error || readError}</p>}
      {saved !== null ? <p className="form-note" role="status">연결 {saved}개의 이름을 변경했습니다.</p> : current && <>
        <ul className="connection-rename-list" aria-label="변경할 연결 이름">
          {current.map(item => {
            const key = connectionTargetKey(item.target);
            const engine = connectionTargetLabel(item.target);
            return <li key={key}>
              <div className="connection-rename-current"><strong>{item.name}</strong><small>{engine} · {item.environment}</small></div>
              <label className="field">새 이름<input aria-label={`${engine} ${item.name} 새 이름`} value={drafts[key] ?? item.name}
                autoComplete="off" required disabled={busy}
                onChange={event => { setDrafts({ ...drafts, [key]: event.target.value }); setError(""); }} /></label>
            </li>;
          })}
        </ul>
        {reconnect && <p className="form-note">이름을 변경한 원격 DB 탭에서 작업을 계속하려면 다시 연결하세요.</p>}
      </>}
      <div className="dialog-actions">
        {(error || readError) && <button type="button" className="secondary" disabled={busy || loading}
          onClick={() => { setError(""); setRevision(value => value + 1); }}>현재 이름 다시 읽기</button>}
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>{saved !== null ? "완료" : "취소"}</button>
        {saved === null && <button type="submit" className="primary" disabled={busy || !changed.length || invalid}>
          {busy ? "저장 중…" : changed.length ? `이름 ${changed.length}개 변경` : "이름 변경"}
        </button>}
      </div>
    </form>
  </Dialog>;
}

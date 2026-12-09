import { useState } from "react";
import { Dialog } from "./Dialog";
import type { SqlRecoveryDraft } from "./useSqlDraftRecovery";

export function SqlRecoveryDialog({ pending, supported, enabled, error, onEnable, onReload, onRecover, onSave, onDiscard, onClose }: {
  pending: SqlRecoveryDraft[];
  supported: boolean;
  enabled: boolean;
  error: string;
  onEnable: (enabled: boolean) => void;
  onReload: () => Promise<void>;
  onRecover: (draft: SqlRecoveryDraft) => Promise<void>;
  onSave: (draft: SqlRecoveryDraft) => void;
  onDiscard: (id: string) => void;
  onClose: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setActionError("");
    try { await action(); }
    catch (cause) { setActionError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setBusy(false); }
  }

  return <Dialog title="SQL 초안 복구" className="workspace-exit" busy={busy} onClose={onClose}>
    <div className="workspace-exit-body" aria-busy={busy}>
      <label className="files-check"><input type="checkbox" checked={enabled} disabled={!supported || busy}
        onChange={event => onEnable(event.target.checked)} /> 미저장 SQL 초안 자동 복구</label>
      <p className="form-note">{supported ? "현재 Windows 사용자만 열 수 있게 초안을 암호화해 이 작업 공간에 저장합니다."
        : "자동 복구에는 Windows 앱과 사용자 보호 기능이 필요합니다."}</p>
      {(error || actionError) && <p className="form-error" role="alert">{actionError || error}</p>}
      {pending.length ? <ul className="workspace-exit-drafts" aria-label="복구할 SQL 초안">
        {pending.map(draft => <li key={draft.id}>
          <div><strong>{draft.title}</strong><span>{draft.project_name} · {draft.profile_name}</span></div>
          <div className="sql-recovery-actions">
            <button type="button" className="primary small" disabled={busy} aria-label={`${draft.title} 복구`}
              onClick={() => void run(() => onRecover(draft))}>복구</button>
            <button type="button" className="secondary small" disabled={busy} aria-label={`${draft.title} 파일로 저장`}
              onClick={() => onSave(draft)}>파일로 저장</button>
            <button type="button" className="secondary small" disabled={busy} aria-label={`${draft.title} 버리기`}
              onClick={() => { if (window.confirm(`‘${draft.title}’ 복구 초안을 버리시겠습니까?`)) onDiscard(draft.id); }}>버리기</button>
          </div>
        </li>)}
      </ul> : <p className="form-note">복구할 초안이 없습니다.</p>}
      {error && <button type="button" className="secondary small" disabled={busy} onClick={() => void run(onReload)}>다시 불러오기</button>}
    </div>
  </Dialog>;
}

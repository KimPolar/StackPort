import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { discardSftpRecovery, type SftpRecoveryContent, type SftpRecoveryEntry, type SftpRecoveryStatus } from "./useSftpDraftCheckpoint";

const savedTime = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short" });

function loadRecovery() {
  return Promise.all([
    invoke<SftpRecoveryStatus>("sftp_recovery_status"),
    invoke<SftpRecoveryEntry[]>("list_sftp_recovery"),
  ]);
}

export function SftpRecoveryDialog({ connected, onStatus, onRecover, onClose }: {
  connected: boolean;
  onStatus: (status: SftpRecoveryStatus) => void;
  onRecover: (entry: SftpRecoveryEntry) => Promise<void>;
  onClose: () => void;
}) {
  const [status, setStatus] = useState<SftpRecoveryStatus | null>(null);
  const [entries, setEntries] = useState<SftpRecoveryEntry[]>([]);
  const [preview, setPreview] = useState<{ entry: SftpRecoveryEntry; content: SftpRecoveryContent } | null>(null);
  const [destination, setDestination] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    void loadRecovery().then(([next, list]) => {
      if (live) {
        setStatus(next);
        setEntries(list);
        onStatus(next);
      }
    }).catch(cause => { if (live) setError(String(cause)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [onStatus]);

  async function run(action: () => Promise<void>) {
    setError("");
    setNotice("");
    setBusy(true);
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  async function reload() {
    const [next, list] = await loadRecovery();
    setStatus(next);
    setEntries(list);
    onStatus(next);
    if (preview && !list.some(item => item.id === preview.entry.id && item.stamp === preview.entry.stamp)) {
      setPreview(null);
      setDestination("");
    }
  }

  function show(entry: SftpRecoveryEntry) {
    void run(async () => {
      const content = await invoke<SftpRecoveryContent>("read_sftp_recovery", { id: entry.id, stamp: entry.stamp });
      setPreview({ entry, content });
      setDestination("");
    });
  }

  function saveLocal() {
    if (!preview || !destination.trim()) return;
    void run(async () => {
      const { source, text } = preview.content;
      await invoke("save_local_text_draft", { destination: destination.trim(), text, lineEnding: source.line_ending, bom: source.bom });
      setNotice(`로컬 초안을 저장했습니다. ${destination.trim()}`);
      setDestination("");
    });
  }

  return <Dialog title="SFTP 초안 복구" className="workspace-exit sftp-recovery-dialog" busy={busy} onClose={onClose}>
    <div className="workspace-exit-body" aria-busy={busy}>
      <label className="files-check">
        <input type="checkbox" checked={status?.enabled ?? false} disabled={busy || !status?.supported}
          onChange={event => { const enabled = event.target.checked; void run(async () => {
            await invoke("set_sftp_recovery", { enabled });
            await reload();
          }); }} /> 미저장 SFTP 초안 자동 복구
      </label>
      <p className="form-note">{status?.supported === false ? "자동 복구는 Windows 앱에서 사용할 수 있습니다."
        : "편집을 멈추면 현재 Windows 사용자만 열 수 있도록 초안을 암호화해 보관합니다."}</p>
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="form-note" role="status">{notice}</p>}
      {entries.length ? <ul className="workspace-exit-drafts" aria-label="보관된 SFTP 초안">
        {entries.map(entry => <li key={entry.id}>
          <div><strong>{entry.path}</strong><span>{entry.target}</span>
            <span>{savedTime.format(new Date(entry.saved_at * 1000))}</span></div>
          <button type="button" className="secondary small" disabled={busy} aria-pressed={preview?.entry.id === entry.id}
            aria-label={`${entry.path} 초안 보기`} onClick={() => show(entry)}>초안 보기</button>
        </li>)}
      </ul> : status && <p className="form-note">보관된 초안이 없습니다.</p>}
      {preview && <section aria-label="SFTP 초안 미리보기" className="sftp-recovery-preview">
        <div className="field">
          <label htmlFor="sftp-recovery-text">보관된 파일 내용</label>
          <textarea id="sftp-recovery-text" className="edit-value" readOnly value={preview.content.text} spellCheck={false} rows={7} />
        </div>
        <label className="field">새 로컬 초안 파일 경로
          <input value={destination} disabled={busy} onChange={event => setDestination(event.target.value)} />
        </label>
        <div className="files-header-actions">
          <button type="button" className="secondary small" disabled={busy} onClick={() => void run(async () => {
            const path = await invoke<string | null>("choose_local_text_draft_path");
            if (path) setDestination(path);
          })}>파일 선택</button>
          <button type="button" className="secondary small" disabled={busy || !destination.trim()} onClick={saveLocal}>로컬에 저장</button>
          <button type="button" className="primary small" disabled={busy || !connected}
            onClick={() => void run(() => onRecover(preview.entry))}>원격 편집기로 열기</button>
          <button type="button" className="secondary small" disabled={busy} onClick={() => {
            if (!window.confirm(`‘${preview.entry.path}’의 보관된 초안을 버리시겠습니까?`)) return;
            void run(async () => {
              if (!await discardSftpRecovery(preview.entry)) throw new Error("초안 목록이 변경되었습니다. 다시 불러오세요.");
              await reload();
            });
          }}>초안 버리기</button>
        </div>
        {!connected && <p className="form-note">원격 편집기로 열려면 이 초안을 편집했던 SFTP 연결을 먼저 여세요.</p>}
      </section>}
      {error && <button type="button" className="secondary small" disabled={busy} onClick={() => void run(reload)}>다시 불러오기</button>}
    </div>
  </Dialog>;
}

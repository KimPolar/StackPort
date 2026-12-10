import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Dialog } from "./Dialog";
import { SftpTransferStatus, useSftpTransfer } from "./SftpTransferStatus";

export type ArchivePreview = {
  token: string; directory: string; production: boolean;
  items: { path: string; size: string | null }[];
};
export type ArchiveSelection = {
  id: string; target: string; extract: boolean; name: string; source?: string;
  result: Promise<{ preview: ArchivePreview } | { error: string }>;
};
const numbers = new Intl.NumberFormat("ko-KR");
export const archiveSuffix = /\.(?:zip|tar(?:\.gz)?|tgz)$/i;

export function SftpArchiveDialog({ selection, onClose, onSaved, onExitGuard }: {
  selection: ArchiveSelection; onClose: () => void;
  onSaved: (name: string, warning: string | null) => void;
  onExitGuard: (guard: (() => void) | null) => void;
}) {
  const title = selection.extract ? "보관 파일 풀기" : "보관 파일 만들기";
  const cancel = useRef<HTMLButtonElement>(null);
  const formatId = useId();
  const transfer = useSftpTransfer(selection.id, title);
  const [result, setResult] = useState<Awaited<ArchiveSelection["result"]> | null>(null);
  const [name, setName] = useState(selection.name);
  const [format, setFormat] = useState("zip");
  const [confirmation, setConfirmation] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [exitNotice, setExitNotice] = useState(false);
  const preview = result && "preview" in result ? result.preview : null;
  const canSubmit = preview && !attempted && name.trim() && (!preview.production || confirmation === "PROD");

  useEffect(() => {
    let live = true;
    void selection.result.then(value => { if (live) setResult(value); });
    return () => { live = false; };
  }, [selection.result]);

  useLayoutEffect(() => {
    if (!transfer.running) return;
    onExitGuard(() => setExitNotice(true));
    return () => onExitGuard(null);
  }, [transfer.running, onExitGuard]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !preview || transfer.running) return;
    const dialog = event.currentTarget.closest("dialog");
    setAttempted(true);
    const destination = selection.extract ? name.trim() : `${name.trim().replace(archiveSuffix, "")}.${format}`;
    const outcome = await transfer.run("apply_sftp_archive", { token: preview.token, name: destination, confirmation, extract: selection.extract });
    if (outcome) {
      onSaved(destination, [outcome.warning, outcome.audit_warning].filter(Boolean).join(" ") || null);
      dialog?.close();
    }
  }

  return <Dialog title={title} className="sftp-batch-delete-dialog sftp-archive-dialog" busy={transfer.running} initialFocus={cancel} onClose={onClose}>
    <form onSubmit={event => void submit(event)}>
      <div className="sftp-batch-delete-context">
        <p className="form-note"><strong>{selection.target}</strong>{preview && <><br /><code>{preview.directory}</code></>}</p>
        {selection.source && <p className="form-note"><bdi>{selection.source}</bdi></p>}
        {!result && <p className="form-note" role="status">원격 항목과 경로를 확인하는 중…</p>}
        {result && "error" in result && <p className="form-error" role="alert">{result.error}</p>}
        {preview && <p className="form-note">{preview.items.length}개 항목을 {selection.extract ? "새 폴더에 풉니다." : "새 보관 파일에 묶습니다."}</p>}
      </div>
      {preview && <ul className="sftp-queue-list" aria-label="보관 작업 대상">
        {preview.items.map(item => <li key={item.path}><strong><bdi>{item.path}</bdi></strong>
          <span>{item.size === null ? "폴더" : `${numbers.format(BigInt(item.size))} B`}</span></li>)}
      </ul>}
      <div className="sftp-batch-delete-footer">
        {preview && <div className="sftp-archive-destination">
          <label className="field">{selection.extract ? "새 폴더 이름" : "새 보관 파일 이름"}
            <input required maxLength={255} value={name} disabled={attempted} onChange={event => setName(event.target.value)} />
          </label>
          {!selection.extract && <div className="field">
            <label htmlFor={formatId}>보관 형식</label>
            <select id={formatId} value={format} disabled={attempted} onChange={event => setFormat(event.target.value)}>
              <option value="zip">ZIP</option>
              <option value="tar">TAR</option>
              <option value="tar.gz">TAR.GZ</option>
            </select>
          </div>}
        </div>}
        {preview?.production && <label className="field">운영 환경 보관 작업 확인
          <input required maxLength={4} value={confirmation} placeholder="PROD" autoComplete="off"
            disabled={attempted} onChange={event => setConfirmation(event.target.value)} />
        </label>}
        {exitNotice && transfer.running && <p className="form-note" role="status">보관 작업이 끝난 뒤 앱을 닫을 수 있습니다.</p>}
        <SftpTransferStatus transfer={transfer} />
        <div className="dialog-actions">
          <button type="button" ref={cancel} className="secondary" disabled={transfer.running}
            onClick={event => event.currentTarget.closest("dialog")?.close()}>{attempted ? "닫기" : "취소"}</button>
          {transfer.running ? <button type="button" className="secondary" disabled={!transfer.canCancel} onClick={() => void transfer.cancel()}>작업 중지</button>
            : <button type="submit" className="primary" disabled={!canSubmit}>{title}</button>}
        </div>
      </div>
    </form>
  </Dialog>;
}

import { useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Dialog } from "./Dialog";
import { listedItemSnapshot } from "./SftpNameDialog";
import { SftpTransferStatus, useSftpTransfer } from "./SftpTransferStatus";
import type { PairCopy } from "./sftpPair";
import "./sftp-pair.css";

export type PairResult = { target: string; name: string; bytes: string; sha256: string; warning: string };

export function SftpPairDialog({ copy, valid, onClose, onSaved, onExitGuard }: {
  copy: PairCopy; valid: boolean; onClose: () => void; onSaved: (result: PairResult) => void;
  onExitGuard: (guard: (() => void) | null) => void;
}) {
  const { from, to, item } = copy;
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(item.name);
  const [confirmation, setConfirmation] = useState("");
  const [exitNotice, setExitNotice] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [skipped, setSkipped] = useState("");
  const transfer = useSftpTransfer(to.id, "복사");
  const production = to.environment === "PROD";
  const ready = valid && !transfer.running && !unconfirmed && name.trim() && (!production || confirmation === "PROD");

  useLayoutEffect(() => {
    if (!transfer.running) return;
    onExitGuard(() => setExitNotice(true));
    return () => onExitGuard(null);
  }, [transfer.running, onExitGuard]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready) return;
    const dialog = event.currentTarget.closest("dialog");
    setSkipped("");
    const result = await transfer.runOutcome("copy_between_sftp_sessions", {
      sourceId: from.id, parent: from.location, source: listedItemSnapshot(item),
      directory: to.location, name: name === item.name ? null : name, confirmation,
    });
    if (result.status === "saved") {
      onSaved({ target: to.label, name, bytes: result.bytes, sha256: result.sha256,
        warning: [result.warning, result.audit_warning].filter(Boolean).join(" ") });
      dialog?.close();
    } else if (result.status === "unconfirmed") {
      setUnconfirmed(true);
    } else if (result.status === "skipped") {
      setSkipped([result.reason, result.audit_warning].filter(Boolean).join(" "));
    }
  }

  return <Dialog title="SFTP 서버 간 복사" className="sftp-pair-dialog" initialFocus={input} busy={transfer.running} onClose={onClose}>
    <form onSubmit={event => void submit(event)}>
      <div className="sftp-pair-body">
        <dl>
          {[from, to].map(server => <div key={server.id}>
            <dt>{server === from ? "원본" : "대상 폴더"}</dt>
            <dd>
              {server.environment && <span className={`environment ${server.environment.toLowerCase()}`}>{server.environment}</span>}
              <strong>{server.label}</strong>
              {server.endpoint && <div>{server.endpoint}</div>}
              <code dir="auto">{server.path}{server === from && (from.path.endsWith("/") ? "" : "/") + item.name}</code>
            </dd>
          </div>)}
        </dl>
        <label className="field">대상 파일 이름
          <input ref={input} value={name} required disabled={transfer.running || unconfirmed}
            onChange={event => { setName(event.target.value); setSkipped(""); transfer.clearFeedback(); }} />
        </label>
        <p className="form-note">같은 이름의 파일이 있으면 복사를 멈춥니다. 전송 후 SHA-256으로 내용을 확인합니다.</p>
        {production && <label className="field">운영 환경 확인
          <input aria-label="운영 환경 확인" placeholder="PROD 입력" autoComplete="off" spellCheck={false}
            required value={confirmation} disabled={transfer.running || unconfirmed} onChange={event => setConfirmation(event.target.value)} />
        </label>}
        {!valid && !transfer.running && <p role="alert" className="form-error">연결이나 폴더가 바뀌었습니다. 파일을 다시 선택하세요.</p>}
        {skipped && <p role="alert" className="form-error">{skipped}</p>}
        <SftpTransferStatus transfer={transfer} />
        {exitNotice && transfer.running && <p className="form-note" role="status">복사를 마치거나 중단한 후 앱을 닫을 수 있습니다.</p>}
      </div>
      <div className="dialog-actions">
        {transfer.running ? <button type="button" className="secondary small" disabled={!transfer.canCancel}
          onClick={() => void transfer.cancel()}>복사 중단</button> : <>
          <button type="button" className="secondary small" onClick={event => event.currentTarget.closest("dialog")?.close()}>취소</button>
          <button type="submit" className="primary small" disabled={!ready}>복사</button>
        </>}
      </div>
    </form>
  </Dialog>;
}

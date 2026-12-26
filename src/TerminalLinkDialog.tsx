import { useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Copy, ExternalLink, Globe } from "lucide-react";
import { Dialog } from "./Dialog";
import "./terminalReview.css";

export function TerminalLinkDialog({ url, onClose }: { url: string; onClose: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  const id = useId();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function act(open: boolean) {
    if (busy) return;
    setBusy(true);
    setNotice("");
    setError("");
    try {
      if (open) {
        await invoke("open_terminal_link", { url });
        onClose();
      } else {
        await navigator.clipboard.writeText(url);
        setNotice("주소를 복사했습니다.");
      }
    } catch {
      setError(open ? "기본 브라우저를 열지 못했습니다. 주소를 복사해 직접 여세요." : "주소를 선택해 직접 복사하세요.");
    } finally { setBusy(false); }
  }

  return <Dialog title="터미널 링크 확인" className="terminal-review-dialog terminal-link-dialog"
    initialFocus={cancel} busy={busy} onClose={onClose} describedBy={id}>
    <div className="terminal-review-body" id={id}>
      <strong className="terminal-link-host"><Globe size={16} aria-hidden /> <bdi>{new URL(url).host}</bdi></strong>
      <code className="terminal-link-url" dir="ltr" tabIndex={0}>{url}</code>
      <p>주소를 확인한 뒤 신뢰하는 사이트만 여세요.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
      {notice && <p role="status">{notice}</p>}
    </div>
    <footer>
      <button type="button" className="secondary small" disabled={busy} onClick={() => void act(false)}>
        <Copy size={14} aria-hidden /> 주소 복사
      </button>
      <button type="button" ref={cancel} className="secondary small" disabled={busy} onClick={onClose}>취소</button>
      <button type="button" className="primary small" disabled={busy} onClick={() => void act(true)}>
        브라우저에서 열기 <ExternalLink size={14} aria-hidden />
      </button>
    </footer>
  </Dialog>;
}

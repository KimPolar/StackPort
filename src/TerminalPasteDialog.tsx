import { useId, useLayoutEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { Dialog } from "./Dialog";
import { pasteDelay, pasteDelays, type PasteDelay } from "./terminalInput";
import type { TerminalPasteReview } from "./terminalPaste";
import "./terminalPaste.css";

function active(dialog: HTMLDialogElement) {
  return dialog.open && document.visibilityState === "visible" && document.hasFocus() && dialog.contains(document.activeElement);
}

export function TerminalPasteDialog({ target, review, initialDelay, onConfirm, onClose }: {
  target: string;
  review: TerminalPasteReview;
  initialDelay: PasteDelay;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const description = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const timer = useRef<number | null>(null);
  const finished = useRef(false);
  const [delay, setDelay] = useState(initialDelay);
  const [remaining, setRemaining] = useState<number | null>(null);
  const waiting = remaining !== null && remaining > 0;

  function stop() {
    if (timer.current === null) return false;
    window.clearInterval(timer.current);
    timer.current = null;
    return true;
  }

  function interrupt() {
    if (stop()) setRemaining(0);
  }

  useLayoutEffect(() => {
    const dialog = cancel.current?.closest("dialog");
    if (!dialog) return;
    const leave = (event: FocusEvent) => {
      if (!(event.relatedTarget instanceof Node) || !dialog.contains(event.relatedTarget)) interrupt();
    };
    const outside = (event: PointerEvent) => {
      // Native modal dialogs retarget backdrop clicks to the dialog itself.
      if (event.target === dialog || !(event.target instanceof Node) || !dialog.contains(event.target)) interrupt();
    };
    dialog.addEventListener("focusout", leave);
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("visibilitychange", interrupt);
    window.addEventListener("blur", interrupt);
    window.addEventListener("pagehide", interrupt);
    return () => {
      stop();
      dialog.removeEventListener("focusout", leave);
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("visibilitychange", interrupt);
      window.removeEventListener("blur", interrupt);
      window.removeEventListener("pagehide", interrupt);
    };
  }, []);

  useLayoutEffect(interrupt, [target, review]);

  function finish(confirm: boolean) {
    if (finished.current) return;
    finished.current = true;
    stop();
    if (confirm) onConfirm();
    else onClose();
  }

  function paste() {
    if (finished.current || timer.current !== null) return;
    if (!delay) { finish(true); return; }
    cancel.current?.focus();
    const dialog = cancel.current?.closest("dialog");
    if (!dialog || !active(dialog)) { setRemaining(0); return; }
    let seconds = delay;
    setRemaining(seconds);
    const id = window.setInterval(() => {
      if (timer.current !== id) return;
      if (!active(dialog)) { interrupt(); return; }
      seconds--;
      if (seconds === 0) finish(true);
      else setRemaining(seconds);
    }, 1000);
    timer.current = id;
  }

  return <Dialog title="터미널 붙여넣기 확인" className="terminal-paste-dialog" busy={false}
    initialFocus={cancel} describedBy={description} interceptEscape onClose={() => finish(false)}>
    <div className="terminal-paste-body" id={description}>
      <div className="terminal-paste-target">
        <span>대상</span>
        <strong>{target}</strong>
        {review.production && <span className="environment prod">PROD</span>}
      </div>
      <p className="terminal-paste-size">{review.lines.toLocaleString("ko-KR")}줄 · {review.bytes.toLocaleString("ko-KR")}바이트</p>
      {(review.production || review.multiline || review.sensitive || review.controls) ? <div className="terminal-paste-warning">
        <TriangleAlert size={16} aria-hidden />
        <ul>
          {review.production && <li>운영 환경입니다. 입력 대상을 확인하세요.</li>}
          {review.multiline && <li>여러 줄을 붙여넣으면 명령이 바로 실행될 수 있습니다.</li>}
          {review.sensitive && <li>비밀값으로 보이는 내용이 화면이나 기록에 남을 수 있습니다.</li>}
          {review.controls && <li>제어 문자가 입력을 바꾸거나 단축키를 실행할 수 있습니다.</li>}
        </ul>
      </div> : <p className="terminal-paste-check">이 터미널에 한 줄을 붙여넣을까요?</p>}
    </div>
    <div className="terminal-paste-footer">
      {delay > 0 && <p role="status">{waiting ? `${remaining}초 후 붙여넣습니다.`
        : remaining === 0 ? "대기를 취소했습니다. 다시 확인하세요." : "확인창을 벗어나면 대기를 취소합니다."}</p>}
      <label>입력 지연
        <select aria-label="입력 지연" value={delay} disabled={waiting}
          onChange={event => { setDelay(pasteDelay(Number(event.currentTarget.value))); setRemaining(null); }}>
          {pasteDelays.map(seconds => <option key={seconds} value={seconds}>{seconds ? seconds + "초" : "즉시"}</option>)}
        </select>
      </label>
      <button type="button" className="secondary" ref={cancel} onClick={() => finish(false)}>취소</button>
      <button type="button" className={review.production || review.sensitive || review.controls ? "danger" : "primary"}
        disabled={waiting} onClick={paste}>붙여넣기</button>
    </div>
  </Dialog>;
}

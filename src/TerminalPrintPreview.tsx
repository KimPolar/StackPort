import { useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, Printer } from "lucide-react";
import "./terminalPrint.css";

export function TerminalPrintPreview({ text, onBack }: { text: string; onBack: () => void }) {
  const sheet = useRef<HTMLPreElement>(null);
  const [error, setError] = useState("");
  const { lines, bytes } = useMemo(() => {
    let lines = text && !text.endsWith("\n") ? 1 : 0;
    for (let i = 0; i < text.length; i++) if (text[i] === "\n") lines++;
    return { lines, bytes: new TextEncoder().encode(text).length };
  }, [text]);

  function print() {
    setError("");
    // Fail closed if the isolated print layout cannot take over the document.
    if (!sheet.current || document.querySelectorAll("body > .terminal-print-sheet").length !== 1 ||
        getComputedStyle(sheet.current).getPropertyValue("--print-ready").trim() !== "1") {
      setError("인쇄용 화면을 준비하지 못했습니다. 미리보기를 다시 여세요.");
      return;
    }
    try {
      window.print();
    } catch {
      setError("인쇄 창을 열지 못했습니다. TXT 파일로 저장한 뒤 인쇄하세요.");
    }
  }

  return <>
    <section className="terminal-print-preview" aria-label="인쇄 미리보기">
      <div className="terminal-print-summary">
        <strong>미리보기</strong>
        <span>{lines.toLocaleString("ko-KR")}줄 · {bytes.toLocaleString("ko-KR")}바이트</span>
      </div>
      <pre tabIndex={0} dir="ltr" aria-label="인쇄할 내용">{text}</pre>
      <p>미리보기에 표시된 내용만 인쇄합니다. 민감한 정보가 있는지 확인하세요.</p>
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
    <div className="terminal-print-actions">
      <button type="button" className="secondary small" onClick={onBack}><ArrowLeft size={14} aria-hidden /> 뒤로</button>
      <button type="button" className="primary small" onClick={print} disabled={!text}><Printer size={14} aria-hidden /> 인쇄</button>
    </div>
    {/* The dialog and terminal are clipped scroll containers. Let the browser
        paginate the same plain text outside the workspace and its overlays. */}
    {createPortal(<pre className="terminal-print-sheet" ref={sheet} dir="ltr" aria-hidden="true">{text}</pre>, document.body)}
  </>;
}

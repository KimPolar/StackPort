import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History } from "lucide-react";
import { DiagnosticJournal, type DiagnosticEntry } from "./DiagnosticJournal";
import "./diagnosticResultNote.css";

export type DiagnosticReceipt = DiagnosticEntry & { recorded: boolean };

export function ConnectionError({ reason }: { reason: unknown }) {
  if (!reason) return null;
  if (typeof reason === "object" && "diagnostic" in reason && "message" in reason) {
    return <DiagnosticResultNote receipt={reason.diagnostic as DiagnosticReceipt} detail={String(reason.message)} />;
  }
  return <p className="form-error" role="alert">{String(reason)}</p>;
}

export function JournalButton({ id }: { id?: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <button type="button" ref={trigger} className="secondary small" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <History size={14} aria-hidden />{id ? "진단 기록 보기" : "진단 기록"}
    </button>
    {open && createPortal(<DiagnosticJournal initialId={id} onClose={() => {
      setOpen(false);
      requestAnimationFrame(() => trigger.current?.focus());
    }} />, document.body)}
  </>;
}

// The server may contribute local-only detail to the live view. Only the
// native receipt ID crosses into the journal, never the original message.
export function DiagnosticResultNote({ receipt, detail }: { receipt: DiagnosticReceipt; detail?: string }) {
  const step = receipt.steps.find(item => item.failure);
  const failure = step?.failure;
  if (!failure && !receipt.recorded) return null;
  return <div className="diagnostic-result-note">
    {failure && <div className="diagnostic-recovery" role="alert">
      <div><code>{failure.code}</code><strong>{failure.retry}</strong></div>
      {detail && <p>{detail}</p>}
      <p>{failure.action}</p>
    </div>}
    <div className="diagnostic-reference">
      <span>{failure ? "오류 ID" : "진단 ID"} <bdi>{receipt.id}</bdi></span>
      {receipt.recorded && <JournalButton id={receipt.id} />}
    </div>
  </div>;
}

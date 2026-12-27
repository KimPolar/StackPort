import { useEffect, useId, useRef, type KeyboardEventHandler, type ReactNode, type RefObject } from "react";
import { X } from "lucide-react";

export type GridEditExitGuard = (after: () => void) => void;

export function Dialog({ title, headingActions, children, onClose, busy, interceptEscape = false, className = "", initialFocus, role, describedBy, onKeyDown }: {
  title: string;
  headingActions?: ReactNode;
  children: ReactNode;
  onClose: () => void;
  onKeyDown?: KeyboardEventHandler<HTMLDialogElement>;
  busy: boolean;
  interceptEscape?: boolean;
  className?: string;
  initialFocus?: RefObject<HTMLElement | null>;
  role?: "alertdialog";
  describedBy?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    ref.current?.showModal();
    initialFocus?.current?.focus();
  }, [initialFocus]);
  return <dialog ref={ref} className={`dialog ${className}`} role={role} aria-labelledby={titleId} aria-describedby={describedBy}
    onKeyDown={onKeyDown}
    onClose={event => { if (event.target === event.currentTarget) onClose(); }}
    onCancel={event => {
      if (event.target !== event.currentTarget) return;
      if (busy || interceptEscape) event.preventDefault();
      if (!busy && interceptEscape) onClose();
    }}>
    <div className="dialog-heading"><h2 id={titleId}>{title}</h2>
      {headingActions}
      <button type="button" className="icon-button" aria-label="닫기" disabled={busy} onClick={() => {
        if (interceptEscape) onClose();
        else ref.current?.close();
      }}><X size={18} aria-hidden /></button>
    </div>
    {children}
  </dialog>;
}

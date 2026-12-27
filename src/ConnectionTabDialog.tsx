import { useEffect, useId, useRef } from "react";
import { ArrowLeft, ArrowRight, Copy, Link2, Pin, PinOff, RotateCcw, X } from "lucide-react";

export function ConnectionTabDialog<Id extends string | number>({
  title, name, pinned, canMoveLeft, canMoveRight, recent, unpinnedCount, opening = false, onPin, onMove, onDuplicate, onLink, onReopen, onCloseUnpinned, onClose,
}: {
  title: string;
  name: string | undefined;
  pinned: boolean;
  canMoveLeft: boolean;
  canMoveRight: boolean;
  recent: { id: Id; name: string }[];
  unpinnedCount: number;
  opening?: boolean;
  onPin: () => void;
  onMove: (offset: -1 | 1) => void;
  onDuplicate?: () => void;
  onLink?: () => void;
  onReopen: (id: Id) => void;
  onCloseUnpinned: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const recentTitleId = useId();
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="dialog" aria-labelledby={titleId} onClose={onClose}>
    <div className="dialog-heading">
      <h2 id={titleId}>{title}</h2>
      <button type="button" className="icon-button" aria-label="닫기" onClick={() => dialog.current?.close()}><X size={18} aria-hidden /></button>
    </div>
    <div className="terminal-tab-settings">
      {name && <><p><strong>{name}</strong></p>
      <div className="terminal-tab-settings-actions" role="group" aria-label="현재 탭">
        <button type="button" className="secondary small" onClick={onPin}>
          {pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />} {pinned ? "고정 해제" : "탭 고정"}
        </button>
        <button type="button" className="secondary small" disabled={!canMoveLeft} onClick={() => onMove(-1)}>
          <ArrowLeft size={14} aria-hidden /> 왼쪽으로 이동
        </button>
        <button type="button" className="secondary small" disabled={!canMoveRight} onClick={() => onMove(1)}>
          <ArrowRight size={14} aria-hidden /> 오른쪽으로 이동
        </button>
        {onDuplicate && <button type="button" className="secondary small" disabled={opening} onClick={onDuplicate}>
          <Copy size={14} aria-hidden /> 탭 복제
        </button>}
        {onLink && <button type="button" className="secondary small" disabled={opening}
          onClick={() => { onClose(); onLink(); }}><Link2 size={14} aria-hidden /> 연결 링크 만들기</button>}
      </div></>}
      {unpinnedCount > 0 && <button type="button" className="secondary small terminal-close-group" onClick={onCloseUnpinned}>
        고정하지 않은 탭 닫기 ({unpinnedCount})
      </button>}
      {recent.length > 0 && <section className="terminal-tab-history" aria-labelledby={recentTitleId}>
        <h3 id={recentTitleId}>최근 닫은 탭</h3>
        <ul>{recent.map(tab => <li key={tab.id}><span title={tab.name}>{tab.name}</span>
          <button type="button" className="secondary small" aria-label={`${tab.name} 다시 열기`} disabled={opening} onClick={() => onReopen(tab.id)}>
            <RotateCcw size={14} aria-hidden /> 다시 열기
          </button>
        </li>)}</ul>
      </section>}
    </div>
  </dialog>;
}

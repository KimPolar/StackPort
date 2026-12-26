import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CircleDot, ListOrdered, Square, X } from "lucide-react";
import { TerminalMacroDialog } from "./TerminalMacroDialog";
import { playMacro, type MacroDraft, type MacroLog, type MacroPlan, type MacroPort,
  type MacroStep, type MacroTarget } from "./terminalMacros";

export type Recorder = (step: MacroStep | null) => void;
export type MacroPanePort = MacroPort & {
  captureTo: (record: Recorder | null) => void;
  focus: () => void;
};

type Recording = { target: MacroTarget; steps: MacroStep[]; skipped: number };

export function useTerminalMacros(
  targets: readonly MacroTarget[], activeId: string, visible: boolean, activate: (id: string) => void,
) {
  const [ports] = useState(() => new Map<string, MacroPanePort>());
  const [dialog, setDialog] = useState<{ draft: MacroDraft | null } | null>(null);
  const [recording, setRecording] = useState<Recording | null>(null);
  const active = targets.find(target => target.id === activeId);
  const latest = useRef({ active, visible });
  useLayoutEffect(() => { latest.current = { active, visible }; }, [active, visible]);

  function start() {
    const port = ports.get(activeId);
    if (!active?.available || !port || recording) return;
    setDialog(null);
    setRecording({ target: active, steps: [], skipped: 0 });
    port.captureTo(step => {
      setRecording(previous => {
        if (!previous || previous.target.id !== activeId) return previous;
        if (!step || previous.steps.length >= 256) return { ...previous, skipped: previous.skipped + 1 };
        return { ...previous, steps: [...previous.steps, step] };
      });
    });
    requestAnimationFrame(() => port.focus());
  }

  function finish(discard: boolean) {
    if (!recording) return;
    const { target, steps, skipped } = recording;
    if (discard && steps.length && !window.confirm("기록한 단계를 저장하지 않고 버리시겠습니까?")) return;
    ports.get(target.id)?.captureTo(null);
    setRecording(null);
    if (!discard) setDialog({ draft: { input: { name: "", shell: target.shell, steps }, skipped } });
  }

  useEffect(() => {
    // Never silently resume capture after closing a tab or leaving the tool.
    if (recording && (!visible || !targets.some(t => t.id === recording.target.id && t.available))) finish(false);
  }, [visible, recording, targets]);

  async function replay(plan: MacroPlan, confirmation: string, signal: AbortSignal, log: (entry: MacroLog) => void) {
    if (recording || signal.aborted || !visible) throw new Error("재생할 수 없는 상태입니다.");
    activate(plan.target.id);
    // Let the chosen tab fit its viewport before checking the actual prompt.
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    await playMacro(plan, confirmation, signal, log,
      () => latest.current.visible ? latest.current.active : undefined,
      () => ports.get(plan.target.id),
      macro => invoke<boolean>("terminal_macro_is_current", { id: macro.id, revision: macro.revision }));
  }

  const running = recording?.target.id === activeId;
  return {
    ports,
    action: <button type="button" className="secondary small terminal-macros-open" aria-haspopup="dialog"
      title="터미널 매크로" aria-label="터미널 매크로" disabled={!!recording} onClick={() => setDialog({ draft: null })}>
      <ListOrdered size={15} aria-hidden /><span>매크로</span>
    </button>,
    banner: recording && <div className="macro-recorder">
      <span role="status"><CircleDot size={14} aria-hidden />
        <strong>{running ? "매크로 기록 중" : "기록 일시 중지"}</strong>
        <span>{recording.target.label} · {recording.steps.length}단계{recording.skipped > 0 && " · 제외 " + recording.skipped + "개"}</span>
      </span>
      {!running && <button type="button" className="secondary small" onClick={() => activate(recording.target.id)}>기록 탭으로</button>}
      <button type="button" className="secondary small" onClick={() => finish(false)}><Square size={12} aria-hidden />기록 중지</button>
      <button type="button" className="icon-button" title="기록 취소" aria-label="기록 취소" onClick={() => finish(true)}><X size={15} aria-hidden /></button>
    </div>,
    dialog: dialog && visible && <TerminalMacroDialog targets={targets} activeId={activeId} draft={dialog.draft}
      onRecord={start} onPlay={replay} onClose={() => setDialog(null)} />,
  };
}

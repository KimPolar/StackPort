import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeft, Keyboard, PanelTopClose, Pin, TerminalSquare, X } from "lucide-react";
import { resizePane, splitPane, toolPane, type WorkspaceLayout } from "./WorkspaceLayout";
import { quickTerminalAction, quickTerminalKey, type QuickRequest } from "./quickTerminal";
import { recoveredTerminalId, type TerminalFileTabs } from "./terminalDirectory";
import "./quickTerminal.css";

const dialogOpen = () => !!document.querySelector("dialog[open]");

export function useQuickTerminal(ready: boolean, loadTerminal: () => void, requestClose: () => void, fileTabs: TerminalFileTabs) {
  // Keep the transient view independent of the layout serialized by workspace resume.
  const [layout, setLayout] = useState<WorkspaceLayout | null>(null);
  const [pinned, setPinned] = useState(false);
  const [shortcut, setShortcut] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const pending = useRef(false);
  const fromTray = useRef(false);
  const previousFocus = useRef<HTMLElement | null>(null);
  const foldedSession = useRef<string | undefined>(undefined);
  const filesWidth = useRef(36);
  const linkedSession = fileTabs.active?.terminalId;
  useLayoutEffect(() => {
    if (foldedSession.current) foldedSession.current = recoveredTerminalId(foldedSession.current, fileTabs.recoveries);
  }, [fileTabs.recoveries]);

  function linkedLayout() {
    return { ...splitPane(-1, "side", toolPane("files"), toolPane("terminal")), size: filesWidth.current };
  }

  async function perform(operation: () => Promise<void>) {
    if (pending.current || !ready) return false;
    pending.current = true;
    setBusy(true);
    setProblem("");
    try {
      await operation();
      return true;
    } catch (error) {
      setProblem(typeof error === "string" ? error : "빠른 터미널 설정을 변경할 수 없습니다.");
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function hide() {
    return perform(() => invoke<void>("hide_quick_terminal"));
  }

  async function request(kind: QuickRequest) {
    const action = quickTerminalAction(kind, !!layout, fromTray.current, !ready || pending.current || dialogOpen());
    switch (action) {
      case "ignore": return false;
      case "quit": requestClose(); return true;
      case "hide": return hide();
      case "focus":
        fromTray.current = kind === "summon";
        setFocusRequest(value => value + 1);
        return true;
      case "enter":
        return perform(async () => {
          previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          loadTerminal();
          await invoke("set_quick_terminal", { active: true, pinned });
          fromTray.current = kind === "summon";
          setLayout(linkedSession && foldedSession.current !== linkedSession ? linkedLayout() : toolPane("terminal"));
          setFocusRequest(value => value + 1);
        });
      case "leave":
        return perform(async () => {
          await invoke("set_quick_terminal", { active: false, pinned: false });
          setLayout(null);
          fromTray.current = false;
          const focus = previousFocus.current;
          previousFocus.current = null;
          requestAnimationFrame(() => {
            if (dialogOpen()) return;
            if (focus?.isConnected && focus.getClientRects().length) focus.focus({ preventScroll: true });
            else document.querySelector<HTMLElement>('.tool-tab[aria-current="page"]')?.focus({ preventScroll: true });
          });
        });
    }
  }

  const handleRequest = useEffectEvent((kind: QuickRequest) => { void request(kind); });
  useEffect(() => {
    if (!ready) return;
    let live = true;
    function keyDown(event: KeyboardEvent) {
      if (dialogOpen() || !quickTerminalKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) handleRequest("toggle");
    }
    window.addEventListener("keydown", keyDown, true);
    const subscription = getCurrentWindow().listen<QuickRequest>("quick-terminal-request", event => {
      if (live) handleRequest(event.payload);
    });
    subscription.catch(() => { if (live) setProblem("트레이 메뉴와 전역 단축키를 연결할 수 없습니다."); });
    return () => {
      live = false;
      window.removeEventListener("keydown", keyDown, true);
      void subscription.then(remove => remove(), () => {});
    };
  }, [ready]);

  return {
    layout, pinned, shortcut, busy, problem, focusRequest, request, hide,
    dismiss: () => setProblem(""),
    showFiles: () => {
      foldedSession.current = undefined;
      const next = linkedLayout();
      setLayout(current => current?.kind === "tool" ? next : current);
    },
    hideFiles: () => {
      foldedSession.current = linkedSession;
      setLayout(toolPane("terminal"));
    },
    resize: (id: number, size: number) => {
      filesWidth.current = size;
      setLayout(current => current && resizePane(current, id, size));
    },
    pin: () => perform(async () => {
      await invoke("set_quick_terminal", { active: true, pinned: !pinned });
      setPinned(!pinned);
    }),
    toggleShortcut: () => perform(async () => {
      await invoke("set_quick_shortcut", { enabled: !shortcut });
      setShortcut(!shortcut);
    }),
  };
}

type Popup = ReturnType<typeof useQuickTerminal>;

export function QuickTerminalBar({ popup }: { popup: Popup }) {
  return <>
    {popup.layout && <section className="quick-terminal-bar" aria-label="빠른 터미널">
      <div className="quick-terminal-title"><TerminalSquare size={17} aria-hidden />
        <strong>빠른 터미널</strong><kbd>Ctrl + `</kbd>
      </div>
      <div className="quick-terminal-controls">
        {popup.layout.kind === "split" && <button type="button" onClick={popup.hideFiles} disabled={popup.busy}>
          파일 접기
        </button>}
        <button type="button" aria-pressed={popup.shortcut} aria-label="전역 단축키" disabled={popup.busy}
          title="이 앱을 닫을 때까지 다른 프로그램에서도 Ctrl+Alt+T로 빠른 터미널 열기" onClick={popup.toggleShortcut}>
          <Keyboard size={15} aria-hidden /><span>전역 단축키</span><kbd>Ctrl+Alt+T</kbd>
        </button>
        <button type="button" aria-pressed={popup.pinned} aria-label="항상 위" title="빠른 터미널을 항상 위에 표시"
          disabled={popup.busy} onClick={popup.pin}><Pin size={14} aria-hidden /><span>항상 위</span></button>
        <button type="button" aria-label="트레이로 숨기기" title="세션을 유지하고 시스템 트레이로 숨기기"
          disabled={popup.busy} onClick={popup.hide}><PanelTopClose size={15} aria-hidden /><span>트레이로 숨기기</span></button>
        <button type="button" className="quick-terminal-back" aria-label="작업 공간으로 돌아가기" title="작업 공간으로 돌아가기 (Ctrl+`)"
          disabled={popup.busy} onClick={() => void popup.request("workspace")}><ArrowLeft size={15} aria-hidden /><span>작업 공간</span></button>
      </div>
    </section>}
    {popup.problem && <div className="workspace-resume-notice" role="alert">{popup.problem}
      <button type="button" className="icon-button" aria-label="빠른 터미널 안내 닫기" onClick={popup.dismiss}><X size={14} aria-hidden /></button>
    </div>}
  </>;
}

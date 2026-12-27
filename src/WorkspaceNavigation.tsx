import { useContext, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ShortcutContext } from "./ShortcutContext";
import { shortcutAria, shortcutTitle } from "./workspaceShortcuts";
import { Database, Ellipsis, FolderOpen, Monitor, Network, SlidersHorizontal, TerminalSquare, Workflow, type LucideIcon } from "lucide-react";
import { workspaceToolIds, type ToolPreferences, type WorkspacePage } from "./toolPreferences";
export type { WorkspacePage } from "./toolPreferences";

const definitions = {
  workspace: { label: "데이터베이스", keywords: "database sqlite sql db", Icon: Database },
  terminal: { label: "터미널", keywords: "terminal powershell cmd ssh", Icon: TerminalSquare, native: true },
  files: { label: "파일 탐색", keywords: "files sftp 원격 파일", Icon: FolderOpen, native: true },
  rdp: { label: "원격 화면", keywords: "rdp remote desktop 원격 데스크톱", Icon: Monitor },
  network: { label: "네트워크", keywords: "network 포트 연결 진단 ping dns tcp http", Icon: Network, native: true },
  models: { label: "모델", keywords: "schema model ERD 엔터티 관계", Icon: Workflow, native: true },
} satisfies Record<WorkspacePage, { label: string; keywords: string; Icon: LucideIcon; native?: true }>;

export const workspaceTools = workspaceToolIds.map(id => ({ id, ...definitions[id] }));

export function WorkspaceNavigation({ page, desktop, historyOpen, terminalCount, rdpCount, preferences, onCustomize, onSelect }: {
  page: WorkspacePage;
  desktop: boolean;
  historyOpen: boolean;
  terminalCount: number;
  rdpCount: number;
  preferences: ToolPreferences;
  onCustomize: () => void;
  onSelect: (page: WorkspacePage) => void;
}) {
  const shortcuts = useContext(ShortcutContext);
  const countFor = (id: WorkspacePage) => id === "terminal" ? terminalCount : id === "rdp" ? rdpCount : 0;
  const hidden = preferences.order.filter(id => preferences.hidden.includes(id));
  const visible = preferences.order.filter(id => !hidden.includes(id) || (!historyOpen && id === page));
  const strip = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    strip.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [page, preferences, historyOpen]);

  function moveFocus(event: KeyboardEvent<HTMLElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    const current = buttons.indexOf(event.target as HTMLButtonElement);
    if (current < 0) return;
    event.preventDefault();
    const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
      : (current + (event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }

  return <nav className="tool-strip" aria-label="작업 도구">
    <div ref={strip} className="tool-tabs" onKeyDown={moveFocus}>
      {visible.map(id => {
        const tool = definitions[id];
        const count = countFor(id);
        const description = [hidden.includes(id) && "현재 화면에서만 표시", count > 0 && `열린 세션 ${count}개`].filter(Boolean).join(" · ");
        return <button key={id} type="button" className="tool-tab" aria-current={!historyOpen && page === id ? "page" : undefined}
          aria-keyshortcuts={shortcutAria(shortcuts[id])} aria-label={tool.label}
          title={shortcuts[id] ? shortcutTitle(tool.label, shortcuts[id]) : tool.label}
          disabled={"native" in tool && !desktop} aria-description={description || undefined}
          onClick={() => onSelect(id)}>
          <tool.Icon size={16} aria-hidden /><span>{tool.label}</span>
          {count > 0 && <span className="tool-count" aria-hidden title={`열린 세션 ${count}개`}>{count}</span>}
        </button>;
      })}
    </div>
    {desktop && <MoreTools hidden={hidden} countFor={countFor} onSelect={onSelect} onCustomize={onCustomize} />}
  </nav>;
}

function MoreTools({ hidden, countFor, onSelect, onCustomize }: {
  hidden: WorkspacePage[];
  countFor: (id: WorkspacePage) => number;
  onSelect: (page: WorkspacePage) => void;
  onCustomize: () => void;
}) {
  const shortcuts = useContext(ShortcutContext);
  const id = useId();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const end = useRef(false);
  useLayoutEffect(() => {
    if (open) menu.current?.querySelectorAll("button").item(end.current ? hidden.length : 0)?.focus();
  }, [open, hidden.length]);

  function close() {
    trigger.current?.focus();
    setOpen(false);
  }

  function navigate(event: KeyboardEvent) {
    const items = Array.from(menu.current!.querySelectorAll("button"));
    const index = items.indexOf(event.target as HTMLButtonElement);
    const last = items.length - 1;
    switch (event.key) {
      case "Escape": close(); break;
      case "Home": items[0].focus(); break;
      case "End": items[last].focus(); break;
      case "ArrowUp": items[index === 0 ? last : index - 1]?.focus(); break;
      case "ArrowDown": items[index === last ? 0 : index + 1]?.focus(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <div className="tool-more" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }}>
    <button type="button" ref={trigger} className="icon-button" aria-label="도구 더보기" title="도구 더보기 및 설정"
      aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => { end.current = false; setOpen(!open); }}
      onKeyDown={event => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        end.current = event.key === "ArrowUp";
        setOpen(true);
      }}>
      <Ellipsis size={17} aria-hidden />
    </button>
    <div id={id} ref={menu} className="tool-menu" role="menu" aria-label="도구 더보기" hidden={!open} onKeyDown={navigate}>
      {hidden.map(key => {
        const { label, Icon } = definitions[key];
        const count = countFor(key);
        return <button key={key} type="button" role="menuitem" tabIndex={-1} aria-label={label}
          aria-keyshortcuts={shortcutAria(shortcuts[key])} aria-description={count ? `열린 세션 ${count}개` : undefined}
          onClick={() => { close(); onSelect(key); }}>
          <Icon size={15} aria-hidden /><span>{label}</span>
          {count > 0 && <span className="tool-count" aria-hidden>{count}</span>}
          {shortcuts[key] && <kbd aria-hidden>{shortcuts[key]}</kbd>}
        </button>;
      })}
      {hidden.length > 0 && <hr />}
      <button type="button" role="menuitem" tabIndex={-1} onClick={() => { close(); onCustomize(); }}>
        <SlidersHorizontal size={15} aria-hidden /><span>작업 도구 설정</span>
      </button>
    </div>
  </div>;
}

import { Ellipsis, Pin, X } from "lucide-react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { databaseEngineLabels as engineLabels } from "./databaseCatalog";
import { ConnectionTabDialog } from "./ConnectionTabDialog";
import { useTabCycle } from "./ShortcutContext";
import type { DatabaseConnectionRef } from "./DatabaseFolderDialog";

export type DatabaseTabRef = DatabaseConnectionRef & { pinned: boolean };
export type DatabaseConnectionStatus = "connecting" | "connected" | "error";
export type ReportDatabaseConnection = (status: DatabaseConnectionStatus | null) => void;
export type DatabaseConnectionTab = DatabaseTabRef & { name: string; status?: DatabaseConnectionStatus };
const statusLabels: Record<DatabaseConnectionStatus, string> = {
  connecting: "연결 중", connected: "연결됨", error: "연결 오류",
};
const tabId = (id: string) => `database-connection-tab-${id}`;
const tabLabel = (item: DatabaseConnectionTab) => `${engineLabels[item.engine]} ${item.name}`;
export const databasePanelId = (id: string) => `database-connection-panel-${id}`;

export function DatabaseConnectionTabs({ tabs, activeId, recent, notice, onOpen, onClose, onReopen, onPin, onMove, onLink }: {
  tabs: DatabaseConnectionTab[];
  activeId: string;
  recent: DatabaseConnectionTab[];
  notice: string;
  onOpen: (item: DatabaseConnectionRef) => void;
  onClose: (items: DatabaseConnectionRef[]) => void;
  onReopen: (item: DatabaseConnectionRef) => void;
  onLink?: (item: DatabaseConnectionTab) => void;
  onPin: (id: string) => void;
  onMove: (id: string, destination: string) => void;
}) {
  const [management, setManagement] = useState<{ id?: string } | null>(null);
  const [dropTarget, setDropTarget] = useState("");
  const dragged = useRef<DatabaseConnectionTab | null>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const managedIndex = tabs.findIndex(item => item.id === (management?.id ?? activeId));
  const managed = tabs[managedIndex];
  const cycle = useTabCycle(tabs, activeId, item => {
    onOpen(item);
    requestAnimationFrame(() => {
      if (!document.querySelector("dialog[open]")) document.getElementById(tabId(item.id))?.focus();
    });
  });
  const unpinned = tabs.filter(item => !item.pinned);

  useLayoutEffect(() => {
    const list = tabList.current;
    const row = document.getElementById(tabId(activeId))?.parentElement;
    if (!list || !row) return;
    const bounds = list.getBoundingClientRect();
    const tab = row.getBoundingClientRect();
    if (tab.left < bounds.left) list.scrollLeft += tab.left - bounds.left;
    else if (tab.right > bounds.right) list.scrollLeft += tab.right - bounds.right;
  }, [activeId]);

  function clearDrag() {
    dragged.current = null;
    setDropTarget("");
  }

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const item = tabs[index];
    if (event.key === "Delete") {
      event.preventDefault();
      onClose([item]);
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      setManagement({ id: item.id });
      return;
    }
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const neighbor = tabs[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (neighbor?.pinned === item.pinned) {
        onMove(item.id, neighbor.id);
        requestAnimationFrame(() => document.getElementById(tabId(item.id))?.focus());
      }
      return;
    }
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length :
      event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length :
      event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    document.getElementById(tabId(tabs[next].id))?.focus();
  }

  return <>
    <div className="database-tab-strip">
      {tabs.length > 0 && <div ref={tabList} className="database-connection-tabs" role="tablist" aria-label="데이터베이스 연결 탭" onKeyDownCapture={cycle}>
        {tabs.map((item, index) => {
          const active = item.id === activeId;
          const label = tabLabel(item);
          const status = item.engine === "sqlite" ? "" : item.status ? statusLabels[item.status] : "연결 전";
          const description = [item.pinned && "고정한 탭", status].filter(Boolean).join(" · ");
          return <div role="presentation" className="database-connection-tab" data-active={active}
            data-drop-target={dropTarget === item.id || undefined} key={item.id}>
            <button type="button" role="tab" id={tabId(item.id)} aria-label={label} aria-selected={active}
              aria-controls={databasePanelId(item.id)} tabIndex={active || (!activeId && index === 0) ? 0 : -1}
              aria-description={description || undefined}
              onContextMenu={event => { event.preventDefault(); setManagement({ id: item.id }); }}
              onKeyDown={event => moveFocus(event, index)} onClick={() => onOpen(item)}
              draggable onDragStart={event => {
                dragged.current = item;
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("application/x-stackport-database-tab", "move");
              }} onDragOver={event => {
                if (!dragged.current || dragged.current.id === item.id || dragged.current.pinned !== item.pinned) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDropTarget(item.id);
              }} onDragLeave={() => setDropTarget(current => current === item.id ? "" : current)}
              onDragEnd={clearDrag} onDrop={event => {
                if (!dragged.current) return;
                event.preventDefault();
                onMove(dragged.current.id, item.id);
                clearDrag();
              }}>
              <strong>{item.pinned && <Pin size={11} aria-hidden />}<span>{item.name}</span></strong>
              <small>{engineLabels[item.engine]}{status && <> · <span data-connection-status={item.status ?? "idle"}>{status}</span></>}</small>
            </button>
            <button type="button" className="icon-button" tabIndex={active ? 0 : -1}
              aria-label={`${label} 연결 탭 닫기`} onClick={() => onClose([item])}>
              <X size={13} aria-hidden />
            </button>
          </div>;
        })}
      </div>}
      <button type="button" className={tabs.length ? "icon-button" : "secondary small"}
        aria-label="DB 탭 관리" title="DB 탭 관리" aria-haspopup="dialog" onClick={() => setManagement({})}>
        <Ellipsis size={17} aria-hidden />{!tabs.length && " DB 탭 관리"}
      </button>
    </div>
    {notice && <p className="form-note" role="status">{notice}</p>}
    {management && <ConnectionTabDialog title="DB 탭 관리" name={managed && tabLabel(managed)} pinned={managed?.pinned ?? false}
      canMoveLeft={!!managed && tabs[managedIndex - 1]?.pinned === managed.pinned}
      canMoveRight={!!managed && tabs[managedIndex + 1]?.pinned === managed.pinned}
      recent={recent.map(item => ({ id: item.id, name: tabLabel(item) }))} unpinnedCount={unpinned.length}
      onPin={() => managed && onPin(managed.id)}
      onLink={managed && onLink ? () => onLink(managed) : undefined}
      onMove={offset => { const neighbor = tabs[managedIndex + offset]; if (managed && neighbor) onMove(managed.id, neighbor.id); }}
      onReopen={id => {
        const item = recent.find(tab => tab.id === id);
        if (item) { setManagement(null); onReopen(item); }
      }}
      onCloseUnpinned={() => {
        if (window.confirm(`고정하지 않은 DB 탭 ${unpinned.length}개를 닫고 해당 세션을 종료할까요?`)) {
          setManagement(null);
          onClose(unpinned);
        }
      }}
      onClose={() => setManagement(null)} />}
  </>;
}

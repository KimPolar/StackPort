import { X } from "lucide-react";
import type { KeyboardEvent } from "react";
import { backupPlanEngineLabels } from "./backupPlanTarget";
import type { DatabaseConnectionRef } from "./DatabaseFolderDialog";

export type DatabaseConnectionTab = DatabaseConnectionRef & { name: string };
const engineLabels = { ...backupPlanEngineLabels, snowflake: "Snowflake" };
const tabId = (id: string) => `database-connection-tab-${id}`;
export const databasePanelId = (id: string) => `database-connection-panel-${id}`;

export function DatabaseConnectionTabs({ tabs, activeId, onOpen, onClose }: {
  tabs: DatabaseConnectionTab[]; activeId: string; onOpen: (item: DatabaseConnectionRef) => void;
  onClose: (item: DatabaseConnectionRef) => void;
}) {
  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.key === "Delete") {
      event.preventDefault();
      onClose(tabs[index]);
      return;
    }
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length :
      event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length :
      event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    document.getElementById(tabId(tabs[next].id))?.focus();
  }

  return <div className="database-connection-tabs" role="tablist" aria-label="데이터베이스 연결 탭">
    {tabs.map((item, index) => {
      const active = item.id === activeId;
      const label = `${engineLabels[item.engine]} ${item.name}`;
      return <div role="presentation" className="database-connection-tab" data-active={active} key={item.id}>
        <button type="button" role="tab" id={tabId(item.id)} aria-label={label} aria-selected={active}
          aria-controls={databasePanelId(item.id)} tabIndex={active || (!activeId && index === 0) ? 0 : -1}
          onKeyDown={event => moveFocus(event, index)} onClick={() => onOpen(item)}>
          <strong>{item.name}</strong><small>{engineLabels[item.engine]}</small>
        </button>
        <button type="button" className="icon-button" tabIndex={active ? 0 : -1} aria-label={`${label} 연결 탭 닫기`} onClick={() => onClose(item)}>
          <X size={13} aria-hidden />
        </button>
      </div>;
    })}
  </div>;
}

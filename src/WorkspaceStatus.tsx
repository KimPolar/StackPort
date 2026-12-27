import { Activity, Database, Monitor, Route, TerminalSquare } from "lucide-react";
import { databaseEngineLabels } from "./databaseCatalog";
import type { DatabaseConnectionTab } from "./DatabaseConnectionTabs";

export type QueryActivity = "running" | "cancelling" | null;
export type MonitoredTab = DatabaseConnectionTab & { activity: QueryActivity };

function queryStatus(tabs: MonitoredTab[]) {
  const active = tabs.filter(tab => tab.activity);
  if (!active.length) return "";
  if (active.length > 1) return `쿼리 처리 중인 연결 ${active.length}개`;
  const { engine, activity } = active[0];
  return `${databaseEngineLabels[engine]} 쿼리 ${activity === "cancelling" ? "취소" : "실행"} 중`;
}

export function WorkspaceStatus({ hidden, desktop, storage, dataPath, version, terminalTabs, rdpWindows, tunnels, tabs, postgresConnected, backup,
  openTerminal, openRdp, openTunnels, openPostgres, openOperations }: {
  hidden: boolean; desktop: boolean; storage: string; dataPath?: string; version?: string;
  terminalTabs: number; rdpWindows: number; tunnels: number;
  tabs: MonitoredTab[]; postgresConnected: boolean; backup: string; openOperations: () => void;
  openTerminal: () => void; openRdp: () => void; openTunnels: () => void; openPostgres: () => void;
}) {
  const tasks = [queryStatus(tabs), backup].filter(Boolean);

  return <footer className="statusbar" id="workspace-status" hidden={hidden} aria-label="작업 공간 상태">
    <span className="workspace-storage" title={dataPath ?? storage}>{storage}</span>
    {desktop && <div className="workspace-status-items" role="group" aria-label="세션과 실행 상태">
      <button type="button" aria-haspopup="dialog" onClick={openOperations}>
        <Activity size={14} aria-hidden />작업 현황
      </button>
      <button type="button" aria-label={`터미널 탭 ${terminalTabs}개`} onClick={openTerminal}>
        <TerminalSquare size={13} aria-hidden /><span>터미널</span><strong>{terminalTabs}</strong>
      </button>
      <button type="button" aria-label={`RDP 창 ${rdpWindows}개`} onClick={openRdp}>
        <Monitor size={13} aria-hidden /><span>RDP</span><strong>{rdpWindows}</strong>
      </button>
      <button type="button" aria-label={`활성 SSH 터널 ${tunnels}개`} onClick={openTunnels}>
        <Route size={13} aria-hidden /><span>SSH 터널</span><strong>{tunnels}</strong>
      </button>
      {postgresConnected && <button type="button" className="workspace-connected" onClick={openPostgres}>
        <Database size={13} aria-hidden /><span>PostgreSQL 연결됨</span>
      </button>}
      <span className="workspace-activity" role="status">
        {tasks.join(" · ")}
      </span>
    </div>}
    {version && <span className="version" aria-label="StackPort 버전">v{version}</span>}
  </footer>;
}

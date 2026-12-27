import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowDownUp, CalendarClock, ChevronRight, Database, FolderOpen, Monitor, RefreshCw, Route, TerminalSquare } from "lucide-react";
import { databaseEngineLabels } from "./databaseCatalog";
import { Dialog } from "./Dialog";
import type { SessionRow } from "./sessionNavigation";
import type { TunnelActivity } from "./sshTunnel";
import { clearRecentTransfers, subscribeTransfers, transferSnapshot, type TransferActivity } from "./transferActivity";
import type { MonitoredTab } from "./WorkspaceStatus";
import "./operationsOverview.css";

type Tool = "terminal" | "files" | "rdp" | "tunnels";
type Props = {
  nested: boolean; terminalTabs: number; terminalLive: number; files: SessionRow[]; rdpWindows: number;
  tunnels: TunnelActivity; sessions: SessionRow[]; tabs: MonitoredTab[]; projectName?: string;
  onTool: (tool: Tool) => void; onSession: (session: SessionRow) => void;
  onDatabase: (tab: MonitoredTab) => void; onBackupHistory: () => void; onClose: () => void;
};
const connections = { connecting: "연결 중", connected: "연결됨", error: "연결 오류" };
const transferLabels: Record<TransferActivity["phase"], string> = {
  running: "전송 중", verifying: "검증 중", cancelling: "취소 중", saved: "완료", skipped: "건너뜀",
  cancelled: "취소됨", failed: "실패", unconfirmed: "결과 미확인", resume_ready: "이어받기 가능",
};
const backupLabels = {
  running: "실행 중", succeeded: "완료", failed: "실패", interrupted: "중단됨",
  cancelled: "취소됨", timed_out: "시간 초과", skipped: "건너뜀",
};
type BackupActivity = {
  total: number; enabled: number; paused: number; running: number; next_at: string | null;
  recent: { engine: string; status: keyof typeof backupLabels; started_at: string; finished_at: string | null }[];
};

const clock = new Intl.DateTimeFormat("ko-KR", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });
const date = new Intl.DateTimeFormat("ko-KR", { month: "short", day: "numeric", hourCycle: "h23", hour: "2-digit", minute: "2-digit" });
function size(bytes: string) {
  const n = Number(bytes);
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
  const i = n ? Math.min(units.length - 1, Math.floor(Math.log2(n) / 10)) : 0;
  return (n / 1024 ** i).toLocaleString("ko-KR", { maximumFractionDigits: 1 }) + " " + units[i];
}

function Transfers() {
  const rows = useSyncExternalStore(subscribeTransfers, transferSnapshot);
  const running = rows.filter(item => item.endedAt === undefined).length;
  return <section className="operations-section" aria-label="파일 전송">
    <header><ArrowDownUp size={16} aria-hidden /><h3>파일 전송</h3><span>진행 {running} · 최근 종료 {rows.length - running}</span>
      {rows.length > running && <button type="button" className="operations-link" title="종료된 전송만 이 목록에서 지우기" onClick={clearRecentTransfers}>종료 항목 지우기</button>}
    </header>
    {rows.length === 0 && <p>표시할 전송 내역이 없습니다.</p>}
    {rows.map(row => <div className="operations-row operations-transfer" key={row.id} data-active={row.endedAt === undefined}>
      <strong>{row.protocol} {row.action}</strong>
      <span title={row.bytes + " B"}>{size(row.bytes)}{row.total && !row.endedAt && " / " + size(row.total)}</span>
      <time>{clock.format(row.endedAt ?? row.startedAt)}</time>
      <b data-state={row.phase}>{transferLabels[row.phase]}</b>
    </div>)}
  </section>;
}

function Backups({ onHistory }: { onHistory?: () => void }) {
  const [last, setLast] = useState<{ data: BackupActivity; at: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const refresh = useRef<() => void>(null);
  useEffect(() => {
    let disposed = false;
    let timer: number | undefined;
    let pending = false;
    async function poll() {
      if (pending || disposed) return;
      pending = true;
      window.clearTimeout(timer);
      setLoading(true);
      try {
        const data = await invoke<BackupActivity>("backup_activity");
        if (!disposed) {
          setLast({ data, at: Date.now() });
          setFailed(false);
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        pending = false;
        if (!disposed) {
          setLoading(false);
          timer = window.setTimeout(poll, 3000);
        }
      }
    }
    refresh.current = poll;
    void poll();
    return () => { disposed = true; refresh.current = null; window.clearTimeout(timer); };
  }, []);
  const data = last?.data;
  return <section className="operations-section" aria-label="예약 백업">
    <header><CalendarClock size={16} aria-hidden /><h3>예약 백업</h3><span>모든 프로젝트</span>
      {onHistory && <button type="button" className="operations-link" onClick={onHistory}>백업 실행 기록<ChevronRight size={13} aria-hidden /></button>}
      <button type="button" className="icon-button" aria-label="백업 현황 새로고침" title="백업 현황 새로고침"
        disabled={loading} onClick={() => refresh.current?.()}><RefreshCw size={14} aria-hidden /></button>
    </header>
    {failed && <p role="alert">백업 현황을 불러오지 못했습니다.{last && " 마지막 조회 " + clock.format(last.at)}</p>}
    {!failed && !data && <p>백업 현황 조회 중…</p>}
    {data && <>
      {!data.total && !data.recent.length ? <p>등록된 백업 일정이 없습니다.</p> :
        <div className="operations-plans">
          <strong>실행 중 {data.running}</strong><span>예약 {data.enabled}</span><span>비활성 {data.paused}</span>
          <span>{data.next_at ? "다음 실행 " + date.format(new Date(data.next_at)) : "다음 실행 없음"}</span>
        </div>}
      {data.recent.map((run, i) => <div key={i} className="operations-row operations-run">
        <strong>{run.engine}</strong>
        <time dateTime={run.started_at} title={new Date(run.started_at).toLocaleString("ko-KR") +
          (run.finished_at ? " ~ " + new Date(run.finished_at).toLocaleString("ko-KR") : "")}>
          {date.format(new Date(run.started_at))} 시작</time>
        <b data-state={run.status}>{backupLabels[run.status]}</b>
      </div>)}
    </>}
  </section>;
}

export function OperationsOverview({ nested, terminalTabs, terminalLive, files, rdpWindows, tunnels, sessions, tabs,
  projectName, onTool, onSession, onDatabase, onBackupHistory, onClose }: Props) {
  const currentSessions = sessions.filter(row => row.kind !== "resume");
  const shortcuts = [
    { tool: "terminal", Icon: TerminalSquare, title: "터미널", count: terminalLive, detail: `전체 탭 ${terminalTabs}` },
    { tool: "files", Icon: FolderOpen, title: "파일 연결", count: files.length, detail: `SFTP ${files.filter(row => row.kind === "sftp").length} · FTP(S) ${files.filter(row => row.kind === "ftp").length}` },
    { tool: "rdp", Icon: Monitor, title: "RDP", count: rdpWindows, detail: "원격 데스크톱 창" },
    { tool: "tunnels", Icon: Route, title: "SSH 터널", count: tunnels.stale ? "—" : tunnels.running,
      detail: tunnels.stale ? "조회 실패" : tunnels.connecting || tunnels.stopping
        ? [tunnels.connecting && "연결 중", tunnels.stopping > 0 && `중단 중 ${tunnels.stopping}`].filter(Boolean).join(" · ")
        : `클라이언트 ${tunnels.clients}` },
  ] as const;
  const activity = tabs.filter(tab => tab.activity).length;
  const connected = tabs.filter(tab => tab.engine !== "sqlite" && tab.status === "connected").length;
  return <Dialog title="작업 현황" className="operations-dialog" busy={false} onClose={onClose}
    headingActions={<span className="operations-project">{projectName}</span>}>
    <div className="operations-body">
      <div className="operations-shortcuts">
        {shortcuts.map(({ tool, Icon, title, count, detail }) => {
          const content = <><span><Icon size={15} aria-hidden />{title}</span><strong>{count}</strong><small>{detail}</small>
            {!nested && <ChevronRight className="operations-go" size={13} aria-hidden />}</>;
          return nested ? <div key={tool}>{content}</div>
            : <button type="button" key={tool} title={title + " 열기"} onClick={() => { onClose(); onTool(tool); }}>{content}</button>;
        })}
      </div>
      {!nested && currentSessions.length > 0 && <details className="operations-sessions">
        <summary>터미널·파일 세션 {currentSessions.length}개</summary>
        {currentSessions.map(row => <button key={row.kind + row.id} type="button" className="operations-row"
          onClick={() => { onClose(); onSession(row); }}><strong>{row.title}</strong><span>{row.detail}</span><ChevronRight size={14} aria-hidden /></button>)}
      </details>}
      {nested && <Transfers />}
      <section className="operations-section" aria-label="데이터베이스">
        <header><Database size={16} aria-hidden /><h3>데이터베이스</h3>
          <span>탭 {tabs.length} · 서버 연결 {connected} · 쿼리 처리 중 {activity}</span>
        </header>
        {tabs.length === 0 && <p>현재 프로젝트에 열린 데이터베이스 탭이 없습니다.</p>}
        {tabs.map(tab => <div className="operations-row operations-db-row" key={tab.id}>
          {nested || (tab.engine !== "sqlite" && tab.status !== "connected") ? <strong>{tab.name}</strong> :
            <button className="operations-link" type="button" onClick={() => { onClose(); onDatabase(tab); }}>{tab.name}<ChevronRight size={13} aria-hidden /></button>}
          <span>{databaseEngineLabels[tab.engine]}</span>
          <b data-state={tab.activity ?? tab.status}>
            {tab.activity ? tab.activity === "cancelling" ? "쿼리 취소 중" : "쿼리 실행 중"
              : tab.engine === "sqlite" ? "로컬 파일" : tab.status ? connections[tab.status] : "연결 안 됨"}
          </b>
        </div>)}
      </section>
      {!nested && <Transfers />}
      <Backups onHistory={nested ? undefined : () => { onClose(); onBackupHistory(); }} />
    </div>
  </Dialog>;
}

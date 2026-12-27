import type { ResumeSftpSelection } from "./WorkspaceResume";
import type { SshProfile } from "./ssh-profile-types";
import type { RefObject } from "react";

export type SessionRow = {
  kind: "terminal" | "sftp" | "ftp" | "resume";
  id: string;
  projectId?: string;
  terminalId?: string;
  title: string;
  detail: string;
  environment?: SshProfile["environment"];
  active: boolean;
  unread?: boolean;
};

export type SelectSession = RefObject<((session: SessionRow) => boolean) | null>;

// Use the original tab owner even if the saved connection has since changed.
// A temporary SSH target or a local shell belongs to the window.
type TerminalSummary = {
  id: string; number: number; pinned: boolean; restored?: boolean; detached?: boolean; unreadOutput?: boolean;
  environment?: SshProfile["environment"] | null;
  launch: { kind: "ssh"; project_id: string; name: string }
    | { kind: "saved_ssh" | "routed_ssh"; projectId: string; name: string }
    | { kind: "direct_ssh" | "local" | "configured" };
  recovery?: { opened?: { id: string }; stopped?: string };
  exit?: { transport_lost?: boolean } | null;
};

export function terminalRow(tab: TerminalSummary, shell: string, activeId: string): SessionRow {
  const { launch } = tab;
  const owner = launch.kind === "ssh" ? launch.project_id : "projectId" in launch ? launch.projectId : undefined;
  const name = "name" in launch ? launch.name : launch.kind === "direct_ssh" ? "임시 연결" : "";
  let status = "열림";
  if (tab.restored) status = launch.kind === "ssh" ? "연결 전" : "시작 전";
  else if (tab.exit) status = !tab.exit.transport_lost ? "종료" : tab.recovery?.opened ? "이전 세션"
    : tab.recovery && !tab.recovery.stopped ? "재연결 중" : "끊김";
  else if (tab.detached) status = "별도 창";
  else if (launch.kind === "local" || launch.kind === "configured") status = "실행 중";
  return {
    kind: "terminal", id: tab.id, projectId: owner, active: tab.id === activeId, unread: !!tab.unreadOutput,
    environment: !tab.restored && owner ? tab.environment ?? undefined : undefined,
    title: shell + " " + tab.number + (name ? " · " + name : ""),
    detail: [status, tab.pinned && "고정됨", tab.unreadOutput && "새 출력"].filter(Boolean).join(" · "),
  };
}

type FileSummary = {
  id: string; profile?: Pick<SshProfile, "project_id" | "name" | "environment">; terminalId?: string; tabNumber?: number; separate?: boolean;
};

export function sftpRow(connection: FileSummary, active: boolean): SessionRow {
  const { id, profile, terminalId, tabNumber, separate } = connection;
  const label = terminalId && tabNumber ? "SFTP " + tabNumber : "SFTP";
  return {
    kind: "sftp", id, terminalId, projectId: profile?.project_id, environment: profile?.environment, active,
    title: label + " · " + (profile?.name ?? "임시 연결"),
    detail: !terminalId ? "파일 전용" : separate ? "터미널과 별도 연결" : "SSH 터미널과 공유",
  };
}

export function sessionRows(projectId: string, terminals: SessionRow[], files: SessionRow[], resume: ResumeSftpSelection | null) {
  const visible = (row: SessionRow) => row.projectId === undefined || row.projectId === projectId;
  const result: SessionRow[] = [];
  const linked = new Map(files.filter(visible).map(row => [row.terminalId, row]));
  for (const tab of terminals) {
    if (!visible(tab)) continue;
    result.push(tab);
    const file = linked.get(tab.id);
    if (file && file.projectId === tab.projectId) result.push(file);
  }
  for (const file of files) if (!file.terminalId && visible(file)) result.push(file);
  // A saved standalone selection is also present while the file session is live.
  if (resume && resume.project_id === projectId && !files.some(file => file.kind === "sftp" && !file.terminalId)) {
    result.push({ kind: "resume", id: resume.profile_id, projectId, active: false,
      title: "SFTP · " + resume.name, detail: "파일 전용 · 연결 전" });
  }
  return result;
}

export const sessionKey = (row: SessionRow) => "session:" + row.kind + ":" + row.id;
export const sessionKeywords = (row: SessionRow) => row.kind === "terminal"
  ? "터미널 탭 terminal shell" : "원격 파일 탐색 files";

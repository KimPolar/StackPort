import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Database, FolderOpen, Monitor, TerminalSquare } from "lucide-react";
import { Dialog } from "./Dialog";
import { parseQuickTarget, quickTargetAddress, type QuickTarget } from "./quickConnect";
import type { WorkspaceLink } from "./workspaceLink";

type SavedTarget = { id: string; name: string; environment: string; open: () => void };
const tools = {
  ssh: { label: "SSH", Icon: TerminalSquare, action: "SSH 연결 준비" },
  sftp: { label: "SFTP", Icon: FolderOpen, action: "SFTP 연결 준비" },
  ftp: { label: "FTP / FTPS", Icon: FolderOpen, action: "FTP / FTPS 연결 준비" },
  rdp: { label: "원격 데스크톱", Icon: Monitor, action: "원격 화면에서 열기" },
  postgres: { label: "PostgreSQL", Icon: Database, action: "PostgreSQL 연결 등록" },
  sqlite: { label: "SQLite", Icon: Database, action: "SQLite 연결 등록" },
  mysql: { label: "MySQL · MariaDB", Icon: Database, action: "MySQL 계열 연결 등록" },
  redis: { label: "Redis", Icon: Database, action: "Redis 연결 등록" },
  mongo: { label: "MongoDB", Icon: Database, action: "MongoDB 연결 등록" },
  sqlServer: { label: "SQL Server", Icon: Database, action: "SQL Server 연결 등록" },
  oracle: { label: "Oracle Database", Icon: Database, action: "Oracle Database 연결 등록" },
  snowflake: { label: "Snowflake", Icon: Database, action: "Snowflake 연결 등록" },
};

export function QuickConnectDialog({ project, findSaved, onProceed, onWorkspaceLink, onCreateProject, onClose }: {
  project: string | undefined;
  findSaved: (target: QuickTarget) => SavedTarget[];
  onProceed: (target: QuickTarget, saveSsh: boolean) => void;
  onWorkspaceLink: (link: WorkspaceLink) => void;
  onCreateProject: () => void;
  onClose: () => void;
}) {
  const [address, setAddress] = useState("");
  const [submitted, setSubmitted] = useState(false);
  const [checkingLink, setCheckingLink] = useState(false);
  const [linkError, setLinkError] = useState("");
  const isLink = /^stackport:/i.test(address.trimStart());
  const hint = useId();
  const issue = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  let target: QuickTarget | undefined;
  let validation = "";
  try {
    if (!isLink) target = parseQuickTarget(address);
  } catch (error) {
    validation = error instanceof Error ? error.message : "연결 주소를 확인하세요.";
  }
  const saved = target ? findSaved(target) : [];
  const tool = target && tools[target.kind];
  const needsProject = target && target.kind !== "ssh" && target.kind !== "sftp" && target.kind !== "ftp" && target.kind !== "rdp" && !project;
  const error = submitted && (linkError || validation);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (checkingLink) return;
    setSubmitted(true);
    if (isLink) {
      setCheckingLink(true);
      setLinkError("");
      try {
        const link = await invoke<WorkspaceLink>("parse_workspace_link", { input: address.trim() });
        onWorkspaceLink(link);
      } catch {
        setLinkError("작업 공간 링크 형식을 확인하세요. 복사한 링크 전체를 붙여 넣어 주세요.");
      } finally { setCheckingLink(false); }
      return;
    }
    if (!target || needsProject || saved.length > 1) return;
    if (saved.length === 1) saved[0].open();
    else onProceed(target, false);
  }

  return <Dialog title="빠른 연결" className="quick-connect-dialog" busy={checkingLink} onClose={onClose}>
    <form onSubmit={submit}>
      <label className="field">연결 주소<input ref={input} autoComplete="off" spellCheck={false} maxLength={4096}
        aria-invalid={error ? true : undefined} aria-describedby={error ? `${hint} ${issue}` : hint}
        value={address} readOnly={checkingLink} onChange={event => { setAddress(event.target.value); setSubmitted(false); setLinkError(""); }}
        placeholder="예: ssh://user@server.example.com" /></label>
      <p className="form-note" id={hint}>{isLink
        ? "작업 공간 링크입니다. 프로젝트와 대상을 확인한 뒤 열 수 있습니다."
        : "연결 주소, SQLite 절대 경로 또는 작업 공간 링크를 입력하세요. 암호와 토큰은 연결 창에서 입력하세요."}</p>
      <details className="quick-connect-formats form-note">
        <summary>지원 주소 형식</summary>
        <ul>
          <li>작업 공간 <code>stackport://open/…</code></li>
          <li>원격 접속 <code>ssh://</code> <code>rdp://</code></li>
          <li>원격 파일 <code>sftp://</code> <code>ftp://</code> <code>ftpes://</code> <code>ftps://</code></li>
          <li>관계형 DB <code>postgresql://</code> <code>mysql://</code> <code>mariadb://</code> <code>sqlserver://</code>{" "}
            <code>oracle://</code> <code>snowflake://</code> <code>sqlite:///</code></li>
          <li>NoSQL <code>redis://</code> <code>rediss://</code> <code>mongodb://</code> <code>mongodb+srv://</code></li>
        </ul>
      </details>
      {error && <p className="form-error" role="alert" id={issue}>{error}</p>}
      {target && tool && <div className="quick-connect-target">
        <span className="quick-connect-icon"><tool.Icon size={18} aria-hidden /></span>
        <div><strong>{tool.label}</strong><p>{quickTargetAddress(target)}</p></div>
      </div>}
      {saved.length > 0 && <div className="quick-connect-saved">
        <p className="form-note">현재 프로젝트의 저장된 연결</p>
        <ul>{saved.map(item => <li key={item.id}><button type={saved.length === 1 ? "submit" : "button"} className="quick-connect-match"
          onClick={saved.length === 1 ? undefined : item.open}>
          <span>{item.name}</span><span className={`environment ${item.environment.toLowerCase()}`}>{item.environment}</span>
          <ArrowRight size={14} aria-hidden /></button></li>)}</ul>
      </div>}
      {needsProject && <p className="form-note">연결을 등록하려면 프로젝트가 필요합니다.</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={checkingLink} onClick={onClose}>취소</button>
        {target?.kind === "ssh" && project && !saved.length && <button type="button" className="secondary" onClick={() => onProceed(target, true)}>SSH 연결 등록</button>}
        {needsProject ? <button type="button" className="primary" onClick={onCreateProject}>새 프로젝트</button> :
          saved.length === 0 && <button type="submit" className="primary" disabled={checkingLink}>{isLink ? "대상 확인" : tool?.action ?? "주소 확인"}<ArrowRight size={14} aria-hidden /></button>}
      </div>
    </form>
  </Dialog>;
}

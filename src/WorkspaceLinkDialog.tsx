import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRight, Check, Copy, FileSymlink, Link2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { displayFilePath } from "./fileBrowse";
import { databaseEngineLabels } from "./databaseCatalog";
import { approveLinkTarget, linkTabIndex, linkUri, listLinkTargets, resolveLink, sameLinkTarget,
  type ApprovedLink, type LinkKind, type LinkTab, type LinkTarget, type WorkspaceLink } from "./workspaceLink";
import "./workspaceLink.css";

const labels: Record<LinkKind, string> = {
  project: "프로젝트", ssh: "SSH 연결", database: "데이터베이스 연결",
  query: "SQL 템플릿", model: "데이터 모델", dashboard: "대시보드", backup: "백업 계획",
};
const actions: Record<LinkKind, string> = {
  project: "작업 공간 탐색기에서 프로젝트를 선택합니다.",
  ssh: "SSH 연결 창에서 인증 정보와 연결 옵션을 확인합니다.",
  database: "연결 탭을 엽니다. 서버에 새로 접속하려면 탭에서 연결을 선택하세요.",
  query: "템플릿을 미리 봅니다. SQL은 실행되지 않습니다.",
  model: "모델 편집기를 엽니다. 보관된 초안이 있으면 이어서 편집할 수 있습니다.",
  dashboard: "저장한 차트 구성을 엽니다. 원본 조회는 별도로 확인합니다.",
  backup: "백업 계획을 검토합니다. 백업은 실행되지 않습니다.",
};
type Props = {
  projectId: string;
  mode?: "standard" | "portable" | "custom";
  startup?: WorkspaceLink;
  fromTab?: LinkTab;
  invalid?: boolean;
  open: (item: ApprovedLink) => void;
  close: () => void;
};

function Target({ item }: { item: LinkTarget }) {
  const kind = item.link.kind;
  return <div className="workspace-link-target">
    <div><Link2 size={16} aria-hidden /><span>{item.engine
      ? databaseEngineLabels[item.engine] + (kind === "backup" ? " 백업 계획" : " 연결")
      : labels[kind]}</span>
      {item.environment && <strong data-env={item.environment}>{item.environment}</strong>}
      {item.revision !== undefined && <span>v{item.revision}</span>}
      {kind === "backup" && item.connectionRevision !== undefined && <span>· 연결 v{item.connectionRevision}</span>}
    </div>
    <h3>{item.name}</h3>
    {kind !== "project" && <p>{item.profile ? displayFilePath(item.detail) : item.detail}</p>}
    {item.requiresReview && <p>실행 전에 백업 계획을 다시 확인해야 합니다.</p>}
    {item.requiresDesktopTunnel && <p>백업 실행에 데스크톱 SSH 터널이 필요합니다.</p>}
  </div>;
}

type ProtocolStatus = "enabled" | "available" | "conflict" | "unsupported";

export default function WorkspaceLinkDialog({ projectId, mode, startup, fromTab, invalid, open, close }: Props) {
  const allowShortcut = mode === "standard" || mode === "portable";
  const [opening, setOpening] = useState(!!startup || !!invalid || !projectId);
  const [kind, setKind] = useState<LinkKind>(fromTab?.kind ?? "project");
  const [items, setItems] = useState<LinkTarget[]>([]);
  const [index, setIndex] = useState(0);
  const [url, setUrl] = useState(startup ? linkUri(startup) : "");
  const [review, setReview] = useState<LinkTarget>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(invalid ? "시작 링크를 읽을 수 없습니다. 링크 하나만 지정하고 형식을 확인하세요." : "");
  const [copied, setCopied] = useState(false);
  const [saved, setSaved] = useState(false);
  const [protocol, setProtocol] = useState<ProtocolStatus>();
  const [protocolError, setProtocolError] = useState(false);
  const [loading, setLoading] = useState(false);
  const initial = useRef(startup);
  const item = items[index];
  const selected = item ? linkUri(item.link) : "";

  useEffect(() => {
    const request = initial.current;
    if (opening && !request) return;
    let live = true;
    setLoading(true);
    setError("");
    const load = request ? resolveLink(request, invoke).then(value => { if (live) setReview(value); })
      : listLinkTargets(projectId, kind, invoke).then(list => {
        if (!live) return;
        setIndex(fromTab?.kind === kind ? linkTabIndex(list, fromTab) : 0);
        setItems(list);
      });
    void load.catch(reason => { if (live) setError(message(reason)); })
      .finally(() => { if (live) { initial.current = undefined; setLoading(false); } });
    return () => { live = false; };
  }, [opening, kind, projectId, fromTab]);

  function message(reason: unknown) {
    return reason instanceof Error ? reason.message : "올바른 StackPort 작업 공간 링크를 입력하세요.";
  }
  function switchMode(read: boolean) {
    if (opening === read) return;
    setOpening(read);
    setReview(undefined);
    setError("");
    resetList();
  }
  function resetList() {
    setCopied(false);
    setSaved(false);
    setItems([]);
    setIndex(0);
  }
  async function share(action: "copy" | "shortcut") {
    if (!item || busy || (action === "shortcut" && !allowShortcut)) return;
    setCopied(false);
    setSaved(false);
    setBusy(true);
    setError("");
    try {
      try {
        const current = await resolveLink(item.link, invoke);
        if (!sameLinkTarget(item, current)) throw new Error("대상이 바뀌었습니다. 종류와 대상을 다시 선택하세요.");
      } catch (reason) {
        resetList();
        setError(message(reason));
        return;
      }
      if (action === "copy") {
        await navigator.clipboard.writeText(selected);
        setCopied(true);
      } else {
        setSaved(await invoke<boolean>("save_workspace_shortcut", { input: selected }));
      }
    } catch (reason) {
      setError(action === "copy" ? "복사하지 못했습니다. 링크를 선택하고 Ctrl+C로 복사하세요."
        : typeof reason === "string" ? reason : "바로가기를 저장할 수 없습니다.");
    } finally { setBusy(false); }
  }
  async function inspectProtocol(change = false) {
    if (busy || mode !== "standard") return;
    setBusy(true);
    setProtocolError(false);
    try {
      if (change && (protocol === "enabled" || protocol === "available")) {
        setProtocol(await invoke<ProtocolStatus>("set_workspace_protocol", { enabled: protocol === "available" }));
      } else {
        setProtocol(await invoke<ProtocolStatus>("workspace_protocol_status"));
      }
    } catch {
      setProtocol(undefined);
      setProtocolError(true);
    } finally { setBusy(false); }
  }
  async function check() {
    if (busy || loading || !url.trim()) return;
    setBusy(true);
    setError("");
    try {
      if (review) open(await approveLinkTarget(review, invoke));
      else {
        const link = await invoke<WorkspaceLink>("parse_workspace_link", { input: url.trim() });
        setReview(await resolveLink(link, invoke));
      }
    } catch (reason) {
      setReview(undefined);
      setError(message(reason));
    } finally { setBusy(false); }
  }

  return <Dialog title="작업 공간 링크" className="workspace-link" busy={busy} onClose={close}>
    <div className="workspace-link-body">
      <div className="workspace-link-mode" role="group" aria-label="링크 작업">
        <button type="button" disabled={busy || loading || !projectId} aria-pressed={!opening}
          onClick={() => switchMode(false)}>링크 만들기</button>
        <button type="button" disabled={busy || loading} aria-pressed={opening}
          onClick={() => switchMode(true)}>링크 열기</button>
      </div>
      {opening ? review ? <section aria-label="열기 전 확인">
        <p className="workspace-link-project">프로젝트 <strong>{review.projectName}</strong></p>
        <Target item={review} />
        <p>{review.link.kind === "database" && review.engine === "sqlite"
          ? "읽기 전용으로 파일을 열고 테이블과 뷰 목록을 불러옵니다." : actions[review.link.kind]}</p>
      </section> : !loading && <>
        <label className="field">StackPort 링크
          <input type="text" value={url} placeholder="stackport://open/…" autoComplete="off" spellCheck={false}
            disabled={busy} onChange={event => { setUrl(event.target.value); setError(""); }}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void check(); }
            }} />
        </label>
        <p className="form-note">현재 작업 공간에 저장된 항목만 열 수 있습니다. 프로젝트와 대상을 확인한 뒤 열어 주세요.</p>
      </> : <>
        <div className="workspace-link-fields">
          <label className="field">종류
            <select value={kind} disabled={busy} onChange={event => {
              if (kind === event.target.value) return;
              resetList(); setKind(event.target.value as LinkKind); setError("");
            }}>
              {(Object.keys(labels) as LinkKind[]).map(key => <option key={key} value={key}>{labels[key]}</option>)}
            </select>
          </label>
          <label className="field">대상
            <select value={index} disabled={busy || !items.length} onChange={event => {
              setIndex(Number(event.target.value)); setCopied(false); setSaved(false); setError("");
            }}>
              {!items.length && <option value={0}>{loading ? "불러오는 중…" : "저장된 항목 없음"}</option>}
              {items.map((entry, i) => <option value={i} key={entry.link.targetId ?? entry.link.projectId}>
                {[entry.name, entry.engine && databaseEngineLabels[entry.engine], entry.environment].filter(Boolean).join(" · ")}</option>)}
            </select>
          </label>
        </div>
        {item && <>
          {fromTab && <p className="workspace-link-project">프로젝트 <strong>{item.projectName}</strong></p>}
          <Target item={item} />
          <label className="field">StackPort 링크
            <input readOnly value={selected} onFocus={event => event.target.select()} />
          </label>
          <p className="form-note">{kind === "ssh"
            ? "저장한 SSH 연결만 가리킵니다. 인증 정보, 경유 서버와 실행 중인 세션은 공유되지 않습니다."
            : "링크에는 프로젝트와 대상의 ID만 들어갑니다. 같은 작업 공간에서 사용할 수 있으며 접근 권한을 부여하지 않습니다."}</p>
        </>}
        {!loading && !error && !item && <p>이 프로젝트에 저장된 {labels[kind]} 항목이 없습니다.</p>}
      </>}
      {mode === "standard" && (!opening || !projectId) && <details className="workspace-link-protocol"
        onToggle={event => { if (event.currentTarget.open) void inspectProtocol(); }}>
        <summary>Windows에서 링크 열기</summary>
        <p className="form-note">현재 사용자에게만 적용됩니다. 외부에서 stackport:// 링크를 클릭하면 이 앱에서 대상을 먼저 확인합니다.</p>
        <div>
          <span role="status">{protocol === "enabled" ? "이 앱에 연결됨"
            : protocol === "available" ? "연결 안 됨"
            : protocol === "conflict" ? "기존 연결이 있어 변경할 수 없습니다."
            : protocol === "unsupported" ? "이 환경에서는 지원하지 않습니다."
            : busy ? "확인 중…" : "상태 확인 필요"}</span>
          {protocol !== "unsupported" && <button type="button" className="secondary small" disabled={busy}
            onClick={() => void inspectProtocol(true)}>
            {protocol === "enabled" ? "연결 해제" : protocol === "available" ? "이 앱에 연결" : "다시 확인"}
          </button>}
        </div>
        {protocolError && <p role="alert" className="form-error">Windows 링크 설정을 확인할 수 없습니다. 권한을 확인한 뒤 다시 시도하세요.</p>}
        {protocol === "enabled" && <p className="form-note">앱을 옮기거나 삭제하기 전에 연결을 해제하세요.</p>}
      </details>}
      {loading && <p role="status">대상을 확인하고 있습니다…</p>}
      {saved && <p role="status">Windows 바로가기를 저장했습니다. 앱을 옮기면 바로가기를 다시 만드세요.</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
    </div>
    <div className="dialog-actions">
      {!opening && allowShortcut && <button type="button" className="secondary small" disabled={busy || !item}
        onClick={() => void share("shortcut")}><FileSymlink size={14} aria-hidden /> 바로가기 저장</button>}
      {opening && review && <button type="button" disabled={busy} className="secondary small"
        onClick={() => setReview(undefined)}>다른 링크</button>}
      <button className="secondary small" type="button" disabled={busy} onClick={close}>취소</button>
      {opening ? <button type="button" className="primary small" disabled={loading || busy || !url.trim()}
        onClick={() => void check()}>{review ? "열기" : "대상 확인"} <ArrowRight size={15} aria-hidden /></button>
        : <button type="button" className="primary small" disabled={!item || busy} onClick={() => void share("copy")}>
          {copied ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
          <span aria-live="polite">{copied ? "복사 완료" : "링크 복사"}</span>
        </button>}
    </div>
  </Dialog>;
}

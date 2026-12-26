import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowRightToLine, Braces, Copy, FileInput, Pencil, Plus, RefreshCw, Search, SquareCode, TerminalSquare, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { TerminalSnippetEditor, TerminalSnippetPreview } from "./TerminalSnippetFields";
import { reviewTerminalPaste } from "./terminalPaste";
import {
  exportSnippet, importSnippet, renderSnippet, snippetParameters, validateSnippet,
  type SnippetInput, type SnippetParameter, type SnippetShell, type TerminalSnippet,
} from "./terminalSnippets";
import "./terminalSnippetLibrary.css";

type Target = { id: string; label: string; shell: Exclude<SnippetShell, "any">; environment: string | null };
type Scope = "personal" | "project";
export type SnippetSource = { projectId: string | null; id: string; revision: number };
export async function isCurrentSnippet({ projectId, id, revision }: SnippetSource) {
  const current = await invoke<TerminalSnippet[]>("list_terminal_snippets", { projectId });
  return current.some(item => item.id === id && item.revision === revision);
}
type Mode = { kind: "browse" } | { kind: "delete"; original: TerminalSnippet }
  | { kind: "edit"; draft: SnippetInput; original?: TerminalSnippet; scope: Scope }
  | { kind: "import" | "export"; json: string };
const shellNames: Record<SnippetShell, string> = { any: "공통", powershell: "PowerShell", cmd: "CMD", posix: "POSIX 셸" };
const browse = { kind: "browse" } as const;
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);

function prepare(snippet: TerminalSnippet | undefined, target: Target | null, values: Record<string, string>) {
  let parameters: SnippetParameter[] = [];
  if (!snippet) return { parameters, warning: "" };
  let args = values;
  try {
    parameters = snippetParameters(snippet.body);
    args = Object.fromEntries(parameters.map(p => [p.name, Object.hasOwn(values, p.name) ? values[p.name] : p.defaultValue ?? ""]));
    if (!target) return { parameters, args, warning: "" };
    const text = renderSnippet(snippet, args, target.shell);
    const sensitive = parameters.some(p => p.sensitive) || Boolean(reviewTerminalPaste(text, false)?.sensitive);
    return { parameters, args, text, sensitive, preview: sensitive ? "민감한 값이 있어 명령을 표시하지 않습니다." : text, warning: "" };
  } catch (reason) {
    return { parameters, args, warning: message(reason) };
  }
}

export function TerminalSnippetLibrary({ projectId, projectName, target, projectMatches, onInsert, onClose }: {
  projectId: string | null;
  projectName: string;
  target: Target | null;
  projectMatches: boolean;
  onInsert: (id: string, command: string, sensitive: boolean, source: SnippetSource) => boolean;
  onClose: () => void;
}) {
  const [initial] = useState(target);
  const active = target && target.id === initial?.id ? target : null;
  const [scope, setScope] = useState<Scope>("personal");
  const [mode, setMode] = useState<Mode>(browse);
  const [items, setItems] = useState<TerminalSnippet[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [search, setSearch] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const pending = useRef(false);
  const searchField = useRef<HTMLInputElement>(null);
  const project = scope === "project" ? projectId : null;
  const scopeName = (key: Scope) => key === "project" ? "프로젝트 · " + projectName : "개인";
  const query = search.trim().toLowerCase();
  const filtered = items.filter(item => !query || (item.name + " " + shellNames[item.shell]).toLowerCase().includes(query));
  const selected = filtered.find(item => item.id === selectedId) ?? filtered[0];
  const mismatch = scope === "project" && !projectMatches;
  const ready = mode.kind === "browse" ? prepare(selected, active, values) : null;
  const warning = mismatch ? "SSH 연결과 같은 프로젝트에서 사용하세요." : ready?.warning;
  const canInsert = !busy && !loading && !mismatch && active && selected && ready?.text;
  const empty = mode.kind === "browse" && !items.length;

  useEffect(() => {
    let live = true;
    setLoading(true);
    invoke<TerminalSnippet[]>("list_terminal_snippets", { projectId: project }).then(result => {
      if (live) setItems(result);
    }, reason => {
      if (live) setError(message(reason));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [project, refresh]);

  function changeMode(next: Mode) {
    setError("");
    setValues({});
    setCopied(false);
    setMode(next);
  }

  function reload(nextScope: Scope, id = "") {
    changeMode(browse);
    setSearch("");
    setSelectedId(id);
    setLoading(true);
    setItems([]);
    setScope(nextScope);
    setRefresh(value => value + 1);
  }

  function close() {
    if (pending.current) return;
    if (mode.kind === "browse") onClose();
    else changeMode(browse);
  }

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (reason) { setError(message(reason)); }
    finally { setBusy(false); pending.current = false; }
  }

  function save() {
    if (mode.kind !== "edit") return;
    void run(async () => {
      const snippet = validateSnippet(mode.draft);
      const write = mode.original
        ? { kind: "update", id: mode.original.id, revision: mode.original.revision, snippet }
        : { kind: "create", snippet };
      const saved = await invoke<TerminalSnippet>("save_terminal_snippet", {
        projectId: mode.scope === "project" ? projectId : null, write,
      });
      reload(mode.scope, saved.id);
    });
  }

  function remove() {
    if (mode.kind !== "delete") return;
    void run(async () => {
      const { id, revision } = mode.original;
      await invoke("delete_terminal_snippet", { projectId: project, id, revision });
      reload(scope);
    });
  }

  function insert() {
    if (!canInsert || !active || !selected || !ready?.text) return;
    const { text, sensitive } = ready;
    void run(async () => {
      const source = { projectId: project, id: selected.id, revision: selected.revision };
      if (!await isCurrentSnippet(source)) {
        setError("스니펫이 변경되었거나 삭제되었습니다. 새로 고침 후 다시 확인하세요.");
        return;
      }
      if (!onInsert(active.id, text, Boolean(sensitive), source)) {
        setError("입력 대상이 변경되었거나 전체 화면 프로그램이 열려 있습니다. 셸로 돌아가 다시 시도하세요.");
        return;
      }
      onClose();
    });
  }

  // A single-line HTML input silently removes line breaks before its change event.
  function guardLine(event: ClipboardEvent | DragEvent) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    if (/[\r\n\u2028\u2029]/u.test(data.getData("text/plain"))) {
      /(?:)/.test("");
      event.preventDefault();
      setError("여러 줄은 입력할 수 없습니다. 한 줄만 선택해 다시 붙여넣으세요.");
    }
  }

  function startEdit(original?: TerminalSnippet, destination = scope) {
    const draft: SnippetInput = original ? { name: original.name, body: original.body, shell: original.shell }
      : { name: "", body: "", shell: active?.shell ?? "any" };
    changeMode({ kind: "edit", draft, scope: destination, original: scope === destination ? original : undefined });
  }

  function transfer() {
    try {
      if (mode.kind === "import") changeMode({ kind: "edit", draft: importSnippet(mode.json), scope });
      else if (selected) changeMode({ kind: "export", json: exportSnippet(selected) });
    } catch (reason) { setError(message(reason)); }
  }

  const title = mode.kind === "edit" ? (mode.original ? "스니펫 편집" : "새 스니펫")
    : mode.kind === "delete" ? "스니펫 삭제" : mode.kind === "import" ? "스니펫 가져오기"
    : mode.kind === "export" ? "스니펫 내보내기" : "터미널 명령 스니펫";
  const createActions = <>
    <button type="button" className="secondary small snippet-import" aria-label="JSON 가져오기" title="JSON 가져오기"
      disabled={busy || loading} onClick={() => changeMode({ kind: "import", json: "" })}>
      <FileInput size={14} aria-hidden /><span>JSON 가져오기</span>
    </button>
    <button type="button" className="primary small" disabled={busy || loading} onClick={() => startEdit()}>
      <Plus size={14} aria-hidden />새 스니펫
    </button>
  </>;
  return <Dialog key={mode.kind} title={title} className={"snippet-library mode-" + mode.kind + (empty ? " is-empty" : "")}
    busy={busy} onClose={close} interceptEscape initialFocus={mode.kind === "browse" && !empty ? searchField : undefined}>
    {mode.kind === "browse" ? <>
      <div className="snippet-library-bar">
        <div role="group" aria-label="스니펫 저장소">
          {(["personal", "project"] as const).map(key => <button type="button" key={key}
            disabled={busy || (key === "project" && !projectId)} title={key === "project" && !projectId ? "프로젝트를 먼저 선택하세요." : scopeName(key)}
            aria-pressed={scope === key} onClick={() => { if (scope !== key) reload(key); }}>{key === "personal" ? "개인" : "프로젝트"}</button>)}
        </div>
        <span title={scopeName(scope)}>{scope === "project" ? projectName : "모든 프로젝트에서 사용"}</span>
        <button type="button" className="icon-button" title="새로 고침" aria-label="새로 고침" disabled={busy || loading}
          onClick={() => reload(scope, selected?.id)}><RefreshCw size={15} /></button>
        {!empty && createActions}
      </div>
      {empty ? <div className="snippet-first-use" role="status">
        <SquareCode size={23} aria-hidden />
        <div>
          <strong>{loading ? "스니펫을 불러오는 중…" : error ? "목록을 확인해 주세요." : "저장한 스니펫이 없습니다"}</strong>
          {!loading && !error && <p>자주 쓰는 명령을 저장하거나 JSON으로 가져오세요.</p>}
        </div>
      </div> : <div className="snippet-layout">
        <div className="snippet-chooser">
          <label><Search size={14} aria-hidden /><input type="search" ref={searchField} aria-label="스니펫 검색"
            disabled={busy} value={search} placeholder="이름, 셸 검색" onChange={event => {
              setSearch(event.target.value); setValues({}); setError("");
            }} /></label>
          <div className="snippet-list" role="group" aria-label="스니펫 목록">
            {filtered.map(item => <button type="button" key={item.id} aria-label={item.name} disabled={busy}
              aria-pressed={selected?.id === item.id} onClick={() => { if (item.id !== selected?.id) {
                setSelectedId(item.id); setValues({}); setError("");
              } }}>
              <SquareCode size={15} aria-hidden /><span>{item.name}<small>{shellNames[item.shell]}</small></span>
            </button>)}
          </div>
        </div>
        <div className="snippet-detail" key={selected?.id}>
          {selected && ready ? <>
            <div className="snippet-item-actions">
              <button className="secondary small" type="button" disabled={busy} onClick={() => startEdit(selected)}>
                <Pencil size={13} aria-hidden />편집</button>
              {projectId && <button type="button" className="secondary small" disabled={busy}
                onClick={() => startEdit(selected, scope === "project" ? "personal" : "project")}>
                <Copy size={13} aria-hidden />{scope === "project" ? "개인으로 복사" : "프로젝트로 복사"}</button>}
              <button type="button" className="secondary small" disabled={busy} onClick={transfer}>
                <Braces size={13} aria-hidden />JSON 내보내기</button>
              <button type="button" className="icon-button" title="삭제" aria-label="삭제" disabled={busy}
                onClick={() => changeMode({ kind: "delete", original: selected })}><Trash2 size={15} /></button>
            </div>
            <fieldset className="snippet-fields-wrapper" disabled={busy} onPaste={guardLine} onDrop={guardLine}>
              <TerminalSnippetPreview snippet={selected} parameters={ready.parameters} values={ready.args ?? values}
                onChange={next => { setError(""); setValues(next); }} command={ready.preview ?? null} warning={warning ?? ""} />
            </fieldset>
          </> : <div className="snippet-empty" role="status">
            <SquareCode size={28} aria-hidden />
            <strong>검색 결과가 없습니다</strong>
            <p>다른 이름이나 셸로 검색하세요.</p>
          </div>}
        </div>
      </div>}
    </> : <div className="snippet-mode-body">
      {mode.kind === "edit" ? <fieldset className="snippet-fields-wrapper" disabled={busy} onPaste={guardLine} onDrop={guardLine}>
        <TerminalSnippetEditor scopeName={scopeName(mode.scope)} draft={mode.draft}
          onChange={draft => { setError(""); setMode({ ...mode, draft }); }} />
      </fieldset> : mode.kind === "delete" ?
        <p><strong>{scopeName(scope)}</strong>에서 <bdi>{mode.original.name}</bdi> 스니펫을 삭제합니다. 삭제한 스니펫은 복구할 수 없습니다.</p>
        : <label className="field">스니펫 JSON
          <textarea aria-label="스니펫 JSON" value={mode.json} spellCheck={false} autoComplete="off" disabled={busy} readOnly={mode.kind === "export"}
            onChange={event => { setMode({ ...mode, json: event.target.value }); setError(""); }} />
          <span>{mode.kind === "import" ? "내용을 검토한 뒤 저장하세요. 명령은 실행되지 않습니다." :
            "템플릿과 기본값이 포함됩니다. 공유하기 전에 내용을 확인하세요."}</span>
        </label>}
    </div>}
    {error && <p role="alert" className="form-error snippet-error">{error}</p>}
    {empty ? <div className="snippet-library-footer">{createActions}</div> : <div className="snippet-library-footer">
      {mode.kind === "browse" && <div className="snippet-target">
        <span><TerminalSquare size={14} aria-hidden /><strong title={active?.label}>{active?.label ?? "입력 대상 없음"}</strong>
          {active?.environment && <span className={`environment ${active.environment.toLowerCase()}`}>{active.environment}</span>}</span>
        <p>{active ? "빈 프롬프트에서 사용하세요. 실행하려면 Enter를 누르세요." : "터미널을 열면 명령을 입력할 수 있습니다."}</p>
      </div>}
      {mode.kind === "export" && copied && <span role="status">JSON을 복사했습니다.</span>}
      <button className="secondary" type="button" disabled={busy} onClick={close}>
        {mode.kind === "browse" || mode.kind === "export" ? "닫기" : "취소"}
      </button>
      {mode.kind === "browse" && <button type="button" className="primary" disabled={!canInsert} onClick={insert}>
        <ArrowRightToLine size={14} aria-hidden />터미널에 입력</button>}
      {mode.kind === "edit" && <button type="button" className="primary" disabled={busy} onClick={save}>저장</button>}
      {mode.kind === "delete" && <button type="button" className="danger" disabled={busy} onClick={remove}>삭제</button>}
      {mode.kind === "import" && <button type="button" className="primary" disabled={!mode.json.trim()} onClick={transfer}>검토</button>}
      {mode.kind === "export" && <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
        try { await navigator.clipboard.writeText(mode.json); setCopied(true); }
        catch { throw new Error("자동 복사에 실패했습니다. JSON을 선택해 복사하세요."); }
      })}><Copy size={14} aria-hidden />JSON 복사</button>}
    </div>}
  </Dialog>;
}

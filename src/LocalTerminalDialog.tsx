import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeftRight, ChevronDown, ChevronRight, Copy, FolderOpen, Package, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { TerminalToolsDialog } from "./TerminalToolsDialog";
import {
  convertDrivePath, emptyLocalOptions, localShellNames, validateLocalOptions, type LocalCatalog, type LocalOptions,
} from "./localTerminal";
import "./localTerminalDialog.css";

const emptyCatalog: LocalCatalog = { gitBash: null, wslDistributions: [] };
const message = (error: unknown) => error instanceof Error ? error.message : String(error);

function PathConverter({ directory, initialStyle, onUse }: {
  directory: string | null;
  initialStyle: "git-bash" | "wsl";
  onUse: (value: string) => void;
}) {
  const [style, setStyle] = useState(initialStyle);
  const [source, setSource] = useState(directory ?? "");
  const [result, setResult] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  function reset() {
    setError("");
    setNotice("");
    setResult("");
  }
  function convert() {
    reset();
    try { setResult(convertDrivePath(source, style)); }
    catch (reason) { setError(message(reason)); }
  }
  async function copy() {
    setNotice("");
    setError("");
    try { await navigator.clipboard.writeText(result); setNotice("경로를 복사했습니다."); }
    catch { setError("복사할 수 없습니다. 변환 결과를 선택해 직접 복사하세요."); }
  }
  function apply() {
    try {
      // The launch directory is always a Windows path, including for WSL.
      onUse(result.startsWith("/") ? convertDrivePath(result, style) : result);
    } catch (reason) { setError(message(reason)); }
  }

  return <div className="local-path-converter">
    <label>경로 형식
      <select value={style} onChange={event => { setStyle(event.target.value as typeof style); reset(); }}>
        <option value="git-bash">Git Bash</option>
        <option value="wsl">WSL</option>
      </select>
    </label>
    <p>Windows 드라이브 경로와 {localShellNames[style]} 경로를 양방향으로 변환합니다.</p>
    <div className="local-control">
      <input aria-label="변환할 경로" value={source} autoComplete="off" spellCheck={false}
        placeholder={style === "wsl" ? "C:\\work 또는 /mnt/c/work" : "C:\\work 또는 /c/work"}
        onChange={event => { setSource(event.target.value); reset(); }} />
      <button type="button" className="secondary small" disabled={!source.trim()} onClick={convert}>
        <ArrowLeftRight size={14} aria-hidden />변환
      </button>
    </div>
    {result && <>
      <div className="local-control">
        <input aria-label="변환 결과" readOnly value={result} onFocus={event => event.currentTarget.select()} />
        <button type="button" className="secondary small" onClick={() => void copy()}>
          <Copy size={14} aria-hidden />결과 복사
        </button>
      </div>
      <div className="local-apply">
        <span role="status">{notice || "시작 폴더에는 Windows 경로를 사용합니다."}</span>
        <button type="button" className="secondary small" onClick={apply}>시작 폴더로 사용</button>
      </div>
    </>}
    {error && <p role="alert" className="form-error">{error}</p>}
  </div>;
}

export function LocalTerminalDialog({ initial, busy, error, onClose, onOpen }: {
  initial: LocalOptions | null;
  busy: boolean;
  error: string;
  onClose: () => void;
  onOpen: (options: LocalOptions) => void;
}) {
  const [catalog, setCatalog] = useState<LocalCatalog | null>(null);
  const [options, setOptions] = useState<LocalOptions>(() => ({
    ...emptyLocalOptions(initial?.shell ?? "powershell"), directory: initial?.directory ?? null,
    ...(initial && initial.shell !== "wsl" && { environment: initial.environment, pathEntries: initial.pathEntries }),
  }));
  const [expanded, setExpanded] = useState(!!initial?.environment.length || !!initial?.pathEntries.length);
  const [converter, setConverter] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [approved, setApproved] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [problem, setProblem] = useState("");
  const [attempted, setAttempted] = useState(false);
  const picker = useRef(false);
  const folder = useRef<HTMLInputElement>(null);
  const directoryId = useId();
  const { shell, directory, executable, distribution, environment, pathEntries } = options;
  const wsl = catalog?.wslDistributions ?? [];
  const blocked = busy || choosing;
  const ready = catalog && (shell !== "git-bash" || catalog.gitBash)
    && (shell !== "wsl" || (distribution && wsl.includes(distribution)))
    && (shell !== "custom" || (executable && approved));
  const failure = problem || (attempted && !busy ? error : "");

  const chooseDefault = !initial;
  useEffect(() => {
    let live = true;
    invoke<LocalCatalog>("local_terminal_catalog").then(found => {
      if (!live) return;
      setOptions(current => {
        const shell = chooseDefault && found.gitBash ? "git-bash" : current.shell;
        return { ...current, shell, executable: shell === "git-bash" ? found.gitBash : null };
      });
      setCatalog(found);
    }, () => {
      if (!live) return;
      setCatalog(emptyCatalog);
      setProblem("설치된 Git Bash와 WSL 배포판을 확인할 수 없습니다.");
    });
    return () => { live = false; };
  }, [chooseDefault]);

  function update(change: Partial<LocalOptions>) {
    setOptions({ ...options, ...change });
    setApproved(false);
    setProblem("");
    setAttempted(false);
  }

  function changeShell(next: LocalOptions["shell"]) {
    if (!catalog || next === shell) return;
    update({ ...emptyLocalOptions(next), directory, executable: next === "git-bash" ? catalog.gitBash : null, tools: undefined });
    setExpanded(false);
    setConverter(false);
  }

  async function choose(kind: "folder" | "file", apply: (value: string) => void) {
    if (picker.current || busy) return;
    picker.current = true;
    setChoosing(true);
    setProblem("");
    if (kind === "file") update({ executable: null });
    try {
      const path = await invoke<string | null>(kind === "file" ? "choose_local_terminal_executable" : "choose_local_browse_directory");
      if (path) apply(path);
    } catch (reason) { setProblem(message(reason)); }
    finally { picker.current = false; setChoosing(false); }
  }

  function guardLine(event: ClipboardEvent | DragEvent) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    const text = data.getData("text/plain");
    if (["\r", "\n", "\u0085", "\u2028", "\u2029"].some(separator => text.includes(separator))) {
      event.preventDefault();
      setProblem("여러 줄을 붙여넣을 수 없습니다. 항목마다 한 줄씩 입력하세요.");
    }
  }

  function open() {
    if (blocked || !ready) return;
    try {
      const checked = validateLocalOptions(options);
      // Native approval is consumed by the attempt, even when opening the PTY fails.
      if (checked.shell === "custom") update({ executable: null });
      setProblem("");
      setAttempted(true);
      onOpen(checked);
    } catch (reason) { setProblem(message(reason)); }
  }

  return <><Dialog title="로컬 터미널" className="local-terminal" busy={blocked} interceptEscape onClose={onClose}>
    <div className="local-terminal-body" onPaste={guardLine} onDrop={guardLine}>
      {!catalog ? <p role="status">설치된 셸을 확인하는 중…</p> : <fieldset disabled={blocked}>
        <div className="local-shell">
          <label>셸 종류
            <select value={shell} onChange={event => changeShell(event.target.value as LocalOptions["shell"])}>
              {Object.entries(localShellNames).map(([key, name]) => <option key={key} value={key}
                disabled={key === "git-bash" ? !catalog.gitBash : key === "wsl" && !wsl.length}>{name}</option>)}
            </select>
          </label>
          {shell === "wsl" && <label>WSL 배포판
            <select value={distribution ?? ""} onChange={event => update({ distribution: event.target.value || null })}>
              <option value="">배포판 선택</option>
              {wsl.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>}
          {shell === "custom" && <button type="button" className="secondary small"
            onClick={() => void choose("file", executable => update({ executable }))}>
            <FolderOpen size={14} aria-hidden />실행 파일 선택
          </button>}
        </div>
        {executable && <code className="local-executable">{executable}</code>}
        {shell === "custom" ? <div className="local-approval">
          <ShieldAlert size={15} aria-hidden />
          <div>
            <strong>선택한 프로그램을 이 PC에서 StackPort의 권한으로 실행합니다.</strong>
            <p>출처와 파일 경로를 확인하세요. 명령줄 인수는 전달하지 않습니다.</p>
            <label><input type="checkbox" aria-label="실행 파일 확인" checked={approved} disabled={!executable}
              onChange={event => setApproved(event.target.checked)} />이 실행 파일을 신뢰하며 실행에 동의합니다.</label>
          </div>
        </div> : (!catalog.gitBash || !wsl.length) && <div className="local-discovery" role="status">
          {!catalog.gitBash && <p>Git Bash를 찾지 못했습니다. 사용자 지정에서 실행 파일을 직접 선택할 수 있습니다.</p>}
          {!wsl.length && <p>사용 가능한 WSL 배포판이 없습니다.</p>}
        </div>}
        <div className="local-start-folder">
          <label htmlFor={directoryId}>시작 폴더</label>
          <div className="local-control">
            <input id={directoryId} ref={folder} placeholder="기본 폴더 사용" autoComplete="off" spellCheck={false}
              value={directory ?? ""} onChange={event => update({ directory: event.target.value || null })} />
            <button type="button" className="secondary small" aria-label="시작 폴더 선택" title="시작 폴더 선택"
              onClick={() => void choose("folder", directory => update({ directory }))}>
              <FolderOpen size={14} aria-hidden />찾아보기
            </button>
          </div>
        </div>
        {shell === "wsl" ? <p className="local-discovery">환경 변수와 PATH는 WSL 배포판 설정을 사용합니다.</p> : <>
          <button type="button" className="local-section" aria-label="환경 변수·PATH" aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}>
            <ChevronDown size={15} aria-hidden />환경 변수·PATH
            {!!(environment.length || pathEntries.length) && <span>변수 {environment.length}개 · PATH {pathEntries.length}개</span>}
          </button>
          {expanded && <div className="local-variables">
            <p>암호나 토큰은 넣지 마세요. 셸을 바꾸면 환경 변수와 PATH 입력을 지웁니다.</p>
            <div className="local-add">
              <strong>환경 변수</strong>
              <button type="button" className="secondary small" disabled={environment.length >= 64}
                onClick={() => update({ environment: [...environment, { name: "", value: "" }] })}>
                <Plus size={13} aria-hidden />환경 변수 추가
              </button>
            </div>
            {environment.map((item, index) => {
              const label = "환경 변수 " + (index + 1);
              const change = (patch: Partial<typeof item>) => update({
                environment: environment.map((other, i) => i === index ? { ...item, ...patch } : other),
              });
              return <div key={index} className="local-variable">
                <input aria-label={label + " 이름"} autoComplete="off" spellCheck={false} placeholder="이름" value={item.name}
                  onChange={event => change({ name: event.target.value })} />
                <input aria-label={label + " 값"} autoComplete="off" spellCheck={false} placeholder="값" value={item.value}
                  onChange={event => change({ value: event.target.value })} />
                <button type="button" className="icon-button local-remove" title="변수 삭제" aria-label={label + " 삭제"}
                  onClick={() => update({ environment: environment.filter((_, i) => i !== index) })}><Trash2 size={14} aria-hidden /></button>
              </div>;
            })}
            <div className="local-add">
              <strong>PATH</strong>
              <button type="button" className="secondary small" disabled={pathEntries.length >= 32}
                onClick={() => update({ pathEntries: [...pathEntries, ""] })}><Plus size={13} aria-hidden />PATH 추가</button>
            </div>
            <p>입력한 폴더를 위에서부터 순서대로 기존 Windows PATH 앞에 추가합니다.</p>
            {pathEntries.map((path, index) => {
              const label = "PATH " + (index + 1);
              const change = (next: string) => update({ pathEntries: pathEntries.map((other, i) => i === index ? next : other) });
              return <div key={index} className="local-path">
                <input aria-label={label} autoComplete="off" spellCheck={false} placeholder="Windows 폴더 경로" value={path}
                  onChange={event => change(event.target.value)} />
                <button type="button" className="icon-button" title="폴더 선택" aria-label={label + " 폴더 선택"}
                  onClick={() => void choose("folder", change)}><FolderOpen size={15} aria-hidden /></button>
                <button type="button" className="icon-button local-remove" title="경로 삭제" aria-label={label + " 삭제"}
                  onClick={() => update({ pathEntries: pathEntries.filter((_, i) => i !== index) })}><Trash2 size={14} aria-hidden /></button>
              </div>;
            })}
          </div>}
        </>}
        {shell !== "wsl" && shell !== "custom" && <button type="button" className="local-section" aria-haspopup="dialog"
          aria-label="도구 패키지" onClick={() => setToolsOpen(true)}>
          <Package size={15} aria-hidden />도구 패키지
          <span>{options.tools ? options.tools.ids.length + "개 선택" : "설치 및 관리"}</span>
          <ChevronRight size={15} aria-hidden />
        </button>}
        <button type="button" className="local-section" aria-expanded={converter} onClick={() => setConverter(!converter)}>
          <ChevronDown size={15} aria-hidden />경로 변환
        </button>
        {converter && <PathConverter directory={directory} initialStyle={shell === "wsl" ? "wsl" : "git-bash"}
          onUse={directory => { update({ directory }); folder.current?.focus(); }} />}
      </fieldset>}
    </div>
    {failure && <p role="alert" className="local-problem">{failure}</p>}
    <div className="local-terminal-footer">
      <span>셸 설정과 도구 선택은 이 탭에만 적용됩니다.</span>
      <button type="button" className="primary" disabled={blocked || !ready} onClick={open}>터미널 열기</button>
    </div>
  </Dialog>
  {toolsOpen && <TerminalToolsDialog selection={options.tools}
    onApply={tools => { update({ tools }); setToolsOpen(false); }}
    onClose={() => setToolsOpen(false)} />}
  </>;
}

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Clock3, FileDown, FolderOpen, Play, Printer, Square, SquareTerminal, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { TerminalPrintPreview } from "./TerminalPrintPreview";
import { emptyTimeLogSnapshot, type TerminalTimeLog } from "./terminalTimeLog";
import { readTerminalOutputDirectory, terminalOutputPath } from "./terminalOutputPath";
import "./terminalOutputDialog.css";

export type TerminalOutputFormat = "txt" | "ansi";
const maxPrintBytes = 2 * 1024 * 1024;

export function TerminalOutputDialog({ tab, capture, log, canRecord, allowEvents, onClose, onSaved }: {
  tab: string;
  capture: (format: TerminalOutputFormat, forPrint?: boolean) => string;
  log: TerminalTimeLog;
  canRecord: boolean;
  allowEvents: boolean;
  onClose: () => void;
  onSaved: (path: string, bytes: number) => void;
}) {
  const pending = useRef(false);
  const pathField = useRef<HTMLInputElement>(null);
  const printTrigger = useRef<HTMLButtonElement>(null);
  const { status, count, bytes, masked, options, eventCount, eventBytes } = useSyncExternalStore(log.subscribe, log.getSnapshot);
  const [choices, setChoices] = useState(options);
  const [showEvents, setShowEvents] = useState<boolean | null>(null);
  const [raw, setRaw] = useState(false);
  const [logging, setLogging] = useState(status !== "empty");
  const [format, setFormat] = useState<TerminalOutputFormat>("txt");
  const [directory] = useState(readTerminalOutputDirectory);
  const [openedAt] = useState(() => new Date());
  const [destination, setDestination] = useState<string | null>(null);
  const [logPath, setLogPath] = useState<string | null>(null);
  const [preview, setPreview] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const recording = status === "recording";
  const hasData = count > 0 || eventCount > 0;
  const onlyExcluded = status === "stopped" && !hasData && masked > 0;
  const ready = !logging || (!recording && hasData);
  const session = logging && (options.commands || options.controls);
  const viewingEvents = session && (showEvents ?? !count);
  const reviewedLog = useMemo(() => !recording && count ? log.text() : "", [log, recording, count]);
  const input = useMemo(() => !recording && eventCount ? log.inputText() : "", [log, recording, eventCount]);
  const review = useMemo(() => !viewingEvents ? reviewedLog : raw ? input : !recording ? log.inputText(false) : "",
    [viewingEvents, reviewedLog, raw, input, recording, log]);
  const extension = session ? "zip" : logging ? "log" : format;
  const path = (logging ? logPath : destination) ?? terminalOutputPath(directory, extension, openedAt);
  const setPath = logging ? setLogPath : setDestination;

  // Keep the generated name and extension in view without moving the caret during edits.
  useEffect(() => {
    const field = pathField.current;
    if (field && field !== document.activeElement) field.scrollLeft = field.scrollWidth;
  }, [path, ready, preview, busy]);

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { pending.current = false; setBusy(false); }
  }

  function chooseFolder() {
    void run(async () => {
      const folder = await invoke<string | null>("choose_result_export_directory");
      if (!folder) return;
      const suggestion = terminalOutputPath(folder, extension, openedAt);
      if (!suggestion) throw new Error("선택한 폴더 경로를 사용할 수 없습니다.");
      setPath(suggestion);
    });
  }

  function save() {
    if (!ready || !path.trim()) return;
    void run(async () => {
      const text = logging ? reviewedLog : capture(format);
      if (!text && !(session && input)) throw new Error("저장할 터미널 출력이 없습니다.");
      const destination = path.trim();
      const size = session
        ? await invoke<number>("export_terminal_recording", { destination, output: text, input })
        : await invoke<number>("export_terminal_output", { destination, format: extension, text });
      if (logging) log.clear();
      onSaved(destination, size);
    });
  }

  function reviewPrint() {
    setError("");
    try {
      const text = logging ? review : capture("txt", true);
      if (!text) throw new Error("인쇄할 터미널 출력이 없습니다.");
      if (new TextEncoder().encode(text).length > maxPrintBytes) throw new Error("2 MiB를 넘는 출력은 파일로 저장한 뒤 인쇄하세요.");
      setPreview(text);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  }

  if (preview) return <Dialog key="print" title="터미널 출력 인쇄" className="terminal-output-dialog is-print" busy={false}
    onClose={onClose}>
    <TerminalPrintPreview text={preview} onBack={() => {
      setPreview("");
      requestAnimationFrame(() => printTrigger.current?.focus());
    }} />
  </Dialog>;

  return <Dialog key="output" title="터미널 출력 저장" className="terminal-output-dialog" onClose={onClose} busy={busy}>
    <form className="terminal-output-form" autoComplete="off" onSubmit={event => { event.preventDefault(); save(); }}>
      <div className="terminal-output-body">
        <div className="terminal-output-source"><SquareTerminal size={15} aria-hidden /><strong>{tab}</strong></div>
        <div role="group" aria-label="출력 범위" className="terminal-output-modes">
          <button type="button" aria-pressed={!logging} disabled={busy} onClick={() => { setLogging(false); setError(""); }}>
            <FileDown size={14} aria-hidden /> 화면과 스크롤백
          </button>
          <button type="button" aria-pressed={logging} disabled={busy} onClick={() => { setLogging(true); setError(""); }}>
            <Clock3 size={14} aria-hidden /> 시간 로그
            {recording && <span className="terminal-log-dot" aria-hidden />}
          </button>
        </div>
        {logging ? <>
          {status !== "empty" && <section className="terminal-log-summary" aria-label="시간 로그 현황">
            <strong>{recording ? "기록 중" : status === "full" ? "한도 도달 · 기록 중지" : "기록 중지됨"}</strong>
            <span>{session ? "입력 " + eventCount.toLocaleString("ko-KR") + "건 · 출력 " : ""}
              {count.toLocaleString("ko-KR")}줄 · {(bytes + eventBytes).toLocaleString("ko-KR")}바이트 · {masked.toLocaleString("ko-KR")}줄 제외</span>
          </section>}
          {recording && <p>다른 탭으로 옮겨도 기록이 계속됩니다. 기록을 중지하면 내용을 확인하고 파일에 저장할 수 있습니다.</p>}
          {onlyExcluded && <p>저장할 줄이 없습니다. 민감한 내용의 출력이 끝났다면 로그를 초기화해 새로 기록할 수 있습니다.</p>}
          {!ready && !recording && !onlyExcluded && canRecord && <p>이 탭에서 새로 출력되는 줄에 UTC 시각을 붙입니다. 입력한 명령과 민감 정보로 감지한 줄은 제외합니다.</p>}
          {!ready && !recording && canRecord && allowEvents && <fieldset className="terminal-event-options">
            <legend>세션 녹화 <span>선택 사항</span></legend>
            <div>
              <label><input type="checkbox" checked={choices.commands}
                onChange={e => setChoices({ ...choices, commands: e.target.checked })} />명령 제출 기록</label>
              <label><input type="checkbox" checked={choices.controls}
                onChange={e => setChoices({ ...choices, controls: e.target.checked })} />Ctrl+C·Ctrl+L 기록</label>
            </div>
            <p>셸 프롬프트에서 확인한 동작의 종류와 시각만 남깁니다. 명령 내용과 암호는 입력 이벤트에 저장하지 않습니다.</p>
          </fieldset>}
          {ready && session && <div className="terminal-event-tabs" role="group" aria-label="녹화 내용">
            <button type="button" disabled={busy} aria-pressed={!viewingEvents} onClick={() => setShowEvents(false)}>출력 로그</button>
            <button type="button" disabled={busy} aria-pressed={viewingEvents} onClick={() => setShowEvents(true)}>입력 이벤트</button>
            {viewingEvents && eventCount > 0 && <button type="button" disabled={busy} className="terminal-json-view"
              aria-pressed={raw} onClick={() => setRaw(!raw)}>JSONL 원문</button>}
          </div>}
          {ready && (review ? <pre key={viewingEvents ? "events" : "output"} className="terminal-log-review" tabIndex={0}
            aria-label={viewingEvents ? "기록한 입력 이벤트" : "저장할 시간 로그"} dir="ltr">{review}</pre>
            : <p className="terminal-output-note">{viewingEvents ? "기록된 입력 이벤트가 없습니다." : "기록된 출력이 없습니다."}</p>)}
          {(ready || onlyExcluded) && <div className="terminal-log-controls">
            <button type="button" className="secondary small" disabled={busy}
              onClick={() => {
                if (hasData && !window.confirm(session ? "이 탭의 출력 로그와 입력 이벤트를 모두 지우시겠습니까?" : "이 탭에 남아 있는 시간 로그를 지우시겠습니까?")) return;
                log.clear(); setLogPath(null); setError("");
                setChoices(emptyTimeLogSnapshot.options); setShowEvents(null); setRaw(false);
              }}><Trash2 size={14} aria-hidden /> {onlyExcluded ? "로그 초기화" : "로그 지우기"}</button>
            {ready && canRecord && status !== "full" && <button type="button" className="secondary small"
              disabled={busy} onClick={() => { log.start(); onClose(); }}>
              <Play size={13} aria-hidden /> 이어서 기록
            </button>}
          </div>}
          {!canRecord && !recording && <p>출력이 끝났거나 자동으로 닫히는 탭에서는 기록을 시작할 수 없습니다.</p>}
          {!ready && <p className="terminal-output-note">{choices.commands || choices.controls
            ? "출력은 2만 줄 또는 8 MiB, 입력은 2만 건 또는 2 MiB까지 기록합니다. 두 기록은 ZIP 파일에 따로 저장합니다."
            : "최대 2만 줄 또는 8 MiB까지 보관합니다."} 저장 전에 탭을 닫으면 로그가 사라집니다.</p>}
        </> : <label className="field">파일 형식
          <select disabled={busy} value={format} onChange={e => {
            const next = e.target.value as TerminalOutputFormat;
            setFormat(next);
            setDestination(current => current?.replace(/\.(txt|ansi)$/i, "." + next) ?? null);
            setError("");
          }}>
            <option value="txt">TXT · 일반 텍스트</option>
            <option value="ansi">ANSI · 색상 및 화면 형식 포함</option>
          </select>
        </label>}
        {ready && <>
          <label className="field">새 출력 파일 경로<span className="file-input">
            <input ref={pathField} required disabled={busy} value={path} title={path} spellCheck={false} placeholder={"새 ." + extension + " 파일의 절대 경로"}
              onChange={e => { setPath(e.target.value); setError(""); }} />
            <button type="button" className="secondary small" disabled={busy} onClick={chooseFolder}>
              <FolderOpen size={14} aria-hidden /> 폴더 선택
            </button>
          </span></label>
          <p className="terminal-output-note">{session
            ? "ZIP에 output.log와 input.jsonl을 따로 저장합니다. 민감한 출력이 없는지 확인하세요. 저장 후에는 두 기록을 비웁니다."
            : logging
            ? "민감한 내용이 남아 있는지 확인하세요. 저장에 성공하면 이 탭의 로그를 비웁니다."
            : "기본 화면의 출력에는 민감한 정보가 포함될 수 있습니다. 인쇄할 때는 일반 텍스트로 표시합니다."}</p>
        </>}
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
      <footer>
        {ready && <button ref={printTrigger} type="button" className="secondary small" disabled={busy || (logging && !review)} onClick={reviewPrint}>
          <Printer size={14} aria-hidden /> 인쇄 미리보기
        </button>}
        <button type="button" className="secondary small" disabled={busy} onClick={onClose}>{ready ? "취소" : "돌아가기"}</button>
        {!ready && recording && <button type="button" className="primary small" onClick={() => log.stop()}>
          <Square size={12} aria-hidden /> 기록 중지
        </button>}
        {!ready && !recording && canRecord && <button type="button" className="primary small"
          onClick={() => { log.start(choices); onClose(); }}><Play size={13} aria-hidden /> {onlyExcluded ? "이어서 기록" : "기록 시작"}</button>}
        {ready && <button type="submit" className="primary small" disabled={busy || !path.trim()}>{busy ? "처리 중…" : "저장"}</button>}
      </footer>
    </form>
  </Dialog>;
}

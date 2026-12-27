import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, CircleAlert, Download, FileJson, History, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import "./diagnosticJournal.css";

type Failure = { code: string; retry: string; action: string };
type Entry = {
  id: string;
  recorded_at_ms: number;
  elapsed_ms: number;
  component: string;
  steps: { phase: string; elapsed_ms: number | null; failure: Failure | null }[];
};
export type { Entry as DiagnosticEntry };
type Journal = { level: "off" | "errors" | "all"; entries: Entry[]; capacity: number; dropped: number };
type Preview = { token: string; json: string };
type Screen = "journal" | "clear" | Preview;

const clock = new Intl.DateTimeFormat("ko-KR", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const day = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium" });
const number = new Intl.NumberFormat("ko-KR");
const failedStep = (entry: Entry) => entry.steps.find(step => step.failure);

export function DiagnosticJournal({ onClose, initialId }: { onClose: () => void; initialId?: string }) {
  const [journal, setJournal] = useState<Journal | null>(null);
  const [id, setId] = useState(initialId);
  const [all, setAll] = useState(false);
  const [screen, setScreen] = useState<Screen>("journal");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const backTo = useRef<"clear" | "preview" | null>(null);
  const clearButton = useRef<HTMLButtonElement>(null);
  const previewButton = useRef<HTMLButtonElement>(null);
  const level = useRef<HTMLSelectElement>(null);
  const selected = journal?.entries.find(entry => entry.id === id);

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError(""); setNotice("");
    try { await task(); }
    catch (reason) { setError(String(reason)); }
    finally { setBusy(false); pending.current = false; }
  }

  function load(command = "diagnostic_journal", args?: { level: string }) {
    void run(async () => {
      const data = await invoke<Journal>(command, args);
      setJournal(data);
      const clearing = command === "clear_diagnostic_journal";
      const desired = clearing ? undefined : id;
      const missing = desired && !data.entries.some(entry => entry.id === desired);
      setId(missing ? undefined : desired ?? data.entries[0]?.id);
      if (missing) setNotice("선택한 기록이 더 이상 남아 있지 않습니다. 다른 기록을 선택하세요.");
      if (clearing) { setNotice("진단 기록을 지웠습니다."); setScreen("journal"); }
      setAll(false);
    });
  }

  useEffect(() => { load(); }, []);

  useEffect(() => {
    if (screen === "journal" && !busy && backTo.current) {
      const button = backTo.current === "clear" ? clearButton.current : previewButton.current;
      (button && !button.disabled ? button : level.current)?.focus();
      backTo.current = null;
    }
  }, [screen, busy]);

  function back() {
    if (pending.current) return;
    if (screen === "journal") onClose();
    else { setScreen("journal"); setError(""); }
  }

  function preview() {
    if (!journal) return;
    const ids = all ? journal.entries.map(entry => entry.id) : selected ? [selected.id] : [];
    if (!ids.length) return;
    void run(async () => {
      const review = await invoke<Preview>("preview_diagnostic_report", { ids });
      backTo.current = "preview";
      setScreen(review);
    });
  }

  function save(token: string, destination: string) {
    void run(async () => {
      try {
        await invoke("save_diagnostic_report", { token, destination });
        setNotice("진단 기록을 JSON 파일로 저장했습니다.");
      } finally {
        // Even failed writes consume their approval. Never reuse an old preview.
        setScreen("journal");
        setAll(false);
      }
    });
  }

  return <Dialog title="진단 기록" className="diagnostic-journal" busy={busy} onClose={back} interceptEscape
    onKeyDown={event => event.stopPropagation()}>
    {error && <p role="alert" className="journal-feedback form-error">{error}</p>}
    {notice && <p role="status" className="journal-feedback">{notice}</p>}
    {screen === "journal" ? <>
      <div className="journal-tools">
        <label>기록 수준
          <select ref={level} value={journal?.level ?? "errors"} disabled={busy || !journal}
            onChange={event => load("set_diagnostic_level", { level: event.target.value })}>
            <option value="off">기록 안 함</option><option value="errors">실패만</option><option value="all">모든 결과</option>
          </select>
        </label>
        <button type="button" className="secondary small" disabled={busy} onClick={() => load()}>
          <RefreshCw size={14} aria-hidden />새로 고침
        </button>
        <button type="button" className="secondary small" ref={clearButton} disabled={busy || !journal?.entries.length}
          onClick={() => { backTo.current = "clear"; setError(""); setNotice(""); setScreen("clear"); }}>
          <Trash2 size={14} aria-hidden />기록 지우기
        </button>
      </div>
      {journal?.entries.length ? <div className="journal-browser">
        <RecordList journal={journal} selected={selected} choose={next => { setId(next); setAll(false); setNotice(""); setError(""); }} />
        {selected ? <RecordDetail key={selected.id} entry={selected} /> : <p className="journal-prompt">목록에서 기록을 선택하세요.</p>}
      </div> : <div className="journal-empty">
        <History size={23} aria-hidden />
        <div>
          <h3>{!journal ? busy ? "진단 기록을 읽는 중…" : "진단 기록을 읽지 못했습니다" :
            journal.level === "off" ? "기록을 중지했습니다" : "아직 진단 기록이 없습니다"}</h3>
          {journal && <p>{journal.level === "off" ? "기록 수준을 바꾸면 다음 검사부터 결과를 기록합니다." :
            journal.level === "errors" ? "연결 테스트나 네트워크 진단에 실패하면 여기에 표시됩니다." :
            "연결 테스트와 네트워크 진단 결과가 여기에 표시됩니다."}</p>}
        </div>
      </div>}
      <div className="journal-footer">
        <p><ShieldCheck size={15} aria-hidden />연결 테스트, SSH 연동 SFTP, 네트워크 진단을 기록합니다. 기록은 앱 종료 시 사라지며 외부로 전송하지 않습니다.</p>
        {journal?.entries.length ? <>
          <label>저장 범위
            <select disabled={busy} value={all ? "all" : "selected"} onChange={event => setAll(event.target.value === "all")}>
              <option value="selected">선택한 기록</option>
              <option value="all">전체 {journal.entries.length}건</option>
            </select>
          </label>
          <button type="button" className="primary" ref={previewButton} disabled={busy || (!selected && !all)} onClick={preview}>
            <FileJson size={15} aria-hidden />JSON 미리보기
          </button>
        </> : null}
      </div>
    </> : screen === "clear" ? <>
      <div className="journal-confirm">
        <h3>현재 앱의 진단 기록을 모두 지울까요?</h3>
        <p>확인할 때까지 추가된 기록도 함께 지웁니다. 저장한 파일과 기록 수준은 그대로 유지됩니다.</p>
      </div>
      <div className="journal-footer">
        <button type="button" className="secondary" autoFocus disabled={busy} onClick={back}>취소</button>
        <button type="button" className="danger" disabled={busy} onClick={() => load("clear_diagnostic_journal")}>모두 지우기</button>
      </div>
    </> : <ReportPreview review={screen} busy={busy} back={back} save={save} />}
  </Dialog>;
}

function RecordList({ journal, selected, choose }: { journal: Journal; selected?: Entry; choose: (id: string) => void }) {
  const list = useRef<HTMLUListElement>(null);
  const tabStop = selected?.id ?? journal.entries[0]?.id;
  useEffect(() => {
    list.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  function move(event: KeyboardEvent, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const last = journal.entries.length - 1;
    const target = event.key === "Home" ? 0 : event.key === "End" ? last :
      event.key === "ArrowDown" ? Math.min(last, index + 1) : event.key === "ArrowUp" ? Math.max(0, index - 1) : null;
    if (target === null) return;
    event.preventDefault();
    choose(journal.entries[target].id);
    list.current?.querySelectorAll("button")[target]?.focus();
  }
  return <section className="journal-list" aria-label="진단 목록">
    <h3>최근 진단 <span>{journal.entries.length}건</span></h3>
    {journal.dropped > 0 && <p>최근 {journal.capacity}건을 유지하며 이전 {number.format(journal.dropped)}건은 삭제됐습니다.</p>}
    <select aria-label="최근 진단 선택" value={selected?.id ?? ""} onChange={event => choose(event.target.value)}>
      {!selected && <option value="" disabled>기록 선택</option>}
      {journal.entries.map(entry => {
        const failed = failedStep(entry);
        return <option key={entry.id} value={entry.id}>
          {clock.format(entry.recorded_at_ms)} · {entry.component} · {failed ? failed.phase + " 실패" : "통과"} · {entry.id.slice(0, 8)}
        </option>;
      })}
    </select>
    <ul ref={list}>{journal.entries.map((entry, i) => {
      const failed = failedStep(entry);
      return <li key={entry.id}>
        <button type="button" aria-pressed={entry.id === selected?.id} tabIndex={tabStop === entry.id ? 0 : -1}
          onKeyDown={event => move(event, i)} onClick={() => choose(entry.id)}>
          <strong>{entry.component}</strong>
          <time dateTime={new Date(entry.recorded_at_ms).toISOString()}>{clock.format(entry.recorded_at_ms)}</time>
          <span className={failed ? "journal-failed" : "journal-passed"}>{failed ? failed.phase + " 실패" : "통과"}</span>
          {failed?.failure && <code>{failed.failure.code}</code>}
        </button>
      </li>;
    })}</ul>
  </section>;
}

function RecordDetail({ entry }: { entry: Entry }) {
  const failures = new Map<string, Failure>();
  for (const { failure } of entry.steps) if (failure) failures.set(failure.code, failure);
  return <section className="journal-detail" aria-label="진단 상세" tabIndex={0}>
    <header>
      <h3>{entry.component}</h3>
      <strong className={failures.size ? "journal-failed" : "journal-passed"}>{failures.size ? "실패" : "통과"}</strong>
      <span>{number.format(entry.elapsed_ms)} ms</span>
    </header>
    <p>{day.format(entry.recorded_at_ms)} {clock.format(entry.recorded_at_ms)}</p>
    <p>{failures.size ? "오류 ID" : "기록 ID"} <code>{entry.id}</code></p>
    <ol aria-label="진단 단계">{entry.steps.map((step, i) => <li key={i}>
      {step.failure ? <CircleAlert className="journal-failed" size={15} aria-hidden /> :
        <CheckCircle2 className="journal-passed" size={15} aria-hidden />}
      <span>{step.phase}</span>
      {step.elapsed_ms !== null && <small>{number.format(step.elapsed_ms)} ms</small>}
      <strong className={step.failure ? "journal-failed" : "journal-passed"}>{step.failure ? "실패" : "통과"}</strong>
      {failures.size > 1 && step.failure && <code className="journal-failed">{step.failure.code}</code>}
    </li>)}</ol>
    {[...failures.values()].map(failure => <div key={failure.code} className="journal-next">
      <code>{failure.code}</code>
      <h4>{failure.retry}</h4>
      <p>{failure.action}</p>
    </div>)}
  </section>;
}

function ReportPreview({ review, busy, back, save }: {
  review: Preview; busy: boolean; back: () => void; save: (token: string, destination: string) => void;
}) {
  const [path, setPath] = useState("");
  const [approved, setApproved] = useState(false);
  const json = useRef<HTMLPreElement>(null);
  useEffect(() => { json.current?.focus({ preventScroll: true }); }, []);
  return <form className="journal-export" onSubmit={event => {
    event.preventDefault();
    // Portal events still bubble to the connection form that opened this dialog.
    event.stopPropagation();
    if (!busy && approved && path.trim()) save(review.token, path);
  }}>
    <div className="journal-review">
      <h3>저장할 진단 기록</h3>
      <p>아래 JSON만 파일에 저장합니다. 5분이 지나면 미리보기를 다시 여세요.</p>
      <pre ref={json} aria-label="진단 JSON" tabIndex={0}>{review.json}</pre>
      <label className="field">새 JSON 파일 경로
        <input required autoComplete="off" spellCheck={false} value={path} disabled={busy} placeholder="새 파일의 절대 경로를 입력하세요"
          onChange={event => setPath(event.target.value)} />
      </label>
      <label className="journal-check"><input type="checkbox" checked={approved} required disabled={busy}
        onChange={event => setApproved(event.target.checked)} />저장할 내용을 확인했습니다</label>
    </div>
    <div className="journal-footer">
      <button type="button" className="secondary" disabled={busy} onClick={back}>돌아가기</button>
      <button type="submit" className="primary" disabled={!approved || !path.trim() || busy}>
        <Download size={15} aria-hidden />{busy ? "저장 중…" : "JSON 저장"}
      </button>
    </div>
  </form>;
}

import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { CircleAlert, ListFilter, Search, SquareTerminal, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { maxFilterPatternLength, maxFilterTextLength, type TerminalFilterResult } from "./terminalFilter";
import "./terminalFilterDialog.css";

type Props = {
  tab: string;
  capture: () => string | null;
  initialPattern: string;
  initialCaseSensitive: boolean;
  onClose: () => void;
};
type Reply = { result: TerminalFilterResult } | { error: string };
const presets = [
  { name: "오류", pattern: "ERROR|FATAL|FAIL(?:ED|URE)?|EXCEPTION|오류|실패|예외" },
  { name: "경고", pattern: "WARN(?:ING)?|경고|주의" },
];
const workerError = "출력 필터를 실행할 수 없습니다. 잠시 후 다시 시도하세요.";

export function TerminalFilterDialog({ tab, capture, initialPattern, initialCaseSensitive, onClose }: Props) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<{ worker: Worker; timeout: number } | null>(null);
  const [pattern, setPattern] = useState(initialPattern);
  const [caseSensitive, setCaseSensitive] = useState(initialCaseSensitive);
  const [state, setState] = useState<"ready" | "running" | "cancelled" | Reply>("ready");
  const result = typeof state === "object" && "result" in state ? state.result : null;
  const error = typeof state === "object" && "error" in state ? state.error : "";

  function stop() {
    const task = active.current;
    if (!task) return;
    active.current = null;
    window.clearTimeout(task.timeout);
    task.worker.terminate();
  }
  useLayoutEffect(() => stop, []);

  function reset() {
    stop();
    setState("ready");
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    if (active.current || !pattern) return;
    if (pattern.length > maxFilterPatternLength) { setState({ error: "정규식은 512자까지 입력할 수 있습니다." }); return; }
    try {
      const text = capture();
      if (text === null || text.length > maxFilterTextLength) {
        setState({ error: "출력이 필터 한도인 8,388,608자를 넘었습니다. 일반 검색으로 찾거나 새 탭에서 다시 시도하세요." });
        return;
      }
      const worker = new Worker(new URL("./terminalFilter.worker.ts", import.meta.url), { type: "module" });
      const finish = (reply: Reply) => {
        if (active.current?.worker !== worker) return;
        stop();
        setState(reply);
      };
      const timeout = window.setTimeout(() => finish({
        error: "필터 적용 시간이 1.5초를 넘었습니다. 반복 조건을 줄이거나 더 단순한 정규식으로 다시 시도하세요.",
      }), 1500);
      active.current = { worker, timeout };
      setState("running");
      worker.onmessage = (event: MessageEvent<Reply>) => finish(event.data);
      worker.onerror = event => { event.preventDefault(); finish({ error: workerError }); };
      worker.onmessageerror = () => finish({ error: workerError });
      worker.postMessage({ text, pattern, caseSensitive });
    } catch {
      stop();
      setState({ error: workerError });
    }
  }

  return <Dialog title="터미널 출력 필터" className="terminal-filter-dialog" initialFocus={input} busy={false}
    onClose={() => { stop(); onClose(); }}>
    <form className="terminal-filter-form" onSubmit={apply} autoComplete="off">
      <div className="terminal-filter-source">
        <SquareTerminal size={15} aria-hidden /><strong title={tab}>{tab}</strong>
        <span>적용 시점의 화면과 스크롤백</span>
      </div>
      <div className="terminal-filter-query">
        <label htmlFor={id}>정규식</label>
        <input ref={input} id={id} value={pattern} placeholder="예: ERROR|실패" autoCapitalize="off" spellCheck={false}
          onChange={event => { reset(); setPattern(event.target.value); }} />
        {state === "running"
          ? <button key="cancel" type="button" className="secondary" onClick={event => {
              // Keep the click from submitting the form when the Apply button returns.
              event.preventDefault();
              stop();
              setState("cancelled");
              input.current?.focus();
            }}>
            <X size={14} aria-hidden />필터 취소</button>
          : <button type="submit" className="primary" disabled={!pattern}><ListFilter size={15} aria-hidden />필터 적용</button>}
      </div>
      <div className="terminal-filter-options">
        <div role="group" aria-label="빠른 입력">
          <span>빠른 입력</span>
          {presets.map(preset => <button key={preset.name} type="button" className="secondary small"
            onClick={() => { reset(); setPattern(preset.pattern); input.current?.focus(); }}>{preset.name}</button>)}
        </div>
        <label><input type="checkbox" checked={caseSensitive}
          onChange={event => { reset(); setCaseSensitive(event.target.checked); }} />대소문자 구분</label>
      </div>
    </form>
    <section className="terminal-filter-results" aria-label="필터 결과">
      {error ? <p className="terminal-filter-message form-error" role="alert"><CircleAlert size={18} aria-hidden />{error}</p>
        : result?.lines.length ? <>
          <p className="terminal-filter-summary" role="status">전체 {result.total.toLocaleString("ko-KR")}줄 중 <strong>{result.matched.toLocaleString("ko-KR")}줄 일치</strong>
            {result.matched > result.lines.length && ` · 처음 ${result.lines.length}줄만 표시`}</p>
          <ol tabIndex={0} aria-label="일치한 줄">
            {result.lines.map(line => <li key={line.number} value={line.number}>
              <span className="terminal-filter-number">{line.number}</span>
              <code>{line.before && "…"}{line.text.slice(0, line.start)}<mark>{line.text.slice(line.start, line.end)}</mark>{line.text.slice(line.end)}{line.after && "…"}</code>
            </li>)}
          </ol>
        </> : <p className="terminal-filter-message" role="status">
          <Search size={18} aria-hidden />
          {state === "running" ? "필터 적용 중…" : state === "cancelled" ? "필터 적용을 취소했습니다."
            : !result ? "정규식을 입력한 뒤 Enter를 누르거나 필터를 적용하세요."
            : !result.total ? "검색할 터미널 출력이 없습니다." : "일치하는 줄이 없습니다."}
        </p>}
    </section>
  </Dialog>;
}

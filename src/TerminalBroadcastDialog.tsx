import { useEffect, useId, useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { CircleCheck, CircleMinus, CircleX, Send, ShieldAlert } from "lucide-react";
import { Dialog } from "./Dialog";
import { TerminalBatchResults } from "./TerminalBatchResults";
import { prepareSshBatch, takeBatchRequest, type SshBatchPlan, type SshBatchResult } from "./terminalBatch";
import {
  prepareBroadcast, privilegedEndpoint, sendBroadcast, type BroadcastPlan, type BroadcastPort, type BroadcastResult, type BroadcastTarget,
} from "./terminalBroadcast";
import "./terminalBroadcastDialog.css";

const outcomes = {
  sent: { icon: CircleCheck, label: "전송됨" },
  failed: { icon: CircleX, label: "실패" },
  skipped: { icon: CircleMinus, label: "건너뜀" },
};
const isAdmin = (target: BroadcastTarget) => target.privileged || privilegedEndpoint(target.endpoint);

export function TerminalBroadcastDialog({ targets, groups, panes, ports, onClose }: {
  targets: readonly BroadcastTarget[];
  groups: readonly { id: string; name: string; ids: string[] }[];
  panes: readonly string[];
  ports: ReadonlyMap<string, BroadcastPort>;
  onClose: () => void;
}) {
  const [selection, setSelection] = useState<readonly BroadcastTarget[]>([]);
  const [groupId, setGroupId] = useState("");
  const [text, setText] = useState("");
  const [submit, setSubmit] = useState(false);
  const [plan, setPlan] = useState<BroadcastPlan | SshBatchPlan | null>(null);
  const [batch, setBatch] = useState(false);
  const [seconds, setSeconds] = useState("30");
  const [batchResults, setBatchResults] = useState<SshBatchResult[] | null>(null);
  const [completed, setCompleted] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const run = useRef<string | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<BroadcastResult[] | null>(null);
  const [error, setError] = useState("");
  const sending = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const inputId = useId();
  useEffect(() => () => {
    const runId = run.current;
    run.current = null;
    if (runId) void invoke("cancel_ssh_batch", { runId }).catch(() => {});
  }, []);
  const eligible = batch ? targets.filter(target => target.nativeSsh) : targets;
  // Never substitute a hidden sibling or silently omit a disconnected pane.
  const visibleTargets = eligible.filter(target => panes.includes(target.id) && target.available);
  const completeSplit = visibleTargets.length === panes.length;
  const shortcuts = batch ? groups.filter(group => group.ids.every(id => eligible.some(t => t.id === id))) : groups;
  // Keep closed tabs visible until explicitly deselected. Never silently shrink a reviewed set.
  const missing = selection.filter(item => !eligible.some(target => target.id === item.id));
  const rows = plan?.targets ?? [...eligible, ...missing.map(item => ({ ...item, available: false }))];
  const ids = selection.map(item => item.id);
  const selected = plan?.targets ?? rows.filter(target => ids.includes(target.id));
  const production = plan?.production ?? selected.some(target => target.environment?.trim().toUpperCase() === "PROD");
  const privileged = plan?.privileged ?? selected.some(isAdmin);
  const required = plan?.production ? "PROD" : plan?.privileged ? "ADMIN" : "";
  const unresolved = results?.filter(result => result.status !== "sent") ?? [];
  const Row = plan ? "div" : "label";

  function choose(next: readonly BroadcastTarget[], group = "") {
    setGroupId(group);
    setSelection(next);
    setError("");
  }

  function review() {
    try {
      setPlan(batch ? prepareSshBatch(targets, ids, text, Number(seconds)) : prepareBroadcast(targets, ids, text, submit));
      setAttempted(false);
      setConfirmation("");
      setError("");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "입력 대상과 명령을 확인하세요.");
    }
  }

  async function execute(reviewed: SshBatchPlan) {
    const runId = crypto.randomUUID();
    const request = takeBatchRequest(reviewed, targets, confirmation, runId);
    run.current = runId;
    setAttempted(true);
    setCompleted(null);
    setStopping(false);
    const progress = new Channel<number>(count => {
      if (run.current === runId) setCompleted(count);
    });
    try {
      const output = await invoke<SshBatchResult[]>("run_ssh_batch", { request, progress });
      setBatchResults(output);
    } finally {
      run.current = null;
    }
  }

  async function stop() {
    const runId = run.current;
    if (!runId || stopping) return;
    setStopping(true);
    try { await invoke("cancel_ssh_batch", { runId }); }
    catch {
      if (run.current !== runId) return;
      setError("중단 요청을 확인하지 못했습니다. 실행 결과를 기다리거나 다시 중단하세요.");
      setStopping(false);
    }
  }

  async function send() {
    if (!plan || attempted || results || confirmation !== required || sending.current) return;
    sending.current = true;
    setBusy(true);
    try {
      if ("timeoutSeconds" in plan) await execute(plan);
      else setResults(await sendBroadcast(plan, targets, ports, confirmation));
    } catch (reason) {
      if (batch) {
        setAttempted(true);
        setError(typeof reason === "string" ? reason : reason instanceof Error ? reason.message
          : "실행 여부를 확인할 수 없습니다. 다시 실행하기 전에 각 호스트를 확인하세요.");
      } else {
        setResults([]);
        setError("전송 여부를 확인할 수 없습니다. 다시 보내기 전에 각 터미널을 확인하세요.");
      }
    } finally {
      setConfirmation("");
      setBusy(false);
      sending.current = false;
    }
  }

  function edit(reset: boolean) {
    if (sending.current) return;
    if (reset) setText("");
    if (reset || results) setSubmit(false);
    if (!reset && results && plan) {
      choose(plan.targets.filter(target => unresolved.some(result => result.id === target.id)));
    }
    setConfirmation("");
    setPlan(null);
    setResults(null);
    setBatchResults(null);
    setAttempted(false);
    setError("");
    requestAnimationFrame(() => input.current?.focus());
  }

  function blockLines(value: string) {
    if (!["\r", "\n", "\u0085", "\u2028", "\u2029"].some(separator => value.includes(separator))) return false;
    setError("여러 줄은 함께 보낼 수 없습니다. 한 줄만 입력하세요.");
    return true;
  }

  const preview = batch ? "실행할 명령" : "전송할 내용";
  return <Dialog title={batch ? "SSH 일괄 실행" : "터미널 동시 입력"}
    className={batch ? "terminal-broadcast terminal-batch" : "terminal-broadcast"} busy={busy}
    interceptEscape onClose={() => { if (!sending.current) onClose(); }}>
    {batchResults && plan ? <TerminalBatchResults targets={plan.targets} results={batchResults} onReset={() => edit(true)} /> : <>
    {!plan && (batch || targets.some(target => target.nativeSsh)) && <div className="broadcast-modes">
      <div role="radiogroup" aria-label="입력 방식">
        {[false, true].map(mode => <label key={String(mode)}>
          <input type="radio" name="terminal-action" checked={mode === batch} onChange={() => {
            setBatch(mode); choose([]); setSubmit(false); setConfirmation("");
          }} />
          {mode ? "일괄 실행" : "동시 입력"}
        </label>)}
      </div>
      <span>{batch ? "SSH 채널을 따로 열어 호스트별 실행 결과를 받습니다." : "열려 있는 터미널에 한 줄씩 입력합니다."}</span>
    </div>}
    <div className="broadcast-summary">
      <div>
        <strong aria-live="polite">{batch ? "실행" : "입력"} 대상 {selected.length}개</strong>
        {!plan && selected.length < 2 && <span>2개 이상 선택</span>}
        {production && <strong className="broadcast-prod">운영 환경 포함</strong>}
        {privileged && <strong className="broadcast-admin">관리자 계정 추정</strong>}
        {!plan && panes.length > 1 && <button type="button" className="secondary small broadcast-visible"
          disabled={!completeSplit} onClick={() => choose(visibleTargets)}>
          분할 영역 {panes.length}개 선택
        </button>}
        {!plan && shortcuts.length > 0 && <select aria-label="가상 그룹 선택" value={groupId}
          onChange={event => {
            const group = shortcuts.find(item => item.id === event.currentTarget.value);
            if (group) choose(eligible.filter(target => group.ids.includes(target.id)), group.id);
          }}>
          <option value="" disabled>가상 그룹 선택</option>
          {shortcuts.map(group => <option key={group.id} value={group.id}>{group.name}</option>)}
        </select>}
      </div>
      {!plan && panes.length > 1 && !completeSplit && <p>현재 분할에 {batch ? "일괄 실행" : "입력"}할 수 없는 탭이 있습니다. 대상을 직접 선택하세요.</p>}
      <p><ShieldAlert size={14} aria-hidden />{batch ? "계정과 권한을 확인하세요. 현재 셸의 작업 폴더와 임시 환경변수는 이어지지 않습니다."
        : "실제 권한은 확인할 수 없습니다. 각 터미널의 계정과 프롬프트를 확인하세요."}</p>
      {batch && !plan && eligible.length !== targets.length && <p>파일 탐색을 함께 열거나 프로필 암호 또는 경유 연결로 연 SSH 탭만 사용할 수 있습니다.</p>}
      {batch && selected.length > new Set(selected.map(target => target.endpoint)).size &&
        <p>같은 계정과 호스트가 여러 번 선택됐습니다. 탭마다 한 번씩 실행합니다.</p>}
    </div>
    {rows.length ? <ul key={plan ? "review" : "select"} className="broadcast-targets" aria-label="입력 대상 목록">
      {rows.map((target, index) => {
        const checked = ids.includes(target.id);
        const result = results?.find(item => item.id === target.id);
        const outcome = result && outcomes[result.status];
        return <li key={target.id} className={checked && !plan ? "selected" : undefined}>
          <Row className="broadcast-row">
            {plan ? <span className="broadcast-number">{index + 1}</span> : <input type="checkbox" aria-label={target.label}
              aria-description={[target.endpoint, target.environment ?? "환경 미지정", target.encoding,
                isAdmin(target) && "관리자 추정", !target.available && "입력 불가"].filter(Boolean).join(" · ")}
              checked={checked} disabled={!target.available && !checked}
              onChange={() => choose(checked ? selection.filter(item => item.id !== target.id) : [...selection, target])} />}
            <span className="broadcast-host"><strong>{target.label}</strong><code>{target.endpoint}</code></span>
            <span className="broadcast-meta">
              {target.environment ? <span className={"environment " + target.environment.toLowerCase()}>{target.environment}</span>
                : <span>환경 미지정</span>}
              <span>{target.encoding}</span>
              {isAdmin(target) && <strong className="broadcast-admin">관리자 추정</strong>}
              {!target.available && <strong className="broadcast-prod">입력 불가</strong>}
            </span>
            {result && outcome && <span className={"broadcast-status " + result.status}>
              <outcome.icon size={14} aria-hidden /><span>{outcome.label}</span>
            </span>}
          </Row>
          {result && result.status !== "sent" && <p>{result.message}</p>}
        </li>;
      })}
    </ul> : <p className="broadcast-empty">열린 터미널이 없습니다.</p>}
    <div className="broadcast-content">
      {results ? <div role="status">
        <strong>전송 결과{results.length > 0 && " · " + (results.length - unresolved.length) + "개 전송됨"}</strong>
        <p>명령 실행 결과는 각 터미널에서 확인하세요. 자동으로 다시 보내지 않습니다.</p>
        {unresolved.length > 0 && unresolved.length < results.length && <p>다시 검토할 때 전송된 대상은 제외합니다.</p>}
      </div> : plan ? <>
        <div className="broadcast-caption">
          <strong>{preview}</strong>
          {"timeoutSeconds" in plan ? <strong className="broadcast-prod">즉시 실행 · 제한 시간 {plan.timeoutSeconds}초</strong>
            : plan.submit ? <strong className="broadcast-prod">Enter 포함 · 즉시 실행될 수 있습니다.</strong> : <span>Enter 제외</span>}
        </div>
        <pre aria-label={preview} tabIndex={0}>{plan.text}</pre>
      </> : <>
        <div className="broadcast-caption">
          <label htmlFor={inputId}>{batch ? "일괄 실행 명령" : "동시 입력 내용"}</label>
          <span>UTF-8 · {new TextEncoder().encode(text).byteLength.toLocaleString("ko-KR")} / 4,095바이트</span>
        </div>
        <input ref={input} id={inputId} type="text" autoComplete="off" spellCheck={false} autoCapitalize="off"
          placeholder="암호나 토큰 없이 한 줄만 입력하세요." value={text}
          onPaste={event => { if (blockLines(event.clipboardData.getData("text/plain"))) event.preventDefault(); }}
          onDrop={event => { if (blockLines(event.dataTransfer.getData("text/plain"))) event.preventDefault(); }}
          onChange={event => { setText(event.currentTarget.value); setError(""); }} />
      </>}
      {error && <p role="alert" className="form-error">{error}</p>}
    </div>
    <div className="broadcast-footer">
      {batch && busy ? <>
        <div role="status" className="batch-progress">
          <strong>{stopping ? "중단 중…" : completed === null ? "대상 확인 중…" : `실행 중 · ${completed}/${selected.length}개 완료`}</strong>
          <span>중단해도 원격 명령은 계속 실행될 수 있습니다.</span>
        </div>
        <button type="button" className="danger" disabled={completed === null || stopping} onClick={() => void stop()}>중단</button>
      </> : results ? <>
        {unresolved.length > 0 &&
          <button type="button" className="secondary" onClick={() => edit(false)}>다시 검토</button>}
        <button type="button" className="primary" onClick={() => edit(true)}>새 입력</button>
      </> : plan ? <>
        {required && !attempted && <label className="broadcast-confirm">확인 문구 <strong>{required}</strong>
          <input autoFocus type="text" aria-label="확인 문구" autoComplete="off" spellCheck={false} disabled={busy}
            onPaste={event => { if (blockLines(event.clipboardData.getData("text/plain"))) event.preventDefault(); }}
            value={confirmation} onChange={event => { setConfirmation(event.currentTarget.value); setError(""); }} />
        </label>}
        <button type="button" className="secondary" disabled={busy} onClick={() => edit(false)}>수정</button>
        <button type="button" className={required || plan.submit || batch ? "danger" : "primary"} disabled={busy || attempted || confirmation !== required}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
          onClick={event => { if (event.detail < 2) void send(); }}>
          <Send size={14} aria-hidden />{batch ? "실행" : busy ? "전송 중…" : "전송"}
        </button>
      </> : <>
        {batch ? <label>제한 시간(초)<input type="number" min={1} max={300} step={1} value={seconds}
          onChange={event => setSeconds(event.currentTarget.value)} /></label>
          : <label><input type="checkbox" checked={submit} onChange={event => setSubmit(event.currentTarget.checked)} />Enter 함께 보내기</label>}
        <button type="button" className="primary" disabled={selected.length < 2 || !text.trim()} onClick={review}>{batch ? "실행 검토" : "전송 검토"}</button>
      </>}
    </div>
    </>}
  </Dialog>;
}

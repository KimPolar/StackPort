import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CircleDot, ListOrdered, Pencil, Play, Plus, RefreshCw, Square, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { blankMacroCommand, macroShellNames, TerminalMacroStepEditor } from "./TerminalMacroStepEditor";
import {
  macroParameters, prepareMacro, validateMacro, type MacroDraft, type MacroInput, type MacroLog,
  type MacroPlan, type MacroStep, type MacroTarget, type TerminalMacro,
} from "./terminalMacros";
import "./terminalMacroDialog.css";

type View = { kind: "library" } | { kind: "edit"; input: MacroInput; original?: TerminalMacro; skipped: number }
  | { kind: "delete"; macro: TerminalMacro } | { kind: "review"; plan: MacroPlan }
  | { kind: "run"; plan: Pick<MacroPlan, "macro" | "target"> };
type Outcome = "done" | "failed" | "stopped";
const statusNames = { running: "진행 중", done: "완료", failed: "실패", stopped: "중지됨", waiting: "대기", skipped: "미실행" };
const message = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
const listMacros = () => invoke<TerminalMacro[]>("list_terminal_macros");

function Target({ target }: { target: MacroTarget }) {
  return <div className="macro-target">
    <strong>{target.label}</strong>
    {target.environment && <span className={"environment " + target.environment.toLowerCase()}>{target.environment}</span>}
    {target.privileged && <strong className="macro-privileged">관리자 추정</strong>}
    <code>{target.endpoint}</code>
    <span>{target.encoding}</span>
  </div>;
}

function Steps({ title, steps, logs, outcome }: {
  title: string;
  steps: readonly MacroStep[];
  logs?: ReadonlyMap<number, MacroLog>;
  outcome?: Outcome | null;
}) {
  const current = useRef<HTMLLIElement>(null);
  const running = logs && steps.findIndex((_, index) => logs.get(index)?.status === "running");
  useEffect(() => { current.current?.scrollIntoView({ block: "nearest" }); }, [running]);
  return <ol className="macro-steps" aria-label={title}>
    {steps.map((step, index) => {
      const entry = logs?.get(index);
      const status = entry?.status === "running" && outcome ? outcome : entry?.status ?? (outcome ? "skipped" : "waiting");
      return <li key={index} ref={index === running ? current : undefined}>
        <span className="macro-number">{index + 1}</span>
        <div>
          {step.kind === "command" ? <>
            <code>{step.text}</code> <kbd>Enter</kbd>
            {step.waitFor && <p>대기 문구 <code>{step.waitFor}</code></p>}
          </> : <kbd>{step.key}</kbd>}
          {entry?.message && <p role={status === "failed" ? "alert" : undefined}>{entry.message}</p>}
        </div>
        <span className="macro-step-status">
          {logs && <strong className={"macro-status-" + status}>{statusNames[status]}</strong>}
          <span>{entry ? entry.elapsedMs.toLocaleString("ko-KR") + "ms" : step.timeoutSeconds + "초"}</span>
        </span>
      </li>;
    })}
  </ol>;
}

function parameters(macro?: TerminalMacro) {
  try { return { fields: macro ? macroParameters(macro) : [], warning: "" }; }
  catch (reason) { return { fields: [], warning: message(reason) }; }
}

export function TerminalMacroDialog({ targets, activeId, draft, onRecord, onPlay, onClose }: {
  targets: readonly MacroTarget[];
  activeId: string;
  draft: MacroDraft | null;
  onRecord: () => void;
  onPlay: (plan: MacroPlan, confirmation: string, signal: AbortSignal, log: (entry: MacroLog) => void) => Promise<void>;
  onClose: () => void;
}) {
  const [view, setView] = useState<View>(() => draft ? { kind: "edit", ...draft } : { kind: "library" });
  const [items, setItems] = useState<TerminalMacro[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [targetId, setTargetId] = useState(activeId);
  const [values, setValues] = useState<Record<string, string>>({});
  const [confirmation, setConfirmation] = useState("");
  const [logs, setLogs] = useState(new Map<number, MacroLog>());
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [stopping, setStopping] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const playback = useRef<AbortController | null>(null);
  const confirmField = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const active = targets.find(target => target.id === activeId);
  const selected = items.find(item => item.id === selectedId) ?? items[0];
  const compatible = targets.filter(target => target.available && target.shell === selected?.shell);
  const target = compatible.find(item => item.id === targetId);
  const preview = view.kind === "library" ? selected : undefined;
  const { fields, warning } = useMemo(() => parameters(preview), [preview]);
  const plan = view.kind === "review" || view.kind === "run" ? view.plan : null;
  const recordingTarget = active?.available ? "기록 대상 · " + active.label : "기록할 수 있는 활성 탭이 없습니다.";

  useEffect(() => {
    if (view.kind !== "library") return;
    let live = true;
    listMacros().then(result => { if (live) setItems(result); }, reason => {
      if (live) setError(message(reason));
    }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [view.kind, refresh]);

  useEffect(() => () => {
    playback.current?.abort();
    playback.current = null;
  }, []);

  function library(id = selected?.id ?? "") {
    setView({ kind: "library" });
    setSelectedId(id);
    setError("");
    setConfirmation("");
    setValues({});
    setLogs(new Map());
    setItems([]);
    setLoading(true);
    setRefresh(value => value + 1);
  }

  function close() {
    if (pending.current) return;
    if (view.kind === "library" || view.kind === "run") onClose();
    else library();
  }

  function edit(macro?: TerminalMacro) {
    const input: MacroInput = macro ? { name: macro.name, shell: macro.shell, steps: macro.steps }
      : { name: "", shell: active?.shell ?? "powershell", steps: [blankMacroCommand()] };
    setValues({});
    setError("");
    setView({ kind: "edit", original: macro, input, skipped: 0 });
  }

  async function write() {
    if (pending.current || (view.kind !== "edit" && view.kind !== "delete")) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (view.kind === "delete") {
        const { id, revision } = view.macro;
        await invoke("delete_terminal_macro", { id, revision });
        library("");
      } else {
        const input = validateMacro(view.input);
        const original = view.original;
        const write = original ? { kind: "update", id: original.id, revision: original.revision, input } : { kind: "create", input };
        const saved = await invoke<TerminalMacro>("save_terminal_macro", { write });
        library(saved.id);
      }
    } catch (reason) { setError(message(reason)); }
    finally { pending.current = false; setBusy(false); }
  }

  function review() {
    if (!selected || !target) return;
    try {
      const args = Object.fromEntries(fields.map(field => [field.name,
        Object.hasOwn(values, field.name) ? values[field.name] : field.defaultValue ?? ""]));
      setView({ kind: "review", plan: prepareMacro(selected, target, args) });
      setConfirmation("");
      setValues({});
      setError("");
    } catch (reason) { setError(message(reason)); }
  }

  async function play() {
    if (view.kind !== "review" || pending.current || confirmation !== view.plan.required) return;
    const plan = view.plan;
    pending.current = true;
    const controller = new AbortController();
    playback.current = controller;
    setBusy(true);
    setStopping(false);
    setLogs(new Map());
    setOutcome(null);
    setConfirmation("");
    setError("");
    setView({ kind: "run", plan: { macro: plan.macro, target: plan.target } });
    const latest = new Map<number, MacroLog>();
    let finish: Outcome = "done";
    try {
      await onPlay(plan, confirmation, controller.signal, entry => {
        if (playback.current !== controller) return;
        latest.set(entry.index, entry);
        setLogs(new Map(latest));
      });
      if ([...latest.values()].some(entry => entry.status === "failed")) finish = "failed";
      else if ([...latest.values()].some(entry => entry.status === "stopped")) finish = "stopped";
    } catch (reason) {
      finish = "failed";
      if (!controller.signal.aborted && ![...latest.values()].some(entry => entry.message === message(reason))) {
        setError(message(reason));
      }
    } finally {
      if (playback.current === controller) {
        setOutcome(controller.signal.aborted ? "stopped" : finish);
        playback.current = null;
        pending.current = false;
        setBusy(false);
      }
    }
  }

  function guardLine(event: ClipboardEvent | DragEvent) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    const text = data.getData("text/plain");
    if (["\r", "\n", "\u2028", "\u2029"].some(separator => text.includes(separator))) {
      event.preventDefault();
      setError("여러 줄을 한 번에 입력할 수 없습니다. 명령마다 단계를 추가하세요.");
    }
  }

  const title = view.kind === "library" ? "터미널 매크로" : view.kind === "edit" ? (view.original ? "매크로 편집" : "새 매크로")
    : view.kind === "delete" ? "매크로 삭제" : view.kind === "review" ? "매크로 재생 검토" : "매크로 재생 기록";
  return <Dialog key={view.kind} title={title} className={"terminal-macro macro-" + view.kind +
    (view.kind === "library" && !selected ? " macro-empty" : "")}
    busy={busy} interceptEscape onClose={close}
    initialFocus={view.kind === "delete" ? cancel : view.kind === "review" && view.plan.required ? confirmField : undefined}>
    {view.kind === "library" ? <>
      <div className="macro-bar">
        <span>개인 매크로 {items.length}개</span>
        <button type="button" className="icon-button" title="새로 고침" aria-label="새로 고침" disabled={loading}
          onClick={() => library()}><RefreshCw size={14} aria-hidden /></button>
        <button type="button" className="secondary small" disabled={!active?.available} onClick={onRecord}
          title={recordingTarget} aria-description={recordingTarget}>
          <CircleDot size={14} aria-hidden />기록 시작
        </button>
        <button type="button" className="primary small" disabled={loading} onClick={() => edit()}>
          <Plus size={14} aria-hidden />새 매크로
        </button>
      </div>
      {selected ? <div className="macro-layout">
        <ul className="macro-list" aria-label="매크로 목록">{items.map(item => <li key={item.id}>
          <button type="button" aria-label={item.name} aria-pressed={item.id === selected.id}
            onClick={() => { if (item.id !== selected.id) { setSelectedId(item.id); setValues({}); setError(""); } }}>
            <strong>{item.name}</strong>
            <small>{macroShellNames[item.shell]} · {item.steps.length}단계</small>
          </button>
        </li>)}</ul>
        <div key={selected.id} className="macro-detail" onPaste={guardLine} onDrop={guardLine}>
          <div className="macro-actions">
            <h3>{selected.name}</h3>
            <button type="button" className="secondary small" onClick={() => edit(selected)}><Pencil size={13} aria-hidden />편집</button>
            <button type="button" className="icon-button macro-delete" aria-label="삭제" title="삭제"
              onClick={() => { setView({ kind: "delete", macro: selected }); setError(""); setValues({}); }}><Trash2 size={15} aria-hidden /></button>
          </div>
          <label className="macro-picker">재생 대상
            <select value={target?.id ?? ""} onChange={event => { setTargetId(event.target.value); setValues({}); setError(""); }}>
              <option value="">{macroShellNames[selected.shell]} {compatible.length ? "탭 선택" : "탭을 먼저 여세요"}</option>
              {compatible.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </label>
          {target && <Target target={target} />}
          {fields.length > 0 && <>
            <div className="macro-variables">{fields.map(({ name, defaultValue }) => <label key={name}>
              <span>{name}</span>
              <input autoComplete="off" spellCheck={false} aria-label={name} placeholder={defaultValue === undefined ? "필수" : undefined}
                value={Object.hasOwn(values, name) ? values[name] : defaultValue ?? ""}
                onChange={event => { setValues({ ...values, [name]: event.target.value }); setError(""); }} />
            </label>)}</div>
            <p className="macro-hint">입력한 변수 값은 저장하지 않습니다. 암호나 토큰은 입력하지 마세요.</p>
          </>}
          <Steps title="매크로 단계" steps={selected.steps} />
        </div>
      </div> : <div className="macro-first" role="status">
        <ListOrdered size={22} aria-hidden />
        <div><strong>{loading ? "매크로를 불러오는 중…" : error ? "목록을 불러오지 못했습니다." : "저장한 매크로가 없습니다"}</strong>
          {!loading && !error && <p>현재 탭에서 명령을 기록하거나 단계를 직접 추가하세요.</p>}
        </div>
      </div>}
    </> : view.kind === "edit" ? <div className="macro-body" onPaste={guardLine} onDrop={guardLine}>
      <fieldset disabled={busy}>
        <TerminalMacroStepEditor input={view.input} skipped={view.skipped}
          onChange={input => { setView({ ...view, input }); setError(""); }} />
      </fieldset>
    </div> : view.kind === "delete" ? <div className="macro-body">
      <p><strong>{view.macro.name}</strong> 매크로를 삭제할까요? 삭제하면 복구할 수 없습니다.</p>
    </div> : plan && <div className="macro-body">
      <h3>{plan.macro.name} · {plan.macro.steps.length}단계</h3>
      <Target target={plan.target} />
      {view.kind === "review" ? <>
        <p className="macro-caution">{view.plan.required === "PROD" ? "운영 환경입니다. " : ""}실제 권한은 확인할 수 없습니다.
          {" "}명령마다 Enter를 보내므로 대상과 내용을 확인하세요.</p>
        <p className="macro-hint">새 프롬프트를 기다리다 오류를 감지하거나 시간이 초과되면 멈춥니다. 셸에 따라 일부 오류는 감지할 수 없습니다.</p>
        <Steps title="실행할 단계" steps={view.plan.steps} />
      </> : <>
        <p className="macro-hint">중지해도 이미 보낸 명령은 계속 실행될 수 있습니다.</p>
        <Steps title="단계별 재생 기록" steps={plan.macro.steps} logs={logs} outcome={outcome} />
      </>}
    </div>}
    {(error || warning) && <p role="alert" className="macro-error">{error || warning}</p>}
    <div className="macro-footer">
      {view.kind === "library" ? <>
        <div className="macro-record">
          <strong>{selected ? (target ? "재생 대상 · " + target.label : "재생할 탭을 선택하세요.") : recordingTarget}</strong>
          <p>{selected ? "대상과 명령을 검토한 뒤 재생할 수 있습니다." :
            "Enter로 입력한 명령을 기록합니다. 민감한 값과 여러 줄 입력은 제외합니다."}</p>
        </div>
        {selected && <button type="button" className="primary" disabled={!target || !!warning} onClick={review}>
          <Play size={14} aria-hidden />재생 검토
        </button>}
      </> : view.kind === "edit" || view.kind === "delete" ? <>
        {view.kind === "edit" && <p className="macro-secret-notice">원문이 저장됩니다. 암호나 토큰은 빼세요.</p>}
        <button type="button" className="secondary" disabled={busy} ref={cancel} onClick={close}>취소</button>
        <button type="button" className={view.kind === "edit" ? "primary" : "danger"} disabled={busy}
          onClick={() => void write()}>{view.kind === "edit" ? "저장" : "삭제"}</button>
      </> : view.kind === "review" ? <>
        {view.plan.required && <label className="macro-confirm">확인 문구 <strong>{view.plan.required}</strong>
          <input aria-label="확인 문구" ref={confirmField} autoComplete="off" value={confirmation} spellCheck={false}
            onPaste={guardLine} onDrop={guardLine} onChange={event => { setConfirmation(event.target.value); setError(""); }} />
        </label>}
        <button type="button" className="secondary" onClick={close}>취소</button>
        <button type="button" className={view.plan.required ? "danger" : "primary"} disabled={confirmation !== view.plan.required}
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
          onClick={event => { if (event.detail < 2) void play(); }}><Play size={14} aria-hidden />재생</button>
      </> : <>
        <strong role="status">{outcome ? "재생 " + statusNames[outcome] : stopping ? "중지하는 중…" : "재생 중…"}
          {" · "}{[...logs.values()].filter(entry => entry.status === "done").length} / {view.plan.macro.steps.length}단계
        </strong>
        {outcome ? <button type="button" className="secondary" onClick={() => library()}>목록으로</button>
          : <button type="button" className="danger" disabled={stopping}
            onClick={() => { setStopping(true); playback.current?.abort(); }}><Square size={13} aria-hidden />중지</button>}
      </>}
    </div>
  </Dialog>;
}

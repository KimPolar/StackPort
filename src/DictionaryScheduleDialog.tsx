import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Dialog } from "./Dialog";
import { dictionaryFormats, type DictionaryFormat } from "./dictionaryFormat";
import { displayFilePath } from "./fileBrowse";
import type { RelationalEngine } from "./catalogPalette";
import "./dictionarySchedule.css";

type Calendar = { expression: string; time_zone: string; excluded_dates: string[] };
type Cadence = { kind: "once"; start_at: number } | { kind: "interval"; start_at: number; minutes: number }
  | { kind: "calendar"; calendar: Calendar };
type Settings = { name: string; object: string | null; directory: string; format: DictionaryFormat; cadence: Cadence };
type Plan = { id: string; revision: number; settings: Settings; next_at: number | null; requires_review: boolean; scope_name: string | null };
type Run = { id: string; scheduled_at: number | null; started_at: number; status: keyof typeof runStatus; cancel_requested: boolean;
  path: string; objects: number | null; size_bytes: number | null; message: string | null };
type Draft = Omit<Settings, "cadence"> & { mode: Cadence["kind"]; start: string; minutes: string; expression: string; zone: string; excluded: string };
type Occurrence = { at: number; local_time: string };
type NetworkSource = {
  request: { engine: "postgres"; session_id: string; schema: number }
    | { engine: "mysql"; session_id: string; database: string }
    | { engine: RelationalEngine; session_id: string; schema: string };
  scopeName: string;
  engineLabel: string;
};

const tunnelScheduleNote = "Windows에 저장한 암호로 다시 연결합니다. SSH 연결에서 만든 예약은 같은 SSH 터널을 실행 중이어야 처리됩니다.";
const networkScheduleNote: Record<NetworkSource["request"]["engine"], string> = {
  postgres: tunnelScheduleNote,
  mysql: tunnelScheduleNote,
  sql_server: "SQL 로그인은 Windows에 저장한 암호를 사용합니다. Windows 통합 인증은 현재 Windows 계정으로 접속합니다.",
  oracle: "Windows에 저장한 Oracle 암호로 다시 연결합니다.",
  snowflake: "Windows에 저장한 토큰으로 다시 연결합니다. 역할과 웨어하우스는 예약을 저장할 때 사용한 값과 일치해야 합니다.",
};

const runStatus = { running: "실행 중", succeeded: "저장 완료", failed: "실패", cancelled: "취소됨", interrupted: "완료 확인 필요", skipped: "건너뜀" };
const number = new Intl.NumberFormat("ko-KR");

function localInput(seconds: number) {
  const date = new Date(seconds * 1000);
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function draftFor(plan: Plan | null, object: string | null, format: DictionaryFormat): Draft {
  const settings = plan?.settings;
  const cadence = settings?.cadence;
  const calendar = cadence?.kind === "calendar" ? cadence.calendar : null;
  const soon = Math.floor(Date.now() / 1000) + 120;
  const start = cadence && cadence.kind !== "calendar" && cadence.start_at > soon - 120 ? cadence.start_at
    : plan?.next_at && plan.next_at > soon - 120 ? plan.next_at : soon;
  return {
    name: settings?.name ?? "데이터 사전", object: settings ? settings.object : object,
    directory: displayFilePath(settings?.directory ?? ""), format: settings?.format ?? format, mode: cadence?.kind ?? "once", start: localInput(start),
    minutes: cadence?.kind === "interval" ? String(cadence.minutes) : "1440", expression: calendar?.expression ?? "0 9 * * MON",
    zone: calendar?.time_zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC", excluded: calendar?.excluded_dates.join("\n") ?? "",
  };
}

function calendarInput(draft: Draft): Calendar {
  return { expression: draft.expression.trim(), time_zone: draft.zone.trim(), excluded_dates: draft.excluded.split(/[\n,]/).map(item => item.trim()).filter(Boolean) };
}

function settingsInput(draft: Draft): Settings {
  const base = { name: draft.name.trim(), object: draft.object, directory: draft.directory.trim(), format: draft.format };
  if (draft.mode === "calendar") return { ...base, cadence: { kind: "calendar", calendar: calendarInput(draft) } };
  const start = Date.parse(draft.start) / 1000;
  if (!Number.isFinite(start) || localInput(start) !== (draft.start.length === 16 ? draft.start + ":00" : draft.start)) {
    throw new Error("이 장치에서 실행할 수 있는 날짜와 시각을 입력하세요.");
  }
  return { ...base, cadence: draft.mode === "interval" ? { kind: "interval", start_at: start, minutes: Number(draft.minutes) }
    : { kind: "once", start_at: start } };
}

function formatTime(at: number, timeZone?: string) {
  return new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium", timeZone }).format(at * 1000);
}

export function DictionaryScheduleDialog({ profile, object, format, connection, onClose, onBusy }: {
  profile: { id: string; name: string; environment: string }; object: string | null; format: DictionaryFormat;
  connection?: NetworkSource; onClose: () => void; onBusy?: (value: boolean) => void;
}) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [selected, setSelected] = useState("");
  const [revision, setRevision] = useState<number | null>(null);
  const [draft, setDraft] = useState(() => draftFor(null, object, format));
  const [dirty, setDirty] = useState(false);
  const [history, setHistory] = useState<{ id: string; runs: Run[] } | null>(null);
  const [preview, setPreview] = useState<Occurrence[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState("");
  const pending = useRef(false);
  const plan = plans?.find(item => item.id === selected);
  const engine = connection?.request.engine ?? "sqlite";
  const otherScope = Boolean(plan && plan.scope_name !== (connection?.scopeName ?? null));
  const stale = Boolean(selected && plan?.revision !== revision);
  const runs = history?.id === selected ? history.runs : null;
  const scopeOptions = Array.from(new Set([draft.object, object, plan?.settings.object])).filter((value): value is string => typeof value === "string");

  useEffect(() => {
    let live = true;
    function refresh() {
      void invoke<Plan[]>("dictionary_plans", { profileId: profile.id, engine }).then(result => {
        if (live) setPlans(result);
      }).catch(reason => { if (live) setError(String(reason)); });
    }
    refresh();
    const finished = listen("dictionary-run-finished", refresh).catch(() => undefined);
    return () => { live = false; void finished.then(unlisten => unlisten?.()); };
  }, [profile.id, engine]);

  useEffect(() => {
    if (!selected) return;
    let live = true;
    let timer: number;
    async function refresh() {
      try {
        const runs = await invoke<Run[]>("dictionary_runs", { id: selected });
        if (live) setHistory({ id: selected, runs });
      } catch (reason) {
        if (live) setError(String(reason));
      } finally {
        if (live) timer = window.setTimeout(refresh, 1200);
      }
    }
    void refresh();
    return () => { live = false; window.clearTimeout(timer); };
  }, [selected]);

  function clearFeedback() { setError(""); setNotice(""); setPreview([]); }

  function select(id: string) {
    const choice = plans?.find(plan => plan.id === id) ?? null;
    setSelected(id);
    setRevision(choice?.revision ?? null);
    setDraft(draftFor(choice, object, format));
    setDirty(false);
    clearFeedback();
  }

  function change<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(current => ({ ...current, [key]: value }));
    setDirty(true);
    clearFeedback();
  }

  async function perform(action: string, execute: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(action);
    onBusy?.(true);
    setError(""); setNotice("");
    try { await execute(); }
    catch (reason) { setError(String(reason)); }
    finally { pending.current = false; setBusy(""); onBusy?.(false); }
  }

  async function save() {
    if (stale) throw new Error("저장된 예약이 바뀌었습니다. 설정을 다시 불러오세요.");
    const saved = await invoke<Plan>("save_dictionary_plan", { source: connection?.request ?? { engine: "sqlite", profile_id: profile.id },
      previous: selected ? [selected, revision] : null, settings: settingsInput(draft) });
    setPlans(current => [...(current ?? []).filter(item => item.id !== saved.id), saved]);
    setSelected(saved.id);
    setRevision(saved.revision);
    setDraft(draftFor(saved, object, format));
    setDirty(false);
    setPreview([]);
    setNotice("예약을 저장했습니다.");
  }

  async function pause(target: Plan) {
    await invoke("pause_dictionary_plan", { id: target.id, revision: target.revision });
    const refreshed = await invoke<Plan[]>("dictionary_plans", { profileId: profile.id, engine });
    setPlans(refreshed);
    setRevision(refreshed.find(item => item.id === target.id)?.revision ?? null);
    setNotice("예약을 일시 중지했습니다.");
  }

  async function reload() {
    const refreshed = await invoke<Plan[]>("dictionary_plans", { profileId: profile.id, engine });
    const current = refreshed.find(item => item.id === selected) ?? null;
    setPlans(refreshed);
    setSelected(current?.id ?? "");
    setRevision(current?.revision ?? null);
    setDraft(draftFor(current, object, format));
    setDirty(false);
    setPreview([]);
  }

  async function runNow(target: Plan) {
    const run = await invoke<Run>("run_dictionary_plan", { id: target.id, revision: target.revision });
    setHistory({ id: target.id, runs: await invoke<Run[]>("dictionary_runs", { id: target.id }) });
    if (run.status === "failed") setError(run.message ?? "데이터 사전을 저장할 수 없습니다.");
    else setNotice(runStatus[run.status]);
  }

  async function cancel(run: Run) {
    try {
      const accepted = await invoke<boolean>("cancel_dictionary_run", { id: run.id });
      if (!accepted) return;
      setHistory(current => current && ({ ...current, runs: current.runs.map(item => item.id === run.id ? { ...item, cancel_requested: true } : item) }));
    } catch (reason) { setError(String(reason)); }
  }

  const timeZone = plan?.settings.cadence.kind === "calendar" ? plan.settings.cadence.calendar.time_zone : undefined;
  const when = plan?.requires_review ? "설정 검토 필요" : plan?.next_at ? formatTime(plan.next_at, timeZone) : "예약 없음";
  return <Dialog title={`${connection?.engineLabel ?? "SQLite"} 데이터 사전 예약`} className="dictionary-schedule-dialog" onClose={onClose} busy={Boolean(busy)}>
    <form onSubmit={event => { event.preventDefault(); void perform("save", save); }}>
      <p className="form-note"><strong>{profile.name}</strong> · {profile.environment}{connection && ` · ${plan?.scope_name ?? connection.scopeName}`}</p>
      <label className="field">저장된 예약<select value={selected} disabled={Boolean(busy) || plans === null} onChange={event => select(event.target.value)}>
        <option value="">새 예약</option>
        {plans?.map(item => <option value={item.id} key={item.id}>{item.settings.name} · {item.scope_name ? `${item.scope_name} · ` : ""}{item.settings.object ?? "전체 스키마"}</option>)}
      </select></label>
      <div className="backup-plan-fields">
        <label className="field">예약 이름<input required maxLength={80} value={draft.name} disabled={Boolean(busy)} onChange={event => change("name", event.target.value)} /></label>
        <label className="field">문서 범위<select value={draft.object === null ? "" : `object:${draft.object}`} disabled={Boolean(busy)}
          onChange={event => change("object", event.target.value ? event.target.value.slice(7) : null)}>
          <option value="">전체 테이블과 뷰</option>
          {scopeOptions.map(name => <option value={`object:${name}`} key={name}>선택한 객체 · {name || "(빈 이름)"}</option>)}
        </select></label>
        <label className="field">파일 형식<select value={draft.format} disabled={Boolean(busy)} onChange={event => change("format", event.target.value as DictionaryFormat)}>
          {Object.entries(dictionaryFormats).map(([key, item]) => <option key={key} value={key}>{item.label} (.{item.extension})</option>)}
        </select></label>
      </div>
      <div className="field">
        <label htmlFor="dictionary-schedule-directory">저장 폴더</label>
        <div className="file-input">
          <input id="dictionary-schedule-directory" required placeholder="기존 폴더의 절대 경로" value={draft.directory} disabled={Boolean(busy)}
            onChange={event => change("directory", event.target.value)} />
          <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => void perform("folder", async () => {
            const directory = await invoke<string | null>("choose_dictionary_directory");
            if (directory !== null) change("directory", directory);
          })}>찾아보기</button>
        </div>
      </div>
      <div className="backup-plan-fields">
        <label className="field">실행 주기<select value={draft.mode} disabled={Boolean(busy)} onChange={event => change("mode", event.target.value as Draft["mode"])}>
          <option value="once">한 번</option><option value="interval">일정 간격으로 반복</option><option value="calendar">달력 일정 (cron)</option>
        </select></label>
        {draft.mode !== "calendar" && <label className="field">첫 실행 (이 장치 시각)<input required type="datetime-local" step={1} value={draft.start}
          disabled={Boolean(busy)} onChange={event => change("start", event.target.value)} /></label>}
        {draft.mode === "interval" && <label className="field">간격 (분)<input type="number" min={1} max={43_200} required value={draft.minutes}
          disabled={Boolean(busy)} onChange={event => change("minutes", event.target.value)} /></label>}
      </div>
      {draft.mode === "calendar" && <>
        <div className="backup-plan-fields">
          <label className="field">Cron 식<input required maxLength={160} value={draft.expression} disabled={Boolean(busy)} onChange={event => change("expression", event.target.value)} /></label>
          <label className="field">예약 시간대<input required maxLength={80} value={draft.zone} disabled={Boolean(busy)} onChange={event => change("zone", event.target.value)} /></label>
        </div>
        <label className="field">제외 날짜 (선택)<textarea rows={2} maxLength={4400} placeholder="YYYY-MM-DD" value={draft.excluded} disabled={Boolean(busy)}
          onChange={event => change("excluded", event.target.value)} /></label>
        <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => void perform("preview", async () => {
          setPreview(await invoke<Occurrence[]>("preview_backup_calendar", { input: calendarInput(draft) }));
        })}>일정 미리보기</button>
        {preview.length > 0 && <ul aria-label="다음 실행 시각" className="form-note">{preview.map(item => <li key={item.at}>{item.local_time}</li>)}</ul>}
      </>}
      <p className="form-note">앱이 열려 있을 때 현재 구조를 새 파일로 저장합니다. 앱을 닫은 동안 놓친 예약은 다시 열 때 한 번 처리합니다.</p>
      {connection && <p className="form-note">{networkScheduleNote[connection.request.engine]}</p>}
      {otherScope && <p className="form-note">설정을 수정하려면 이 예약의 스키마나 데이터베이스를 여세요.</p>}
      {plan && <p className="form-note"><strong>다음 실행</strong> · {when}{plan.next_at && timeZone && !plan.requires_review ? ` · ${timeZone}` : ""}</p>}
      {stale && <p className="form-error" role="alert">저장된 예약이 바뀌었습니다. 설정을 다시 불러오세요.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="form-note" role="status">{notice}</p>}
      <div className="dialog-actions">
        {selected && <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void perform("reload", reload)}>다시 불러오기</button>}
        {plan && <button type="button" className="secondary" disabled={Boolean(busy) || dirty || stale || plan.requires_review}
          onClick={() => void perform("run", () => runNow(plan))}>지금 실행</button>}
        {plan?.next_at && <button type="button" className="secondary" disabled={Boolean(busy) || dirty || stale}
          onClick={() => void perform("pause", () => pause(plan))}>예약 일시 중지</button>}
        <button type="submit" className="primary" disabled={Boolean(busy) || plans === null || stale || otherScope}>{busy === "save" ? "저장 중…" : "예약 저장"}</button>
      </div>
    </form>
    {plan && <section className="dictionary-run-history" aria-label="데이터 사전 실행 이력">
      <h3>실행 이력</h3>
      {runs?.length === 0 && <p className="form-note">아직 실행한 기록이 없습니다.</p>}
      {runs?.map(run => <details key={run.id} open={run.status === "running" ? true : undefined}>
        <summary>{runStatus[run.status]} · {run.scheduled_at === null ? "수동 실행" : "예약 실행"} · {formatTime(run.started_at)}</summary>
        {run.objects !== null && run.size_bytes !== null && <p>객체 {number.format(run.objects)}개 · {number.format(run.size_bytes)} bytes</p>}
        {run.path && <p>{displayFilePath(run.path)}</p>}
        {run.message && <p>{run.message}</p>}
        {run.status === "running" && <button type="button" className="secondary small" disabled={run.cancel_requested} onClick={() => void cancel(run)}>
          {run.cancel_requested ? "취소 요청됨" : "실행 취소"}
        </button>}
      </details>)}
    </section>}
  </Dialog>;
}

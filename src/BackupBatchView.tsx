import { useEffect, useId, useImperativeHandle, useRef, useState, type FormEvent, type Ref } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { ChevronDown, LayoutTemplate, Plus, Settings2 } from "lucide-react";
import { backupRunStatus, formatBackupTime, type BackupRun } from "./BackupPlanDialog";
import { BackupBatchTemplateDialog, type BackupBatchTemplate, type BackupBatchTemplateLocation, type BatchPrefix } from "./BackupBatchTemplateDialog";
import { BackupWorkspaceVariablesDialog, backupVariableName, formatBackupVariables, parseBackupVariables, type BackupVariables } from "./BackupWorkspaceVariablesDialog";
import { displayFilePath } from "./fileBrowse";
import { BackupWebhookDialog } from "./BackupWebhookDialog";
import { BackupEmailDialog } from "./BackupEmailDialog";
import { BackupBatchPreviewPanel, type BackupBatchPreview } from "./BackupBatchPreview";
import type { DatabaseConnectionRef } from "./DatabaseFolderDialog";
import { databaseEngineLabels as engineLabels } from "./databaseCatalog";
import { Dialog } from "./Dialog";

type Plan = {
  profile_id: string; revision: number; project_id: string; project_name: string; profile_name: string;
  engine: string; environment: string; requires_review: boolean; requires_desktop_tunnel: boolean;
};
export type BackupBatchConnection = DatabaseConnectionRef & { name: string };
type BackupBatchSelection = { projectId: string; connections: BackupBatchConnection[] };
export type BackupBatchStart =
  | { kind: "template"; location: BackupBatchTemplateLocation | null }
  | ({ kind: "selection" } & BackupBatchSelection);
export type BackupBatchHandle = {
  openTemplates: (location: BackupBatchTemplateLocation | null) => void;
  hasPendingBatch: boolean;
};
type Summary = {
  id: string; name: string; status: keyof typeof batchStatus; cancel_requested: boolean;
  started_at: number; finished_at: number | null; item_count: number; succeeded_count: number;
  max_parallelism: number;
  not_selected_count: number;
};
type ItemStatus = BackupRun["status"] | "pending" | "rejected";
type RequiredOutcome = "succeeded" | "failed";
type Delivery = { status: keyof typeof deliveryStatus; message: string | null };
type Batch = Summary & { source_batch_id: string | null; resumed_batch_id: string | null; resolved_variables: BackupVariables;
  retry_failed_steps: boolean;
  webhook: (Delivery & { http_status: number | null }) | null; email: Delivery | null; items: {
  position: number; profile_id: string; profile_name: string; project_name: string; engine: string; environment: string;
  plan_revision: number; status: ItemStatus; message: string | null; depends_on: string[]; on_failure_of: string[];
  branch_not_selected: boolean; resumable: boolean;
  run_id: string | null; effective_prefix: string | null;
  retry_at: number | null; retry_limit: number; retry_delay_minutes: number;
  attempts: { attempt: number; run_id: string; status: BackupRun["status"]; started_at: number; finished_at: number | null; message: string | null }[];
  output: { path: string; size_bytes: string | null; sha256: string | null; server: boolean } | null;
}[] };
type Page = { entries: Summary[]; next_before: number | null };

const batchStatus = { running: "실행 중", succeeded: "성공", partial_success: "부분 성공", failed: "실패", cancelled: "중단됨", interrupted: "완료 확인 필요" };
const itemStatus = { ...backupRunStatus, pending: "대기", rejected: "시작 실패" };
const deliveryStatus = { pending: "전송 대기", sending: "전송 중", delivered: "전송 완료", failed: "전송 실패", unknown: "수신 확인 필요", skipped: "전송 건너뜀" };
const limit = 32;

type BatchDraft = {
  name?: string; max_parallelism?: number; retry_failed_steps?: boolean; variables?: BackupVariables;
  items: { profile_id: string; depends_on?: string[]; on_failure_of?: string[]; prefix?: BatchPrefix }[];
};

// Plan order matters. The order in which conditions and variables were edited does not.
function draftSignature(draft: BatchDraft) {
  return JSON.stringify([
    draft.name?.trim() ?? "", draft.max_parallelism ?? 1, draft.retry_failed_steps ?? false,
    Object.entries(draft.variables ?? {}).sort(),
    draft.items.map(item => [item.profile_id, [...item.depends_on ?? []].sort(),
      [...item.on_failure_of ?? []].sort(), Object.entries(item.prefix ?? {}).sort()]),
  ]);
}

export function BackupBatchView({ active, onFileBusy, start, onShow, ref }: {
  active: boolean; onFileBusy: (busy: boolean) => void; start?: BackupBatchStart;
  onShow: () => void; ref: Ref<BackupBatchHandle>;
}) {
  const [source, setSource] = useState<BackupBatchSelection | undefined>(start?.kind === "selection" ? start : undefined);
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [dependencies, setDependencies] = useState<Record<string, Record<string, RequiredOutcome>>>({});
  const [prefixes, setPrefixes] = useState<Record<string, BatchPrefix | undefined>>({});
  const [variableText, setVariableText] = useState("");
  const [workspaceVariablesOpen, setWorkspaceVariablesOpen] = useState(false);
  const [webhookOpen, setWebhookOpen] = useState(false);
  const [emailOpen, setEmailOpen] = useState(false);
  const [name, setName] = useState("");
  const [maxParallelism, setMaxParallelism] = useState(1);
  const [retryFailedSteps, setRetryFailedSteps] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [creating, setCreating] = useState(Boolean(source));
  const batchNameInput = useRef<HTMLInputElement>(null);
  const preparation = useRef(0);
  const [savedDraft, setSavedDraft] = useState(() => draftSignature({ items: [] }));
  const [replacement, setReplacement] = useState<BackupBatchTemplate | null>(null);
  const keepDraft = useRef<HTMLButtonElement>(null);
  const replacementDescription = useId();
  const [reviewResume, setReviewResume] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [formError, setFormError] = useState("");
  const [formNotice, setFormNotice] = useState("");
  const [settings, setSettings] = useState(false);
  const [templateLibrary, setTemplateLibrary] = useState<BackupBatchTemplateLocation | null | false>(start?.kind === "template" ? start.location : false);
  const [templateBlocked, setTemplateBlocked] = useState(false);
  const [template, setTemplate] = useState<BackupBatchTemplate | null>(null);
  const [unavailablePlans, setUnavailablePlans] = useState<string[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [preview, setPreview] = useState<{ signature: string; result: BackupBatchPreview } | null>(null);
  const [page, setPage] = useState<Page | null>(null);
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<Batch | null>(null);
  const [refresh, setRefresh] = useState(0);
  const before = cursors.at(-1) ?? null;
  const reviewed = selection.flatMap(id => plans?.find(plan => plan.profile_id === id) ?? []);
  const scopedPlans = source ? plans : null;
  const missingConnections = scopedPlans && source ? source.connections.filter(connection =>
    !scopedPlans.some(plan => plan.profile_id === connection.id && plan.engine === engineLabels[connection.engine])) : [];
  const readyCount = scopedPlans?.filter(plan => !plan.requires_review).length;
  const production = reviewed.some(plan => plan.environment === "PROD");
  const needsTemplateReview = template?.reviewed === false || unavailablePlans.length > 0;
  const missingDependency = reviewed.some(plan => Object.keys(dependencies[plan.profile_id] ?? {}).some(id => !selection.includes(id)));
  const invalidPrefix = reviewed.some(plan => {
    const prefix = prefixes[plan.profile_id];
    switch (prefix?.source) {
      case "literal": return !/^[A-Za-z0-9_-]{1,40}$/.test(prefix.value);
      case "previous_run": return dependencies[plan.profile_id]?.[prefix.profile_id] !== "succeeded";
      case "variable": return !backupVariableName.test(prefix.name);
      default: return false;
    }
  });
  const variableDraft = parseBackupVariables(variableText);
  const hasDraft = creating && (Boolean(variableDraft.error) || draftSignature(batchInput()) !== savedDraft);
  useImperativeHandle(ref, () => ({
    hasPendingBatch: submitting || hasDraft,
    openTemplates(location) {
      onShow();
      if (submitting) setTemplateBlocked(true);
      else setTemplateLibrary(location);
    },
  }), [onShow, submitting, hasDraft]);
  const canPreview = !submitting && Boolean(name.trim()) && reviewed.length >= 2 && !needsTemplateReview
    && !missingDependency && !invalidPrefix && !variableDraft.error;
  const currentPreview = creating && preview?.signature === JSON.stringify(batchInput()) ? preview.result : null;
  const detailPending = detail?.id !== selectedId || detail.status === "running"
    || detail.webhook?.status === "pending" || detail.webhook?.status === "sending"
    || detail.email?.status === "pending" || detail.email?.status === "sending";
  const resumable = detail?.items.filter(item => item.resumable) ?? [];
  const sourceId = detail?.source_batch_id;
  const resumedId = detail?.resumed_batch_id;
  const canResume = detail && detail.status !== "running" && !resumedId && resumable.length > 0;
  const resumeProduction = resumable.some(item => item.environment === "PROD");

  useEffect(() => {
    if (!source) return;
    let live = true;
    void invoke<Plan[]>("list_batch_backup_plans").then(all => {
      if (!live) return;
      const byConnection = new Map(all.filter(plan => plan.project_id === source.projectId)
        .map(plan => [`${plan.engine}:${plan.profile_id}`, plan]));
      const matches = source.connections.flatMap(connection => byConnection.get(`${engineLabels[connection.engine]}:${connection.id}`) ?? []);
      const ready = matches.filter(plan => !plan.requires_review);
      setPlans(matches);
      if (ready.length <= limit) {
        setSelection(ready.map(plan => plan.profile_id));
        setSavedDraft(draftSignature({ items: ready }));
      }
    }).catch(cause => { if (live) setFormError(String(cause)); });
    return () => { live = false; };
  }, [source]);

  useEffect(() => {
    if (!active) return;
    let live = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const next = await invoke<Page>("list_backup_batches", { before });
        if (live) { setPage(next); setHistoryError(""); }
      } catch (cause) { if (live) setHistoryError(String(cause)); }
      finally { loading = false; }
    }
    void load();
    const timer = before === null ? window.setInterval(() => void load(), 1500) : undefined;
    return () => { live = false; window.clearInterval(timer); };
  }, [active, before, refresh]);

  useEffect(() => {
    if (!active || !selectedId) return;
    let live = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const next = await invoke<Batch>("backup_batch_status", { id: selectedId });
        if (live) { setDetail(next); setDetailError(""); }
      } catch (cause) { if (live) setDetailError(String(cause)); }
      finally { loading = false; }
    }
    void load();
    const timer = detailPending ? window.setInterval(() => void load(), 1500) : undefined;
    return () => { live = false; window.clearInterval(timer); };
  }, [active, selectedId, refresh, detailPending]);

  async function prepare(loaded: BackupBatchTemplate | null = null) {
    const request = ++preparation.current;
    setSource(undefined);
    setReviewResume(false);
    setCreating(true);
    setFormError("");
    setFormNotice("");
    setPreview(null);
    setPlans(null);
    setTemplate(loaded);
    setUnavailablePlans([]);
    setSelection([]);
    setSavedDraft(draftSignature({ ...loaded?.definition, items: [] }));
    setDependencies(Object.fromEntries(loaded?.definition.items.map(item => [item.profile_id, Object.fromEntries([
      ...(item.depends_on ?? []).map(id => [id, "succeeded"] as const),
      ...(item.on_failure_of ?? []).map(id => [id, "failed"] as const),
    ])]) ?? []));
    setPrefixes(Object.fromEntries(loaded?.definition.items.map(item => [item.profile_id, item.prefix]) ?? []));
    setVariableText(formatBackupVariables(loaded?.definition.variables));
    setConfirmation("");
    setName(loaded?.definition.name ?? "");
    setMaxParallelism(loaded?.definition.max_parallelism ?? 1);
    setRetryFailedSteps(loaded?.definition.retry_failed_steps ?? false);
    try {
      const current = await invoke<Plan[]>("list_batch_backup_plans");
      if (request !== preparation.current) return;
      if (loaded) {
        const ready = new Map(current.filter(plan => !plan.requires_review).map(plan => [plan.profile_id, plan.revision]));
        const valid = loaded.definition.items.filter(plan => ready.get(plan.profile_id) === plan.revision);
        setSelection(valid.map(plan => plan.profile_id));
        setSavedDraft(draftSignature({ ...loaded.definition, items: valid }));
        setUnavailablePlans(loaded.definition.items.filter(plan => ready.get(plan.profile_id) !== plan.revision)
          .map(plan => `${plan.project_name} / ${plan.profile_name}`));
      }
      setPlans(current);
    }
    catch (cause) { if (request === preparation.current) setFormError(String(cause)); }
  }

  function editBatchFromLibrary(loaded?: BackupBatchTemplate) {
    if (submitting) return;
    setReplacement(null);
    setTemplateLibrary(false);
    if (loaded || !creating) void prepare(loaded);
    window.requestAnimationFrame(() => batchNameInput.current?.focus());
  }

  function applyTemplate(loaded: BackupBatchTemplate) {
    if (submitting) return;
    if (hasDraft) {
      setReplacement(loaded);
    } else editBatchFromLibrary(loaded);
  }

  function batchInput() {
    return { name, max_parallelism: maxParallelism, retry_failed_steps: retryFailedSteps,
      variables: variableDraft.variables, items: reviewed.map(plan => {
      const conditions = Object.entries(dependencies[plan.profile_id] ?? {});
      return { profile_id: plan.profile_id, revision: plan.revision,
        depends_on: conditions.filter(([, outcome]) => outcome === "succeeded").map(([id]) => id),
        on_failure_of: conditions.filter(([, outcome]) => outcome === "failed").map(([id]) => id),
        prefix: prefixes[plan.profile_id] };
    }) };
  }

  function planName(id: string) {
    return plans?.find(plan => plan.profile_id === id)?.profile_name ?? template?.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id;
  }

  function finishSubmission() {
    setSubmitting(false);
    setTemplateBlocked(false);
  }

  async function previewBatch() {
    if (!canPreview) return;
    const input = batchInput();
    const signature = JSON.stringify(input);
    setSubmitting(true);
    setPreview(null);
    setFormError("");
    try {
      const result = await invoke<BackupBatchPreview>("preview_backup_batch", { input });
      setPreview({ signature, result });
    } catch (cause) { setFormError(String(cause)); }
    finally { finishSubmission(); }
  }

  async function saveTemplate() {
    if (submitting || !name.trim() || reviewed.length < 2 || missingDependency || invalidPrefix || variableDraft.error) return;
    setSubmitting(true);
    setFormError("");
    setFormNotice("");
    try {
      const input = batchInput();
      const saved = await invoke<BackupBatchTemplate>("save_backup_batch_template", {
        previous: template ? [template.id, template.current_revision] : null, input,
      });
      setTemplate(saved);
      setSavedDraft(draftSignature(input));
      setUnavailablePlans([]);
      setFormNotice(`템플릿 저장 완료 · v${saved.revision}`);
    } catch (cause) { setFormError(String(cause)); }
    finally { finishSubmission(); }
  }

  function select(id: string) {
    if (id === selectedId) {
      setRefresh(value => value + 1);
      return;
    }
    setReviewResume(false);
    setDetail(null);
    setDetailError("");
    setSelectedId(id);
  }

  async function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || reviewed.length < 2 || needsTemplateReview || missingDependency || invalidPrefix || variableDraft.error || (production && confirmation !== "PROD")) return;
    await executeBatch(progress => invoke<Batch>("run_backup_batch", { input: batchInput(), confirmation, progress }), setFormError);
  }

  async function resume(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || !canResume || (resumeProduction && confirmation !== "PROD")) return;
    await executeBatch(progress => invoke<Batch>("resume_backup_batch", { sourceId: detail.id, confirmation, progress }), setDetailError);
  }

  async function executeBatch(start: (progress: Channel<string>) => Promise<Batch>, onError: (error: string) => void) {
    setSubmitting(true);
    setFormError("");
    setDetailError("");
    onFileBusy(true);
    const progress = new Channel<string>(id => {
      select(id);
      setCreating(false);
      setReviewResume(false);
      setCursors([null]);
      setRefresh(value => value + 1);
    });
    try {
      const result = await start(progress);
      setSelectedId(result.id);
      setDetail(result);
      setRefresh(value => value + 1);
      setCreating(false);
      setReviewResume(false);
      setName("");
    } catch (cause) { onError(String(cause)); }
    finally {
      progress.onmessage = () => {};
      finishSubmission();
      onFileBusy(false);
    }
  }

  async function stop(id: string) {
    setCancelling(true);
    setDetailError("");
    try {
      await invoke<boolean>("cancel_backup_batch", { id });
      setRefresh(value => value + 1);
    } catch (cause) { setDetailError(String(cause)); }
    finally { setCancelling(false); }
  }

  if (!active) return null;
  return <section className="backup-batch-view" aria-label="백업 배치">
    <header className="backup-batch-header">
      <h2>백업 배치</h2>
      <button type="button" className="backup-batch-settings-toggle" aria-expanded={settings} aria-controls="backup-batch-settings"
        onClick={() => setSettings(open => !open)}>
        <Settings2 size={14} aria-hidden /> 배치 설정 <ChevronDown size={13} aria-hidden />
      </button>
      <div className="backup-batch-toolbar">
        <button type="button" className="secondary small" aria-haspopup="dialog" disabled={submitting} onClick={() => setTemplateLibrary(null)}>
          <LayoutTemplate size={14} aria-hidden /> 배치 템플릿
        </button>
        <button type="button" className="primary small" disabled={creating || submitting} onClick={() => void prepare()}>
          <Plus size={14} aria-hidden /> 새 배치
        </button>
      </div>
    </header>
    {templateBlocked && <span className="form-note" role="status">진행 중인 작업이 끝나면 템플릿을 열 수 있습니다.</span>}
    <div id="backup-batch-settings" hidden={!settings}>
      <div className="backup-batch-toolbar" role="group" aria-label="배치 설정">
        <button type="button" className="secondary small" disabled={submitting} onClick={() => setWorkspaceVariablesOpen(true)}>작업 공간 일반 변수</button>
        <button type="button" className="secondary small" onClick={() => setWebhookOpen(true)}>백업 결과 Webhook</button>
        <button type="button" className="secondary small" onClick={() => setEmailOpen(true)}>백업 결과 이메일</button>
      </div>
    </div>
    {formError && <p className="form-error" role="alert">{formError}</p>}
    {creating && <form className="backup-batch-form" aria-label="새 백업 배치" onSubmit={event => void run(event)}>
      {template && <p className="form-note">{template.definition.name} · 템플릿 v{template.revision}{template.reviewed ? "" : " · 검토 대기"}</p>}
      {unavailablePlans.length > 0 && <p className="form-note">계획이 바뀌거나 찾을 수 없는 항목을 다시 선택하세요. {unavailablePlans.join(", ")}</p>}
      {template?.reviewed === false && <p className="form-note">계획을 확인한 뒤 새 버전으로 저장하면 실행할 수 있습니다.</p>}
      {formNotice && <p className="form-note" role="status">{formNotice}</p>}
      <label className="field">배치 이름<input ref={batchNameInput} required maxLength={80} autoFocus={Boolean(source)} value={name} onChange={event => setName(event.target.value)} /></label>
      <label className="field">배치 동시 실행 한도
        <select value={maxParallelism} disabled={submitting} onChange={event => setMaxParallelism(Number(event.target.value))}>
          <option value={1}>1개 (순차 실행)</option><option value={2}>최대 2개</option>
          <option value={3}>최대 3개</option><option value={4}>최대 4개</option>
        </select>
      </label>
      {maxParallelism > 1 && <p className="form-note">백업 계획의 작업 공간 동시 백업 한도도 함께 적용됩니다.</p>}
      <label className="files-check"><input type="checkbox" checked={retryFailedSteps} disabled={submitting}
        onChange={event => setRetryFailedSteps(event.target.checked)} /> 계획의 재시도 설정 사용</label>
      <details className="backup-history-detail">
        <summary>배치 일반 변수{variableText ? ` ${Object.keys(variableDraft.variables).length}개` : ""}</summary>
        <label className="field">배치 변수 목록<textarea rows={4} spellCheck={false} disabled={submitting}
          value={variableText} onChange={event => setVariableText(event.target.value)} /></label>
        <p className="form-note">한 줄에 NAME=value로 입력하면 이번 배치에서 작업 공간 기본값보다 우선 적용됩니다.</p>
      </details>
      {variableDraft.error && <p className="form-error" role="alert">{variableDraft.error}</p>}
      <fieldset disabled={submitting}>
        <legend>백업 계획 선택</legend>
        {source && <p className="form-note">탐색기에서 선택한 데이터베이스 연결 {source.connections.length}개</p>}
        {missingConnections.length > 0 && <details className="backup-history-detail" open>
          <summary>저장된 백업 계획이 없는 연결 {missingConnections.length}개</summary>
          <ul className="audit-list">{missingConnections.map(connection =>
            <li key={`${connection.engine}:${connection.id}`}>{connection.name}</li>)}</ul>
        </details>}
        {readyCount !== undefined && readyCount < 2 && <p className="form-note">백업 배치에는 실행 가능한 계획이 2개 이상 필요합니다.</p>}
        {readyCount !== undefined && readyCount > limit && <p className="form-note">이번 배치에서 실행할 백업 계획을 최대 {limit}개 선택하세요.</p>}
        {selection.length > 1 && <p className="form-note">선행 계획의 결과가 지정한 조건을 모두 충족하면 실행합니다.</p>}
        {missingDependency && <p className="form-error" role="alert">빠진 선행 계획을 다시 선택하거나, 해당 계획의 선행 조건을 해제하세요.</p>}
        {invalidPrefix && <p className="form-error" role="alert">접두어 설정을 확인하세요. 직접 입력은 영문·숫자·하이픈·밑줄 1~40자, 변수 이름은 영문 대문자로 시작해야 합니다. 선행 실행 ID에는 성공 후 조건이 필요합니다.</p>}
        {!plans && !formError && <p role="status">백업 계획을 불러오는 중…</p>}
        {plans?.length === 0 && <p className="form-note">연결에서 백업 계획을 저장하세요.</p>}
        {plans && plans.length > 0 && <ul className="backup-batch-plans">
          {plans.map(plan => {
            const index = selection.indexOf(plan.profile_id);
            const required = dependencies[plan.profile_id] ?? {};
            const conditionCount = Object.keys(required).length;
            const choices = [...new Set([...selection.filter(id => id !== plan.profile_id), ...Object.keys(required)])];
            const successSources = choices.filter(id => required[id] === "succeeded" && selection.includes(id));
            const prefix = prefixes[plan.profile_id];
            const updatePrefix = (value?: BatchPrefix) => setPrefixes(current => ({ ...current, [plan.profile_id]: value }));
            return <li key={plan.profile_id}>
              <label>
                <input type="checkbox" checked={index >= 0} disabled={plan.requires_review || (index < 0 && selection.length >= limit)}
                  onChange={event => setSelection(current => event.target.checked ? [...current, plan.profile_id] : current.filter(id => id !== plan.profile_id))} />
                <span><strong>{plan.profile_name}</strong>
                  <span className="form-note">{plan.project_name} · {plan.engine} · {plan.environment} · 버전 {plan.revision}
                    {plan.requires_review ? " · 계획 검토 필요" : plan.requires_desktop_tunnel ? " · SSH 터널 필요" : ""}</span>
                </span>
                {index >= 0 && <span className="form-note">선택 {index + 1}</span>}
              </label>
              {index >= 0 && choices.length > 0 && <details className="backup-batch-prerequisites">
                <summary aria-label={`${plan.profile_name} 선행 계획`}>선행 계획{conditionCount > 0 ? ` ${conditionCount}개` : ""}</summary>
                {choices.map(id => <label key={id}>
                  <span>{planName(id)}{selection.includes(id) ? "" : " · 선택되지 않음"}</span>
                  <select aria-label={`${planName(id)} 실행 조건`} value={required[id] ?? ""} onChange={event => {
                    const outcome = event.target.value as RequiredOutcome | "";
                    setDependencies(current => {
                      const updated = { ...current[plan.profile_id] };
                      if (outcome) updated[id] = outcome;
                      else delete updated[id];
                      return { ...current, [plan.profile_id]: updated };
                    });
                  }}>
                    <option value="">조건 없음</option><option value="succeeded">성공 후</option><option value="failed">실패 후</option>
                  </select>
                </label>)}
              </details>}
              {index >= 0 && <details className="backup-batch-prerequisites">
                <summary aria-label={`${plan.profile_name} 파일 이름 접두어`}>파일 이름 접두어</summary>
                <label>적용 방식<select aria-label={`${plan.profile_name} 접두어 방식`} value={prefix?.source ?? ""} onChange={event => {
                  switch (event.target.value) {
                    case "literal": updatePrefix({ source: "literal", value: "" }); break;
                    case "previous_run": updatePrefix({ source: "previous_run", profile_id: successSources[0] ?? "" }); break;
                    case "variable": updatePrefix({ source: "variable", name: "" }); break;
                    default: updatePrefix();
                  }
                }}>
                  <option value="">백업 계획 설정</option><option value="literal">직접 입력</option>
                  <option value="previous_run" disabled={!successSources.length && prefix?.source !== "previous_run"}>선행 실행 ID</option>
                  <option value="variable">일반 변수</option>
                </select></label>
                {prefix?.source === "literal" && <label>접두어<input aria-label={`${plan.profile_name} 접두어 값`} maxLength={40}
                  value={prefix.value} onChange={event => updatePrefix({ source: "literal", value: event.target.value })} /></label>}
                {prefix?.source === "previous_run" && <label>선행 백업<select aria-label={`${plan.profile_name} 접두어 선행 백업`}
                  value={prefix.profile_id} onChange={event => updatePrefix({ source: "previous_run", profile_id: event.target.value })}>
                  {!successSources.includes(prefix.profile_id) && <option value={prefix.profile_id}>선행 계획을 다시 지정하세요</option>}
                  {successSources.map(id => <option key={id} value={id}>{planName(id)}</option>)}
                </select></label>}
                {prefix?.source === "variable" && <label>변수 이름<input aria-label={`${plan.profile_name} 접두어 변수 이름`} maxLength={40}
                  value={prefix.name} onChange={event => updatePrefix({ source: "variable", name: event.target.value })} /></label>}
              </details>}
            </li>;
          })}
        </ul>}
      </fieldset>
      {currentPreview && <BackupBatchPreviewPanel preview={currentPreview} />}
      {production && <label className="field">운영 환경 확인 <input placeholder="PROD" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
      <div className="backup-batch-toolbar">
        <button type="submit" className="primary small" disabled={submitting || reviewed.length < 2 || needsTemplateReview || missingDependency || invalidPrefix || Boolean(variableDraft.error) || (production && confirmation !== "PROD")}>배치 실행</button>
        <button type="button" className="secondary small" disabled={!canPreview} onClick={() => void previewBatch()}>실행 미리보기</button>
        <button type="button" className="secondary small" disabled={submitting || !name.trim() || reviewed.length < 2 || missingDependency || invalidPrefix || Boolean(variableDraft.error)}
          onClick={() => void saveTemplate()}>{template ? "새 버전 저장" : "템플릿으로 저장"}</button>
        <button type="button" className="secondary small" disabled={submitting} onClick={() => { setCreating(false); setFormError(""); }}>닫기</button>
        <span className="form-note">{reviewed.length}개 선택</span>
      </div>
    </form>}
    {historyError && <p className="form-error" role="alert">{historyError}</p>}
    <section className="audit-card backup-batch-history" aria-label="배치 실행 기록">
      <h3>배치 실행 기록</h3>
      {!page && !historyError && <p className="audit-empty" role="status">배치 기록을 불러오는 중…</p>}
      {page?.entries.length === 0 && <p className="audit-empty">새 배치를 시작하면 여기에 실행 기록이 표시됩니다.</p>}
      {page && page.entries.length > 0 && <ul className="audit-list">
        {page.entries.map(batch => <li key={batch.id} className="backup-history-row">
          <div><strong>{batch.name}</strong><span className={`audit-outcome ${batch.status}`}>{batchStatus[batch.status]}</span>
            <p>{formatBackupTime(batch.started_at)} · {batch.succeeded_count}/{batch.item_count - batch.not_selected_count} 성공
              {batch.not_selected_count > 0 && ` · 조건 미충족 ${batch.not_selected_count}개`}</p></div>
          <button type="button" className="secondary small" aria-pressed={batch.id === selectedId} onClick={() => select(batch.id)}>항목 결과</button>
        </li>)}
      </ul>}
    </section>
    {(cursors.length > 1 || page?.next_before != null) && <div className="backup-batch-toolbar">
      <button type="button" className="secondary small" disabled={cursors.length <= 1 || !page}
        onClick={() => { setPage(null); setCursors(current => current.slice(0, -1)); }}>이전</button>
      <button type="button" className="secondary small" disabled={page?.next_before == null}
        onClick={() => { if (page?.next_before != null) { setPage(null); setCursors(current => [...current, page.next_before]); } }}>다음</button>
    </div>}
    {detailError && <p className="form-error" role="alert">{detailError}</p>}
    {selectedId && !detail && !detailError && <p role="status">배치 항목을 불러오는 중…</p>}
    {detail && <section className="audit-card" aria-label="배치 항목 결과">
      <header className="backup-batch-result-heading">
        <div><strong>{detail.name}</strong> <span aria-live="polite">{batchStatus[detail.status]}</span>
          {detail.max_parallelism > 1 && <span className="form-note"> · 동시 실행 최대 {detail.max_parallelism}개</span>}</div>
        <div className="backup-batch-toolbar">
          {sourceId && <button type="button" className="secondary small" onClick={() => select(sourceId)}>이전 배치 보기</button>}
          {resumedId && <button type="button" className="secondary small" onClick={() => select(resumedId)}>이어진 배치 보기</button>}
          {detail.status === "running" && <button type="button" className="secondary small" disabled={cancelling || detail.cancel_requested}
            onClick={() => void stop(detail.id)}>{detail.cancel_requested ? "중단 처리 중…" : "배치 중단"}</button>}
          {canResume && !reviewResume && <button type="button" className="secondary small" disabled={submitting || creating} onClick={() => {
            setReviewResume(true);
            setConfirmation("");
            setDetailError("");
          }}>미실행 항목 이어서 실행</button>}
        </div>
      </header>
      {detail.webhook && <p className="form-note backup-batch-delivery" role="status">
        Webhook {deliveryStatus[detail.webhook.status]}
        {detail.webhook.http_status !== null && ` · HTTP ${detail.webhook.http_status}`}
        {detail.webhook.message && ` · ${detail.webhook.message}`}
      </p>}
      {detail.email && <p className="form-note backup-batch-delivery" role="status">
        이메일 {deliveryStatus[detail.email.status]}
        {detail.email.message && ` · ${detail.email.message}`}
      </p>}
      {Object.keys(detail.resolved_variables).length > 0 && <details className="backup-history-detail backup-batch-variable-result">
        <summary>적용한 일반 변수</summary>
        <pre>{formatBackupVariables(detail.resolved_variables)}</pre>
      </details>}
      <ol className="audit-list">
        {detail.items.map(item => <li key={item.position} className="backup-history-entry">
          <div className="backup-history-row"><div>
            <strong>{item.profile_name}</strong><span className={`audit-outcome ${item.status === "rejected" ? "failed" : item.status}`}>
              {item.branch_not_selected ? "조건 미충족" : item.retry_at !== null ? "재시도 대기" : itemStatus[item.status]}</span>
            <p>{item.project_name} · {item.engine} · {item.environment} · 계획 버전 {item.plan_revision}</p>
            {item.depends_on.length > 0 && <p>선행 계획 · {item.depends_on.map(id => detail.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p>}
            {item.on_failure_of.length > 0 && <p>실패 시 실행 · {item.on_failure_of.map(id => detail.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p>}
          </div></div>
          {item.retry_at !== null && <p className="form-note">{formatBackupTime(item.retry_at)}부터 재시도합니다.</p>}
          {item.message && !item.branch_not_selected && <p className="backup-history-message">{item.message}</p>}
          {detail.retry_failed_steps && item.attempts.length > 0 && <details className="backup-history-detail">
            <summary>시도 이력 {item.attempts.length}건</summary>
            <ol className="audit-list">{item.attempts.map(attempt => <li key={attempt.run_id}>
              <p>{attempt.attempt}번째 시도 · {itemStatus[attempt.status]} · {formatBackupTime(attempt.started_at)}
                {attempt.finished_at !== null && ` – ${formatBackupTime(attempt.finished_at)}`}</p>
              <code>{attempt.run_id}</code>
              {attempt.message && <p className="backup-history-message">{attempt.message}</p>}
            </li>)}</ol>
          </details>}
          {item.output && <details className="backup-history-detail">
            <summary>{item.output.server ? "서버 백업 파일" : "백업 파일"}</summary>
            <dl>
              <dt>경로</dt><dd><code>{displayFilePath(item.output.path)}</code></dd>
              {item.run_id && <><dt>실행 ID</dt><dd><code>{item.run_id}</code></dd></>}
              {item.effective_prefix && <><dt>접두어</dt><dd><code>{item.effective_prefix}</code></dd></>}
              {item.output.size_bytes !== null && <><dt>크기</dt><dd>{item.output.size_bytes} 바이트</dd></>}
              {item.output.sha256 && <><dt>SHA-256</dt><dd><code>{item.output.sha256}</code></dd></>}
            </dl>
          </details>}
        </li>)}
      </ol>
    </section>}
    {canResume && reviewResume && <form className="backup-batch-form" aria-label="미실행 항목 검토" onSubmit={event => void resume(event)}>
      <p className="form-note">아래 항목을 새 배치에서 순서대로 실행합니다. 이전 배치의 결과는 기록에 남습니다.</p>
      <ol className="audit-list">
        {resumable.map(item => <li key={item.position} className="backup-history-entry">
          <strong>{item.profile_name}</strong>
          <p>{item.project_name} · {item.engine} · {item.environment} · 계획 버전 {item.plan_revision}</p>
        </li>)}
      </ol>
      {resumeProduction && <label className="field">운영 환경 확인 <input placeholder="PROD" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
      <div className="backup-batch-toolbar">
        <button type="submit" className="primary small" disabled={submitting || (resumeProduction && confirmation !== "PROD")}>이어서 실행</button>
        <button type="button" className="secondary small" disabled={submitting} onClick={() => { setReviewResume(false); setDetailError(""); }}>닫기</button>
      </div>
    </form>}
    {templateLibrary !== false && <BackupBatchTemplateDialog initialTemplate={templateLibrary ?? undefined}
      editingBatch={creating} onEditBatch={() => editBatchFromLibrary()} onClose={() => setTemplateLibrary(false)} onApply={applyTemplate} />}
    {replacement && <Dialog title="편집 중인 배치를 바꿀까요?" role="alertdialog" className="backup-template-replace"
      initialFocus={keepDraft} describedBy={replacementDescription} busy={submitting} onClose={() => setReplacement(null)}>
      <form method="dialog">
        <p className="confirm-copy" id={replacementDescription}>‘<bdi>{replacement.definition.name}</bdi>’ 템플릿을 불러오면
          현재 배치에서 저장하지 않은 변경 사항이 사라집니다.</p>
        <div className="dialog-actions">
          <button type="submit" className="secondary small" ref={keepDraft} disabled={submitting}>현재 배치 유지</button>
          <button type="button" className="danger small" disabled={submitting}
            onClick={() => editBatchFromLibrary(replacement)}>변경 사항 버리고 불러오기</button>
        </div>
      </form>
    </Dialog>}
    {workspaceVariablesOpen && <BackupWorkspaceVariablesDialog onClose={() => setWorkspaceVariablesOpen(false)} />}
    {webhookOpen && <BackupWebhookDialog onClose={() => setWebhookOpen(false)} />}
    {emailOpen && <BackupEmailDialog onClose={() => setEmailOpen(false)} />}
  </section>;
}

import { useEffect, useState, type FormEvent } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { backupRunStatus, formatBackupTime, type BackupRun } from "./BackupPlanDialog";
import { BackupBatchTemplateDialog, type BackupBatchTemplate } from "./BackupBatchTemplateDialog";

type Plan = {
  profile_id: string; revision: number; project_name: string; profile_name: string;
  engine: string; environment: string; requires_review: boolean; requires_desktop_tunnel: boolean;
};
type Summary = {
  id: string; name: string; status: keyof typeof batchStatus; cancel_requested: boolean;
  started_at: number; finished_at: number | null; item_count: number; succeeded_count: number;
  max_parallelism: number;
  not_selected_count: number;
};
type ItemStatus = BackupRun["status"] | "pending" | "rejected";
type RequiredOutcome = "succeeded" | "failed";
type Batch = Summary & { source_batch_id: string | null; resumed_batch_id: string | null; items: {
  position: number; profile_id: string; profile_name: string; project_name: string; engine: string; environment: string;
  plan_revision: number; status: ItemStatus; message: string | null; depends_on: string[]; on_failure_of: string[];
  branch_not_selected: boolean; resumable: boolean;
}[] };
type Page = { entries: Summary[]; next_before: number | null };

const batchStatus = { running: "실행 중", succeeded: "성공", partial_success: "부분 성공", failed: "실패", cancelled: "중단됨", interrupted: "완료 확인 필요" };
const itemStatus = { ...backupRunStatus, pending: "대기", rejected: "시작 실패" };
const limit = 32;

export function BackupBatchView({ onBack, onFileBusy }: { onBack: () => void; onFileBusy: (busy: boolean) => void }) {
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [selection, setSelection] = useState<string[]>([]);
  const [dependencies, setDependencies] = useState<Record<string, Record<string, RequiredOutcome>>>({});
  const [name, setName] = useState("");
  const [maxParallelism, setMaxParallelism] = useState(1);
  const [confirmation, setConfirmation] = useState("");
  const [creating, setCreating] = useState(false);
  const [reviewResume, setReviewResume] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [formError, setFormError] = useState("");
  const [formNotice, setFormNotice] = useState("");
  const [templateLibrary, setTemplateLibrary] = useState(false);
  const [template, setTemplate] = useState<BackupBatchTemplate | null>(null);
  const [unavailablePlans, setUnavailablePlans] = useState<string[]>([]);
  const [historyError, setHistoryError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [page, setPage] = useState<Page | null>(null);
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [selectedId, setSelectedId] = useState("");
  const [detail, setDetail] = useState<Batch | null>(null);
  const [refresh, setRefresh] = useState(0);
  const before = cursors.at(-1) ?? null;
  const reviewed = selection.flatMap(id => plans?.find(plan => plan.profile_id === id) ?? []);
  const production = reviewed.some(plan => plan.environment === "PROD");
  const needsTemplateReview = template?.reviewed === false || unavailablePlans.length > 0;
  const missingDependency = reviewed.some(plan => Object.keys(dependencies[plan.profile_id] ?? {}).some(id => !selection.includes(id)));
  const detailPending = detail?.id !== selectedId || detail.status === "running";
  const resumable = detail?.items.filter(item => item.resumable) ?? [];
  const sourceId = detail?.source_batch_id;
  const resumedId = detail?.resumed_batch_id;
  const canResume = detail && detail.status !== "running" && !resumedId && resumable.length > 0;
  const resumeProduction = resumable.some(item => item.environment === "PROD");

  useEffect(() => {
    let active = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const next = await invoke<Page>("list_backup_batches", { before });
        if (active) { setPage(next); setHistoryError(""); }
      } catch (cause) { if (active) setHistoryError(String(cause)); }
      finally { loading = false; }
    }
    void load();
    const timer = before === null ? window.setInterval(() => void load(), 1500) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [before, refresh]);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    let loading = false;
    async function load() {
      if (loading) return;
      loading = true;
      try {
        const next = await invoke<Batch>("backup_batch_status", { id: selectedId });
        if (active) { setDetail(next); setDetailError(""); }
      } catch (cause) { if (active) setDetailError(String(cause)); }
      finally { loading = false; }
    }
    void load();
    const timer = detailPending ? window.setInterval(() => void load(), 1500) : undefined;
    return () => { active = false; window.clearInterval(timer); };
  }, [selectedId, refresh, detailPending]);

  async function prepare(loaded: BackupBatchTemplate | null = null) {
    setReviewResume(false);
    setCreating(true);
    setFormError("");
    setFormNotice("");
    setPlans(null);
    setTemplate(loaded);
    setUnavailablePlans([]);
    setSelection([]);
    setDependencies(Object.fromEntries(loaded?.definition.items.map(item => [item.profile_id, Object.fromEntries([
      ...(item.depends_on ?? []).map(id => [id, "succeeded"] as const),
      ...(item.on_failure_of ?? []).map(id => [id, "failed"] as const),
    ])]) ?? []));
    setConfirmation("");
    setName(loaded?.definition.name ?? "");
    setMaxParallelism(loaded?.definition.max_parallelism ?? 1);
    try {
      const current = await invoke<Plan[]>("list_batch_backup_plans");
      if (loaded) {
        const ready = new Map(current.filter(plan => !plan.requires_review).map(plan => [plan.profile_id, plan.revision]));
        const valid = loaded.definition.items.filter(plan => ready.get(plan.profile_id) === plan.revision);
        setSelection(valid.map(plan => plan.profile_id));
        setUnavailablePlans(loaded.definition.items.filter(plan => ready.get(plan.profile_id) !== plan.revision)
          .map(plan => `${plan.project_name} / ${plan.profile_name}`));
      }
      setPlans(current);
    }
    catch (cause) { setFormError(String(cause)); }
  }

  function batchInput() {
    return { name, max_parallelism: maxParallelism, items: reviewed.map(plan => {
      const conditions = Object.entries(dependencies[plan.profile_id] ?? {});
      return { profile_id: plan.profile_id, revision: plan.revision,
        depends_on: conditions.filter(([, outcome]) => outcome === "succeeded").map(([id]) => id),
        on_failure_of: conditions.filter(([, outcome]) => outcome === "failed").map(([id]) => id) };
    }) };
  }

  function planName(id: string) {
    return plans?.find(plan => plan.profile_id === id)?.profile_name ?? template?.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id;
  }

  async function saveTemplate() {
    if (submitting || !name.trim() || reviewed.length < 2 || missingDependency) return;
    setSubmitting(true);
    setFormError("");
    setFormNotice("");
    try {
      const saved = await invoke<BackupBatchTemplate>("save_backup_batch_template", {
        previous: template ? [template.id, template.current_revision] : null, input: batchInput(),
      });
      setTemplate(saved);
      setUnavailablePlans([]);
      setFormNotice(`템플릿 저장 완료 · v${saved.revision}`);
    } catch (cause) { setFormError(String(cause)); }
    finally { setSubmitting(false); }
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
    if (submitting || reviewed.length < 2 || needsTemplateReview || missingDependency || (production && confirmation !== "PROD")) return;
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
      setSubmitting(false);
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

  return <section className="backup-batch-view" aria-label="백업 배치">
    <div className="backup-batch-toolbar">
      <button type="button" className="secondary small" onClick={onBack}>백업 실행 기록</button>
      <button type="button" className="primary small" disabled={creating || submitting} onClick={() => void prepare()}>새 배치</button>
      <button type="button" className="secondary small" disabled={submitting} onClick={() => setTemplateLibrary(true)}>배치 템플릿</button>
    </div>
    {formError && <p className="form-error" role="alert">{formError}</p>}
    {creating && <form className="backup-batch-form" aria-label="새 백업 배치" onSubmit={event => void run(event)}>
      {template && <p className="form-note">{template.definition.name} · 템플릿 v{template.revision}{template.reviewed ? "" : " · 검토 대기"}</p>}
      {unavailablePlans.length > 0 && <p className="form-note">계획이 바뀌거나 찾을 수 없는 항목을 다시 선택하세요. {unavailablePlans.join(", ")}</p>}
      {template?.reviewed === false && <p className="form-note">계획을 확인한 뒤 새 버전으로 저장하면 실행할 수 있습니다.</p>}
      {formNotice && <p className="form-note" role="status">{formNotice}</p>}
      <label className="field">배치 이름<input required maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
      <label className="field">배치 동시 실행 한도
        <select value={maxParallelism} disabled={submitting} onChange={event => setMaxParallelism(Number(event.target.value))}>
          <option value={1}>1개 (순차 실행)</option><option value={2}>최대 2개</option>
          <option value={3}>최대 3개</option><option value={4}>최대 4개</option>
        </select>
      </label>
      {maxParallelism > 1 && <p className="form-note">백업 계획의 작업 공간 동시 백업 한도도 함께 적용됩니다.</p>}
      <fieldset disabled={submitting}>
        <legend>백업 계획 선택</legend>
        {selection.length > 1 && <p className="form-note">선행 계획의 결과가 지정한 조건을 모두 충족하면 실행합니다.</p>}
        {missingDependency && <p className="form-error" role="alert">빠진 선행 계획을 다시 선택하거나, 해당 계획의 선행 조건을 해제하세요.</p>}
        {!plans && !formError && <p role="status">백업 계획을 불러오는 중…</p>}
        {plans?.length === 0 && <p className="form-note">연결에서 백업 계획을 저장하세요.</p>}
        {plans && plans.length > 0 && <ul className="backup-batch-plans">
          {plans.map(plan => {
            const index = selection.indexOf(plan.profile_id);
            const required = dependencies[plan.profile_id] ?? {};
            const conditionCount = Object.keys(required).length;
            const choices = [...new Set([...selection.filter(id => id !== plan.profile_id), ...Object.keys(required)])];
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
            </li>;
          })}
        </ul>}
      </fieldset>
      {production && <label className="field">운영 환경 확인 <input placeholder="PROD" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
      <div className="backup-batch-toolbar">
        <button type="submit" className="primary small" disabled={submitting || reviewed.length < 2 || needsTemplateReview || missingDependency || (production && confirmation !== "PROD")}>배치 실행</button>
        <button type="button" className="secondary small" disabled={submitting || !name.trim() || reviewed.length < 2 || missingDependency}
          onClick={() => void saveTemplate()}>{template ? "새 버전 저장" : "템플릿으로 저장"}</button>
        <button type="button" className="secondary small" disabled={submitting} onClick={() => { setCreating(false); setFormError(""); }}>닫기</button>
        <span className="form-note">{reviewed.length}개 선택</span>
      </div>
    </form>}
    {historyError && <p className="form-error" role="alert">{historyError}</p>}
    <div className="audit-card">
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
    </div>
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
      <ol className="audit-list">
        {detail.items.map(item => <li key={item.position} className="backup-history-entry">
          <div className="backup-history-row"><div>
            <strong>{item.profile_name}</strong><span className={`audit-outcome ${item.status === "rejected" ? "failed" : item.status}`}>
              {item.branch_not_selected ? "조건 미충족" : itemStatus[item.status]}</span>
            <p>{item.project_name} · {item.engine} · {item.environment} · 계획 버전 {item.plan_revision}</p>
            {item.depends_on.length > 0 && <p>선행 계획 · {item.depends_on.map(id => detail.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p>}
            {item.on_failure_of.length > 0 && <p>실패 시 실행 · {item.on_failure_of.map(id => detail.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p>}
          </div></div>
          {item.message && !item.branch_not_selected && <p className="backup-history-message">{item.message}</p>}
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
    {templateLibrary && <BackupBatchTemplateDialog onClose={() => setTemplateLibrary(false)} onApply={loaded => {
      setTemplateLibrary(false);
      void prepare(loaded);
    }} />}
  </section>;
}

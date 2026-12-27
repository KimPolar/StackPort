import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { notifyProjectItemChange } from "./useProjectItems";
import { ScopedFavoriteButton } from "./ScopedFavoriteButton";
import { Dialog } from "./Dialog";
import type { MongoProfile } from "./MongoProfileDialog";
import type { MysqlProfile } from "./MysqlProfileDialog";
import type { OracleProfile } from "./OracleProfileDialog";
import type { PostgresProfile } from "./PostgresWorkspace";
import type { RedisProfile } from "./RedisProfileDialog";
import type { SqlServerProfile } from "./SqlServerProfileDialog";
import "./backupPlanDialog.css";

type Profile = { id: string; name: string; path: string; environment: string };
type TunnelChoice = { id: string; name: string };
type BackupTunnel = TunnelChoice & { revision: number; profiles: (TunnelChoice & { revision: number })[] };
type Calendar = { expression: string; time_zone: string; excluded_dates: string[] };
type Occurrence = { at: number; local_time: string };
type OracleScope = { schema: string; name: string; path: string };
type Plan = {
  revision: number; directory: string; prefix: string; file_name_template: string; interval_minutes: number | null;
  retention_days: number; retry_limit: number; retry_delay_minutes: number; retry_attempt: number | null; timeout_seconds: number;
  next_at: number | null; next_excluded_at: number | null; retry_at: number | null; requires_review: boolean;
  tunnel: BackupTunnel | null;
  mysql_tools_directory: string | null;
  redis_tools_directory: string | null;
  redis_use_saved_password: boolean | null;
  mongo_tools_directory: string | null;
  mongo_database: string | null;
  sql_server_compression: boolean | null;
  server_review_required?: boolean;
  oracle_scope?: OracleScope | null;
  calendar: Calendar | null;
};
export type BackupRun = {
  id: string; status: "running" | "succeeded" | "failed" | "interrupted" | "cancelled" | "timed_out" | "skipped"; trigger_kind: "scheduled" | "retry" | "manual";
  can_cancel: boolean;
  cancel_requested: boolean;
  retry_attempt: number | null;
  scheduled_at: number | null; started_at: number; finished_at: number | null; expires_at: number | null;
  path: string; size_bytes: number | null; message: string | null;
  artifact: {
    sha256: string; engine_version: string; verified_at: number | null; removal_started_at: number | null;
    removed_at: number | null; owned_here: boolean; removal_supported: boolean;
  } | null;
  server_artifact?: { set_id: string; set_name: string; engine_version: string } | null;
};
type ExecutionPolicy = { revision: number; max_concurrent: number; max_supported: number };
type Snapshot = { plan: Plan | null; runs: BackupRun[]; execution_policy: ExecutionPolicy };
type ExpiredPage = { runs: BackupRun[]; next_before: number | null };
type Capacity = { directory: string; estimated_bytes: number; available_bytes: number | null };
type Validation = {
  checks: { step: keyof typeof validationSteps; status: "passed" | "warning" | "failed"; message: string }[];
  next_at: number | null; estimated_bytes: number | null; available_bytes: number | null;
  oracle_scope?: OracleScope;
};
type RemovalPreview = { token: string; path: string; size_bytes: number; sha256: string; expires_at: number };
type CredentialStatus = { supported: boolean; usable: boolean };
type Draft = {
  revision: number | null; directory: string; tools: string; prefix: string; fileNameTemplate: string; scheduled: boolean; next: string;
  mode: "once" | "periodic" | "calendar"; minutes: string; retention: string; retry: boolean;
  retryCount: string; retryMinutes: string; timeoutSeconds: string;
  expression: string; timeZone: string; excluded: string;
  tunnel: TunnelChoice | BackupTunnel | null;
  redisUseSaved: boolean; redisApproved: boolean;
  mongoDatabase: string;
  sqlServerCompression: boolean;
};
export const backupRunStatus = { running: "실행 중", succeeded: "무결성 검사 통과", failed: "실패", interrupted: "완료 확인 필요", cancelled: "취소됨", timed_out: "시간 초과", skipped: "건너뜀" };
export const backupRunTrigger = { scheduled: "예약 실행", retry: "자동 재시도", manual: "수동 실행" };
const date = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium" });
const bytes = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const validationSteps = { settings: "계획 설정", folder: "저장 폴더", source: "원본 연결", permissions: "복제 권한", tools: "백업 도구", space: "저장 공간" };
const validationStatus = { passed: "통과", warning: "확인 필요", failed: "실패" };
export const formatBackupTime = (seconds: number) => date.format(seconds * 1000);
export const formatBackupSize = (amount: number) => bytes.format(amount / 1_048_576) + " MiB";

function dateInput(seconds: number) {
  const value = new Date(seconds * 1000);
  return new Date(value.getTime() - value.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
}

function form(plan: Plan | null, displayPath: (value: string) => string, engine: string, initialTunnel: TunnelChoice | null, initialMongoDatabase: string): Draft {
  const tools = plan?.mysql_tools_directory ?? plan?.redis_tools_directory ?? plan?.mongo_tools_directory;
  return {
    revision: plan?.revision ?? null,
    directory: plan?.oracle_scope?.name ?? (plan ? displayPath(plan.directory) : ""),
    tools: tools ? displayPath(tools) : "",
    prefix: plan?.prefix ?? `${engine}-backup`,
    fileNameTemplate: plan?.file_name_template ?? "{prefix}-{utc}",
    scheduled: plan ? plan.next_at !== null || plan.next_excluded_at !== null : true,
    next: dateInput(plan?.next_at ?? Math.floor(Date.now() / 1000) + 600),
    mode: plan?.calendar ? "calendar" : plan && plan.interval_minutes === null ? "once" : "periodic",
    minutes: String(plan?.interval_minutes ?? 1440),
    expression: plan?.calendar?.expression ?? "0 2 * * *",
    timeZone: plan?.calendar?.time_zone ?? (date.resolvedOptions().timeZone || "UTC"),
    excluded: plan?.calendar?.excluded_dates.join("\n") ?? "",
    retention: String(plan?.retention_days ?? 30),
    retry: (plan?.retry_limit ?? 1) > 0,
    retryCount: String(Math.max(1, plan?.retry_limit ?? 1)),
    retryMinutes: String(plan?.retry_delay_minutes ?? 1),
    timeoutSeconds: String(plan?.timeout_seconds ?? (engine === "sqlite" ? 0 : 1800)),
    tunnel: plan ? plan.tunnel : initialTunnel,
    redisUseSaved: plan?.redis_use_saved_password ?? true,
    redisApproved: Boolean(plan && !plan.requires_review && engine === "redis"),
    mongoDatabase: plan?.mongo_database ?? initialMongoDatabase,
    sqlServerCompression: plan?.sql_server_compression ?? false,
  };
}

function calendarInput(draft: Draft): Calendar {
  return { expression: draft.expression.trim(), time_zone: draft.timeZone.trim(), excluded_dates: draft.excluded.split(/[\s,]+/).filter(Boolean) };
}

function planInput(draft: Draft) {
  const nextAt = draft.scheduled && draft.mode !== "calendar" ? Date.parse(draft.next) / 1000 : null;
  if (nextAt !== null && !Number.isSafeInteger(nextAt)) throw new Error("첫 실행 시각을 입력하세요.");
  return {
    revision: draft.revision, directory: draft.directory, prefix: draft.prefix, file_name_template: draft.fileNameTemplate,
    interval_minutes: draft.mode === "periodic" ? Number(draft.minutes) : null,
    calendar: draft.mode === "calendar" ? calendarInput(draft) : null,
    calendar_enabled: draft.mode === "calendar" && draft.scheduled,
    retention_days: Number(draft.retention), retry_limit: draft.retry ? Number(draft.retryCount) : 0,
    retry_delay_minutes: draft.retry ? Number(draft.retryMinutes) : undefined,
    timeout_seconds: Number(draft.timeoutSeconds), next_at: nextAt,
  };
}

function calendarDate(seconds: number, timeZone: string) {
  try {
    return new Intl.DateTimeFormat("ko-KR", { timeZone: timeZone.trim(), dateStyle: "medium", timeStyle: "medium" }).format(seconds * 1000) + ` (${timeZone.trim()})`;
  } catch {
    return new Date(seconds * 1000).toISOString();
  }
}

function matchesTunnel(selected: TunnelChoice | BackupTunnel, running: BackupTunnel) {
  return "revision" in selected && selected.revision === running.revision && selected.profiles.length === running.profiles.length &&
    selected.profiles.every((item, index) => item.id === running.profiles[index].id && item.revision === running.profiles[index].revision);
}

export function BackupPlanDialog({ profile, postgres, mysql, redis, mongo, sqlServer, oracle, displayPath, onClose, onFileBusy,
  preferredTunnel = null, initialMongoDatabase = "", onOpenTunnels, favoriteProjectId }: {
  profile: Profile; postgres?: PostgresProfile; mysql?: MysqlProfile; redis?: RedisProfile; mongo?: MongoProfile; sqlServer?: SqlServerProfile; oracle?: OracleProfile;
  displayPath: (value: string) => string; onClose: () => void;
  onFileBusy?: (busy: boolean) => void;
  preferredTunnel?: TunnelChoice | null; initialMongoDatabase?: string; onOpenTunnels?: () => void;
  favoriteProjectId?: string;
}) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [capacity, setCapacity] = useState<Capacity | null>(null);
  const [validation, setValidation] = useState<Validation | null>(null);
  const [preview, setPreview] = useState<Occurrence[]>([]);
  const [fileNameExample, setFileNameExample] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"save" | "run" | "folder" | "capacity" | "validate" | "preview" | "name" | "refresh" | "pause" | "file" | "history" | "policy" | "">("");
  const [cancelRequested, setCancelRequested] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [removal, setRemoval] = useState<{ run: BackupRun; preview: RemovalPreview } | null>(null);
  const [fileFeedback, setFileFeedback] = useState<{ runId: string; text: string; error: boolean } | null>(null);
  const [expiredPage, setExpiredPage] = useState<ExpiredPage | null>(null);
  const [credential, setCredential] = useState<CredentialStatus | null>(null);
  const [tunnels, setTunnels] = useState<BackupTunnel[]>([]);
  const [confirmation, setConfirmation] = useState("");
  const [oracleScope, setOracleScope] = useState<OracleScope | null>(null);
  const profileId = profile.id;
  const engine = oracle ? "oracle" : sqlServer ? "sql_server" : mongo ? "mongo" : redis ? "redis" : mysql ? "mysql" : postgres ? "postgres" : "sqlite";
  const engineLabel = oracle ? "Oracle" : sqlServer ? "SQL Server" : mongo ? "MongoDB" : redis ? "Redis" : mysql ? "MySQL · MariaDB" : postgres ? "PostgreSQL" : "SQLite";
  const serverFile = Boolean(sqlServer || oracle);
  const sizeLabel = oracle ? "원본 스키마 할당량" : sqlServer ? "원본 DB 할당량" : redis ? "Redis 사용 메모리" : "원본 크기";
  const remote = engine !== "sqlite";
  const production = remote && profile.environment === "PROD";
  const usesCredential = remote && (!redis || draft?.redisUseSaved !== false) && (!mongo || Boolean(mongo.settings.username)) &&
    (!sqlServer || sqlServer.settings.authentication === "sql_login");
  const needsCredential = usesCredential && !credential?.usable;
  const needsDatabase = Boolean((mysql && !mysql.settings.database) || (mongo && !draft?.mongoDatabase.trim()));
  const approvalMissing = production && confirmation !== "PROD";
  const scopeMissing = Boolean((redis && !draft?.redisApproved) || (oracle && !oracleScope));
  const directProfile = oracle ?? sqlServer ?? mongo ?? redis ?? mysql;
  const directTarget = directProfile ? { profileId, profileRevision: directProfile.revision, confirmation } : null;
  const selectedTunnel = draft?.tunnel;
  const runningTunnel = tunnels.find(tunnel => tunnel.id === selectedTunnel?.id);
  const reviewedTunnel = selectedTunnel && runningTunnel && matchesTunnel(selectedTunnel, runningTunnel) ? runningTunnel : null;
  const routeUnavailable = Boolean(selectedTunnel && !reviewedTunnel);
  const planTarget = directTarget ? { ...directTarget, ...(sqlServer ? { compression: draft?.sqlServerCompression } : !oracle && { tools: draft?.tools }),
    ...(redis && { useSavedPassword: draft?.redisUseSaved, includeAllDatabases: draft?.redisApproved }),
    ...(mongo && { database: draft?.mongoDatabase.trim() }),
  } : postgres ? { profile: postgres, confirmation, tunnel: reviewedTunnel } : { profileId };
  const capacityTarget = directTarget ? { ...directTarget, ...(redis && { useSavedPassword: draft?.redisUseSaved }),
    ...(mongo && { database: draft?.mongoDatabase.trim() }), ...(sqlServer && { compression: draft?.sqlServerCompression }) } :
    postgres ? { profile: postgres, tunnel: reviewedTunnel } : { profileId };

  useEffect(() => {
    let live = true;
    let loading = false;
    async function poll() {
      if (loading) return;
      loading = true;
      try {
        const [state, status, routes] = await Promise.all([
          invoke<Snapshot>(`${engine}_backup_plan`, { profileId }),
          directProfile ? invoke<CredentialStatus>(`${engine}_credential_status`, { profileId, revision: directProfile.revision }) :
            postgres ? invoke<CredentialStatus>("postgres_credential_status", { profile: postgres }) : null,
          postgres ? invoke<BackupTunnel[]>("postgres_backup_tunnel_options", { profile: postgres }) : [],
        ]);
        if (!live) return;
        setCredential(status);
        setTunnels(routes);
        setSnapshot(current => {
          if (!current) return state;
          const latestPlan = (current.plan?.revision ?? 0) > (state.plan?.revision ?? 0) ? current : state;
          const policy = current.execution_policy.revision > state.execution_policy.revision
            ? current.execution_policy : state.execution_policy;
          return { ...latestPlan, execution_policy: policy };
        });
        setDraft(current => current ?? form(state.plan, displayPath, engine, routes.find(route => route.id === preferredTunnel?.id) ?? preferredTunnel, initialMongoDatabase));
      } catch (cause) {
        if (live) setError(String(cause));
      } finally { loading = false; }
    }
    void poll();
    const timer = window.setInterval(() => void poll(), 2500);
    return () => { live = false; window.clearInterval(timer); };
  }, [profileId, displayPath, engine, postgres, directProfile, preferredTunnel, initialMongoDatabase]);

  function change<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft(current => current && { ...current, [key]: value });
    setDirty(true);
    setError("");
    setNotice("");
    setValidation(null);
    if (key === "prefix" || key === "fileNameTemplate" || key === "scheduled") setFileNameExample("");
    if (key === "directory" || key === "tunnel" || key === "redisUseSaved" || key === "mongoDatabase" || key === "sqlServerCompression") setCapacity(null);
    if (key === "directory") setOracleScope(null);
    if (key === "mode" || key === "expression" || key === "timeZone" || key === "excluded") setPreview([]);
  }

  async function perform(task: typeof busy, action: () => Promise<void>) {
    if (busy) return;
    setBusy(task);
    setError("");
    setNotice("");
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(""); }
  }

  function apply(state: Snapshot) {
    notifyProjectItemChange("backup");
    setSnapshot(state);
    setDraft(form(state.plan, displayPath, engine, tunnels.find(tunnel => tunnel.id === preferredTunnel?.id) ?? preferredTunnel, initialMongoDatabase));
    setPreview([]);
    setFileNameExample("");
    setValidation(null);
    setDirty(false);
    setOracleScope(null);
  }

  function changeConcurrency(maxConcurrent: number) {
    const policy = snapshot?.execution_policy;
    if (!policy || maxConcurrent === policy.max_concurrent) return;
    void perform("policy", async () => {
      const updated = await invoke<ExecutionPolicy>("set_backup_concurrency", { revision: policy.revision, maxConcurrent });
      setSnapshot(current => current && updated.revision >= current.execution_policy.revision
        ? { ...current, execution_policy: updated } : current);
      setNotice("작업 공간의 동시 백업 실행 한도를 저장했습니다.");
    });
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || needsCredential || needsDatabase || approvalMissing || scopeMissing || routeUnavailable) return;
    void perform("save", async () => {
      const input = planInput(draft);
      if (input.next_at !== null && input.next_at <= Date.now() / 1000) {
        throw new Error("첫 실행 시각을 현재보다 늦게 지정하세요.");
      }
      apply(await invoke<Snapshot>(`save_${engine}_backup_plan`, { ...planTarget, input, ...(oracle && { reviewed: oracleScope }) }));
      setConfirmation("");
      setNotice("백업 계획을 저장했습니다.");
    });
  }

  function validate() {
    if (!draft || routeUnavailable) return;
    void perform("validate", async () => {
      setValidation(null);
      const result = await invoke<Validation>(`validate_${engine}_backup_plan`, { ...planTarget, input: planInput(draft) });
      setValidation(result);
      if (oracle) setOracleScope(result.oracle_scope ?? null);
    });
  }

  function checkCapacity() {
    if (!draft) return;
    void perform("capacity", async () => {
      const args = { ...capacityTarget, directory: draft.directory };
      if (oracle) {
        const source = await invoke<{ scope: OracleScope; estimated_bytes: number }>("oracle_backup_source", args);
        setOracleScope(source.scope);
        setCapacity({ directory: source.scope.path, estimated_bytes: source.estimated_bytes, available_bytes: null });
      } else {
        setCapacity(await invoke<Capacity>(`${engine}_backup_capacity`, args));
      }
    });
  }

  function runNow() {
    const plan = snapshot?.plan;
    if (!plan || dirty || needsCredential || approvalMissing || routeUnavailable) return;
    void perform("run", async () => {
      const target = directTarget ?? (postgres ? { profile: postgres, confirmation } : { profileId });
      setConfirmation("");
      onFileBusy?.(true);
      try {
        const result = await invoke<BackupRun>(`run_${engine}_backup_plan`, { ...target, revision: plan.revision });
        apply(await invoke<Snapshot>(`${engine}_backup_plan`, { profileId }));
        if (result.status === "succeeded") setNotice("백업을 만들고 무결성을 확인했습니다.");
        else if (result.status === "cancelled") setNotice("백업을 취소했습니다.");
        else if (result.status === "timed_out") setNotice(result.message ?? "백업 실행 시간이 초과되었습니다.");
        else setNotice("백업 결과를 아래 실행 이력에서 확인하세요.");
      } finally { onFileBusy?.(false); }
    });
  }

  async function cancelRun(runId: string) {
    setCancelRequested(runId);
    setError("");
    try {
      if (await invoke<boolean>("cancel_backup_plan_run", { profileId, runId })) return;
      setNotice("백업이 끝났거나 파일 저장을 시작했습니다.");
    } catch (cause) {
      setError(String(cause));
    }
    setCancelRequested(null);
  }

  async function performFile(run: BackupRun, action: () => Promise<string>) {
    if (busy) return;
    setBusy("file");
    setFileFeedback(null);
    try {
      const text = await action();
      if (text) setFileFeedback({ runId: run.id, text, error: false });
    } catch (cause) {
      setFileFeedback({ runId: run.id, text: String(cause), error: true });
    } finally {
      setBusy("");
    }
  }

  function browseExpired(before: number | null) {
    void perform("history", async () => {
      const page = await invoke<ExpiredPage>("expired_sqlite_backups", { profileId, before });
      setExpiredPage(current => current && before !== null ? { ...page, runs: [...current.runs, ...page.runs] } : page);
    });
  }

  const plan = snapshot?.plan;
  const displayedOracleScope = oracleScope ?? (plan?.oracle_scope?.name === draft?.directory ? plan?.oracle_scope : null);
  const policy = snapshot?.execution_policy;
  const stale = draft && draft.revision !== (plan?.revision ?? null);
  const nextAt = plan?.next_at ? (plan.calendar ? calendarDate(plan.next_at, plan.calendar.time_zone) : formatBackupTime(plan.next_at)) : "예약 없음";
  const running = snapshot?.runs.some(run => run.status === "running");
  const awaitingExecution = plan && !plan.requires_review && !running &&
    [plan.next_at, plan.retry_at].some(at => at !== null && at <= Date.now() / 1000);
  const cancellable = snapshot?.runs.find(run => run.status === "running" && (run.can_cancel || run.cancel_requested || run.id === cancelRequested));
  const cancelling = cancellable?.cancel_requested || cancellable?.id === cancelRequested;
  const runs = expiredPage?.runs ?? snapshot?.runs ?? [];

  return <Dialog title={`${engineLabel} 백업 계획`} className="sqlite-backup-plan" onClose={onClose} busy={Boolean(busy)}>
    {!draft ? <div className="backup-run-history">
      {error ? <p className="form-error" role="alert">{error}</p> : <p className="form-note" role="status">백업 계획을 읽는 중…</p>}
    </div> : <>
      <form onSubmit={save} aria-busy={Boolean(busy)}>
        <p className="confirm-copy"><strong>{profile.name}</strong> <span className={"environment " + profile.environment.toLowerCase()}>{profile.environment}</span><br />
          {displayPath(profile.path)}</p>
        {plan && <ScopedFavoriteButton target={{ kind: "backup_plan", profile_id: profileId }} name={profile.name}
          projectId={favoriteProjectId ?? postgres?.project_id ?? mysql?.project_id ?? redis?.project_id ?? mongo?.project_id ?? sqlServer?.project_id ?? oracle?.project_id} />}
        {postgres && <>
          <label className="field">백업 연결 경로<select value={selectedTunnel?.id ?? ""} disabled={Boolean(busy)}
            onChange={event => change("tunnel", tunnels.find(tunnel => tunnel.id === event.target.value) ?? null)}>
            <option value="">직접 TLS 연결</option>
            {selectedTunnel && !runningTunnel && <option value={selectedTunnel.id} disabled>{selectedTunnel.name} · 시작 필요</option>}
            {tunnels.map(tunnel => <option key={tunnel.id} value={tunnel.id}>{tunnel.name} · {tunnel.profiles.map(item => item.name).join(" → ")}</option>)}
          </select></label>
          {routeUnavailable && <div className="postgres-recovery">
            <p className="form-note" role="status">{runningTunnel ? "현재 터널 경로를 검토하고 계획에 적용하세요." : "이 계획에 사용할 SSH 터널을 시작하세요."}</p>
            {runningTunnel ? <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => change("tunnel", runningTunnel)}>현재 SSH 경로 적용</button>
              : onOpenTunnels && <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => { onClose(); onOpenTunnels(); }}>SSH 터널 열기</button>}
          </div>}
          <p className="form-note">Windows에 저장한 암호를 사용해 전체 데이터베이스를 .backup 파일로 저장합니다. SSH 터널을 선택한 계획은 해당 경로가 실행 중이어야 합니다.</p>
        </>}
        {mysql && <>
          <p className="form-note">직접 연결과 Windows에 저장한 암호로 시작 데이터베이스의 구조와 데이터를 SQL 파일에 저장합니다.</p>
          {needsDatabase && <p className="form-note" role="status">연결 설정에서 백업할 시작 데이터베이스를 지정하세요.</p>}
          <label className="field">백업 도구 폴더<span className="file-input">
            <input required value={draft.tools} disabled={Boolean(busy)} onChange={event => change("tools", event.target.value)} />
            <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => void perform("folder", async () => {
              const path = await invoke<string | null>("choose_mysql_backup_tools");
              if (path) change("tools", path);
            })}>도구 폴더 선택</button>
          </span></label>
        </>}
        {redis && <>
          <p className="form-note">앱이 실행 중일 때 저장한 직접 연결로 Redis의 모든 논리 DB를 하나의 RDB 파일에 저장합니다.</p>
          <label className="field">백업 연결 인증<select value={draft.redisUseSaved ? "saved" : "none"} disabled={Boolean(busy)}
            onChange={event => change("redisUseSaved", event.target.value === "saved")}>
            <option value="saved">Windows에 저장한 암호</option>
            <option value="none" disabled={Boolean(redis.settings.username)}>인증 없는 서버</option>
          </select></label>
          <label className="field">Redis 검사 도구 폴더<span className="file-input">
            <input required value={draft.tools} disabled={Boolean(busy)} onChange={event => change("tools", event.target.value)} />
            <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void perform("folder", async () => {
              const path = await invoke<string | null>("choose_redis_backup_input", { tools: true });
              if (path) change("tools", path);
            })}>도구 폴더 선택</button>
          </span></label>
          <label className="files-check"><input type="checkbox" checked={draft.redisApproved} disabled={Boolean(busy)}
            onChange={event => change("redisApproved", event.target.checked)} /> 서버의 모든 논리 DB를 백업합니다.</label>
        </>}
        {mongo && <>
          <p className="form-note">앱이 실행 중일 때 지정한 데이터베이스를 압축 아카이브로 저장합니다. {usesCredential ? "Windows에 저장한 암호를 사용합니다." : "프로필 설정에 따라 인증 없이 연결합니다."}</p>
          <label className="field">백업 데이터베이스<input required maxLength={63} value={draft.mongoDatabase}
            disabled={Boolean(busy)} onChange={event => change("mongoDatabase", event.target.value)} /></label>
          <label className="field">MongoDB Database Tools 폴더<span className="file-input">
            <input required value={draft.tools} disabled={Boolean(busy)} onChange={event => change("tools", event.target.value)} />
            <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void perform("folder", async () => {
              const path = await invoke<string | null>("choose_mongo_tools_directory");
              if (path) change("tools", path);
            })}>도구 폴더 선택</button>
          </span></label>
        </>}
        {usesCredential && credential && !credential.usable && <p className="form-note" role="status">{credential.supported
          ? `${engineLabel}에 연결할 때 Windows에 암호를 저장하면 이 계획을 사용할 수 있습니다.`
          : `${engineLabel} 계획 백업에는 Windows 자격 증명 관리자가 필요합니다.`}</p>}
        {sqlServer && <>
          <p className="form-note">지정한 서버 폴더에 전체 COPY_ONLY 백업을 만들고 SQL Server에서 체크섬을 검증합니다. 서버에서 파일을 관리하세요.</p>
          <label className="files-check"><input type="checkbox" checked={draft.sqlServerCompression} disabled={Boolean(busy)}
            onChange={event => change("sqlServerCompression", event.target.checked)} /> 백업 압축</label>
        </>}
        {oracle && <p className="form-note">저장한 암호로 연결한 스키마의 구조와 데이터를 서버에 쓰고 SHA-256을 검증합니다.</p>}
        <label className="field">{oracle ? "Oracle 디렉터리 이름" : sqlServer ? "서버의 백업 폴더" : "저장 폴더"}<span className="file-input">
          <input required value={draft.directory} disabled={Boolean(busy)} onChange={event => change("directory", event.target.value)} />
          {!serverFile && <button className="secondary" type="button" disabled={Boolean(busy)} onClick={() => void perform("folder", async () => {
            const path = await invoke<string | null>("choose_backup_directory");
            if (path) change("directory", path);
          })}>폴더 선택</button>}
        </span></label>
        {displayedOracleScope && <p className="form-note">스키마 <strong>{displayedOracleScope.schema}</strong> · 서버 경로 <code>{displayedOracleScope.path}</code></p>}
        <button type="button" className="secondary small" disabled={Boolean(busy) || !draft.directory.trim() || needsCredential || needsDatabase || routeUnavailable || Boolean(directTarget && approvalMissing)}
          onClick={checkCapacity}>
          {oracle ? "대상과 용량 확인" : "용량 확인"}
        </button>
        {capacity && <p className="form-note" role="status">{remote ? sizeLabel : "예상 크기"} {formatBackupSize(capacity.estimated_bytes)}
          {capacity.available_bytes !== null && " · 사용 가능 " + formatBackupSize(capacity.available_bytes)}
          {capacity.available_bytes !== null && capacity.available_bytes < capacity.estimated_bytes && (remote ? " · 원본보다 여유 공간이 적습니다" : " · 공간 부족")}</p>}
        <div className="backup-plan-fields">
          <label className="field">파일 이름 접두어<input required maxLength={40} pattern="[A-Za-z0-9_\-]+" value={draft.prefix}
            disabled={Boolean(busy)} onChange={event => change("prefix", event.target.value)} /></label>
          <label className="field">보존 기간 (일)<input required type="number" min={1} max={3650} step={1} value={draft.retention}
            disabled={Boolean(busy)} onChange={event => change("retention", event.target.value)} /></label>
        </div>
        <label className="field">파일 이름 규칙<span className="file-input">
          <input required maxLength={120} value={draft.fileNameTemplate} disabled={Boolean(busy)}
            onChange={event => change("fileNameTemplate", event.target.value)} />
          <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void perform("name", async () => {
            setFileNameExample(await invoke<string>("preview_backup_file_name", {
              prefix: draft.prefix, template: draft.fileNameTemplate, postgres: Boolean(postgres), mysql: Boolean(mysql), redis: Boolean(redis),
              mongo: Boolean(mongo), sqlServer: Boolean(sqlServer), oracle: Boolean(oracle), scheduled: draft.scheduled,
            }));
          })}>이름 미리보기</button>
        </span></label>
        <p className="form-note">변수 <code>{"{prefix}"}</code> <code>{"{utc}"}</code> <code>{"{date}"}</code> <code>{"{time}"}</code> <code>{"{engine}"}</code> <code>{"{trigger}"}</code>.
          날짜와 시각은 UTC이며 작업 ID와 확장자는 자동으로 붙습니다.</p>
        {fileNameExample && <output aria-label="백업 파일 이름 미리보기" className="form-note backup-name-example">{fileNameExample}</output>}
        <label className="files-check"><input type="checkbox" checked={draft.scheduled} disabled={Boolean(busy)}
          onChange={event => change("scheduled", event.target.checked)} /> 예약 실행</label>
        {draft.scheduled && <div className="backup-plan-fields">
          {draft.mode !== "calendar" && <label className="field">첫 실행 (이 장치 시각)<input required type="datetime-local" step={1} value={draft.next}
            disabled={Boolean(busy)} onChange={event => change("next", event.target.value)} /></label>}
          <label className="field">실행 주기<select value={draft.mode} disabled={Boolean(busy)}
            onChange={event => change("mode", event.target.value as Draft["mode"])}>
            <option value="once">한 번</option><option value="periodic">일정 간격으로 반복</option><option value="calendar">달력 일정 (cron)</option>
          </select></label>
          {draft.mode === "periodic" && <label className="field">간격 (분)<input required type="number" min={1} max={43200} step={1}
            value={draft.minutes} disabled={Boolean(busy)} onChange={event => change("minutes", event.target.value)} /></label>}
        </div>}
        {draft.mode === "calendar" && <>
          <div className="backup-plan-fields">
            <label className="field">Cron 식<input required maxLength={160} value={draft.expression} placeholder="0 9 * * MON"
              disabled={Boolean(busy)} onChange={event => change("expression", event.target.value)} /></label>
            <label className="field">예약 시간대<input required maxLength={80} value={draft.timeZone} placeholder="Asia/Seoul"
              disabled={Boolean(busy)} onChange={event => change("timeZone", event.target.value)} /></label>
          </div>
          <p className="form-note">분, 시, 일, 월, 요일 순서로 입력합니다. <code>0 9 * * MON</code>은 매주 월요일 오전 9시입니다.</p>
          <label className="field">제외 날짜 (선택)<textarea rows={2} maxLength={4400} value={draft.excluded} placeholder="YYYY-MM-DD"
            disabled={Boolean(busy)} onChange={event => change("excluded", event.target.value)} /></label>
          <p className="form-note">휴일이나 건너뛸 날짜를 줄바꿈 또는 쉼표로 구분해 넣으세요. 서머타임으로 사라지는 시각은 건너뛰고, 두 번 나타나는 시각은 처음 한 번만 실행합니다.</p>
          <button type="button" className="secondary small" disabled={Boolean(busy) || !draft.expression.trim() || !draft.timeZone.trim()}
            onClick={() => void perform("preview", async () => {
              setPreview([]);
              setPreview(await invoke<Occurrence[]>("preview_backup_calendar", { input: calendarInput(draft) }));
            })}>일정 미리보기</button>
          {preview.length > 0 && <ul aria-label="다음 실행 시각" className="form-note">
            {preview.map(item => <li key={item.at}><time dateTime={new Date(item.at * 1000).toISOString()}>{item.local_time}</time></li>)}
          </ul>}
        </>}
        <label className="field">최대 실행 시간 (초)<input type="number" required min={0} max={86400} step={1}
          value={draft.timeoutSeconds} disabled={Boolean(busy)} onChange={event => change("timeoutSeconds", event.target.value)} /></label>
        <p className="form-note">0초로 설정하면 전체 실행 시간에 제한을 두지 않습니다.</p>
        {policy && <>
          <label className="field">작업 공간 동시 백업 한도<select value={policy.max_concurrent} disabled={Boolean(busy)}
            onChange={event => changeConcurrency(Number(event.target.value))}>
            {Array.from({ length: policy.max_supported }, (_, index) => index + 1).map(limit =>
              <option key={limit} value={limit}>{limit}개</option>)}
          </select></label>
          <p className="form-note">선택 즉시 이 작업 공간의 새 백업 실행에 적용합니다.</p>
        </>}
        <label className="files-check"><input type="checkbox" checked={draft.retry} disabled={Boolean(busy)}
          onChange={event => change("retry", event.target.checked)} /> 예약 실패 시 자동 재시도</label>
        {draft.retry && <div className="backup-plan-fields">
          <label className="field">최대 재시도 횟수<input required type="number" min={1} max={5} step={1} value={draft.retryCount}
            disabled={Boolean(busy)} onChange={event => change("retryCount", event.target.value)} /></label>
          <label className="field">재시도 간격 (분)<input required type="number" min={1} max={1440} step={1} value={draft.retryMinutes}
            disabled={Boolean(busy)} onChange={event => change("retryMinutes", event.target.value)} /></label>
        </div>}
        <p className="form-note">앱을 실행 중일 때 백업합니다. 앱이 닫혀 있는 동안 지난 예약은 다음 실행에서 한 번 처리합니다. {remote ? "백업 파일은 암호화되지 않습니다." : "백업은 전체 SQLite 파일이며 암호화되지 않습니다."}</p>
        {production && <label className="field">운영 백업 확인 (PROD 입력)<input value={confirmation} autoComplete="off"
          disabled={Boolean(busy)} onChange={event => { setConfirmation(event.target.value); setValidation(null); }} /></label>}
        {plan && <p className="form-note">다음 예약 {plan.requires_review ? "설정 검토 필요" : nextAt}
          {!plan.requires_review && plan.retry_at !== null && ` · ${plan.retry_attempt}차 재시도 ${plan.calendar
            ? calendarDate(plan.retry_at, plan.calendar.time_zone) : formatBackupTime(plan.retry_at)}`}</p>}
        {plan?.requires_review && <p className="form-note" role="status">{plan.server_review_required
          ? "이전 백업의 서버 파일을 확인한 뒤 계획을 다시 저장하세요."
          : remote ? "현재 연결 설정, 백업 위치와 일정을 검토한 뒤 계획을 다시 저장하세요."
          : "이 작업 공간의 백업 위치와 일정을 검토한 뒤 계획을 저장하세요."}</p>}
        {awaitingExecution && <p className="form-note" role="status">예약 백업 실행 대기 중</p>}
        {stale && <p className="form-error" role="alert">다른 창에서 계획이 변경되었습니다. 설정을 새로고침하세요.</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
        {validation && !stale && !routeUnavailable && <section className="backup-validation" aria-label="백업 계획 검증 결과">
          <h3>검증 결과</h3>
          <ul>{validation.checks.map(check => <li key={check.step}>
            <strong>{validationSteps[check.step]}</strong>
            <span className={`audit-outcome ${check.status === "passed" ? "succeeded" : check.status}`}>{validationStatus[check.status]}</span>
            <p>{check.message}</p>
          </li>)}</ul>
          {validation.next_at !== null && <p>다음 실행 {draft.mode === "calendar"
            ? calendarDate(validation.next_at, draft.timeZone) : formatBackupTime(validation.next_at)}</p>}
          {validation.estimated_bytes !== null && <p>{sizeLabel} {formatBackupSize(validation.estimated_bytes)}
            {validation.available_bytes !== null && ` · 사용 가능 ${formatBackupSize(validation.available_bytes)}`}</p>}
        </section>}
        <div className="dialog-actions">
          {stale && <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => void perform("refresh", async () => {
            apply(await invoke<Snapshot>(`${engine}_backup_plan`, { profileId }));
          })}>설정 새로고침</button>}
          {plan && (remote || !plan.requires_review) && (plan.next_at !== null || plan.retry_at !== null || plan.next_excluded_at !== null) && <button type="button" className="secondary"
            disabled={Boolean(busy || dirty || stale)} onClick={() => void perform("pause", async () => {
              apply(await invoke<Snapshot>(`pause_${engine}_backup_plan`, { profileId, revision: plan.revision }));
              setNotice("예약 실행을 중지했습니다.");
            })}>예약 중지</button>}
          <button type="button" className="secondary" disabled={Boolean(busy || !plan || plan.requires_review || dirty || stale || running || needsCredential || approvalMissing || routeUnavailable)}
            onClick={runNow}>{busy === "run" ? "백업 중…" : "지금 백업"}</button>
          {cancellable && <button type="button" className="secondary" disabled={Boolean(cancelling)}
            onClick={() => void cancelRun(cancellable.id)}>{cancelling ? "취소 처리 중…" : "백업 취소"}</button>}
          <button type="button" className="secondary" disabled={Boolean(busy || stale || routeUnavailable)}
            onClick={event => { if (event.currentTarget.form?.reportValidity()) validate(); }}>
            {busy === "validate" ? "검증 중…" : "계획 검증"}</button>
          <button type="submit" className="primary" disabled={Boolean(busy || stale || needsCredential || needsDatabase || approvalMissing || scopeMissing || routeUnavailable)}>{busy === "save" ? "저장 중…" : "계획 저장"}</button>
        </div>
      </form>
      <section className="backup-run-history" aria-label="백업 실행 이력">
        <h3>실행 이력</h3>
        {!serverFile && <div className="backup-file-actions" aria-label="백업 목록 보기" role="group">
          <button type="button" className="secondary small" aria-pressed={!expiredPage} disabled={Boolean(busy)}
            onClick={() => setExpiredPage(null)}>최근 실행</button>
          <button type="button" className="secondary small" aria-pressed={Boolean(expiredPage)} disabled={Boolean(busy)}
            onClick={() => browseExpired(null)}>만료 파일</button>
        </div>}
        {fileFeedback && !fileFeedback.error && !runs.some(run => run.id === fileFeedback.runId) &&
          <p className="form-note" role="status">{fileFeedback.text}</p>}
        {runs.length ? runs.map(run => <details key={run.id}>
          <summary>{backupRunStatus[run.status]} · {backupRunTrigger[run.trigger_kind]}{run.retry_attempt !== null && ` (${run.retry_attempt}차)`} · {formatBackupTime(run.started_at)}</summary>
          {run.scheduled_at !== null && <p>예정 시각 {formatBackupTime(run.scheduled_at)}</p>}
          {run.path && <p>{displayPath(run.path)}</p>}
          {run.status !== "skipped" && run.finished_at !== null && <p>실행 시간 {(run.finished_at - run.started_at).toLocaleString("ko-KR")}초</p>}
          {run.size_bytes !== null && <p>백업 크기 {formatBackupSize(run.size_bytes)}
            {run.expires_at !== null && " · 보존 만료 " + formatBackupTime(run.expires_at)}</p>}
          {run.message && <p>{run.message}</p>}
          {run.artifact && <>
            <p>백업 엔진 {engineLabel} {run.artifact.engine_version}</p>
            <p>SHA-256 <code>{run.artifact.sha256}</code></p>
            {run.artifact.verified_at !== null && <p>마지막 지문 확인 {formatBackupTime(run.artifact.verified_at)}</p>}
            {run.artifact.removed_at !== null ? <p>파일 삭제 완료 {formatBackupTime(run.artifact.removed_at)}</p> : <>
              {run.artifact.removal_started_at !== null && <p>삭제 결과 확인 필요</p>}
              {run.artifact.owned_here && <div className="backup-file-actions">
                <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => void performFile(run, async () => {
                  const checked = await invoke<number>("verify_sqlite_backup_file", { profileId, runId: run.id });
                  setExpiredPage(current => current && { ...current, runs: current.runs.map(item =>
                    item.id === run.id && item.artifact ? { ...item, artifact: { ...item.artifact, verified_at: checked } } : item) });
                  return "파일 지문이 생성 당시 기록과 일치합니다.";
                })}>파일 지문 확인</button>
                {run.artifact.removal_supported && run.expires_at !== null && run.expires_at <= Date.now() / 1000 &&
                  <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => void performFile(run, async () => {
                    const preview = await invoke<RemovalPreview>("preview_sqlite_backup_removal", { profileId, runId: run.id });
                    setRemoval({ run, preview });
                    return "";
                  })}>만료 파일 삭제</button>}
              </div>}
            </>}
          </>}
          {run.server_artifact && <>
            <p>{engineLabel} {run.server_artifact.engine_version} · {oracle ? "서버 SHA-256 검증" : "서버 체크섬 검증"}</p>
            <p>백업 세트 ID <code>{run.server_artifact.set_id}</code></p>
            {run.size_bytes === null && run.expires_at !== null && <p>보존 만료 {formatBackupTime(run.expires_at)}</p>}
          </>}
          {run.status === "succeeded" && !run.artifact && !run.server_artifact && <p>이 백업은 생성 시점의 파일 지문 기록이 없는 이전 형식입니다.</p>}
          {fileFeedback?.runId === run.id && <p className={fileFeedback.error ? "form-error" : "form-note"}
            role={fileFeedback.error ? "alert" : "status"}>{fileFeedback.text}</p>}
        </details>) : <p className="form-note">{expiredPage ? "정리할 만료 파일이 없습니다." : "실행 이력이 없습니다."}</p>}
        {expiredPage?.next_before != null && <button type="button" className="secondary small" disabled={Boolean(busy)}
          onClick={() => browseExpired(expiredPage.next_before)}>더 보기</button>}
      </section>
    </>}
    {removal && <Dialog title="만료 백업 영구 삭제" busy={Boolean(busy)} onClose={() => setRemoval(null)}>
      <form onSubmit={event => {
        event.preventDefault();
        void performFile(removal.run, async () => {
          try {
            const result = await invoke<{ removed_at: number; audit_warning: boolean }>("remove_sqlite_backup_file", {
              token: removal.preview.token, confirmed: true,
            });
            setExpiredPage(current => current && { ...current, runs: current.runs.filter(run => run.id !== removal.run.id) });
            return result.audit_warning ? "파일을 삭제했습니다. 완료 감사 기록을 저장하지 못했습니다." : "만료 백업 파일을 삭제했습니다.";
          } finally { setRemoval(null); }
        });
      }}>
        <p className="confirm-copy">다음 백업 파일 한 개를 디스크에서 영구 삭제합니다.</p>
        <div className="edit-current">
          <p><strong>{profile.name}</strong> <span className={"environment " + profile.environment.toLowerCase()}>{profile.environment}</span></p>
          <p>{displayPath(removal.preview.path)}</p>
          <p>{formatBackupSize(removal.preview.size_bytes)} · 보존 만료 {formatBackupTime(removal.preview.expires_at)}</p>
          <p>SHA-256 <code>{removal.preview.sha256}</code></p>
        </div>
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={Boolean(busy)} onClick={() => setRemoval(null)}>취소</button>
          <button type="submit" className="danger" disabled={Boolean(busy)}>{busy ? "삭제 중…" : "영구 삭제"}</button>
        </div>
      </form>
    </Dialog>}
  </Dialog>;
}

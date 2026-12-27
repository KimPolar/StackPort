import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Clock3, Info, RefreshCw } from "lucide-react";
import { Dialog } from "./Dialog";
import "./mongoServerMonitor.css";

type Connections = {
  current: number; available: number | null; active: number | null; total_created: number | null;
  uptime_seconds: number | null; version: string | null;
};
type Operation = {
  op_id: string; operation: string; namespace: string; elapsed_ms: number | null; waiting_for_lock: boolean; cancel_token: string | null;
};
type Profiler = {
  level: number | null; slow_ms: number | null; truncated: boolean;
  entries: { at_ms: number; namespace: string; operation: string; duration_ms: number | null; examined: number | null; returned: number | null }[];
};
type Snapshot = {
  snapshot_id: string; connections: Connections | null; connections_error: string | null;
  profiler: Profiler | null; profiler_error: string | null;
  operations: Operation[]; truncated: boolean; operations_error: string | null;
};
type Sample = { revision: number; received: number; expires: number; data: Snapshot | null; error: string };
type Notice = { message: string; error: boolean };
const number = new Intl.NumberFormat("ko-KR");
const time = new Intl.DateTimeFormat("ko-KR", { timeStyle: "medium", hour12: false });
const date = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "medium", hour12: false });
const count = (n: number | null) => n === null ? "—" : number.format(n);
const millis = (n: number | null) => n === null ? "—" : count(n) + " ms";

function duration(seconds: number | null) {
  if (seconds === null) return "—";
  if (seconds < 60) return count(seconds) + "초";
  if (seconds < 3600) return count(Math.floor(seconds / 60)) + "분 " + seconds % 60 + "초";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "시간 " + Math.floor(seconds / 60) % 60 + "분";
  return count(Math.floor(seconds / 86400)) + "일 " + Math.floor(seconds / 3600) % 24 + "시간";
}

export function MongoServerMonitor({ id, database, profileName, environment, showRoute, onBusy, onClose }: {
  id: string; database: string | null; profileName: string; environment: string; onBusy: (busy: boolean) => void; onClose: () => void;
  showRoute: boolean;
}) {
  const uid = useId();
  const [profileTab, setProfileTab] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [allUsers, setAllUsers] = useState(false);
  const [revision, setRevision] = useState(0);
  const [sample, setSample] = useState<Sample | null>(null);
  const [review, setReview] = useState<Operation | null>(null);
  const [expired, setExpired] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const activeTab = useRef<HTMLButtonElement>(null);
  const profilerTab = useRef<HTMLButtonElement>(null);
  const returnTo = useRef<HTMLButtonElement | null>(null);
  const data = sample?.data;
  const loading = sample?.revision !== revision;
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    let live = true;
    let current: string | null = null;
    const discard = (snapshotId: string) => void invoke("discard_mongo_activity", { id, snapshotId }).catch(() => {});
    // Skip a discarded StrictMode effect before creating a server-side snapshot.
    queueMicrotask(async () => {
      if (!live) return;
      const expires = Date.now() + 60_000;
      try {
        const result = await invoke<Snapshot>("mongo_activity", { id, database, allUsers });
        if (!live) { discard(result.snapshot_id); return; }
        current = result.snapshot_id;
        setSample({ revision, received: Date.now(), expires, data: result, error: "" });
      } catch (cause) {
        if (live) setSample({ revision, received: Date.now(), expires: 0, data: null, error: String(cause) });
      }
    });
    return () => { live = false; if (current) discard(current); };
  }, [id, database, allUsers, revision]);

  useEffect(() => {
    if (!sample?.data || loading) return;
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), Math.max(0, sample.expires - Date.now()));
    return () => window.clearTimeout(timer);
  }, [sample, loading]);

  useEffect(() => {
    if (!automatic || !data || loading || review) return;
    const timer = window.setTimeout(refresh, 5000);
    return () => window.clearTimeout(timer);
  }, [automatic, data, loading, review]);

  useEffect(() => {
    if (!review && returnTo.current) {
      const button = returnTo.current;
      (button.isConnected && !button.disabled ? button : activeTab.current)?.focus();
      returnTo.current = null;
    }
  }, [review]);

  function moveTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = event.key === "Home" ? false : event.key === "End" ? true : !profileTab;
    setProfileTab(next);
    (next ? profilerTab : activeTab).current?.focus();
  }

  async function cancel(approval: string, confirmation: string) {
    if (pending.current || !review?.cancel_token || loading || expired) return;
    pending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      const result = await invoke<{ ended: boolean; audit_warning: boolean }>("cancel_mongo_operation", {
        id, token: review.cancel_token, approval, confirmation,
      });
      const status = result.ended ? "번 명령이 더 이상 활성 목록에 없습니다." : "번 명령의 취소를 요청했습니다. 종료 여부를 다시 확인하세요.";
      setNotice({ message: review.op_id + status + (result.audit_warning ? " 감사 기록을 저장하지 못했습니다." : ""), error: result.audit_warning });
    } catch (cause) {
      setNotice({ message: String(cause), error: true });
    } finally {
      pending.current = false;
      setBusy(false);
      onBusy(false);
      setReview(null);
      refresh();
    }
  }

  return <Dialog title="MongoDB 서버 모니터" className="mongo-monitor" onClose={onClose} busy={busy} initialFocus={activeTab}>
    <div className="mm-body">
      <div className="mm-target">
        <strong><bdi>{profileName}</bdi></strong>
        <span className={"environment " + environment.toLowerCase()}>{environment}</span>
        {data?.connections?.version && <span>MongoDB {data.connections.version}</span>}
        <div className="mm-controls">
          <label><input type="checkbox" checked={automatic} onChange={event => setAutomatic(event.target.checked)} />5초마다 새로 고침</label>
          <button className="secondary small" type="button" disabled={loading}
            onClick={() => { setNotice(null); refresh(); }}><RefreshCw size={14} aria-hidden />새로 고침</button>
        </div>
      </div>
      {data && <section aria-label="연결 통계" className="mm-connections">
        {data.connections && <dl>
          <div><dt>현재 연결</dt><dd>{count(data.connections.current)}</dd></div>
          <div><dt>활성 연결</dt><dd>{count(data.connections.active)}</dd></div>
          <div><dt>추가 연결 가능</dt><dd>{count(data.connections.available)}</dd></div>
          <div><dt>누적 연결</dt><dd>{count(data.connections.total_created)}</dd></div>
          <div><dt>가동 시간</dt><dd>{duration(data.connections.uptime_seconds)}</dd></div>
        </dl>}
        {data.connections_error && <p className="mm-warning"><Info size={15} aria-hidden />연결 통계 · {data.connections_error}</p>}
      </section>}
      {notice && <p className="mm-notice" role={notice.error ? "alert" : "status"}>{notice.message}</p>}
      {sample?.error && <p className="mm-notice" role="alert">{sample.error}</p>}
      <div className="mm-nav">
        <div role="tablist" aria-label="모니터 보기" onKeyDown={moveTab}>
          <button type="button" role="tab" ref={activeTab} aria-selected={!profileTab} tabIndex={profileTab ? -1 : 0}
            id={uid + "-active"} aria-controls={uid + "-operations"} onClick={() => setProfileTab(false)}>
            <Activity size={15} aria-hidden />활성 명령
          </button>
          <button type="button" role="tab" ref={profilerTab} aria-selected={profileTab} tabIndex={profileTab ? 0 : -1}
            id={uid + "-history"} aria-controls={uid + "-profiler"} onClick={() => setProfileTab(true)}>
            <Clock3 size={15} aria-hidden />프로파일러
          </button>
        </div>
        {!profileTab && <label><input type="checkbox" checked={allUsers} disabled={loading} onChange={event => {
          setNotice(null); setSample(null); setAllUsers(event.target.checked); refresh();
        }} />모든 사용자</label>}
      </div>
      <div role="tabpanel" id={uid + "-operations"} aria-labelledby={uid + "-active"} hidden={profileTab} aria-busy={loading}>
        {data && <Operations data={data} allUsers={allUsers} expired={expired} loading={loading}
          onReview={(row, button) => { returnTo.current = button; setNotice(null); setReview(row); }} />}
      </div>
      <div role="tabpanel" id={uid + "-profiler"} aria-labelledby={uid + "-history"} hidden={!profileTab} aria-busy={loading}>
        {data && <ProfilerHistory database={database} profiler={data.profiler} error={data.profiler_error} />}
      </div>
    </div>
    <footer className="mm-footer">
      <span>{profileTab ? "최근 기록 · " : allUsers ? "모든 사용자 · " : "현재 계정 · "}
        {profileTab ? <bdi>{database ?? "DB 미선택"}</bdi> : "서버 전체"}</span>
      {showRoute && <span>복제 세트는 주 노드 기준 · 직접 연결은 해당 노드</span>}
      <span>{loading ? "조회 중…" : sample?.data ? time.format(sample.received) + " 조회" : "조회 실패"}</span>
    </footer>
    {review && <CancelDialog row={review} environment={environment} profileName={profileName} expired={expired}
      busy={busy} onCancel={cancel} onClose={() => setReview(null)} />}
  </Dialog>;
}

function Operations({ data, allUsers, loading, expired, onReview }: {
  data: Snapshot; allUsers: boolean; loading: boolean; expired: boolean; onReview: (row: Operation, button: HTMLButtonElement) => void;
}) {
  if (data.operations_error) return <p className="mm-warning"><Info size={15} aria-hidden />{data.operations_error}</p>;
  if (!data.operations.length) return <p className="mm-empty">현재 실행 중인 명령이 없습니다.</p>;
  const canCancel = !allUsers && data.operations.some(row => row.cancel_token);
  return <>
    <div className="mm-grid" tabIndex={0} role="region" aria-label="활성 명령 스크롤">
      <table aria-label="활성 명령 목록">
        <thead><tr><th scope="col">명령 ID</th><th scope="col">명령</th><th scope="col">대상</th>
          <th scope="col" className="mm-number">경과 시간</th><th scope="col">잠금 대기</th>{canCancel && <th scope="col">작업</th>}</tr></thead>
        <tbody>{data.operations.map((row, i) => <tr key={row.op_id + "-" + i}>
          <td data-label="명령 ID">{row.op_id}</td><td data-label="명령"><code>{row.operation}</code></td>
          <td className="mm-namespace"><bdi>{row.namespace}</bdi></td>
          <td data-label="경과 시간" className="mm-number">{millis(row.elapsed_ms)}</td>
          <td data-label="잠금 대기">{row.waiting_for_lock ? <strong>대기 중</strong> : "—"}</td>
          {canCancel && <td className="mm-action">{row.cancel_token && <button type="button" className="secondary small" aria-haspopup="dialog"
            disabled={loading || expired} onClick={event => onReview(row, event.currentTarget)}>명령 취소</button>}</td>}
        </tr>)}</tbody>
      </table>
    </div>
    <p className="mm-note">{data.truncated && "최대 50개까지 표시합니다. "}
      {allUsers ? "모든 사용자 보기에서는 명령을 취소할 수 없습니다."
        : canCancel && expired ? "명령을 취소하려면 목록을 새로 고치세요."
        : "단독 서버에서 현재 계정이 실행한 일부 조회만 취소할 수 있습니다."}</p>
  </>;
}

function ProfilerHistory({ database, profiler, error }: { database: string | null; profiler: Profiler | null; error: string | null }) {
  if (!database) return <p className="mm-empty">모니터를 닫고 데이터베이스를 선택한 뒤 다시 여세요.</p>;
  return <>
    {error && <p className="mm-warning"><Info size={15} aria-hidden />{error}</p>}
    {profiler && <>
      <p className="mm-note"><bdi>{database}</bdi> · {["수집 안 함", "조건에 맞는 명령", "모든 명령"][profiler.level ?? -1] ?? "수집 설정 확인 불가"}
        {profiler.level === 1 && profiler.slow_ms !== null && " · 느린 명령 기준 " + millis(profiler.slow_ms)}</p>
      {profiler.entries.length ? <div className="mm-grid" tabIndex={0} role="region" aria-label="프로파일러 기록 스크롤">
        <table aria-label="프로파일러 기록">
          <thead><tr><th scope="col">기록 시각</th><th scope="col">유형</th><th scope="col">대상</th>
            <th scope="col" className="mm-number">소요 시간</th><th scope="col" className="mm-number">검사 문서</th>
            <th scope="col" className="mm-number">반환 문서</th></tr></thead>
          <tbody>{profiler.entries.map((row, i) => <tr key={i}>
            <td data-label="기록 시각" className="mm-stamp">{date.format(row.at_ms)}</td>
            <td data-label="유형"><code>{row.operation}</code></td><td className="mm-namespace"><bdi>{row.namespace}</bdi></td>
            <td data-label="소요 시간" className="mm-number">{millis(row.duration_ms)}</td>
            <td data-label="검사 문서" className="mm-number">{count(row.examined)}</td>
            <td data-label="반환 문서" className="mm-number">{count(row.returned)}</td>
          </tr>)}</tbody>
        </table>
      </div> : !error && <p className="mm-empty">저장된 프로파일러 기록이 없습니다.</p>}
      {profiler.truncated && <p className="mm-note">최근 50개 기록을 표시합니다.</p>}
    </>}
  </>;
}

function CancelDialog({ row, profileName, environment, expired, busy, onCancel, onClose }: {
  row: Operation; profileName: string; environment: string; expired: boolean; busy: boolean;
  onCancel: (approval: string, confirmation: string) => void; onClose: () => void;
}) {
  const [approval, setApproval] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const production = environment === "PROD";
  const input = useRef<HTMLInputElement>(null);
  const ready = approval === row.op_id && (!production || confirmation === "PROD") && !busy && !expired;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) onCancel(approval, confirmation);
  }
  return <Dialog title="MongoDB 명령 취소" className="mongo-cancel" onClose={onClose} busy={busy} initialFocus={input}>
    <form onSubmit={submit}>
      <div className="mm-command">
        <strong><bdi>{profileName}</bdi></strong> <span className={"environment " + environment.toLowerCase()}>{environment}</span>
        <p><code>{row.operation}</code> · <bdi>{row.namespace}</bdi> · ID <strong>{row.op_id}</strong></p>
      </div>
      <p className="confirm-copy">같은 계정으로 다른 앱에서 실행한 조회일 수 있습니다. 취소하면 해당 앱이 결과를 받지 못할 수 있습니다.</p>
      <label className="field">명령 ID 확인<input required ref={input} autoComplete="off" placeholder={row.op_id}
        value={approval} disabled={busy} onChange={event => setApproval(event.target.value)} /></label>
      {production && <label className="field">운영 환경 확인<input required autoComplete="off" placeholder="PROD"
        value={confirmation} disabled={busy} onChange={event => setConfirmation(event.target.value)} /></label>}
      {expired && !busy && <p role="alert" className="form-error">확인 시간이 지났습니다. 돌아가서 목록을 새로 고치세요.</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>돌아가기</button>
        <button type="submit" className="danger" disabled={!ready}>{busy ? "요청 중…" : "취소 요청"}</button>
      </div>
    </form>
  </Dialog>;
}

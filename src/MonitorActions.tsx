import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlertTriangle, CheckCircle2, Info } from "lucide-react";
import { Dialog } from "./Dialog";
import "./monitorActions.css";

type Engine = "PostgreSQL" | "MySQL" | "MariaDB";
type Action = "cancel" | "terminate";
type Server = { engine: Engine; name: string; environment: string };
type Target = {
  id: string; user: string; database: string | null; state: string; application?: string;
  sql: string | null; truncated: boolean; cancel_token: string | null; terminate_token?: string | null;
};
type Review = { target: Target; action: Action; token: string; snapshot: object };
type Report = { ended: boolean; audit_warning: boolean };
type Notice = { monitorId: string; message: string; level: "error" | "warning" | "success" };
const actions = { cancel: "쿼리 취소", terminate: "세션 종료" };

export function MonitorControlChoice({ checked, disabled, onChange, children }: {
  checked: boolean; disabled: boolean; onChange: (enabled: boolean) => void; children: string;
}) {
  const hint = useId();
  return <div className="monitor-control-choice">
    <label><input type="checkbox" checked={checked} disabled={disabled} aria-describedby={hint}
      onChange={event => onChange(event.target.checked)} />명령 제어 허용</label>
    <p id={hint} className="form-note">{children}</p>
  </div>;
}

// Keep the original row and token together. An action never follows a PID to
// a different row after a refresh, even if the server reuses the same PID.
export function useMonitorActions({ server, route, monitorId, snapshot, loading, onBusy, refresh }: {
  server: Server; route: { engine: "postgres" } | { engine: "mysql"; workspaceId: string };
  monitorId: string | null; snapshot: object | null; loading: boolean;
  onBusy: (busy: boolean) => void; refresh: () => void;
}) {
  const [review, setReview] = useState<Review | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [expired, setExpired] = useState(false);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const status = useRef<HTMLParagraphElement | null>(null);
  const current = Boolean(snapshot && monitorId && !loading);
  const reviewing = review !== null && review.snapshot === snapshot && current;
  // A dropped connection can be the reason the outcome is unknown. Keep
  // its warning visible until a different monitor has actually connected.
  const result = notice && (notice.monitorId === monitorId || (!monitorId && notice.level !== "success")) ? notice : null;
  const idLabel = server.engine === "PostgreSQL" ? "PID" : "연결 ID";

  useEffect(() => {
    if (monitorId && notice && notice.monitorId !== monitorId) setNotice(null);
  }, [notice, monitorId]);

  useEffect(() => {
    setExpired(false);
    if (!snapshot) return;
    const timer = window.setTimeout(() => setExpired(true), 60_000);
    return () => window.clearTimeout(timer);
  }, [snapshot]);

  useEffect(() => {
    if (review && !reviewing && !busy) setReview(null);
  }, [review, reviewing, busy]);

  useEffect(() => {
    if (review || !trigger.current) return;
    // The table was inert until the dialog left the top layer. A refreshed
    // row can also represent a new statement, so return to the report first.
    (status.current ?? trigger.current).focus();
    trigger.current = null;
  }, [review]);

  function dismiss() {
    if (sending.current) return;
    setReview(null);
  }

  async function submit(approval: string, confirmation: string) {
    if (!review || !reviewing || !monitorId || expired || sending.current) return;
    const { action, target, token } = review;
    const label = idLabel + " " + target.id + " · " + actions[action];
    sending.current = true;
    setBusy(true);
    onBusy(true);
    try {
      const args = { token, approval, confirmation };
      const report = route.engine === "postgres"
        ? await invoke<Report>("postgres_monitor_action", { ...args, id: monitorId, action })
        : await invoke<Report>("mysql_monitor_action", { ...args, id: route.workspaceId, monitorId });
      const detail = report.ended
        ? action === "terminate" ? " 요청 후 세션이 종료된 것을 확인했습니다." : " 요청 후 해당 쿼리가 더 이상 실행 중이지 않습니다."
        : " 요청을 보냈습니다. 종료 여부는 확인되지 않았습니다. 서버 활동을 다시 확인하세요.";
      setNotice({ monitorId, message: label + detail + (report.audit_warning ? " 결과를 감사 기록에 저장하지 못했습니다." : ""),
        level: report.ended && !report.audit_warning ? "success" : "warning" });
    } catch (reason) {
      setNotice({ monitorId, message: label + " · " + String(reason), level: "error" });
    } finally {
      sending.current = false;
      onBusy(false);
      setBusy(false);
      setReview(null);
      refresh();
    }
  }

  function buttons(target: Target) {
    if (!target.cancel_token && !target.terminate_token) return "—";
    const button = (action: Action, token: string | null | undefined) => token && <button type="button"
      className={"secondary small monitor-" + action} aria-haspopup="dialog" disabled={!current || expired || busy}
      onClick={event => {
        if (snapshot && current && !expired && !sending.current) {
          setNotice(null);
          trigger.current = event.currentTarget;
          setReview({ target, action, token, snapshot });
        }
      }}>{actions[action]}</button>;
    return <span className="monitor-row-actions">
      {button("cancel", target.cancel_token)}
      {button("terminate", target.terminate_token)}
    </span>;
  }

  return {
    reviewing: reviewing || busy, expired, buttons,
    notice: result && <p ref={status} tabIndex={-1} className={"monitor-action-notice " + result.level} role={result.level === "error" ? "alert" : "status"}>
      {result.level === "success" ? <CheckCircle2 size={15} aria-hidden /> : <Info size={15} aria-hidden />}{result.message}
    </p>,
    dialog: review && (reviewing || busy) && <ActionDialog review={review} server={server} idLabel={idLabel}
      busy={busy} expired={expired} onClose={dismiss} onSubmit={submit} />,
  };
}

function impact(engine: Engine, action: Action) {
  if (action === "terminate") return "연결을 끊으면 실행 중인 작업이 중단되고 커밋하지 않은 변경 사항은 롤백됩니다. 다른 앱에서 사용 중인 세션일 수 있습니다.";
  if (engine === "MariaDB") return "쿼리 ID로 선택한 명령의 취소를 요청합니다. 연결과 열린 트랜잭션은 유지될 수 있습니다.";
  if (engine === "MySQL") return "서버에서 실행 중인 쿼리를 다시 확인한 뒤 연결 ID로 취소합니다. 그사이 쿼리가 끝나면 다음 쿼리가 중단될 수 있습니다.";
  return "연결은 유지하고 쿼리 취소를 요청합니다. 요청이 접수돼도 쿼리가 계속 실행되거나 열린 트랜잭션을 롤백해야 할 수 있습니다.";
}

function ActionDialog({ review, server, idLabel, busy, expired, onClose, onSubmit }: {
  review: Review; server: Server; idLabel: string; busy: boolean; expired: boolean;
  onClose: () => void; onSubmit: (approval: string, confirmation: string) => void;
}) {
  const { target, action } = review;
  const { engine, name, environment } = server;
  const production = environment === "PROD";
  const input = useRef<HTMLInputElement>(null);
  const warning = useId();
  const [approval, setApproval] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const ready = !busy && !expired && approval === target.id && (!production || confirmation === "PROD");
  function submit(event: FormEvent) {
    event.preventDefault();
    if (ready) onSubmit(approval, confirmation);
  }
  return <Dialog className="monitor-action" title={engine + " " + actions[action]} initialFocus={input}
    describedBy={warning} busy={busy} onClose={onClose}>
    <form onSubmit={submit} aria-busy={busy}>
      <div className="monitor-action-body">
        <section className="monitor-action-target" aria-label="제어 대상">
          <header>
            <strong><bdi>{name}</bdi></strong>
            <span className={"environment " + environment.toLowerCase()}>{environment}</span>
          </header>
          <dl>
            <div><dt>{idLabel}</dt><dd><strong>{target.id}</strong></dd></div>
            <div><dt>상태</dt><dd><bdi>{target.state}</bdi></dd></div>
            <div><dt>데이터베이스</dt><dd><bdi>{target.database ?? "—"}</bdi></dd></div>
            <div><dt>사용자</dt><dd><bdi>{target.user}</bdi></dd></div>
            {target.application && <div><dt>앱</dt><dd><bdi>{target.application}</bdi></dd></div>}
          </dl>
          {target.sql && <details>
            <summary>실행 SQL 보기{target.truncated ? " · 앞 2,048자" : ""}</summary>
            <pre tabIndex={0}>{target.sql}</pre>
          </details>}
        </section>
        <p className="monitor-action-warning" id={warning}><AlertTriangle size={16} aria-hidden />{impact(engine, action)}</p>
        <div className="monitor-action-checks">
          <label className="field">{idLabel} 확인<input ref={input} autoComplete="off" required inputMode="numeric" placeholder={target.id}
            value={approval} disabled={busy} onChange={event => setApproval(event.target.value)} /></label>
          {production && <label className="field">운영 환경 확인<input autoComplete="off" required placeholder="PROD"
            value={confirmation} disabled={busy} onChange={event => setConfirmation(event.target.value)} /></label>}
        </div>
        {expired && !busy && <p className="form-error" role="alert">확인 시간이 지났습니다. 돌아가서 목록을 새로 고치세요.</p>}
      </div>
      <div className="dialog-actions">
        <button className="secondary" type="button" disabled={busy} onClick={onClose}>돌아가기</button>
        <button className="danger" type="submit" disabled={!ready}>{busy ? "요청 중…" : action === "terminate" ? "종료 요청" : "취소 요청"}</button>
      </div>
    </form>
  </Dialog>;
}

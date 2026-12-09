import { useId, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { backupPlanEngineLabels } from "./backupPlanTarget";
import type { FolderEngine } from "./DatabaseFolderDialog";
import { Dialog } from "./Dialog";
import { useNativeRead } from "./usePostgresRead";

export type ConnectionDeleteTarget = { kind: "database"; engine: FolderEngine; id: string } | { kind: "ssh"; id: string };
export type LocalSqlImpact = { tabs: number; history: number };
type Outcome = { target: ConnectionDeleteTarget; error: string | null };
const impactLabels = {
  favorites: "즐겨찾기", group_members: "가상 그룹 항목", query_presets: "저장 조회 조건", backup_plans: "백업 계획",
  backup_runs: "백업 실행 기록", tunnels: "SSH 터널 설정", sync_profiles: "SFTP 동기화 설정", transfer_profiles: "DB 전송 설정",
} as const;
const engines = { ...backupPlanEngineLabels, snowflake: "Snowflake" };
type Impact = Partial<Record<keyof typeof impactLabels, number>>;
type Item = { target: ConnectionDeleteTarget; name: string; environment: string; impact: Impact; running_backup: boolean };
type Preview = { fingerprint: string; items: Item[]; totals: Impact };

function key(target: ConnectionDeleteTarget) {
  return `${target.kind === "database" ? target.engine : "ssh"}:${target.id}`;
}

function impactText(impact: Impact, local: LocalSqlImpact) {
  return [...Object.keys(impactLabels).flatMap(key => {
    const kind = key as keyof typeof impactLabels;
    return impact[kind] ? `${impactLabels[kind]} ${impact[kind]}개` : [];
  }), ...(local.tabs ? [`SQL 탭 ${local.tabs}개`] : []), ...(local.history ? [`SQL 실행 이력 ${local.history}건`] : [])].join(" · ");
}

export function ConnectionDeleteDialog({ projectId, targets, localSqlImpact, onDeleted, onClose }: {
  projectId: string; targets: ConnectionDeleteTarget[]; localSqlImpact: (id: string) => LocalSqlImpact;
  onDeleted: (targets: ConnectionDeleteTarget[]) => void; onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  const description = useId();
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [outcomes, setOutcomes] = useState<Outcome[] | null>(null);
  const args = useMemo(() => ({ projectId, targets }), [projectId, targets]);
  const { data: preview, loading, error: readError } = useNativeRead<Preview>("preview_connection_delete", args, revision);
  const byTarget = new Map(outcomes?.map(item => [key(item.target), item]));
  const succeeded = outcomes?.filter(item => item.error === null) ?? [];
  const local = new Map(preview?.items.flatMap(({ target }) => target.kind === "database" ? [[key(target), localSqlImpact(target.id)] as const] : []));
  const totalLocal = { tabs: 0, history: 0 };
  for (const { tabs, history } of local.values()) {
    totalLocal.tabs += tabs;
    totalLocal.history += history;
  }
  const totalImpact = preview ? impactText(preview.totals, totalLocal) : "";

  async function remove() {
    if (pending.current || !preview || error || outcomes || preview.items.every(item => item.running_backup)) return;
    pending.current = true;
    setBusy(true);
    try {
      const result = await invoke<Outcome[]>("delete_reviewed_connections", { ...args, fingerprint: preview.fingerprint });
      setOutcomes(result);
      const removed = result.filter(item => item.error === null).map(item => item.target);
      if (removed.length) onDeleted(removed);
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="선택한 연결 삭제" role="alertdialog" describedBy={description} initialFocus={cancel}
    className="connection-delete-dialog" busy={busy} onClose={onClose}>
    <form onSubmit={event => { event.preventDefault(); void remove(); }} aria-busy={busy || loading}>
      <p id={description} className="confirm-copy">StackPort에 저장된 연결과 해당 설정을 삭제합니다. 저장된 자격 증명도 함께 삭제합니다.</p>
      {loading && <p className="form-note" role="status">삭제 영향을 확인하는 중…</p>}
      {(error || readError) && <p className="form-error" role="alert">{error || readError}</p>}
      {preview && <>
        {outcomes ? <p role="status" className="confirm-copy">연결 {succeeded.length}개 삭제 · {outcomes.length - succeeded.length}개 실패</p> :
          <p className="confirm-copy"><strong>삭제 대상 연결 {preview.items.length}개</strong>
            {totalImpact && <span className="connection-delete-impact">{totalImpact}</span>}
          </p>}
        <ul className="connection-delete-items" aria-label="연결별 삭제 영향">
          {preview.items.map(item => {
            const result = byTarget.get(key(item.target));
            const impact = impactText(item.impact, local.get(key(item.target)) ?? { tabs: 0, history: 0 });
            return <li key={key(item.target)}>
              <strong>{item.name}</strong>
              <span>{item.target.kind === "database" ? engines[item.target.engine] : "SSH"} · {item.environment}</span>
              {result ? <p className={result.error ? "form-error" : "form-note"}>{result.error ?? "삭제 완료"}</p> : <>
                {impact && <span>{impact}</span>}
                {item.running_backup && <p className="form-error">백업 실행 중 · 삭제 보류</p>}
              </>}
            </li>;
          })}
        </ul>
      </>}
      <div className="dialog-actions">
        <button type="button" ref={cancel} className="secondary" onClick={onClose} disabled={busy}>{outcomes ? "완료" : "취소"}</button>
        {!outcomes && (error || readError ?
          <button type="button" className="secondary" onClick={() => { setError(""); setRevision(value => value + 1); }}>영향 다시 확인</button> :
          <button type="submit" className="danger" disabled={busy || !preview || preview.items.every(item => item.running_backup)}>
            {busy ? "삭제 중…" : "선택한 연결 삭제"}
          </button>)}
      </div>
    </form>
  </Dialog>;
}

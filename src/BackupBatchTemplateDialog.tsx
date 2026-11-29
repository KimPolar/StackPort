import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatBackupTime } from "./BackupPlanDialog";
import { formatBackupVariables, type BackupVariables } from "./BackupWorkspaceVariablesDialog";

export type BatchPrefix = { source: "literal"; value: string } | { source: "previous_run"; profile_id: string } | { source: "variable"; name: string };

export type BackupBatchTemplate = {
  id: string; revision: number; current_revision: number; reviewed: boolean; recorded_at: number;
  definition: { name: string; max_parallelism?: number; retry_failed_steps?: boolean; variables?: BackupVariables; items: {
    profile_id: string; revision: number; project_name: string; profile_name: string; engine: string; environment: string;
    depends_on?: string[];
    on_failure_of?: string[];
    prefix?: BatchPrefix;
  }[] };
};
type Summary = { id: string; revision: number; name: string; reviewed: boolean; recorded_at: number; item_count: number };

export function BackupBatchTemplateDialog({ onApply, onClose }: { onApply: (template: BackupBatchTemplate) => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [catalog, setCatalog] = useState<Summary[] | null>(null);
  const [versions, setVersions] = useState<Summary[]>([]);
  const [preview, setPreview] = useState<BackupBatchTemplate | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    invoke<Summary[]>("list_backup_batch_templates").then(list => {
      if (live) setCatalog(list);
    }, cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, []);

  async function act(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try { await operation(); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  async function read(id: string, revision: number | null) {
    const [entry, history] = await Promise.all([
      invoke<BackupBatchTemplate>("read_backup_batch_template", { id, revision }),
      invoke<Summary[]>("backup_batch_template_history", { id }),
    ]);
    setPreview(entry);
    setVersions(history);
  }

  function importFile() {
    void act(async () => {
      const imported = await invoke<BackupBatchTemplate | null>("import_backup_batch_template");
      if (!imported) return;
      setCatalog(await invoke<Summary[]>("list_backup_batch_templates"));
      await read(imported.id, imported.revision);
      setNotice("가져온 템플릿을 검토 대기로 저장했습니다.");
    });
  }

  function duplicate(template: BackupBatchTemplate) {
    void act(async () => {
      const name = Array.from(template.definition.name).slice(0, 77).join("") + " 사본";
      const copied = await invoke<BackupBatchTemplate>("duplicate_backup_batch_template", { id: template.id, revision: template.revision, name });
      setCatalog(await invoke<Summary[]>("list_backup_batch_templates"));
      await read(copied.id, copied.revision);
      setNotice("템플릿 사본을 저장했습니다.");
    });
  }

  function exportFile(template: BackupBatchTemplate) {
    void act(async () => {
      const file = await invoke<string | null>("export_backup_batch_template", { id: template.id, revision: template.revision });
      if (file) setNotice("템플릿을 JSON 파일로 저장했습니다.");
    });
  }

  return <dialog ref={dialog} className="dialog" aria-labelledby="batch-template-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="backup-batch-view">
      <h2 id="batch-template-title">백업 배치 템플릿</h2>
      <div className="backup-batch-toolbar">
        <button type="button" className="secondary small" disabled={busy} onClick={importFile}>JSON 가져오기</button>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="form-note" role="status">{notice}</p>}
      {!catalog && !error && <p role="status">템플릿을 불러오는 중…</p>}
      {catalog?.length === 0 && <p className="form-note">새 배치에서 템플릿을 저장하거나 JSON 파일을 가져오세요.</p>}
      {!!catalog?.length && <label className="field">템플릿<select value={preview?.id ?? ""} disabled={busy}
        onChange={event => { const id = event.target.value; if (id) void act(() => read(id, null)); }}>
        <option value="" disabled>템플릿 선택</option>
        {catalog.map(entry => <option key={entry.id} value={entry.id}>
          {entry.name} · v{entry.revision} · {entry.item_count}개{entry.reviewed ? "" : " · 검토 대기"}
        </option>)}
      </select></label>}
      {preview && <>
        <label className="field">버전 이력<select value={preview.revision} disabled={busy}
          onChange={event => { const revision = Number(event.target.value); void act(() => read(preview.id, revision)); }}>
          {versions.map(version => <option key={version.revision} value={version.revision}>
            v{version.revision} · {version.name} · {formatBackupTime(version.recorded_at)}{version.reviewed ? "" : " · 검토 대기"}
          </option>)}
        </select></label>
        {(preview.definition.max_parallelism ?? 1) > 1 && <p className="form-note">동시 실행 최대 {preview.definition.max_parallelism}개</p>}
        {preview.definition.retry_failed_steps && <p className="form-note">계획의 재시도 설정 사용</p>}
        {Object.keys(preview.definition.variables ?? {}).length > 0 && <details className="backup-history-detail">
          <summary>배치 일반 변수</summary><pre>{formatBackupVariables(preview.definition.variables)}</pre>
        </details>}
        <ol className="audit-list backup-template-items" aria-label="버전의 백업 계획">
          {preview.definition.items.map(item => {
            const prefix = item.prefix;
            const prefixSource = prefix?.source === "previous_run" ? prefix.profile_id : null;
            const prefixLabel = prefixSource ? `선행 실행 ID (${preview.definition.items.find(plan => plan.profile_id === prefixSource)?.profile_name ?? prefixSource})`
              : prefix?.source === "literal" ? prefix.value : prefix?.source === "variable" ? `일반 변수 ${prefix.name}` : "";
            return <li key={item.profile_id} className="backup-history-row"><div>
              <strong>{item.profile_name}</strong>
              <p>{item.project_name} · {item.engine} · {item.environment} · 계획 버전 {item.revision}</p>
              {item.depends_on?.length ? <p>선행 계획 · {item.depends_on.map(id =>
                preview.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p> : null}
              {item.on_failure_of?.length ? <p>실패 시 실행 · {item.on_failure_of.map(id =>
                preview.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p> : null}
              {prefixLabel && <p>파일 이름 접두어 · {prefixLabel}</p>}
            </div></li>;
          })}
        </ol>
        <div className="backup-batch-toolbar">
          <button type="button" className="primary small" disabled={busy} onClick={() => onApply(preview)}>배치에 불러오기</button>
          <button type="button" className="secondary small" disabled={busy} onClick={() => duplicate(preview)}>이 버전 복제</button>
          <button type="button" className="secondary small" disabled={busy} onClick={() => exportFile(preview)}>JSON 내보내기</button>
        </div>
      </>}
      <div className="dialog-actions"><button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button></div>
    </div>
  </dialog>;
}

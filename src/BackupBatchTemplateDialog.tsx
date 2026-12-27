import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, ArrowRight, CircleAlert, Copy, Download, Plus, RefreshCw, Search, Upload, X } from "lucide-react";
import { formatBackupTime } from "./BackupPlanDialog";
import { BackupTemplateComparison } from "./BackupTemplateComparison";
import { Dialog } from "./Dialog";
import { ScopedFavoriteButton } from "./ScopedFavoriteButton";
import { formatBackupVariables, type BackupVariables } from "./BackupWorkspaceVariablesDialog";
import "./backupBatchTemplate.css";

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
export type BackupBatchTemplateLocation = { id: string; revision: number };

function readTemplate(id: string, revision: number | null) {
  return Promise.all([
    invoke<BackupBatchTemplate>("read_backup_batch_template", { id, revision }),
    invoke<Summary[]>("backup_batch_template_history", { id }),
  ]);
}

export function BackupBatchTemplateDialog({ onApply, onClose, onEditBatch, editingBatch, initialTemplate }: {
  onApply: (template: BackupBatchTemplate) => void;
  onClose: () => void;
  onEditBatch: () => void;
  editingBatch: boolean;
  initialTemplate?: BackupBatchTemplateLocation;
}) {
  const [catalog, setCatalog] = useState<Summary[] | null>(null);
  const [versions, setVersions] = useState<Summary[]>([]);
  const [selected, setSelected] = useState<BackupBatchTemplate | null>(null);
  const [failedRead, setFailedRead] = useState<{ id: string; revision: number | null } | null>(null);
  const [query, setQuery] = useState<string | null>(null);
  const [focusedEntry, setFocusedEntry] = useState<string | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const searchToggle = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const browser = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  useEffect(() => {
    let live = true;
    async function load() {
      setBusy(true);
      setCatalog(null);
      setQuery(null);
      setSelected(null);
      setFailedRead(null);
      setVersions([]);
      setError("");
      setNotice("");
      try {
        const list = await invoke<Summary[]>("list_backup_batch_templates");
        if (!live) return;
        setCatalog(list);
        const selected = initialTemplate ?? list[0];
        if (!selected) return;
        if (initialTemplate && !list.some(item => item.id === initialTemplate.id)) {
          setError("요청한 템플릿이 목록에 없습니다.");
          return;
        }
        await read(selected.id, initialTemplate?.revision ?? null, () => live);
      } catch (cause) {
        if (live) setError(String(cause));
      } finally {
        if (live) setBusy(false);
      }
    }
    void load();
    return () => { live = false; };
  }, [initialTemplate, reload]);

  async function act(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    // Cancelling the native import picker must leave a failed catalog retryable.
    if (catalog) setError("");
    setNotice("");
    try { await operation(); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  async function read(id: string, revision: number | null, live = () => true) {
    try {
      const [entry, history] = await readTemplate(id, revision);
      if (!live()) return;
      setSelected(entry);
      setVersions(history);
      setFailedRead(null);
      return true;
    } catch {
      if (!live()) return;
      // A failed selection must never re-enable actions for the previous version.
      setSelected(null);
      setVersions([]);
      setFailedRead({ id, revision });
      return false;
    }
  }

  function importFile() {
    void act(async () => {
      const imported = await invoke<BackupBatchTemplate | null>("import_backup_batch_template");
      if (!imported) return;
      setQuery(null);
      setCatalog(await invoke<Summary[]>("list_backup_batch_templates"));
      setError("");
      if (await read(imported.id, imported.revision)) setNotice("가져온 템플릿을 검토 대기로 저장했습니다.");
    });
  }

  function duplicate(template: BackupBatchTemplate) {
    void act(async () => {
      const name = Array.from(template.definition.name).slice(0, 77).join("") + " 사본";
      const copied = await invoke<BackupBatchTemplate>("duplicate_backup_batch_template", { id: template.id, revision: template.revision, name });
      setQuery(null);
      setCatalog(await invoke<Summary[]>("list_backup_batch_templates"));
      if (await read(copied.id, copied.revision)) setNotice("템플릿 사본을 저장했습니다.");
    });
  }

  function exportFile(template: BackupBatchTemplate) {
    void act(async () => {
      const file = await invoke<string | null>("export_backup_batch_template", { id: template.id, revision: template.revision });
      if (file) setNotice("템플릿을 JSON 파일로 저장했습니다.");
    });
  }

  const empty = catalog?.length === 0;
  const hasTemplates = !!catalog?.length;
  const searching = query !== null;
  const terms = query?.normalize().toLowerCase().trim().split(/\s+/).filter(Boolean) ?? [];
  const results = (catalog ?? []).filter(entry => {
    if (!terms.length) return true;
    const name = entry.name.normalize().toLowerCase();
    return terms.every(term => name.includes(term));
  });
  // A hidden selection must not remain available to load, copy or export.
  const preview = results.some(entry => entry.id === selected?.id) ? selected : null;
  const failed = failedRead && results.find(entry => entry.id === failedRead.id);
  const tabStop = results.find(entry => entry.id === focusedEntry)?.id ?? preview?.id ?? failed?.id ?? results[0]?.id;
  useLayoutEffect(() => {
    // In narrow windows the preview scrolls with its sticky template picker.
    if (browser.current) browser.current.scrollTop = 0;
  }, [preview]);
  useEffect(() => {
    if (searching) search.current?.focus();
  }, [searching]);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query]);
  useEffect(() => {
    if (preview && !searching) list.current?.querySelector('[aria-pressed="true"]')?.scrollIntoView({ block: "nearest" });
  }, [preview, searching]);
  useEffect(() => {
    // The modal opens before its catalog arrives. Respect focus already moved by the user.
    if (!busy && list.current?.closest("dialog") === document.activeElement) {
      list.current?.querySelector<HTMLButtonElement>('button[tabindex="0"]')?.focus();
    }
  }, [busy]);

  function moveEntryFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let target: number;
    switch (event.key) {
      case "Home": target = 0; break;
      case "End": target = results.length - 1; break;
      case "ArrowUp": target = Math.max(0, index - 1); break;
      case "ArrowDown": target = Math.min(results.length - 1, index + 1); break;
      default: return;
    }
    event.preventDefault();
    list.current?.querySelectorAll("button")[target]?.focus();
  }

  function closeSearch() {
    setQuery(null);
    searchToggle.current?.focus();
  }
  function handleKey(event: KeyboardEvent<HTMLDialogElement>) {
    if (!hasTemplates || event.nativeEvent.isComposing || event.defaultPrevented ||
      (event.target as Element).closest("dialog") !== event.currentTarget) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
      event.preventDefault();
      if (searching) { search.current?.focus(); search.current?.select(); }
      else setQuery("");
    } else if (searching && event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    } else if (event.target === search.current && event.key === "Enter") {
      event.preventDefault();
      if (results.length) void act(() => read(results[0].id, null));
    }
  }

  return <Dialog title="백업 배치 템플릿" className="backup-template-dialog" onClose={onClose} busy={busy} onKeyDown={handleKey}>
    <div className="backup-template-shell" aria-busy={busy}>
      {(error || notice) && <div className="backup-template-message">
        {error && <p className="form-error" role="alert">{error}</p>}
        {notice && <p className="form-note" role="status">{notice}</p>}
      </div>}
      {!catalog && busy && !error && <p className="backup-template-loading" role="status">템플릿을 불러오는 중…</p>}
      {empty && <section className="backup-template-empty" aria-labelledby="batch-template-empty-title">
        <span className="backup-template-empty-icon"><Archive size={20} aria-hidden /></span>
        <div>
          <h3 id="batch-template-empty-title">저장된 템플릿이 없습니다</h3>
          <p>배치를 만든 뒤 <span>‘템플릿으로 저장’을</span> 선택하세요.</p>
        </div>
      </section>}
      {hasTemplates && <div className="backup-template-browser" ref={browser}>
        <section className="backup-template-catalog" aria-labelledby="batch-template-catalog">
          <div className="backup-template-catalog-heading">
            <h3 id="batch-template-catalog">템플릿 목록</h3>
            <button type="button" ref={searchToggle} className="icon-button" aria-expanded={searching}
              aria-label={searching ? "검색 닫기" : "템플릿 검색"} title={searching ? "검색 닫기 (Esc)" : "템플릿 검색 (Ctrl+F)"}
              onClick={() => searching ? closeSearch() : setQuery("")}>
              {searching ? <X size={15} aria-hidden /> : <Search size={15} aria-hidden />}
            </button>
          </div>
          <select className="backup-template-picker" aria-labelledby="batch-template-catalog" value={preview?.id ?? ""}
            disabled={busy || !results.length} onChange={event => { const id = event.target.value; void act(() => read(id, null)); }}>
            {!preview && <option value="" disabled>{results.length ? "템플릿 선택" : "검색 결과 없음"}</option>}
            {results.map(entry => <option key={entry.id} value={entry.id}>
              {entry.name}{entry.reviewed ? "" : " · 검토 대기"}
            </option>)}
          </select>
          {searching && <div className="backup-template-search">
            <input type="search" ref={search} aria-label="템플릿 이름 검색" placeholder="템플릿 이름" maxLength={160}
              value={query} onChange={event => setQuery(event.target.value)} />
            <span role="status">{results.length}개</span>
          </div>}
          <ul ref={list}>
            {results.map((entry, index) => <li key={entry.id}>
              <button type="button" aria-pressed={entry.id === preview?.id} aria-disabled={busy} title={entry.name}
                tabIndex={entry.id === tabStop ? 0 : -1} aria-keyshortcuts="ArrowUp ArrowDown Home End"
                onFocus={() => setFocusedEntry(entry.id)} onBlur={() => setFocusedEntry(null)}
                onKeyDown={event => moveEntryFocus(event, index)}
                onClick={() => void act(() => read(entry.id, null))}>
                <strong>{entry.name}</strong>
                <small>v{entry.revision} · 계획 {entry.item_count}개{entry.reviewed ? "" : " · 검토 대기"}</small>
              </button>
            </li>)}
          </ul>
        </section>
        <section className="backup-template-preview" aria-label="템플릿 미리보기">
          {preview ? <>
            <header key={preview.id} className="backup-template-preview-heading">
              <div>
                <h3>{preview.definition.name}</h3>
                <p>
                  <time id="batch-template-recorded-at" dateTime={new Date(preview.recorded_at * 1000).toISOString()}>
                    {formatBackupTime(preview.recorded_at)} 저장
                  </time>
                </p>
              </div>
              <label className="field">버전 이력<select value={preview.revision} disabled={busy} aria-describedby="batch-template-recorded-at"
                onChange={event => { const revision = Number(event.target.value); void act(() => read(preview.id, revision)); }}>
                {versions.map(version => <option key={version.revision} value={version.revision}>
                  v{version.revision}
                  {version.revision === preview.current_revision ? " · 최신" : ""}
                  {version.name !== preview.definition.name ? ` · ${version.name}` : ""}
                  {version.reviewed ? "" : " · 검토 대기"}
                </option>)}
              </select></label>
            </header>
            <div className="backup-template-preview-content" key={preview.id + ":" + preview.revision}>
              {!preview.reviewed && <p className="backup-template-review-state">
                <CircleAlert size={14} aria-hidden /> 검토 대기 · 배치에서 백업 계획을 확인하세요.
              </p>}
              <BackupTemplateComparison preview={preview} versions={versions} busy={busy} />
              {(preview.definition.max_parallelism ?? 1) > 1 && <p className="form-note">동시 실행 최대 {preview.definition.max_parallelism}개</p>}
              {preview.definition.retry_failed_steps && <p className="form-note">계획의 재시도 설정 사용</p>}
              <h4 className="backup-template-plan-heading" id="batch-template-plans">백업 계획 <span>{preview.definition.items.length}개</span></h4>
              <ol className="backup-template-items" aria-labelledby="batch-template-plans">
                {preview.definition.items.map(item => {
                  const prefix = item.prefix;
                  const prefixSource = prefix?.source === "previous_run" ? prefix.profile_id : null;
                  const prefixLabel = prefixSource ? `선행 실행 ID (${preview.definition.items.find(plan => plan.profile_id === prefixSource)?.profile_name ?? prefixSource})`
                    : prefix?.source === "literal" ? prefix.value : prefix?.source === "variable" ? `일반 변수 ${prefix.name}` : "";
                  return <li key={item.profile_id}>
                    <div className="backup-template-item-heading">
                      <strong>{item.profile_name}</strong>
                      <span className={`environment ${item.environment.toLowerCase()}`}>{item.environment}</span>
                    </div>
                    <p>{item.project_name} · {item.engine} · 계획 버전 {item.revision}</p>
                    {item.depends_on?.length ? <p>선행 계획 · {item.depends_on.map(id =>
                      preview.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p> : null}
                    {item.on_failure_of?.length ? <p>실패 시 실행 · {item.on_failure_of.map(id =>
                      preview.definition.items.find(plan => plan.profile_id === id)?.profile_name ?? id).join(", ")}</p> : null}
                    {prefixLabel && <p>파일 이름 접두어 · {prefixLabel}</p>}
                  </li>;
                })}
              </ol>
              {Object.keys(preview.definition.variables ?? {}).length > 0 && <details className="backup-history-detail">
                <summary>배치 일반 변수</summary><pre>{formatBackupVariables(preview.definition.variables)}</pre>
              </details>}
              <div className="backup-template-tools" role="group" aria-label="선택한 템플릿 작업">
                <ScopedFavoriteButton target={{ kind: "backup_batch_template", template_id: preview.id }} name={preview.definition.name} />
                <button type="button" className="secondary small" disabled={busy} onClick={() => duplicate(preview)}>
                  <Copy size={13} aria-hidden /> 이 버전 복제
                </button>
                <button type="button" className="secondary small" disabled={busy} onClick={() => exportFile(preview)}>
                  <Download size={13} aria-hidden /> JSON 내보내기
                </button>
              </div>
            </div>
          </> : failed && failedRead ? <div className="backup-template-read-error">
            <CircleAlert size={18} aria-hidden />
            <div role="alert">
              <h3>{failed.name} · {failedRead.revision === null ? "최신 버전" : "v" + failedRead.revision}</h3>
              <p>이 버전을 불러오지 못했습니다. 다시 시도하거나 목록에서 다른 템플릿을 선택하세요.</p>
            </div>
            <button type="button" className="secondary small" disabled={busy}
              onClick={() => void act(() => read(failedRead.id, failedRead.revision))}>
              <RefreshCw size={14} aria-hidden /> 다시 시도
            </button>
          </div> : <p className="form-note" role="status">{busy ? "미리보기를 불러오는 중…"
            : results.length ? "목록에서 템플릿을 선택하세요." : "검색한 이름과 일치하는 템플릿이 없습니다."}</p>}
        </section>
      </div>}
      {(catalog || error || !busy) && <footer className="backup-template-footer">
        <button type="button" className="secondary small" disabled={busy} onClick={importFile}>
          <Upload size={14} aria-hidden /> JSON 가져오기
        </button>
        {!catalog && <button type="button" className="primary small" disabled={busy}
          onClick={() => setReload(value => value + 1)}>
          <RefreshCw size={14} aria-hidden /> 목록 다시 불러오기
        </button>}
        {empty && <button type="button" className="primary small" disabled={busy} onClick={onEditBatch}>
          {editingBatch ? <>배치 편집으로 돌아가기 <ArrowRight size={14} aria-hidden /></>
            : <><Plus size={14} aria-hidden /> 새 배치 만들기</>}
        </button>}
        {hasTemplates && <button type="button" className="primary small" disabled={busy || !preview} onClick={() => {
          if (preview) onApply(preview);
        }}>배치에 불러오기 <ArrowRight size={14} aria-hidden /></button>}
      </footer>}
    </div>
  </Dialog>;
}

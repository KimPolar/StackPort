import { useEffect, useId, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CalendarClock } from "lucide-react";
import type { RelationalEngine } from "./catalogPalette";
import { DictionaryScheduleDialog } from "./DictionaryScheduleDialog";
import { Dialog } from "./Dialog";
import { dictionaryFormats, dictionaryPath, type DictionaryFormat } from "./dictionaryFormat";
import "./documentExport.css";

export type LiveSchemaDictionaryTarget = { connection: string; environment: string } & (
  { engine: "postgres"; id: string; profileId: string; schema: number; scopeName: string; object: { id: number; name: string } | null }
  | { engine: "mysql"; id: string; profileId: string; database: string; product: "MySQL" | "MariaDB"; object: string | null }
  | { engine: RelationalEngine; id: string; profileId: string; schema: string; product: string; object: { id: number | string; name: string } | null }
);
type Preview = { text: string; fingerprint: string; objects: number; columns: number; rules: number };
type Report = { objects: number; size_bytes: number; audit_warning: string | null };
const number = new Intl.NumberFormat("ko-KR");

export function LiveSchemaDictionaryDialog({ target, unavailable, onBusy, onClose }: {
  target: LiveSchemaDictionaryTarget; unavailable?: string; onBusy?: (busy: boolean) => void; onClose: () => void;
}) {
  const [scope, setScope] = useState(target.object !== null ? "selected" : "all");
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [format, setFormat] = useState<DictionaryFormat>("html");
  const [destination, setDestination] = useState("");
  const [saved, setSaved] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const pending = useRef(false);
  const field = useId();
  const engine = target.engine === "postgres" ? "PostgreSQL" : target.product;
  const scopeName = target.engine === "postgres" ? target.scopeName : target.engine === "mysql" ? target.database : target.schema;
  const objectName = target.engine === "mysql" ? target.object : target.object?.name;
  const scheduleConnection = target.engine === "postgres"
    ? { engineLabel: engine, scopeName, request: { engine: "postgres", session_id: target.id, schema: target.schema } } as const
    : target.engine === "mysql"
      ? { engineLabel: engine, scopeName, request: { engine: "mysql", session_id: target.id, database: target.database } } as const
      : { engineLabel: engine, scopeName, request: { engine: target.engine, session_id: target.id, schema: target.schema } } as const;
  const request = useMemo(() => {
    const { engine, id } = target;
    return target.engine === "mysql"
      ? { engine, id, database: target.database, object: scope === "selected" ? target.object : null }
      : { engine, id, schema: target.schema, object: scope === "selected" ? target.object?.id ?? null : null };
  }, [target, scope]);

  useEffect(() => {
    if (unavailable) return;
    let live = true;
    void invoke<Preview>("preview_schema_dictionary", { scope: request }).then(result => {
      if (live) setPreview(result);
    }).catch(cause => { if (live) setPreviewError(String(cause)); });
    return () => { live = false; };
  }, [request, revision, unavailable]);

  function clearSave() { setSaved(null); setError(""); }

  function clearPreview() { setPreview(null); setPreviewError(""); clearSave(); }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    onBusy?.(true);
    clearSave();
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); onBusy?.(false); }
  }

  const loading = !unavailable && !preview && !previewError;
  return <><Dialog title={`${engine} 데이터 사전`} className="document-export-dialog" onClose={onClose} busy={busy}>
    <div className="document-export-browser">
      <form className="document-export-settings" aria-label="데이터 사전 저장" onSubmit={event => {
        event.preventDefault();
        if (preview && !unavailable && destination.trim()) void run(async () => {
          setSaved(await invoke<Report>("export_schema_dictionary", { scope: request, fingerprint: preview.fingerprint, format, destination: destination.trim() }));
        });
      }}>
        <p className="form-note"><strong>{target.connection}</strong> · {target.environment} · {scopeName}</p>
        <label className="field">문서 범위
          <select value={scope} disabled={busy || !objectName || Boolean(unavailable)} onChange={event => { setScope(event.target.value); clearPreview(); }}>
            <option value="all">전체 테이블과 뷰</option>
            {objectName && <option value="selected">선택한 객체 · {objectName}</option>}
          </select>
        </label>
        <label className="field">파일 형식
          <select value={format} disabled={busy || Boolean(unavailable)} onChange={event => {
            const next = event.target.value as DictionaryFormat;
            setFormat(next);
            setDestination(value => dictionaryPath(value, next));
            clearSave();
          }}>
            {Object.entries(dictionaryFormats).map(([key, item]) => <option key={key} value={key}>{item.label} (.{item.extension})</option>)}
          </select>
        </label>
        <div className="field">
          <label htmlFor={`${field}-path`}>새 파일 경로</label>
          <div className="file-input">
            <input id={`${field}-path`} required value={destination} disabled={busy || Boolean(unavailable)} placeholder="새 파일의 절대 경로"
              onChange={event => { setDestination(event.target.value); clearSave(); }} />
            <button type="button" className="secondary small" disabled={busy || Boolean(unavailable)} onClick={() => void run(async () => {
              const path = await invoke<string | null>("choose_schema_dictionary_path", { format });
              if (path !== null) setDestination(path);
            })}>찾아보기</button>
          </div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {saved && <div className="success-banner" role="status">
          <strong>데이터 사전을 저장했습니다.</strong>
          <span>객체 {number.format(saved.objects)}개 · {number.format(saved.size_bytes)} bytes</span>
          <span>{destination.trim()}</span>
          {saved.audit_warning && <span>{saved.audit_warning}</span>}
        </div>}
        <button type="submit" className="primary" disabled={!destination.trim() || !preview || busy || Boolean(unavailable)}>
          {busy ? "처리 중…" : "새 파일에 저장"}
        </button>
        <button type="button" className="secondary" disabled={busy || Boolean(unavailable)} onClick={() => setScheduleOpen(true)}>
          <CalendarClock size={15} aria-hidden /> 예약 설정
        </button>
      </form>
      <section className="document-export-preview" aria-label="데이터 사전 미리보기" aria-busy={loading}>
        <div className="diagram-export-preview-bar">
          {preview && !unavailable && <p className="form-note" role="status">객체 {preview.objects}개 · 열 {preview.columns}개 · 규칙 {preview.rules}개</p>}
          {loading && <p className="form-note" role="status">데이터 사전을 준비하는 중…</p>}
          {(!loading && !unavailable) && <button type="button" className="secondary small" disabled={busy}
            onClick={() => { clearPreview(); setRevision(value => value + 1); }}>미리보기 새로고침</button>}
        </div>
        {unavailable && <p className="form-error" role="alert">{unavailable}</p>}
        {!unavailable && previewError && <p className="form-error" role="alert">{previewError}</p>}
        {!unavailable && preview && <iframe title="데이터 사전 문서" sandbox="" srcDoc={preview.text} />}
      </section>
    </div>
  </Dialog>
    {scheduleOpen && <DictionaryScheduleDialog
      profile={{ id: target.profileId, name: target.connection, environment: target.environment }}
      connection={scheduleConnection} object={scope === "selected" ? objectName ?? null : null} format={format}
      onBusy={onBusy} onClose={() => setScheduleOpen(false)} />}
  </>;
}

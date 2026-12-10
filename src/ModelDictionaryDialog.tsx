import { useEffect, useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { modelEntityLabel, type ModelDocument, type ModelVersion } from "./schemaModel";
import "./documentExport.css";

const formats = { pdf: "PDF", html: "HTML", markdown: "Markdown", csv: "CSV" } as const;
type Format = keyof typeof formats;
type Report = { text: string; entities: number; columns: number; relationships: number };
type SavedSnapshot = { revision: number; document: ModelDocument };
const extensions = { pdf: "pdf", html: "html", markdown: "md", csv: "csv" } as const;
const number = new Intl.NumberFormat("ko-KR");

export function ModelDictionaryDialog({ document, revision, versions, dirty, projectId, modelId, onClose }: {
  document: ModelDocument; revision: number; versions: ModelVersion[]; dirty: boolean;
  projectId: string; modelId: string; onClose: () => void;
}) {
  const fieldId = useId();
  const [source, setSource] = useState("");
  const [snapshot, setSnapshot] = useState<SavedSnapshot | null>(null);
  const [scope, setScope] = useState("");
  const [preview, setPreview] = useState<Report | null>(null);
  const [previewError, setPreviewError] = useState("");
  const [format, setFormat] = useState<Format>("pdf");
  const [destination, setDestination] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const selected = source ? snapshot?.document : document;
  const selectedRevision = source ? snapshot?.revision ?? null : dirty ? null : revision;

  useEffect(() => {
    if (!source) return;
    const revision = Number(source);
    let live = true;
    void invoke<ModelDocument>("read_schema_model_version", { projectId, id: modelId, revision }).then(document => {
      if (live) setSnapshot({ document, revision });
    }).catch(cause => { if (live) setPreviewError(String(cause)); });
    return () => { live = false; };
  }, [projectId, modelId, source]);

  useEffect(() => {
    if (!selected) return;
    let live = true;
    void invoke<Report>("model_dictionary_preview", { document: selected, revision: selectedRevision, scope: scope || null }).then(report => {
      if (live) setPreview(report);
    }).catch(cause => { if (live) setPreviewError(String(cause)); });
    return () => { live = false; };
  }, [selected, selectedRevision, scope]);

  function clearResult() {
    setError("");
    setSaved(null);
  }

  function resetPreview() {
    setPreview(null);
    setPreviewError("");
    clearResult();
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    clearResult();
    try { await operation(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  const loading = !preview && !previewError;
  return <Dialog title="모델 데이터 사전" className="document-export-dialog" onClose={onClose} busy={busy}>
    <div className="document-export-browser">
      <form className="document-export-settings" aria-label="데이터 사전 저장" onSubmit={event => {
        event.preventDefault();
        if (selected && preview && destination.trim()) void run(async () => {
          setSaved(await invoke<number>("export_model_dictionary", {
            document: selected, revision: selectedRevision, scope: scope || null, format, destination: destination.trim(),
          }));
        });
      }}>
        <label className="field"><span id={`${fieldId}-source`}>문서 원본</span>
          <select aria-labelledby={`${fieldId}-source`} value={source} disabled={busy} onChange={event => {
            const next = event.target.value;
            if (source === next) return;
            setSource(next);
            setSnapshot(null);
            setScope("");
            resetPreview();
          }}>
            <option value="">{dirty ? "현재 편집 중인 초안" : `현재 저장본 · v${revision}`}</option>
            {versions.filter(item => dirty || item.revision !== revision).map(item =>
              <option key={item.revision} value={item.revision}>v{item.revision} · {item.name}</option>)}
          </select>
        </label>
        <label className="field"><span id={`${fieldId}-scope`}>문서 범위</span>
          <select aria-labelledby={`${fieldId}-scope`} value={scope} disabled={busy || !selected} onChange={event => {
            setScope(event.target.value);
            resetPreview();
          }}>
            <option value="">전체 엔터티</option>
            {selected?.entities.map(entity => <option key={entity.id} value={entity.id}>{modelEntityLabel(entity)}</option>)}
          </select>
        </label>
        <label className="field"><span id={`${fieldId}-format`}>파일 형식</span>
          <select aria-labelledby={`${fieldId}-format`} value={format} disabled={busy} onChange={event => {
            const next = event.target.value as Format;
            setFormat(next);
            setDestination(value => value.replace(/\.(pdf|html|md|csv)$/i, `.${extensions[next]}`));
            clearResult();
          }}>
            {Object.entries(formats).map(([key, name]) => <option key={key} value={key}>{name} (.{extensions[key as Format]})</option>)}
          </select>
        </label>
        {format === "csv" && <p className="form-note">CSV에는 엔터티별 열과 참조 열을 표로 저장합니다.</p>}
        <div className="field">
          <label htmlFor={`${fieldId}-path`}>새 파일 경로</label>
          <div className="file-input">
            <input id={`${fieldId}-path`} required value={destination} disabled={busy} placeholder="새 파일의 절대 경로"
              onChange={event => { setDestination(event.target.value); clearResult(); }} />
            <button type="button" className="secondary small" disabled={busy} onClick={() => void run(async () => {
              const path = await invoke<string | null>("choose_model_dictionary_path", { format });
              if (path !== null) setDestination(path);
            })}>찾아보기</button>
          </div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {saved !== null && <div className="success-banner" role="status">
          <strong>데이터 사전을 저장했습니다.</strong>
          <span>{number.format(saved)} bytes · {destination.trim()}</span>
        </div>}
        <button type="submit" className="primary" disabled={!destination.trim() || !preview || busy}>
          {busy ? "처리 중…" : "새 파일에 저장"}
        </button>
      </form>
      <section className="document-export-preview" aria-label="데이터 사전 미리보기" aria-busy={loading}>
        {loading && <p className="form-note" role="status">데이터 사전을 준비하는 중…</p>}
        {previewError && <p className="form-error" role="alert">{previewError}</p>}
        {preview && <>
          <p className="form-note" role="status">엔터티 {preview.entities}개 · 열 {preview.columns}개 · 관계 {preview.relationships}개</p>
          <iframe title="데이터 사전 문서" sandbox="" srcDoc={preview.text} />
        </>}
      </section>
    </div>
  </Dialog>;
}

import { useId, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { modelEngines, modelKinds, type ModelDocument, type ModelEngine, type ModelKind, type ModelVersion } from "./schemaModel";

type ModelSummary = { name: string; kind: ModelKind; engine: ModelEngine | null; document_format: number; entities: number; relationships: number };
type ArchiveVersion = ModelSummary & { revision: number; saved_at: number };
type Preview = { fingerprint: string; format: number; versions: ArchiveVersion[]; draft: ModelSummary | null };
type Report = { versions: number; draft: boolean; size_bytes: number };
const timestamp = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short" });
const size = new Intl.NumberFormat("ko-KR");

function ArchivePath({ saving, path, busy, onChange, onBrowse }: {
  saving?: boolean; path: string; busy: boolean; onChange: (path: string) => void; onBrowse: () => void;
}) {
  const id = useId();
  return <div className="field">
    <label htmlFor={id}>{saving ? "새 모델 파일 경로" : "모델 파일 경로"}</label>
    <div className="file-input">
      <input id={id} required value={path} disabled={busy} placeholder=".json 파일의 절대 경로" onChange={event => onChange(event.target.value)} />
      <button className="secondary" type="button" disabled={busy} onClick={onBrowse}>찾아보기</button>
    </div>
  </div>;
}

export function ModelArchiveExportDialog({ document, dirty, projectId, modelId, revision, versions, onClose }: {
  document: ModelDocument; dirty: boolean; projectId: string; modelId: string; revision: number;
  versions: ModelVersion[]; onClose: () => void;
}) {
  const fieldId = useId();
  const [path, setPath] = useState("");
  const [selected, setSelected] = useState("");
  const [includeDraft, setIncludeDraft] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const canInclude = dirty && (!selected || Number(selected) === revision);

  function clearResult() {
    setError("");
    setReport(null);
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    clearResult();
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="모델 파일 내보내기" className="model-archive-dialog" busy={busy} onClose={onClose}>
    <form aria-busy={busy} onSubmit={event => {
      event.preventDefault();
      if (!path.trim()) return;
      void run(async () => setReport(await invoke<Report>("export_schema_model_archive", {
        projectId, id: modelId, expected: revision, selected: selected ? Number(selected) : null,
        draft: canInclude && includeDraft ? document : null, destination: path.trim(),
      })));
    }}>
      <p className="confirm-copy"><strong>{document.name || "이름 없는 모델"}</strong> · 최신 저장 버전 {revision}</p>
      <label className="field"><span id={`${fieldId}-scope`}>내보낼 버전</span>
        <select aria-labelledby={`${fieldId}-scope`} value={selected} disabled={busy} onChange={event => {
          setSelected(event.target.value);
          clearResult();
        }}>
          <option value="">전체 저장 이력</option>
          {versions.map(version => <option key={version.revision} value={version.revision}>v{version.revision} · {version.name}</option>)}
        </select>
      </label>
      {dirty && <label className="files-check model-archive-check">
        <input type="checkbox" checked={canInclude && includeDraft} disabled={busy || !canInclude}
          onChange={event => { setIncludeDraft(event.target.checked); clearResult(); }} /> 편집 중인 초안 포함
      </label>}
      {dirty && !canInclude && <p className="form-note model-archive-hint">초안은 기준 버전인 v{revision}과 함께 저장할 수 있습니다.</p>}
      <ArchivePath saving path={path} busy={busy} onChange={value => { setPath(value); clearResult(); }} onBrowse={() => void run(async () => {
        const choice = await invoke<string | null>("choose_model_archive_path", { saving: true });
        if (choice !== null) setPath(choice);
      })} />
      {error && <p className="form-error" role="alert">{error}</p>}
      {report && <div className="success-banner" role="status">
        <strong>모델 파일을 저장했습니다.</strong>
        <span>저장 버전 {report.versions}개{report.draft && " · 초안 포함"} · {size.format(report.size_bytes)} bytes</span>
        <span>{path.trim()}</span>
      </div>}
      <div className="dialog-actions"><button type="submit" className="primary" disabled={busy || !path.trim()}>
        {busy ? "처리 중…" : "새 파일에 저장"}
      </button></div>
    </form>
  </Dialog>;
}

export function ModelArchiveImportDialog({ project, onClose, onCreated }: {
  project: { id: string; name: string }; onClose: () => void; onCreated: (id: string) => void;
}) {
  const [path, setPath] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [includeDraft, setIncludeDraft] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const latest = preview?.versions.at(-1);

  function setFile(value: string) {
    setPath(value);
    setPreview(null);
    setIncludeDraft(false);
    setError("");
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  function reviewFile() {
    void run(async () => {
      setPreview(null);
      const result = await invoke<Preview>("preview_schema_model_archive", { path: path.trim() });
      setPreview(result);
      setIncludeDraft(!!result.draft);
    });
  }

  return <Dialog title="모델 파일 가져오기" className="model-archive-dialog model-archive-import" busy={busy} onClose={onClose}>
    <form aria-busy={busy} onSubmit={event => {
      event.preventDefault();
      if (!preview) { if (path.trim()) reviewFile(); return; }
      void run(async () => onCreated(await invoke<string>("import_schema_model_archive", {
        projectId: project.id, path: path.trim(), fingerprint: preview.fingerprint, includeDraft,
      })));
    }}>
      <p className="confirm-copy"><strong>{project.name}</strong> 프로젝트에 새 모델로 추가합니다.</p>
      <ArchivePath path={path} busy={busy} onChange={setFile} onBrowse={() => void run(async () => {
        const choice = await invoke<string | null>("choose_model_archive_path", { saving: false });
        if (choice !== null) setFile(choice);
      })} />
      {error && <p className="form-error" role="alert">{error}</p>}
      {preview && latest && <section className="model-archive-review" aria-label="가져올 모델">
        <div className="model-section-heading"><h3>{latest.name}</h3><p className="form-note">
          {modelKinds[latest.kind]}{latest.engine && ` · ${modelEngines[latest.engine]}`} · 최신 v{latest.revision}
        </p></div>
        <div className="table-wrap model-archive-versions">
          <table aria-label="가져올 버전 이력">
            <thead><tr><th scope="col">버전</th><th scope="col">모델 이름</th><th scope="col">저장 시각</th><th scope="col">엔터티</th><th scope="col">관계</th></tr></thead>
            <tbody>{[...preview.versions].reverse().map(item => <tr key={item.revision}>
              <td>v{item.revision}</td><th scope="row">{item.name}</th><td>{timestamp.format(new Date(item.saved_at * 1000))}</td>
              <td>{item.entities}</td><td>{item.relationships}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {preview.draft && <label className="files-check model-archive-check">
          <input type="checkbox" checked={includeDraft} disabled={busy} onChange={event => setIncludeDraft(event.target.checked)} />
          보관된 초안 포함 <span className="form-note">v{latest.revision} 기준 · 엔터티 {preview.draft.entities}개</span>
        </label>}
      </section>}
      <div className="dialog-actions">
        {preview && <button type="button" className="secondary" disabled={busy} onClick={reviewFile}>파일 다시 확인</button>}
        <button type="submit" className="primary" disabled={busy || !path.trim()}>
          {busy ? "처리 중…" : preview ? "새 모델로 가져오기" : "파일 미리보기"}
        </button>
      </div>
    </form>
  </Dialog>;
}

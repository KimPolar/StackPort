import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { modelConversionEngines, modelEngines, modelKinds, type ModelDocument, type ModelEngine } from "./schemaModel";

type Mapping = { entity: string; column: string; table: string; name: string; source: string; automatic: string | null };
type Issue = { object: string; message: string; blocked: boolean };
type Preview = { document: ModelDocument | null; mappings: Mapping[]; issues: Issue[]; target_types: string[] };
type Override = { entity: string; column: string; data_type: string };

const rowsPerPage = 50;
const mappingKey = ({ entity, column }: Mapping) => `${entity}/${column}`;

export function ModelConversionDialog({ document, dirty, onSave, onClose }: {
  document: ModelDocument; dirty: boolean; onSave: (converted: ModelDocument) => Promise<void>; onClose: () => void;
}) {
  const [engine, setEngine] = useState<ModelEngine>(document.engine === "postgres" ? "sqlite" : "postgres");
  const [name, setName] = useState(`${Array.from(document.name).slice(0, 62).join("")} 변환`);
  const [overrides, setOverrides] = useState<Record<string, Override>>({});
  const [result, setResult] = useState<{ key: string; preview: Preview } | null>(null);
  const [page, setPage] = useState(0);
  const [reviewed, setReviewed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const key = JSON.stringify([engine, overrides]);
  const preview = result?.preview;
  const current = result?.key === key;
  const warningCount = preview?.issues.filter(issue => !issue.blocked).length ?? 0;
  const blockedCount = (preview?.issues.length ?? 0) - warningCount;
  const pages = Math.ceil((preview?.mappings.length ?? 0) / rowsPerPage);
  const canSave = current && !!preview?.document && !!name.trim() && (!warningCount || reviewed) && !busy;

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  function prepare() {
    setReviewed(false);
    void run(async () => {
      const preview = await invoke<Preview>("preview_schema_model_conversion", { document, engine, overrides: Object.values(overrides) });
      setResult({ key, preview });
    });
  }

  function apply(event: FormEvent) {
    event.preventDefault();
    if (canSave && preview?.document) {
      const converted = { ...preview.document, name: name.trim() };
      void run(() => onSave(converted));
    }
  }

  return <Dialog title="모델 변환" className="model-conversion-dialog" busy={busy} onClose={onClose}>
    <form onSubmit={apply} aria-busy={busy}>
      <p className="form-note"><strong>{document.name}</strong> · {document.engine ? modelEngines[document.engine] : modelKinds[document.kind]}{dirty && " · 편집 중인 초안"}</p>
      <div className="model-conversion-inputs">
        <label className="field">대상 DB 엔진<select value={engine} disabled={busy} onChange={event => {
          setEngine(event.target.value as ModelEngine); setResult(null); setOverrides({}); setPage(0); setReviewed(false); setError("");
        }}>
          {Object.entries(modelConversionEngines).filter(([value]) => value !== document.engine)
            .map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select></label>
        <label className="field">변환 모델 이름<input value={name} maxLength={80} required disabled={busy}
          onChange={event => setName(event.target.value)} /></label>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {preview && <>
        <p className="form-note" role="status">
          {preview.mappings.length}개 열 · 검토 {warningCount}건 · 수정 필요 {blockedCount}건
          {!current && " · 미리보기 갱신 필요"}
        </p>
        <div className="table-wrap model-conversion-mappings" tabIndex={0} role="region" aria-label="자료형 매핑 스크롤 영역">
          <table aria-label="자료형 매핑"><thead><tr><th scope="col">열</th><th scope="col">원본 자료형</th><th scope="col">대상 자료형</th></tr></thead>
            <tbody>{preview.mappings.slice(page * rowsPerPage, (page + 1) * rowsPerPage).map(row => {
              const rowKey = mappingKey(row);
              const choice = overrides[rowKey]?.data_type ?? "";
              return <tr key={rowKey}>
                <th scope="row">{row.table}.{row.name}</th>
                <td><code>{row.source || "미지정"}</code></td>
                <td><select aria-label={`${row.table}.${row.name} 대상 자료형`} value={choice} disabled={busy}
                  onChange={event => {
                    const type = event.target.value;
                    setReviewed(false);
                    setOverrides(previous => {
                      const next = { ...previous };
                      if (type) next[rowKey] = { entity: row.entity, column: row.column, data_type: type };
                      else delete next[rowKey];
                      return next;
                    });
                  }}>
                  <option value="">{row.automatic ? `${row.automatic} · 자동` : "자료형 선택"}</option>
                  {preview.target_types.map(type => <option value={type} key={type}>{type}</option>)}
                </select></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
        {pages > 1 && <div className="schema-compare-pages" role="group" aria-label="자료형 매핑 페이지">
          <button type="button" className="secondary small" disabled={page === 0 || busy} onClick={() => setPage(page - 1)}>이전</button>
          <span>{page + 1} / {pages}</span>
          <button type="button" className="secondary small" disabled={page + 1 === pages || busy} onClick={() => setPage(page + 1)}>다음</button>
        </div>}
        {preview.issues.length > 0 && <details className="model-conversion-issues" open>
          <summary>변환 검토 항목</summary>
          <ul>{preview.issues.map((issue, index) => <li key={index} className={issue.blocked ? "form-error" : undefined}>
            <strong>{issue.object}</strong> · {issue.message}
          </li>)}</ul>
        </details>}
        {current && !!preview.document && warningCount > 0 && <label className="files-check model-conversion-confirmation">
          <input type="checkbox" checked={reviewed} disabled={busy} onChange={event => setReviewed(event.target.checked)} />변환 후 달라지는 항목을 검토했습니다.
        </label>}
      </>}
      <div className="dialog-actions">
        <button type="button" className={current ? "secondary" : "primary"} disabled={busy} onClick={prepare}>변환 미리보기</button>
        {preview && <button type="submit" className="primary" disabled={!canSave}>변환 모델 저장</button>}
      </div>
    </form>
  </Dialog>;
}

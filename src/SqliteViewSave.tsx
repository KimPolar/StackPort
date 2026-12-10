import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SchemaSyncReviewForm, type SchemaSyncPreview, type SchemaSyncReport } from "./SchemaSyncReviewForm";
import { SqlParameterFields, type SqlParameterValue } from "./SqlParameterFields";
import { buildSqlQuery, type QueryStructure } from "./sqlQueryBuilder";
import type { DatabaseObject } from "./SqlSchemaDetails";

export function SqliteViewSave({ profileId, connection, draft, parameterNames, objects, defaultView, onBack, onBusy, onSaved }: {
  profileId: string;
  connection: string;
  draft: QueryStructure;
  parameterNames: string[];
  objects: DatabaseObject[];
  defaultView?: string;
  onBack: () => void;
  onBusy: (busy: boolean) => void;
  onSaved: () => Promise<void>;
}) {
  const used = new Set(draft.sources.map(source => source.details.object.name));
  const views = objects.filter(object => object.kind === "view" && object.name && !used.has(object.name));
  const initialView = views.find(view => view.name === defaultView);
  const [replace, setReplace] = useState(!!initialView);
  const [newName, setNewName] = useState("");
  const [existing, setExisting] = useState(initialView?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [review, setReview] = useState<SchemaSyncPreview | null>(null);
  const [backup, setBackup] = useState("");
  const [completed, setCompleted] = useState<{ name: string; report: SchemaSyncReport } | null>(null);
  const pending = useRef(false);
  const focus = useRef<HTMLHeadingElement>(null);
  const existingView = views.find(view => view.name === existing);

  useEffect(() => {
    focus.current?.focus();
    if (review) return () => { void invoke("cancel_schema_sync", { token: review.token }).catch(() => {}); };
  }, [review, completed]);

  function updateBusy(value: boolean) {
    setBusy(value);
    onBusy(value);
  }

  async function prepare(values: SqlParameterValue[]) {
    if (pending.current) return;
    setError("");
    const query = buildSqlQuery(draft, values);
    if ("error" in query) { setError(query.error); return; }
    const name = replace ? existingView?.name : newName.trim();
    if (!name) return;
    pending.current = true;
    updateBusy(true);
    try {
      setReview(await invoke<SchemaSyncPreview>("preview_sqlite_view", {
        profileId, draft: { name, replace, select: query.sql },
      }));
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; updateBusy(false); }
  }

  if (completed) return <div className="success-banner" role="status">
    <h3 tabIndex={-1} ref={focus}>{completed.name} 뷰 저장 완료</h3>
    <span>사전 백업 {completed.report.backup_path}</span>
    {completed.report.audit_warning && <span>{completed.report.audit_warning}</span>}
  </div>;

  return <>
    <div hidden={!!review}>
      <h3 tabIndex={-1} ref={review ? undefined : focus}>저장 대상</h3>
      <SqlParameterFields parameters={parameterNames.map((name, index) => ({ index: index + 1, name }))}
        submit={values => void prepare(values)} dismiss={onBack}
        view={{ busy, canReview: replace ? !!existingView : !!newName.trim(), target: <>
          <p className="form-note">{connection}</p>
          <label className="field">저장 방식<select value={replace ? "replace" : "create"} disabled={busy} onChange={event => {
            setReplace(event.target.value === "replace"); setError("");
          }}>
            <option value="create">새 뷰 만들기</option>
            {views.length > 0 && <option value="replace">기존 뷰 변경</option>}
          </select></label>
          {replace ? <>
            <label className="field">변경할 뷰<select value={existing} disabled={busy} onChange={event => {
              setExisting(event.target.value); setError("");
            }}>
              <option value="">뷰 선택</option>
              {views.map(view => <option key={view.name}>{view.name}</option>)}
            </select></label>
            {existingView?.ddl && <details><summary>현재 생성 SQL</summary><pre>{existingView.ddl}</pre></details>}
          </> : <label className="field">뷰 이름<input required maxLength={256} value={newName} disabled={busy}
            onChange={event => { setNewName(event.target.value); setError(""); }} /></label>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </> }} />
    </div>
    {review && <div>
      <h3 tabIndex={-1} ref={focus} className="sr-only">뷰 SQL 적용 검토</h3>
      <SchemaSyncReviewForm review={review} target={connection} backup={backup} onBackup={setBackup}
        impact={replace ? "기존 뷰의 열 이름과 순서 및 트리거를 유지합니다." : undefined}
        backLabel="저장 대상으로 돌아가기" onBack={() => setReview(null)} onBusy={updateBusy}
        onApplied={async report => {
          setCompleted({ name: review.objects[0], report });
          setReview(null);
          await onSaved();
        }} />
    </div>}
  </>;
}

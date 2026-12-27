import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Dialog, type GridEditExitGuard } from "./Dialog";
import { DiagramExportDialog } from "./DiagramExportDialog";
import { modelDiagramExport } from "./diagramExport";
import { ModelBulkEditDialog } from "./ModelBulkEditDialog";
import { ModelArchiveExportDialog } from "./ModelArchiveDialogs";
import { ModelComparisonDialog } from "./ModelComparisonDialog";
import { ModelConversionDialog } from "./ModelConversionDialog";
import { ModelDdlPreviewDialog } from "./ModelDdlPreviewDialog";
import { ModelDefinitionEditor } from "./ModelDefinitionEditor";
import { ModelLayoutDialog } from "./ModelLayoutDialog";
import { withoutRemovedEntities } from "./modelDiagramLayout";
import { ModelDictionaryDialog } from "./ModelDictionaryDialog";
import { ModelNameCheckDialog } from "./ModelNamingDialogs";
import { modelEngines } from "./schemaModel";
import type { ModelDocument, ModelVersion, OpenSchemaModel } from "./schemaModel";
import type { ModelMysqlConnection, ModelOracleConnection, ModelPostgresConnection, ModelSnowflakeConnection, ModelSqlServerConnection } from "./schemaModelNavigation";

export type ModelTarget = { projectId: string; projectName: string; id: string };
const timestamp = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short" });

export function ModelDocumentEditor({ target, initial, postgresConnections, mysqlConnections, sqlServerConnections, oracleConnections, snowflakeConnections, setExitGuard, onUpdated, onClose, onOpenCopy, onSchemaBusy, onSchemaApplied }: {
  target: ModelTarget;
  initial: OpenSchemaModel;
  postgresConnections: ModelPostgresConnection[];
  mysqlConnections: ModelMysqlConnection[];
  sqlServerConnections: ModelSqlServerConnection[];
  oracleConnections: ModelOracleConnection[];
  snowflakeConnections: ModelSnowflakeConnection[];
  setExitGuard: (guard: GridEditExitGuard | null) => void;
  onUpdated: () => void;
  onClose: () => void;
  onOpenCopy: (id: string) => void;
  onSchemaBusy: (busy: boolean) => void;
  onSchemaApplied: (profile: string) => void;
}) {
  const { projectId, projectName, id } = target;
  const [document, setDocument] = useState(initial.draft?.document ?? initial.document);
  const [base, setBase] = useState({ revision: initial.revision, document: initial.document });
  const [versions, setVersions] = useState<ModelVersion[]>([]);
  const [selectedVersion, setSelectedVersion] = useState(initial.revision);
  const versionSelect = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [checkpointError, setCheckpointError] = useState("");
  const [notice, setNotice] = useState(initial.draft ? "보관된 모델 초안을 열었습니다." : "");
  const [closeRequest, setCloseRequest] = useState<{ after: () => void } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showDdl, setShowDdl] = useState(false);
  const [showComparison, setShowComparison] = useState(false);
  const [showConversion, setShowConversion] = useState(false);
  const [showNameCheck, setShowNameCheck] = useState(false);
  const [showBulkEdit, setShowBulkEdit] = useState(false);
  const [showDictionary, setShowDictionary] = useState(false);
  const [showArchive, setShowArchive] = useState(false);
  const [showLayout, setShowLayout] = useState(false);
  const [showDiagramExport, setShowDiagramExport] = useState(false);
  const exportData = useMemo(() => showDiagramExport ? modelDiagramExport(document) : null, [showDiagramExport, document]);
  const [selection, setSelection] = useState("");
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const running = useRef(false);
  const revision = useRef(initial.revision);
  // Explicit saves may finish while an older autosave is still queued.
  const draftEpoch = useRef(0);
  const checkpoint = useRef({ stamp: initial.draft?.stamp ?? null,
    key: initial.draft ? JSON.stringify(initial.draft.document) : null });
  const key = JSON.stringify(document);
  const dirty = key !== JSON.stringify(base.document);

  useEffect(() => {
    let live = true;
    void invoke<ModelVersion[]>("list_schema_model_versions", { projectId, id }).then(list => {
      if (live) setVersions(list);
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId, id, base.revision]);

  const enqueue = useCallback(<T,>(operation: () => Promise<T>) => {
    const next = queue.current.then(operation);
    queue.current = next.catch(() => {});
    return next;
  }, []);

  const writeDraft = useCallback(async (draft: ModelDocument | null, nextKey: string | null, force = false) => {
    if (!force && checkpoint.current.key === nextKey) return;
    const stamp = await invoke<string | null>("save_schema_model_draft", {
      projectId, id, expected: revision.current, stamp: checkpoint.current.stamp, document: draft,
    });
    if (Boolean(checkpoint.current.stamp) !== Boolean(stamp)) onUpdated();
    checkpoint.current = { stamp, key: nextKey };
  }, [projectId, id, onUpdated]);

  useEffect(() => {
    let live = true;
    const epoch = draftEpoch.current;
    const timer = window.setTimeout(() => {
      void enqueue(async () => {
        if (!live || running.current || epoch !== draftEpoch.current) return;
        try {
          await writeDraft(dirty ? document : null, dirty ? key : null);
          if (live) setCheckpointError("");
        } catch (cause) {
          if (live) setCheckpointError(String(cause));
        }
      });
    }, 600);
    return () => { live = false; window.clearTimeout(timer); };
  }, [dirty, key, document, enqueue, writeDraft]);

  useLayoutEffect(() => {
    setExitGuard(after => {
      if (running.current) return;
      const closeThen = () => { onClose(); after(); };
      if (dirty) setCloseRequest({ after: closeThen });
      else void run(() => writeDraft(null, null), closeThen);
    });
    return () => setExitGuard(null);
  }, [dirty, onClose, setExitGuard, writeDraft]);

  async function run(action: () => Promise<void>, after?: () => void) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError("");
    try {
      await enqueue(action);
      setCheckpointError("");
      if (after) {
        draftEpoch.current += 1;
        setExitGuard(null);
        setCloseRequest(null);
        setConfirmDelete(false);
        after();
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }

  function saveVersion(after?: () => void) {
    void run(async () => {
      const number = await invoke<number>("save_schema_model", {
        projectId, id, expected: revision.current, stamp: checkpoint.current.stamp, document,
      });
      draftEpoch.current += 1;
      checkpoint.current = { stamp: null, key: null };
      revision.current = number;
      setBase({ revision: number, document });
      setSelectedVersion(number);
      setNotice(`버전 ${number} 저장 완료`);
      onUpdated();
    }, after);
  }

  function requestClose() {
    if (dirty) setCloseRequest({ after: onClose });
    else void run(() => writeDraft(null, null), onClose);
  }

  async function persistReviewedDraft(next: ModelDocument) {
    if (running.current) throw new Error("진행 중인 모델 작업이 끝난 뒤 다시 시도하세요.");
    running.current = true;
    try {
      const nextKey = JSON.stringify(next);
      const changed = nextKey !== JSON.stringify(base.document);
      await enqueue(() => writeDraft(changed ? next : null, changed ? nextKey : null, true));
      draftEpoch.current += 1;
      setDocument(next);
      setCheckpointError("");
    } finally { running.current = false; }
  }

  async function applyMergedDraft(next: ModelDocument) {
    await persistReviewedDraft(next);
    setNotice("선택한 항목을 모델 초안에 병합했습니다.");
    setShowComparison(false);
  }

  async function applyBulkDraft(next: ModelDocument) {
    await persistReviewedDraft(next);
    setNotice("열 일괄 편집을 모델 초안에 반영했습니다.");
    setShowBulkEdit(false);
  }

  async function saveConversion(converted: ModelDocument) {
    if (running.current) throw new Error("진행 중인 모델 작업이 끝난 뒤 다시 시도하세요.");
    running.current = true;
    try {
      const copy = await enqueue(async () => {
        if (dirty) await writeDraft(document, key);
        return invoke<string>("create_schema_model", { projectId, document: converted });
      });
      draftEpoch.current += 1;
      setExitGuard(null);
      setShowConversion(false);
      onOpenCopy(copy);
    } finally { running.current = false; }
  }

  return <section className="model-editor" aria-label="모델 문서 편집">
    <header className="model-editor-bar">
      <div>
        <h2>{document.name || "이름 없는 모델"}</h2>
        <p className="form-note">{projectName}{document.engine ? ` · ${modelEngines[document.engine]}` : ""} · 버전 {base.revision}{dirty ? " · 미저장" : ""}</p>
      </div>
      <div className="model-actions">
        {(checkpointError || error) && <button type="button" className="secondary small" disabled={busy || !dirty} onClick={() => void run(async () => {
          const copy = await invoke<string>("create_schema_model", { projectId, document: { ...document, name: `${Array.from(document.name).slice(0, 77).join("")} 사본` } });
          setExitGuard(null);
          setCloseRequest(null);
          onClose();
          onOpenCopy(copy);
        })}>복사본으로 저장</button>}
        <button type="button" className="secondary small" disabled={busy || !document.entities.length}
          onClick={() => setShowConversion(true)}>모델 변환</button>
        <button type="button" className="secondary small" disabled={busy || !document.entities.length}
          onClick={() => setShowNameCheck(true)}>이름 검사</button>
        <button type="button" className="secondary small" disabled={busy || !document.entities.some(entity => entity.columns.length)}
          onClick={() => setShowBulkEdit(true)}>열 일괄 편집</button>
        <button type="button" className="secondary small" disabled={busy || !document.entities.length}
          onClick={() => setShowDdl(true)}>DDL 미리보기</button>
        <button type="button" className="secondary small" disabled={busy || !document.entities.length} onClick={() => setShowDictionary(true)}>데이터 사전</button>
        <button type="button" className="secondary small" disabled={busy || (!document.entities.length && !document.diagram)}
          aria-haspopup="dialog" onClick={() => setShowDiagramExport(true)}>관계도 내보내기</button>
        <button type="button" className="secondary small" disabled={busy} onClick={requestClose}>모델 닫기</button>
        <button type="button" className="primary small" disabled={busy || !dirty} onClick={() => saveVersion()}>새 버전 저장</button>
      </div>
    </header>
    {notice && <p className="form-note model-message" role="status">{notice}</p>}
    {(error || checkpointError) && !closeRequest && !confirmDelete && <p className="form-error model-message" role="alert">{error || checkpointError}</p>}
    <ModelDefinitionEditor document={document} busy={busy || closeRequest !== null || confirmDelete} selection={selection} onSelect={setSelection}
      onLayout={() => setShowLayout(true)} onChange={next => {
        setNotice("");
        setDocument(next.diagram ? { ...next, diagram: withoutRemovedEntities(next.diagram, next.entities) } : next);
      }} />
    <section className="model-history" aria-label="모델 버전 이력">
      <div className="field">
        <label htmlFor={versionSelect}>버전 이력</label>
        <select id={versionSelect} disabled={busy} value={selectedVersion} onChange={event => setSelectedVersion(Number(event.target.value))}>
          {versions.map(item => <option value={item.revision} key={item.revision}>
            v{item.revision} · {item.name} · {timestamp.format(new Date(item.saved_at * 1000))}
          </option>)}
        </select>
      </div>
      <div className="model-actions">
        <button type="button" className="secondary small" disabled={busy || !versions.length}
          onClick={() => setShowComparison(true)}>모델 비교</button>
        <button type="button" className="secondary small" disabled={busy} aria-haspopup="dialog"
          onClick={() => setShowArchive(true)}>모델 파일 내보내기</button>
        <button type="button" className="secondary small" disabled={busy || dirty || base.revision === selectedVersion} onClick={() => void run(async () => {
          const previous = await invoke<ModelDocument>("read_schema_model_version", { projectId, id, revision: selectedVersion });
          setDocument(previous);
          setNotice(`버전 ${selectedVersion}의 내용을 편집기로 가져왔습니다.`);
        })}>선택 버전 편집</button>
        <button type="button" className="secondary small" disabled={busy || dirty} onClick={() => { setError(""); setConfirmDelete(true); }}>모델 삭제</button>
      </div>
    </section>
    {showComparison && <ModelComparisonDialog document={document} projectId={projectId} id={id} postgresConnections={postgresConnections} mysqlConnections={mysqlConnections}
      sqlServerConnections={sqlServerConnections} oracleConnections={oracleConnections} snowflakeConnections={snowflakeConnections}
      revision={selectedVersion} onMerge={applyMergedDraft} onSchemaBusy={onSchemaBusy} onSchemaApplied={onSchemaApplied} onClose={() => setShowComparison(false)} />}
    {showDdl && <ModelDdlPreviewDialog document={document} revision={base.revision} dirty={dirty} onClose={() => setShowDdl(false)} />}
    {showDictionary && <ModelDictionaryDialog document={document} revision={base.revision} dirty={dirty} versions={versions}
      projectId={projectId} modelId={id} onClose={() => setShowDictionary(false)} />}
    {showArchive && <ModelArchiveExportDialog document={document} revision={base.revision} dirty={dirty} versions={versions}
      projectId={projectId} modelId={id} onClose={() => setShowArchive(false)} />}
    {showLayout && <ModelLayoutDialog document={document} current={document.entities.find(entity => entity.id === selection)?.id ?? document.entities[0]?.id ?? ""}
      onClose={() => setShowLayout(false)} onApply={async diagram => {
        await persistReviewedDraft({ ...document, format: 2, diagram });
        setShowLayout(false);
        setNotice("관계도 배치를 모델 초안에 반영했습니다.");
      }} />}
    {exportData && <DiagramExportDialog data={exportData} current={document.entities.find(entity => entity.id === selection)?.id ?? document.entities[0]?.id}
      onClose={() => setShowDiagramExport(false)} />}
    {showConversion && <ModelConversionDialog document={document} dirty={dirty} onSave={saveConversion} onClose={() => setShowConversion(false)} />}
    {showNameCheck && <ModelNameCheckDialog document={document} projectId={projectId} onClose={() => setShowNameCheck(false)}
      onInspect={entity => { setSelection(entity); setShowNameCheck(false); }} />}
    {showBulkEdit && <ModelBulkEditDialog document={document} projectId={projectId} onApply={applyBulkDraft} onClose={() => setShowBulkEdit(false)} />}
    {closeRequest && createPortal(<Dialog title="모델 변경 내용" className="workspace-exit" busy={busy} onClose={() => setCloseRequest(null)}>
      <div className="workspace-exit-body">
        <p className="confirm-copy"><strong>{document.name || base.document.name}</strong>의 미저장 변경을 어떻게 처리할지 선택하세요.</p>
        {(error || checkpointError) && <p className="form-error" role="alert">{error || checkpointError}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => setCloseRequest(null)}>계속 편집</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => writeDraft(document, key, true), closeRequest.after)}>초안 보관</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void run(() => writeDraft(null, null), closeRequest.after)}>변경 버리기</button>
          <button type="button" className="primary" disabled={busy} onClick={() => saveVersion(closeRequest.after)}>새 버전 저장</button>
        </div>
      </div>
    </Dialog>, window.document.body)}
    {confirmDelete && createPortal(<Dialog title="모델 삭제" role="alertdialog" className="workspace-exit" busy={busy} onClose={() => setConfirmDelete(false)}>
      <div className="workspace-exit-body">
        <p className="confirm-copy"><strong>{base.document.name}</strong>의 저장된 버전과 보관된 초안을 삭제합니다.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => setConfirmDelete(false)}>취소</button>
          <button type="button" className="danger" disabled={busy} onClick={() => void run(async () => {
            await invoke("delete_schema_model", { projectId, id, expected: revision.current, stamp: checkpoint.current.stamp });
            onUpdated();
          }, onClose)}>삭제</button>
        </div>
      </div>
    </Dialog>, window.document.body)}
  </section>;
}

import { useCallback, useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { notifyProjectItemChange } from "./useProjectItems";
import { FileUp, Plus } from "lucide-react";
import { Dialog, type GridEditExitGuard } from "./Dialog";
import { ModelArchiveImportDialog } from "./ModelArchiveDialogs";
import { ModelDocumentEditor, type ModelTarget } from "./ModelDocumentEditor";
import { ModelDdlImportDialog } from "./ModelDdlImportDialog";
import { ModelGlossaryDialog } from "./ModelGlossaryDialog";
import { ModelNamingRulesDialog } from "./ModelNamingDialogs";
import { modelEngines, modelKinds, type ModelEngine, type ModelKind, type ModelListEntry, type OpenSchemaModel } from "./schemaModel";
import type { ModelMysqlConnection, ModelOracleConnection, ModelPostgresConnection, ModelSnowflakeConnection, ModelSqlServerConnection } from "./schemaModelNavigation";
import "./modelWorkspace.css";

type Project = { id: string; name: string };
export type ModelRequest = ModelTarget & { reviewed?: Pick<ModelListEntry, "revision" | "draft_stamp"> };

export function ModelWorkspace({ project, postgresConnections, mysqlConnections, sqlServerConnections, oracleConnections, snowflakeConnections, request, onRequestHandled, onExitGuard, onSchemaBusy, onSchemaApplied }: {
  project: Project | undefined;
  postgresConnections: ModelPostgresConnection[];
  mysqlConnections: ModelMysqlConnection[];
  sqlServerConnections: ModelSqlServerConnection[];
  oracleConnections: ModelOracleConnection[];
  snowflakeConnections: ModelSnowflakeConnection[];
  request: ModelRequest | null;
  onRequestHandled: () => void;
  onExitGuard: (projectId: string | undefined, guard: GridEditExitGuard | null) => void;
  onSchemaBusy: (busy: boolean) => void;
  onSchemaApplied: (profile: string) => void;
}) {
  const [list, setList] = useState<{ project: string; entries: ModelListEntry[] } | null>(null);
  const [reload, setReload] = useState(0);
  const [active, setActive] = useState<{ target: ModelTarget; initial: OpenSchemaModel } | null>(null);
  const [creating, setCreating] = useState<Project | null>(null);
  const [ddlProject, setDdlProject] = useState<Project | null>(null);
  const [archiveProject, setArchiveProject] = useState<Project | null>(null);
  const [rulesProject, setRulesProject] = useState<Project | null>(null);
  const [glossary, setGlossary] = useState<{ project?: Project } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const guard = useRef<GridEditExitGuard | null>(null);
  const pending = useRef(false);
  const projectId = project?.id;
  const openedProjectId = active?.target.projectId;
  const setGuard = useCallback((next: GridEditExitGuard | null) => {
    guard.current = next;
    onExitGuard(openedProjectId, next);
  }, [onExitGuard, openedProjectId]);

  useEffect(() => {
    if (!projectId) return;
    let live = true;
    void invoke<ModelListEntry[]>("list_schema_models", { projectId }).then(entries => {
      if (live) setList({ project: projectId, entries });
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId, reload]);

  const updated = useCallback(() => {
    setReload(number => number + 1);
    notifyProjectItemChange("model");
  }, []);
  const closeDocument = useCallback(() => {
    setActive(null);
    updated();
  }, [updated]);

  function switchDocument(after: () => void) {
    if (pending.current) return;
    if (guard.current) guard.current(after);
    else after();
  }

  async function openModel(target: ModelTarget, reviewed?: ModelRequest["reviewed"]) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const initial = await invoke<OpenSchemaModel>("open_schema_model", { projectId: target.projectId, id: target.id });
      // The user may have spent time resolving edits to the previous model.
      if (reviewed && (reviewed.revision !== initial.revision || reviewed.draft_stamp !== (initial.draft?.stamp ?? null))) {
        setError("모델 또는 초안이 변경되었습니다. 목록이나 링크에서 다시 확인하세요.");
        updated();
        return;
      }
      setActive({ target, initial });
    } catch (cause) {
      setError(String(cause));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const openRequested = useEffectEvent(({ reviewed, ...target }: ModelRequest) => {
    onRequestHandled();
    updated();
    if (active?.target.id === target.id && active.target.projectId === target.projectId) return;
    switchDocument(() => void openModel(target, reviewed));
  });

  useEffect(() => {
    if (request && !busy) openRequested(request);
  }, [request, busy]);

  const entries = list?.project === projectId ? list?.entries ?? [] : [];
  return <section id="workspace-pane-models" className="network-workspace model-workspace" aria-label="데이터 모델">
    <header className="model-heading">
      <div><h1>데이터 모델</h1>{project && <p className="form-note">{project.name}</p>}</div>
      <div className="model-actions">
        <button type="button" className="secondary small" disabled={busy}
          onClick={() => setGlossary({ project })}>용어집</button>
        <button type="button" className="secondary small" disabled={busy || !project}
          onClick={() => setRulesProject(project ?? null)}>명명 규칙</button>
        <button type="button" className="secondary small" disabled={busy || !project}
          onClick={() => setDdlProject(project ?? null)}><FileUp size={14} aria-hidden /> SQL DDL 가져오기</button>
        <button type="button" className="secondary small" disabled={busy || !project} aria-haspopup="dialog"
          onClick={() => setArchiveProject(project ?? null)}>모델 파일 가져오기</button>
        <button type="button" className="secondary small" disabled={busy || !project}
          onClick={() => switchDocument(() => setCreating(project ?? null))}><Plus size={14} aria-hidden /> 새 모델</button>
      </div>
    </header>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="model-workspace-columns">
      <aside className="erd-index" aria-label="프로젝트 모델 목록">
        <h2>프로젝트 모델</h2>
        {!project && <p className="form-note">프로젝트를 선택하세요.</p>}
        {project && entries.length === 0 && <p className="form-note">{list?.project === projectId ? "저장된 모델이 없습니다." : "모델을 불러오는 중…"}</p>}
        <ul>{entries.map(item => <li key={item.id}>
          <button type="button" aria-pressed={item.id === active?.target.id} disabled={busy}
            onClick={() => {
              if (project && active?.target.id !== item.id) switchDocument(() => void openModel({ id: item.id, projectId: project.id, projectName: project.name }));
            }}>
            <strong>{item.name}</strong>
            <span>v{item.revision}{item.has_draft ? " · 초안" : ""}</span>
          </button>
        </li>)}</ul>
      </aside>
      {active ? <ModelDocumentEditor key={active.target.id} target={active.target} initial={active.initial}
        postgresConnections={active.target.projectId === projectId ? postgresConnections : []}
        mysqlConnections={active.target.projectId === projectId ? mysqlConnections : []}
        sqlServerConnections={active.target.projectId === projectId ? sqlServerConnections : []}
        oracleConnections={active.target.projectId === projectId ? oracleConnections : []}
        snowflakeConnections={active.target.projectId === projectId ? snowflakeConnections : []}
        onSchemaBusy={onSchemaBusy} onSchemaApplied={onSchemaApplied}
        setExitGuard={setGuard} onUpdated={updated} onClose={closeDocument}
        onOpenCopy={id => { updated(); void openModel({ ...active.target, id }); }} />
        : <div className="model-empty">{busy ? "모델을 여는 중…" : "프로젝트 모델을 선택하거나 새 모델을 만드세요."}</div>}
    </div>
    {creating && <CreateModelDialog project={creating} onClose={() => setCreating(null)} onCreated={id => {
      const target = { id, projectId: creating.id, projectName: creating.name };
      setCreating(null);
      updated();
      void openModel(target);
    }} />}
    {ddlProject && <ModelDdlImportDialog project={ddlProject} onClose={() => setDdlProject(null)} onCreated={id => {
      const target = { id, projectId: ddlProject.id, projectName: ddlProject.name };
      setDdlProject(null);
      updated();
      switchDocument(() => void openModel(target));
    }} />}
    {archiveProject && <ModelArchiveImportDialog project={archiveProject} onClose={() => setArchiveProject(null)} onCreated={id => {
      const target = { id, projectId: archiveProject.id, projectName: archiveProject.name };
      setArchiveProject(null);
      updated();
      switchDocument(() => void openModel(target));
    }} />}
    {rulesProject && <ModelNamingRulesDialog projectId={rulesProject.id} projectName={rulesProject.name} onClose={() => setRulesProject(null)} />}
    {glossary && <ModelGlossaryDialog project={glossary.project} onClose={() => setGlossary(null)} />}
  </section>;
}

function CreateModelDialog({ project, onClose, onCreated }: { project: Project; onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ModelKind>("logical");
  const [engine, setEngine] = useState<ModelEngine | "">("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim()) return;
    setBusy(true);
    setError("");
    try {
      const target = kind === "physical" || kind === "hybrid" ? engine : "";
      const id = await invoke<string>("create_schema_model", {
        projectId: project.id, document: {
          format: target ? 2 : 1, name: name.trim(), kind, ...(target && { engine: target }), entities: [], relationships: [],
        },
      });
      onCreated(id);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }
  return <Dialog title="새 모델" busy={busy} onClose={onClose} initialFocus={input}>
    <form onSubmit={event => void submit(event)} aria-busy={busy}>
      <label className="field">모델 이름<input ref={input} required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
      <label className="field">모델 유형<select value={kind} disabled={busy} onChange={event => setKind(event.target.value as ModelKind)}>
        {Object.entries(modelKinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select></label>
      {(kind === "physical" || kind === "hybrid") && <label className="field">대상 DB 엔진
        <select value={engine} disabled={busy} onChange={event => setEngine(event.target.value as ModelEngine | "")}>
          <option value="">미지정</option>
          {Object.entries(modelEngines).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions"><button type="submit" className="primary" disabled={busy || !name.trim()}>모델 만들기</button></div>
    </form>
  </Dialog>;
}

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { compareSchemaModels, type ModelDdlChange, type ModelDifference } from "./modelComparison";
import { prepareModelImport, toImportedModel } from "./modelImport";
import { ObjectDefinitionPanel } from "./ObjectDefinitionPanel";
import { modelEngines, type ModelDocument, type ModelListEntry, type ModelVersion } from "./schemaModel";
import { indexSchemaDiagram, type DiagramTable } from "./sqlSchemaDiagram";
import { sqliteNameKey } from "./sqlCompletion";
import "./schemaComparison.css";

type Baseline = { tables: DiagramTable[]; restricted_tables: string[] };
type Profile = { id: string; name: string; environment: string };
type Result = ReturnType<typeof compareSchemaModels> & { unresolved: number; longDefaults: number };
const status = { added: "현재 모델에만 있음", removed: "기준에만 있음", changed: "정의가 다름" };
const pageSize = 100;

export function ModelComparisonDialog({ document, projectId, id, revision, onClose }: {
  document: ModelDocument; projectId: string; id: string; revision: number; onClose: () => void;
}) {
  const [source, setSource] = useState<"model" | "sqlite">("model");
  const [models, setModels] = useState<ModelListEntry[]>([]);
  const [model, setModel] = useState(id);
  const [versions, setVersions] = useState<{ model: string; items: ModelVersion[] } | null>(null);
  const [version, setVersion] = useState(revision);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profile, setProfile] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Result | null>(null);
  const [selection, setSelection] = useState("");
  const [filter, setFilter] = useState("");
  const [selectedChanges, setSelectedChanges] = useState<Map<string, ModelDdlChange>>(new Map());
  const [sql, setSql] = useState("");
  const pending = useRef(false);
  const field = useId();

  useEffect(() => {
    let live = true;
    const reportError = (cause: unknown) => { if (live) setError(String(cause)); };
    void invoke<ModelListEntry[]>("list_schema_models", { projectId }).then(items => {
      if (live) setModels(items);
    }).catch(reportError);
    if (document.engine !== "postgres") void invoke<Profile[]>("list_profiles", { projectId }).then(items => {
      if (!live) return;
      setProfiles(items);
      setProfile(items[0]?.id ?? "");
    }).catch(reportError);
    return () => { live = false; };
  }, [projectId, document.engine]);

  useEffect(() => {
    let live = true;
    void invoke<ModelVersion[]>("list_schema_model_versions", { projectId, id: model }).then(items => {
      if (!live) return;
      setVersions({ model, items });
      setVersion(model === id && items.some(item => item.revision === revision) ? revision : items[0]?.revision ?? 0);
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId, model, id, revision]);

  function clear() {
    setResult(null);
    setSelection("");
    setFilter("");
    setSelectedChanges(new Map());
    setSql("");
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

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || (source === "model" ? !version || versions?.model !== model : !profile)) return;
    clear();
    void run(async () => {
      if (source === "model") {
        const baseline = await invoke<ModelDocument>("read_schema_model_version", { projectId, id: model, revision: version });
        setResult({ ...compareSchemaModels(baseline, document, { sameModel: model === id }), unresolved: 0, longDefaults: 0 });
      } else {
        const baseline = await invoke<Baseline>("sqlite_model_baseline", { projectId, profileId: profile });
        const indexed = indexSchemaDiagram(baseline.tables);
        const prepared = prepareModelImport(baseline.tables, indexed.relationships, new Set(baseline.tables.map(table => table.name)));
        const schema = toImportedModel(prepared, "SQLite 스키마", "sqlite");
        setResult({ ...compareSchemaModels(schema, document, { sameModel: false, sqliteRestricted: new Set(baseline.restricted_tables.map(sqliteNameKey)) }),
          unresolved: prepared.unresolved, longDefaults: prepared.longDefaults });
      }
    });
  }

  function toggle(change: ModelDdlChange, enabled: boolean) {
    setSql("");
    setSelectedChanges(previous => {
      const next = new Map(previous);
      if (enabled) next.set(changeKey(change), change);
      else next.delete(changeKey(change));
      return next;
    });
  }

  const engine = result?.engine;
  const eligible = result?.differences.flatMap(item => item.members.flatMap(member => member.change ? [member.change] : [])) ?? [];
  const items = result?.differences.filter(item => item.name.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const selected = items.find(item => item.id === selection) ?? items[0];
  return <Dialog title="모델 비교" busy={busy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body" aria-busy={busy}>
      <p className="form-note">현재 편집 중인 모델 · <strong>{document.name}</strong></p>
      <form className="schema-compare-controls" onSubmit={submit}>
        <div className="field"><label htmlFor={field + "-source"}>비교 기준</label>
          <select id={field + "-source"} value={source} disabled={busy} onChange={event => {
          clear(); setSource(event.target.value as "model" | "sqlite");
        }}>
          <option value="model">저장된 모델 버전</option>
          {document.engine !== "postgres" && <option value="sqlite">SQLite 연결</option>}
        </select></div>
        {source === "model" ? <>
          <div className="field"><label htmlFor={field + "-model"}>기준 모델</label>
            <select id={field + "-model"} value={model} disabled={busy || !models.length} onChange={event => { clear(); setModel(event.target.value); }}>
            {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
          <div className="field"><label htmlFor={field + "-version"}>기준 버전</label>
            <select id={field + "-version"} value={versions?.model === model ? version : ""} disabled={busy || versions?.model !== model}
            onChange={event => { clear(); setVersion(Number(event.target.value)); }}>
            {(versions?.model === model ? versions.items : []).map(item => <option key={item.revision} value={item.revision}>v{item.revision} · {item.name}</option>)}
          </select></div>
        </> : <div className="field"><label htmlFor={field + "-profile"}>기준 SQLite 연결</label>
          <select id={field + "-profile"} value={profile} disabled={busy || !profiles.length}
          onChange={event => { clear(); setProfile(event.target.value); }}>
          {!profiles.length && <option value="">현재 프로젝트에 SQLite 연결이 없습니다</option>}
          {profiles.map(item => <option key={item.id} value={item.id}>{item.name} · {item.environment}</option>)}
        </select></div>}
        <button type="submit" className="primary" disabled={busy || (source === "model" ? !version || versions?.model !== model : !profile)}>비교</button>
      </form>
      {error && <p className="form-error" role="alert">{error}</p>}
      {result && <>
        <p className="form-note" role="status">차이 {result.differences.length}개 · 같은 엔터티 {result.unchanged}개
          {result.kindChange && ` · 모델 유형 ${result.kindChange.join(" → ")}`}</p>
        {result.unresolved > 0 && <p className="form-note">SQLite 기준에서 참조 대상을 확인할 수 없는 외래 키 {result.unresolved}개를 제외했습니다.</p>}
        {result.longDefaults > 0 && <p className="form-note">SQLite 기준에서 길이 제한을 넘는 기본값 {result.longDefaults}개를 제외했습니다.</p>}
        {!!result.differences.length && <div className="schema-compare-grid">
          <aside className="schema-compare-list" aria-label="차이가 있는 엔터티">
            <label className="field">엔터티 검색<input type="search" value={filter} onChange={event => setFilter(event.target.value)} /></label>
            <ul>{items.map(item => <li key={item.id}><button type="button" aria-pressed={item.id === selected?.id} onClick={() => setSelection(item.id)}>
              <strong>{item.name}</strong><small>{status[item.status]}</small>
            </button></li>)}</ul>
            {!items.length && <p className="form-note">검색 결과가 없습니다.</p>}
          </aside>
          {selected && <Difference key={selected.id} item={selected} busy={busy} selected={selectedChanges} onSelect={toggle} />}
        </div>}
        {engine && eligible.length > 0 && <div className="model-compare-export">
          <p className="form-note">제약과 기본값 없이 NULL을 허용하는 열을 추가하는 SQL을 생성합니다.{engine === "postgres" && " 기존 열의 기본값도 변경할 수 있습니다."}</p>
          <button type="button" className="secondary small" disabled={busy || !selectedChanges.size} onClick={() => void run(async () => {
            const changes = eligible.filter(change => selectedChanges.has(changeKey(change)));
            setSql(await invoke<string>("preview_schema_model_changes", { document, engine, changes }));
          })}>변경 DDL 미리보기{selectedChanges.size > 0 && ` (${selectedChanges.size}개)`}</button>
          {sql && <ObjectDefinitionPanel text={sql} target={document.name} engine={modelEngines[engine]} title="변경 SQL" />}
        </div>}
      </>}
    </div>
  </Dialog>;
}

const changeKey = (change: ModelDdlChange) => JSON.stringify([change.entity, change.column, change.operation]);

function Difference({ item, busy, selected, onSelect }: {
  item: ModelDifference; busy: boolean; selected: ReadonlyMap<string, ModelDdlChange>;
  onSelect: (change: ModelDdlChange, enabled: boolean) => void;
}) {
  const [page, setPage] = useState(0);
  const pages = Math.ceil(item.members.length / pageSize);
  return <section className="schema-compare-details" aria-label="선택한 엔터티의 차이">
    <h3>{item.name}</h3>
    <p className="form-note">{status[item.status]}</p>
    <div className="table-wrap sql-result-differences" role="region" tabIndex={0} aria-label="엔터티 속성 차이 스크롤 영역">
      <table aria-label="엔터티 속성 차이"><thead><tr><th scope="col">속성</th><th scope="col">기준</th><th scope="col">현재 모델</th></tr></thead>
        <tbody>{item.members.slice(page * pageSize, (page + 1) * pageSize).map((member, index) => {
          const change = member.change;
          return <tr key={index}>
            <th scope="row">{member.category} · {member.name}</th><td><code>{member.before ?? "—"}</code></td>
            <td><code>{member.after ?? "—"}</code>{change && <label className="files-check">
              <input type="checkbox" checked={selected.has(changeKey(change))} disabled={busy}
                aria-label={`${item.name} ${member.name} 변경 SQL에 포함`} onChange={event => onSelect(change, event.target.checked)} /> SQL에 포함
            </label>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {pages > 1 && <div className="schema-compare-pages" role="group" aria-label="엔터티 속성 차이 페이지">
      <button type="button" className="secondary small" disabled={page === 0} onClick={() => setPage(value => value - 1)}>이전</button>
      <span role="status">{page + 1} / {pages}</span>
      <button type="button" className="secondary small" disabled={page + 1 === pages} onClick={() => setPage(value => value + 1)}>다음</button>
    </div>}
  </section>;
}

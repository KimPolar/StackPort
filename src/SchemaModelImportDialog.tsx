import { useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { prepareModelImport, toImportedModel } from "./modelImport";
import { modelEngines, type ModelEngine } from "./schemaModel";
import type { ModelProject } from "./schemaModelNavigation";
import type { DiagramRelationship, DiagramTable } from "./sqlSchemaDiagram";

export function SchemaModelImportDialog({ project, engine, connection, sourceLabel = "스키마 연결", tables, relations, initialSelection,
  ignoredStatements = 0, omittedOptions = 0, onCreated, onClose }: {
  project: ModelProject;
  engine: ModelEngine;
  connection: string;
  sourceLabel?: string;
  tables: DiagramTable[];
  relations: Map<string, DiagramRelationship[]>;
  initialSelection: string[];
  ignoredStatements?: number;
  omittedOptions?: number;
  onCreated: (id: string) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState(() => new Set(initialSelection));
  const [name, setName] = useState(`${modelEngines[engine]} 모델`);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const preview = useMemo(() => prepareModelImport(tables, relations, selected), [tables, relations, selected]);
  const term = search.trim().toLowerCase();
  const filtered = tables.filter(table => (table.label ?? table.name).toLowerCase().includes(term));

  function choose(names: string[], enabled: boolean) {
    setSelected(current => {
      const next = new Set(current);
      for (const name of names) {
        if (enabled) next.add(name);
        else next.delete(name);
      }
      return next;
    });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !name.trim() || !selected.size) return;
    setBusy(true);
    setError("");
    try {
      const document = toImportedModel(preview, name.trim(), engine);
      const id = await invoke<string>("create_schema_model", { projectId: project.id, document });
      onCreated(id);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="스키마를 모델로 가져오기" className="schema-model-import" busy={busy} onClose={onClose} initialFocus={input}>
    <form onSubmit={event => void submit(event)} aria-busy={busy}>
      <dl className="model-import-context">
        <div><dt>{sourceLabel}</dt><dd>{connection}</dd></div>
        <div><dt>저장할 프로젝트</dt><dd>{project.name}</dd></div>
      </dl>
      <label className="field">모델 이름<input ref={input} required maxLength={80} value={name} disabled={busy}
        onChange={event => setName(event.target.value)} /></label>
      <div className="model-import-picker">
        <label className="field">테이블 검색<input type="search" value={search} disabled={busy}
          onChange={event => setSearch(event.target.value)} /></label>
        <div className="model-import-actions">
          <button type="button" className="secondary small" disabled={busy || !filtered.length}
            onClick={() => choose(filtered.map(table => table.name), true)}>표시된 테이블 선택</button>
          <button type="button" className="secondary small" disabled={busy || !selected.size}
            onClick={() => setSelected(new Set())}>전체 선택 해제</button>
        </div>
        {filtered.length ? <ul className="model-import-tables" aria-label="가져올 테이블">
          {filtered.map(table => <li key={table.name}>
            <label className="files-check">
              <input type="checkbox" checked={selected.has(table.name)} disabled={busy}
                onChange={event => choose([table.name], event.target.checked)} />
              <span>{table.label ?? table.name}</span>
              {table.snowflake_hybrid && <small>하이브리드 테이블</small>}
            </label>
          </li>)}
        </ul> : <p className="form-note">검색에 맞는 테이블이 없습니다.</p>}
      </div>
      <p className="form-note" role="status">테이블 {preview.tables.length}개 · 관계 {preview.links.length}개</p>
      {(preview.excluded > 0 || preview.unresolved > 0 || preview.longDefaults > 0 || preview.unmodeledColumns > 0 || preview.unmodeledIndexes > 0 || preview.unmodeledUniqueKeys > 0 || ignoredStatements > 0 || omittedOptions + preview.unmodeledOptions > 0) &&
        <ul className="model-import-warnings">
          {preview.excluded > 0 && <li>선택 범위 밖의 관계 {preview.excluded}개 제외</li>}
          {preview.unresolved > 0 && <li>참조 대상을 확인할 수 없는 관계 {preview.unresolved}개 제외</li>}
          {preview.longDefaults > 0 && <li>4,096자를 넘는 기본값 표현식 {preview.longDefaults}개 제외</li>}
          {preview.unmodeledColumns > 0 && <li>{engine === "oracle" || engine === "snowflake"
            ? `모델에서 표현할 수 없는 열 옵션 ${preview.unmodeledColumns}개 제외`
            : `열 ${preview.unmodeledColumns}개의 생성식, 자동 갱신 또는 숨김 옵션 제외`}</li>}
          {preview.unmodeledIndexes > 0 && <li>모델에서 표현할 수 없는 인덱스 {preview.unmodeledIndexes}개 제외</li>}
          {preview.unmodeledUniqueKeys > 0 && <li>모델에서 표현할 수 없는 UNIQUE 제약 {preview.unmodeledUniqueKeys}개 제외</li>}
          {ignoredStatements > 0 && <li>모델로 옮기지 않은 SQL 문장 {ignoredStatements}개</li>}
          {omittedOptions + preview.unmodeledOptions > 0 && <li>모델로 옮기지 않은 세부 옵션 {omittedOptions + preview.unmodeledOptions}개</li>}
        </ul>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="submit" className="primary" disabled={busy || !name.trim() || !selected.size}>모델 만들기</button>
      </div>
    </form>
  </Dialog>;
}

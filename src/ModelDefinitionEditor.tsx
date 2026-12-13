import { useCallback, useId, useMemo, useState } from "react";
import { DiagramAnalysisDialog } from "./DiagramAnalysisDialog";
import { analyzeDiagram } from "./diagramAnalysis";
import { ArrowUp, Plus, Trash2 } from "lucide-react";
import { DiagramCanvas } from "./SqlSchemaDiagramDialog";
import { ModelLayoutCanvas } from "./ModelLayoutCanvas";
import { modelDiagramLayout } from "./modelDiagramLayout";
import { cardinalities, isMysqlModel, modelCandidateKeys, modelDiagram, modelEntityLabel, modelKinds, modelReferenceActions, modelTypeLimit, sameModelKey, type ModelColumn, type ModelDocument,
  type ModelEngine, type ModelEntity, type ModelIndex, type ModelKind, type ModelReferenceAction, type ModelRelation, type ModelTableConstraint } from "./schemaModel";

const identity = (id: string) => id;

function availableName(prefix: string, items: { name: string }[]) {
  const names = new Set(items.map(item => item.name.toLowerCase()));
  let number = items.length + 1;
  while (names.has(`${prefix}_${number}`)) number++;
  return `${prefix}_${number}`;
}

export function ModelDefinitionEditor({ document, onChange, busy, selection, onSelect, onLayout }: {
  document: ModelDocument;
  onChange: (document: ModelDocument) => void;
  busy: boolean;
  selection: string; onSelect: (entity: string) => void;
  onLayout: () => void;
}) {
  const [zoom, setZoom] = useState(.8);
  const [showAnalysis, setShowAnalysis] = useState(false);
  const [adjacentOnly, setAdjacentOnly] = useState(false);
  const entitySelect = useId();
  const entity = document.entities.find(item => item.id === selection) ?? document.entities[0];
  const diagram = useMemo(() => modelDiagram(document), [document]);
  const savedLayout = useMemo(() => document.diagram ? modelDiagramLayout(document) : null, [document]);
  const savedPage = savedLayout?.nodes.find(node => node.entity === entity?.id)?.page ?? savedLayout?.pages[0].id;
  const analysis = useMemo(() => showAnalysis ? analyzeDiagram([...diagram.tables.values()], diagram.relationships,
    { physicalModel: document.kind === "physical" || !!document.engine }) : [], [showAnalysis, diagram, document.kind, document.engine]);
  const lines = useMemo(() => diagram.relationships.filter(line => line.source === entity?.id || line.target === entity?.id), [diagram, entity?.id]);
  const label = useCallback((id: string) => diagram.tables.get(id)?.label ?? id, [diagram]);

  function updateEntity(next: ModelEntity, removeColumn?: string) {
    const primary_key_name = next.columns.some(column => column.primary_key) ? next.primary_key_name : undefined;
    onChange({
      ...document, format: primary_key_name || next.constraints?.length || next.indexes?.length
        || next.columns.some(column => column.default_sql !== undefined || column.comment !== undefined || column.identity) ? 2 : document.format,
      entities: document.entities.map(item => item.id === next.id ? { ...next, primary_key_name } : item),
      relationships: removeColumn ? document.relationships.map(relation => ({
        ...relation,
        fields: relation.fields.filter(pair => (relation.source !== next.id || pair.source !== removeColumn)
          && (relation.target !== next.id || pair.target !== removeColumn)),
      })) : document.relationships,
    });
  }

  function addEntity() {
    const id = crypto.randomUUID();
    onChange({ ...document, entities: [...document.entities, { id, name: availableName("entity", document.entities), columns: [] }] });
    onSelect(id);
  }

  function addRelation(source: ModelEntity) {
    const target = document.entities.find(item => item.id !== source.id) ?? source;
    onChange({ ...document, relationships: [...document.relationships, {
      id: crypto.randomUUID(), source: source.id, target: target.id, cardinality: "one_to_many", identifying: false, optional: false, fields: [],
    }] });
  }

  return <fieldset className="model-definition" disabled={busy}>
    <div className="model-document-properties">
      <label className="field">모델 이름
        <input value={document.name} maxLength={80} onChange={event => onChange({ ...document, name: event.target.value })} />
      </label>
      <label className="field">모델 유형
        <select value={document.kind} onChange={event => onChange({ ...document, kind: event.target.value as ModelKind })}>
          {Object.entries(modelKinds).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
      </label>
    </div>
    <div className="model-design">
      <div className="model-canvas-panel">
        <div className="erd-toolbar">
          <button type="button" className="secondary small" disabled={document.entities.length >= 512} onClick={addEntity}>
            <Plus size={14} aria-hidden /> 엔터티 추가
          </button>
          {entity && <label>확대
            <select aria-label="모델 확대" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
              {[.6, .8, 1, 1.25, 1.5].map(step => <option value={step} key={step}>{step * 100}%</option>)}
            </select>
          </label>}
          {entity && <button type="button" className="secondary small" aria-haspopup="dialog" onClick={() => setShowAnalysis(true)}>스키마 분석</button>}
          <button type="button" className="secondary small" aria-haspopup="dialog" onClick={onLayout}>관계도 배치 편집</button>
          {savedLayout && <button type="button" className="secondary small" aria-pressed={adjacentOnly}
            onClick={() => setAdjacentOnly(value => !value)}>인접 관계만</button>}
        </div>
        {entity ? <>
          <div className="field">
            <label htmlFor={entitySelect}>편집할 엔터티</label>
            <select id={entitySelect} value={entity.id} onChange={event => onSelect(event.target.value)}>
              {document.entities.map(item => <option key={item.id} value={item.id}>{modelEntityLabel(item)}</option>)}
            </select>
          </div>
          {savedLayout && savedPage && !adjacentOnly ? <>
            <p className="form-note model-layout-page-name">{savedLayout.pages.find(item => item.id === savedPage)?.name}</p>
            <ModelLayoutCanvas key={savedPage} layout={savedLayout} page={savedPage} tables={diagram.tables} relationships={diagram.relationships}
              selection={{ kind: "node", id: entity.id }} onSelect={item => { if (item.kind === "node") onSelect(item.id); }} zoom={zoom} />
          </> : <DiagramCanvas selected={entity.id} tables={diagram.tables} relationships={lines} zoom={zoom}
            onSelect={onSelect} identifierKey={identity} labelFor={label} />}
        </> : <div className="model-empty">엔터티를 추가해 관계도를 시작하세요.</div>}
      </div>
      {entity && <aside className="model-inspector" aria-label="엔터티 편집">
        <EntityEditor key={entity.id} entity={entity} physical={document.kind === "physical" || !!document.engine} engine={document.engine}
          scopeLabel={isMysqlModel(document.engine) ? "데이터베이스"
            : document.engine === "postgres" || document.engine === "sql_server" || document.engine === "oracle" || document.engine === "snowflake" ? "스키마" : undefined}
          typeLimit={modelTypeLimit(document.engine)} onChange={updateEntity} onDelete={() => onChange({
          ...document,
          entities: document.entities.filter(item => item.id !== entity.id),
          relationships: document.relationships.filter(item => item.source !== entity.id && item.target !== entity.id),
        })} />
        <section className="model-relations" aria-label="연결된 관계">
          <div className="model-section-heading"><h3>관계</h3>
            <button type="button" className="secondary small" disabled={document.relationships.length >= 4096} onClick={() => addRelation(entity)}>
              <Plus size={14} aria-hidden /> 관계 추가
            </button>
          </div>
          {document.relationships.filter(item => item.source === entity.id || item.target === entity.id).map(relation =>
            <RelationshipEditor key={relation.id} entities={document.entities} relation={relation} physical={document.kind === "physical" || !!document.engine} engine={document.engine}
              onChange={next => onChange({ ...document, format: next.name || next.on_delete || next.on_update || next.cardinality === "many_to_one" ? 2 : document.format,
                relationships: document.relationships.map(item => item.id === next.id ? next : item) })}
              onDelete={() => onChange({ ...document, relationships: document.relationships.filter(item => item.id !== relation.id) })} />)}
        </section>
      </aside>}
    </div>
    {showAnalysis && entity && <DiagramAnalysisDialog title={document.name || "이름 없는 모델"} findings={analysis}
      tables={document.entities.map(item => ({ id: item.id, label: modelEntityLabel(item) }))} current={entity.id}
      onClose={() => setShowAnalysis(false)} onLocate={id => { onSelect(id); setShowAnalysis(false); }} />}
  </fieldset>;
}

function EntityEditor({ entity, physical, engine, scopeLabel, typeLimit, onChange, onDelete }: {
  entity: ModelEntity;
  physical: boolean;
  engine?: ModelEngine;
  scopeLabel?: string;
  typeLimit: number;
  onChange: (entity: ModelEntity, removeColumn?: string) => void;
  onDelete: () => void;
}) {
  const updateColumn = (column: ModelColumn) => onChange({ ...entity, columns: entity.columns.map(item => item.id === column.id ? column : item) });
  const lastPosition = Math.max(0, ...entity.columns.map(column => column.primary_key_position ?? 0));
  const uniqueColumns = new Set(entity.constraints?.flatMap(rule => rule.kind === "unique" ? rule.columns : []));
  const indexedColumns = new Set(entity.indexes?.flatMap(index => [...index.columns.map(part => part.column), ...(index.include ?? [])]));
  const snowflake = engine === "snowflake";
  return <section aria-label="엔터티 속성">
    <div className="model-section-heading">
      <h3>엔터티</h3>
      <button type="button" className="icon-button" aria-label="엔터티 삭제" onClick={onDelete}><Trash2 size={15} aria-hidden /></button>
    </div>
    <label className="field">엔터티 이름
      <input value={entity.name} maxLength={256} onChange={event => onChange({ ...entity, name: event.target.value })} />
    </label>
    {(scopeLabel || entity.schema !== undefined) && <label className="field">{scopeLabel ?? "스키마"}
      <input value={entity.schema ?? ""} maxLength={256} placeholder={snowflake ? "PUBLIC" : undefined}
        onChange={event => onChange({ ...entity, schema: event.target.value || undefined })} />
    </label>}
    {snowflake && <label className="field">Snowflake 테이블 종류
      <select value={entity.snowflake_hybrid ? "hybrid" : "standard"}
        onChange={event => onChange({ ...entity, snowflake_hybrid: event.target.value === "hybrid" || undefined })}>
        <option value="standard" disabled={!!entity.indexes?.length}>표준 테이블</option>
        <option value="hybrid">하이브리드 테이블</option>
      </select>
    </label>}
    {entity.columns.some(column => column.primary_key) && <label className="field">기본 키 이름
      <input value={entity.primary_key_name ?? ""} maxLength={256} placeholder="선택 사항"
        onChange={event => onChange({ ...entity, primary_key_name: event.target.value || undefined })} />
    </label>}
    {entity.columns.map((column, index) => <fieldset className="model-field-row" key={column.id}>
      <legend>속성 {index + 1}</legend>
      <div className="model-fields">
        <label className="field">속성 이름
          <input value={column.name} maxLength={256} onChange={event => updateColumn({ ...column, name: event.target.value })} />
        </label>
        <label className="field">자료형
          <input value={column.data_type} maxLength={typeLimit} onChange={event => updateColumn({ ...column, data_type: event.target.value })} />
        </label>
      </div>
      {!column.identity && (physical || column.default_sql !== undefined) && <label className="field">기본값 표현식
        <textarea className="edit-value" rows={2} spellCheck={false} maxLength={4096} value={column.default_sql ?? ""}
          onChange={event => updateColumn({ ...column, default_sql: event.target.value || undefined })} />
      </label>}
      <label className="field model-column-comment">열 주석
        <textarea className="edit-value" rows={2} maxLength={4096} value={column.comment ?? ""}
          onChange={event => updateColumn({ ...column, comment: event.target.value || undefined })} />
      </label>
      <div className="model-column-flags">
        <label className="files-check"><input type="checkbox" checked={column.primary_key} onChange={event => {
          const primary_key = event.target.checked;
          updateColumn({ ...column, primary_key, primary_key_position: primary_key && lastPosition ? lastPosition + 1 : undefined });
        }} /> 기본 키</label>
        <label className="files-check"><input type="checkbox" checked={column.required || !snowflake && !!column.identity} disabled={!snowflake && !!column.identity}
          onChange={event => updateColumn({ ...column, required: event.target.checked })} /> 필수</label>
        {(physical || column.identity) && <label className="files-check" title={column.default_sql !== undefined ? "기본값 표현식을 비운 뒤 자동 증가를 설정하세요." : undefined}>
          <input type="checkbox" checked={!!column.identity} disabled={column.default_sql !== undefined}
            onChange={event => updateColumn(event.target.checked
              ? { ...column, identity: "by_default" }
              : { ...column, identity: undefined, snowflake_identity: undefined })} /> 자동 증가
        </label>}
        {column.primary_key_position && <span className="form-note">키 순서 {column.primary_key_position}</span>}
        <button type="button" className="icon-button" aria-label={`속성 ${index + 1} 삭제`} disabled={uniqueColumns.has(column.id) || indexedColumns.has(column.id)}
          onClick={() => onChange({ ...entity, columns: entity.columns.filter(item => item.id !== column.id) }, column.id)}>
          <Trash2 size={14} aria-hidden />
        </button>
      </div>
      {column.identity && (engine === "postgres" || engine === "oracle") && <label className="field">자동 증가 방식
        <select value={column.identity} onChange={event => updateColumn({ ...column, identity: event.target.value === "always" ? "always" : "by_default" })}>
          <option value="by_default">값 생략 시 생성</option>
          <option value="always">항상 생성</option>
        </select>
      </label>}
      {column.identity && engine === "sqlite" && <p className="form-note">단일 INTEGER 기본 키에서 삭제한 행의 번호를 재사용하지 않습니다.</p>}
      {column.identity && isMysqlModel(engine) && <p className="form-note">정수 자료형과 키 또는 인덱스의 첫 번째 오름차순 열을 사용합니다.</p>}
      {column.identity && snowflake && <SnowflakeIdentityEditor column={column} onChange={updateColumn} />}
      {uniqueColumns.has(column.id) && <p className="form-note">이 속성을 삭제하려면 먼저 UNIQUE 제약에서 제외하세요.</p>}
      {indexedColumns.has(column.id) && <p className="form-note">이 속성을 삭제하려면 인덱스에서 제외하세요.</p>}
    </fieldset>)}
    <button type="button" className="secondary small" onClick={() => onChange({ ...entity, columns: [...entity.columns, {
      id: crypto.randomUUID(), name: availableName("field", entity.columns), data_type: "", required: false, primary_key: false,
    }] })}><Plus size={14} aria-hidden /> 속성 추가</button>
    {(physical || !!entity.constraints?.length) && <TableConstraintsEditor entity={entity}
      onChange={rules => onChange({ ...entity, constraints: rules.length ? rules : undefined })} />}
    {((physical && (!snowflake || entity.snowflake_hybrid)) || !!entity.indexes?.length) && <IndexesEditor entity={entity}
      snowflake={snowflake} supportsPartial={!isMysqlModel(engine) && engine !== "oracle" && !snowflake}
      onChange={indexes => onChange({ ...entity, indexes: indexes.length ? indexes : undefined })} />}
  </section>;
}

function SnowflakeIdentityEditor({ column, onChange }: { column: ModelColumn; onChange: (column: ModelColumn) => void }) {
  const options = column.snowflake_identity ?? { start: "1", increment: "1" };
  return <div className="model-fields">
    <label className="field">자동 증가 시작값
      <input value={options.start} maxLength={20}
        onChange={event => onChange({ ...column, snowflake_identity: { ...options, start: event.target.value } })} />
    </label>
    <label className="field">자동 증가 간격
      <input value={options.increment} maxLength={20}
        onChange={event => onChange({ ...column, snowflake_identity: { ...options, increment: event.target.value } })} />
    </label>
    <label className="field">자동 증가 순서
      <select value={options.ordered === undefined ? "" : options.ordered ? "order" : "noorder"}
        onChange={event => onChange({ ...column, snowflake_identity: { ...options,
          ordered: event.target.value ? event.target.value === "order" : undefined } })}>
        <option value="">서버 기본값</option>
        <option value="order">ORDER</option>
        <option value="noorder">NOORDER</option>
      </select>
    </label>
  </div>;
}

function IndexesEditor({ entity, supportsPartial, snowflake, onChange }: {
  entity: ModelEntity; supportsPartial: boolean; snowflake: boolean; onChange: (indexes: ModelIndex[]) => void;
}) {
  const indexes = entity.indexes ?? [];
  const prefix = `ix_${Array.from(entity.name.toLowerCase().replace(/\s+/g, "_")).slice(0, 12).join("")}`;
  const replace = (index: ModelIndex) => onChange(indexes.map(item => item.id === index.id ? index : item));
  return <section className="model-relations" aria-label="테이블 인덱스">
    <div className="model-section-heading"><h3>인덱스</h3>
      <button type="button" className="secondary small" disabled={!entity.columns.length} onClick={() => onChange([...indexes, {
        id: crypto.randomUUID(), name: availableName(prefix, indexes), unique: false,
        columns: [{ column: entity.columns[0].id, descending: false }],
      }])}><Plus size={14} aria-hidden /> 인덱스 추가</button>
    </div>
    {indexes.map(index => {
      const columns = new Set(index.columns.map(part => part.column));
      const included = new Set(index.include);
      const nextColumn = entity.columns.find(column => !columns.has(column.id) && !included.has(column.id));
      return <fieldset className="model-field-row" key={index.id}>
        <legend>{index.name || "이름 없는 인덱스"}</legend>
        <div className="model-constraint-column">
          <label className="field">인덱스 이름<input value={index.name} maxLength={256} onChange={event => replace({ ...index, name: event.target.value })} /></label>
          <button type="button" className="icon-button" aria-label={`${index.name || "이름 없는 인덱스"} 삭제`}
            onClick={() => onChange(indexes.filter(item => item.id !== index.id))}><Trash2 size={14} aria-hidden /></button>
        </div>
        {!snowflake && <div className="model-column-flags">
          <label className="files-check"><input type="checkbox" checked={index.unique}
            onChange={event => replace({ ...index, unique: event.target.checked })} /> UNIQUE</label>
          {(supportsPartial || index.where_sql !== undefined) && <label className="files-check">
            <input type="checkbox" checked={index.where_sql !== undefined}
              onChange={event => replace({ ...index, where_sql: event.target.checked ? "" : undefined })} /> 부분 인덱스
          </label>}
        </div>}
        {index.columns.map((part, position) => {
          const updatePart = (next: typeof part) => replace({ ...index, columns: index.columns.map((item, slot) => slot === position ? next : item) });
          return <div className="model-mapping" key={part.column}>
            <label className="field">인덱스 열 {position + 1}<select value={part.column}
              onChange={event => updatePart({ ...part, column: event.target.value })}>
              {entity.columns.map(column => <option key={column.id} value={column.id}
                disabled={column.id !== part.column && (columns.has(column.id) || included.has(column.id))}>{column.name}</option>)}
            </select></label>
            {!snowflake && <label className="field">정렬 방향 {position + 1}<select value={part.descending ? "desc" : "asc"}
              onChange={event => updatePart({ ...part, descending: event.target.value === "desc" })}>
              <option value="asc">오름차순</option><option value="desc">내림차순</option>
            </select></label>}
            <div className="model-index-actions">
              <button type="button" className="icon-button" aria-label={`인덱스 열 ${position + 1} 위로 이동`} disabled={position === 0} onClick={() => {
                const reordered = [...index.columns];
                [reordered[position - 1], reordered[position]] = [reordered[position], reordered[position - 1]];
                replace({ ...index, columns: reordered });
              }}><ArrowUp size={14} aria-hidden /></button>
              <button type="button" className="icon-button" aria-label={`인덱스 열 ${position + 1} 제외`} disabled={index.columns.length === 1}
                onClick={() => replace({ ...index, columns: index.columns.filter(item => item.column !== part.column) })}><Trash2 size={14} aria-hidden /></button>
            </div>
          </div>;
        })}
        {index.where_sql !== undefined && <label className="field">WHERE 조건
          <textarea className="edit-value" rows={2} maxLength={4096} spellCheck={false} value={index.where_sql}
            onChange={event => replace({ ...index, where_sql: event.target.value })} />
        </label>}
        <button type="button" className="secondary small" disabled={!nextColumn} onClick={() => {
          if (nextColumn) replace({ ...index, columns: [...index.columns, { column: nextColumn.id, descending: false }] });
        }}><Plus size={14} aria-hidden /> 인덱스 열 추가</button>
        {snowflake && entity.columns.some(column => !columns.has(column.id)) && <fieldset className="model-column-flags">
          <legend>포함 열 · INCLUDE</legend>
          {entity.columns.filter(column => !columns.has(column.id)).map(column => <label className="files-check" key={column.id}>
            <input type="checkbox" checked={included.has(column.id)} onChange={event => {
              if (event.target.checked) included.add(column.id);
              else included.delete(column.id);
              replace({ ...index, include: included.size ? [...included] : undefined });
            }} /> {column.name}
          </label>)}
        </fieldset>}
      </fieldset>;
    })}
  </section>;
}

function TableConstraintsEditor({ entity, onChange }: { entity: ModelEntity; onChange: (rules: ModelTableConstraint[]) => void }) {
  const rules = entity.constraints ?? [];
  const replace = (rule: ModelTableConstraint) => onChange(rules.map(item => item.id === rule.id ? rule : item));
  const add = (kind: ModelTableConstraint["kind"]) => {
    const id = crypto.randomUUID();
    onChange([...rules, kind === "unique" ? { id, kind, columns: [entity.columns[0].id] } : { id, kind, expression: "" }]);
  };
  return <section className="model-relations" aria-label="테이블 제약 조건">
    <div className="model-section-heading"><h3>테이블 제약 조건</h3></div>
    {rules.map((rule, index) => <fieldset className="model-field-row" key={rule.id}>
      <legend>{rule.kind === "unique" ? "UNIQUE" : "CHECK"} 제약 {index + 1}</legend>
      <div className="model-constraint-column">
        <label className="field">제약 이름
          <input value={rule.name ?? ""} maxLength={256} placeholder="선택 사항"
            onChange={event => replace({ ...rule, name: event.target.value || undefined })} />
        </label>
        <button type="button" className="icon-button" aria-label={`${rule.kind === "unique" ? "UNIQUE" : "CHECK"} 제약 ${index + 1} 삭제`}
          onClick={() => onChange(rules.filter(item => item.id !== rule.id))}><Trash2 size={14} aria-hidden /></button>
      </div>
      {rule.kind === "unique" ? <>
        {rule.columns.map((id, position) => <div className="model-constraint-column" key={id}>
          <label className="field">고유 키 열 {position + 1}
            <select value={id} onChange={event => replace({ ...rule, columns: rule.columns.map((value, slot) => slot === position ? event.target.value : value) })}>
              {entity.columns.map(column => <option key={column.id} value={column.id}
                disabled={column.id !== id && rule.columns.includes(column.id)}>{column.name}</option>)}
            </select>
          </label>
          <button type="button" className="icon-button" aria-label={`고유 키 열 ${position + 1} 제외`}
            disabled={rule.columns.length <= 1} onClick={() => replace({ ...rule, columns: rule.columns.filter(column => column !== id) })}>
            <Trash2 size={14} aria-hidden />
          </button>
        </div>)}
        <button type="button" className="secondary small" disabled={rule.columns.length >= entity.columns.length}
          onClick={() => {
            const column = entity.columns.find(column => !rule.columns.includes(column.id));
            if (column) replace({ ...rule, columns: [...rule.columns, column.id] });
          }}><Plus size={14} aria-hidden /> 고유 키 열 추가</button>
      </> : <label className="field">CHECK 조건
        <textarea className="edit-value" rows={2} maxLength={4096} spellCheck={false} value={rule.expression} placeholder="amount >= 0"
          onChange={event => replace({ ...rule, expression: event.target.value })} />
      </label>}
    </fieldset>)}
    <div className="model-actions">
      <button type="button" className="secondary small" disabled={!entity.columns.length} onClick={() => add("unique")}>
        <Plus size={14} aria-hidden /> UNIQUE 추가
      </button>
      <button type="button" className="secondary small" disabled={!entity.columns.length} onClick={() => add("check")}>
        <Plus size={14} aria-hidden /> CHECK 추가
      </button>
    </div>
  </section>;
}

function RelationshipEditor({ entities, relation, physical, engine, onChange, onDelete }: {
  entities: ModelEntity[];
  relation: ModelRelation;
  physical: boolean;
  engine?: ModelEngine;
  onChange: (relation: ModelRelation) => void;
  onDelete: () => void;
}) {
  const source = entities.find(entity => entity.id === relation.source);
  const target = entities.find(entity => entity.id === relation.target);
  const freeSource = source?.columns.find(column => !relation.fields.some(pair => pair.source === column.id));
  const freeTarget = target?.columns.find(column => !relation.fields.some(pair => pair.target === column.id));
  const targetColumns = new Map(target?.columns.map(column => [column.id, column.name]));
  const availableKeys = new Map<string, ReturnType<typeof modelCandidateKeys>[number]>();
  const keyId = (columns: string[]) => JSON.stringify(columns);
  for (const key of physical ? modelCandidateKeys(target, engine !== "oracle" && engine !== "snowflake") : []) {
    const id = keyId(key.columns);
    if (!availableKeys.has(id)) availableKeys.set(id, key);
  }
  const mappedTargets = relation.fields.map(pair => pair.target);
  const mappedKey = keyId(mappedTargets);
  const selectedKey = availableKeys.has(mappedKey) ? mappedKey
    : [...availableKeys].find(([, key]) => sameModelKey(key.columns, mappedTargets))?.[0] ?? "";

  function selectTargetKey(id: string) {
    const key = availableKeys.get(id);
    if (!source || !key || key.columns.length > source.columns.length) return;
    const remaining = new Map(source.columns.map(column => [column.id, column]));
    const existing = new Map(relation.fields.map(pair => [pair.target, pair.source]));
    for (const column of key.columns) {
      const mapped = existing.get(column);
      if (mapped) remaining.delete(mapped);
    }
    const fields = key.columns.map(target => {
      const name = targetColumns.get(target);
      const prior = existing.get(target);
      const matching = [...remaining.values()].find(column => column.name === name);
      const sourceId = prior ?? matching?.id ?? remaining.keys().next().value!;
      remaining.delete(sourceId);
      return { source: sourceId, target };
    });
    onChange({ ...relation, fields });
  }

  return <fieldset className="model-field-row">
    <legend>{modelEntityLabel(source)} → {modelEntityLabel(target)}</legend>
    <label className="field">외래 키 이름
      <input value={relation.name ?? ""} maxLength={256} placeholder="선택 사항"
        onChange={event => onChange({ ...relation, name: event.target.value || undefined })} />
    </label>
    <div className="model-fields">
      <label className="field">시작 엔터티
        <select value={relation.source} onChange={event => onChange({ ...relation, source: event.target.value, fields: [] })}>
          {entities.map(entity => <option key={entity.id} value={entity.id}>{modelEntityLabel(entity)}</option>)}
        </select>
      </label>
      <label className="field">대상 엔터티
        <select value={relation.target} onChange={event => onChange({ ...relation, target: event.target.value, fields: [] })}>
          {entities.map(entity => <option key={entity.id} value={entity.id}>{modelEntityLabel(entity)}</option>)}
        </select>
      </label>
    </div>
    {(physical || relation.on_delete || relation.on_update) && <div className="model-fields">
      {(["on_delete", "on_update"] as const).map(field => <label className="field" key={field}>{field === "on_delete" ? "삭제 동작" : "갱신 동작"}
        <select value={relation[field] ?? ""} onChange={event => onChange({ ...relation, [field]: (event.target.value || undefined) as ModelReferenceAction | undefined })}>
          <option value="">지정 없음</option>
          {modelReferenceActions.filter(action => relation[field] === action
            || (engine === "oracle" ? action === "NO ACTION" || field === "on_delete" && (action === "CASCADE" || action === "SET NULL")
              : engine === "snowflake" && source?.snowflake_hybrid ? action === "NO ACTION" || action === "RESTRICT" : true))
            .map(action => <option key={action} value={action}>{action}</option>)}
        </select>
      </label>)}
    </div>}
    <label className="field">카디널리티
      <select value={relation.cardinality} onChange={event => onChange({ ...relation, cardinality: event.target.value as ModelRelation["cardinality"] })}>
        {Object.entries(cardinalities).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    </label>
    <div className="model-column-flags">
      <label className="files-check"><input type="checkbox" checked={relation.identifying}
        onChange={event => onChange({ ...relation, identifying: event.target.checked })} /> 식별 관계</label>
      <label className="files-check"><input type="checkbox" checked={relation.optional}
        onChange={event => onChange({ ...relation, optional: event.target.checked })} /> 선택 관계</label>
    </div>
    {availableKeys.size > 0 && <label className="field">대상 키
      <select value={selectedKey} onChange={event => selectTargetKey(event.target.value)}>
        <option value="" disabled>기본 키 또는 UNIQUE 키 선택</option>
        {[...availableKeys].map(([id, key]) => <option key={id} value={id} disabled={key.columns.length > (source?.columns.length ?? 0)}>
          {key.label} ({key.columns.map(column => targetColumns.get(column)).join(", ")})
        </option>)}
      </select>
    </label>}
    {relation.fields.map((pair, index) => <div className="model-mapping" key={index}>
      {(["source", "target"] as const).map(side => <label className="field" key={side}>{side === "source" ? "시작 속성" : "대상 속성"}
        <select value={pair[side]} onChange={event => onChange({
          ...relation, fields: relation.fields.map((item, position) => position === index ? { ...item, [side]: event.target.value } : item),
        })}>
          {(side === "source" ? source : target)?.columns.map(column => <option key={column.id} value={column.id}
            disabled={relation.fields.some((other, position) => position !== index && other[side] === column.id)}>{column.name}</option>)}
        </select>
      </label>)}
      <button type="button" className="icon-button" aria-label={`속성 연결 ${index + 1} 삭제`}
        onClick={() => onChange({ ...relation, fields: relation.fields.filter((_, position) => position !== index) })}>
        <Trash2 size={14} aria-hidden />
      </button>
    </div>)}
    <div className="model-column-flags">
      <button type="button" className="secondary small" disabled={!freeSource || !freeTarget} onClick={() => {
        if (freeSource && freeTarget) onChange({ ...relation, fields: [...relation.fields, { source: freeSource.id, target: freeTarget.id }] });
      }}><Plus size={14} aria-hidden /> 속성 연결</button>
      <button type="button" className="icon-button" aria-label="관계 삭제" onClick={onDelete}><Trash2 size={14} aria-hidden /></button>
    </div>
  </fieldset>;
}

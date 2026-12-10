import { useId, useMemo, useRef, useState } from "react";
import { Dialog } from "./Dialog";
import { ModelLayoutCanvas, placementKey, type LayoutSelection } from "./ModelLayoutCanvas";
import { automaticPositions, diagramBoundary, diagramColors, modelDiagramLayout, type DiagramColor,
  type DiagramGroup, type DiagramLayer, type DiagramNote, type DiagramPoint, type ModelDiagramLayout } from "./modelDiagramLayout";
import { modelDiagram, modelEntityLabel, type ModelDocument } from "./schemaModel";
import "./modelLayout.css";

const scales = [.5, .65, .8, 1, 1.25, 1.5, 2];
const colorOptions = Object.entries(diagramColors).map(([key, label]) => <option key={key} value={key}>{label}</option>);

export function ModelLayoutDialog({ document, current, onApply, onClose }: {
  document: ModelDocument; current: string; onApply: (layout: ModelDiagramLayout) => Promise<void>; onClose: () => void;
}) {
  const id = useId();
  const [layout, setLayout] = useState(() => modelDiagramLayout(document));
  const [pageId, setPageId] = useState(() => layout.nodes.find(node => node.entity === current)?.page ?? layout.pages[0].id);
  const [selection, setSelection] = useState<LayoutSelection | null>(current ? { kind: "node", id: current } : null);
  const [settings, setSettings] = useState(false);
  const [zoom, setZoom] = useState(.8);
  const [snap, setSnap] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const page = layout.pages.find(item => item.id === pageId) ?? layout.pages[0];
  const diagram = useMemo(() => modelDiagram(document), [document]);
  const node = selection?.kind === "node" ? layout.nodes.find(item => item.entity === selection.id) : undefined;
  const note = selection?.kind === "note" ? layout.notes.find(item => item.id === selection.id) : undefined;
  const group = selection?.kind === "group" ? layout.groups.find(item => item.id === selection.id) : undefined;
  const item = node ?? note;
  const onPage = layout.nodes.filter(node => node.page === page.id);
  const pageGroups = layout.groups.filter(group => group.page === page.id);
  const shown = new Set(onPage.map(item => item.entity));
  const otherLinks = diagram.relationships.filter(link => shown.has(link.source) !== shown.has(link.target));

  function patch(next: ModelDiagramLayout) { setLayout(next); setError(""); }
  function select(item: LayoutSelection) { setSelection(item); setSettings(false); }
  function updatePosition(positions: Map<string, DiagramPoint>) {
    setLayout(previous => ({ ...previous,
      nodes: previous.nodes.map(node => ({ ...node, ...positions.get(placementKey("node", node.entity)) })),
      notes: previous.notes.map(note => ({ ...note, ...positions.get(placementKey("note", note.id)) })),
    }));
    setError("");
  }

  function moveItem(changes: Partial<Pick<DiagramNote, "page" | "layer" | "color" | "x" | "y">>) {
    if (node) patch({ ...layout, nodes: layout.nodes.map(item => item.entity === node.entity
      ? { ...item, ...changes, ...(changes.page && changes.page !== item.page ? { group: undefined } : {}) } : item) });
    if (note) patch({ ...layout, notes: layout.notes.map(item => item.id === note.id ? { ...item, ...changes } : item) });
    if (changes.page) setPageId(changes.page);
  }

  function addPage() {
    const added = { id: crypto.randomUUID(), name: `페이지 ${layout.pages.length + 1}` };
    patch({ ...layout, pages: [...layout.pages, added] });
    setPageId(added.id);
    setSettings(true);
    setSelection(null);
  }

  function removePage() {
    const pages = layout.pages.filter(item => item.id !== page.id);
    const next = pages[0];
    if (!next) return;
    const positions = automaticPositions(onPage.map(item => item.entity), document.relationships);
    const offset = layout.nodes.reduce((height, item) => item.page === next.id ? Math.max(height, item.y + 158) : height, 0);
    patch({ ...layout, pages, groups: layout.groups.filter(group => group.page !== page.id),
      nodes: layout.nodes.map(item => item.page === page.id ? { ...item, ...positions.get(item.entity)!,
        y: Math.min(diagramBoundary, positions.get(item.entity)!.y + offset), page: next.id, group: undefined } : item),
      notes: layout.notes.map(item => item.page === page.id ? { ...item, page: next.id } : item),
    });
    setPageId(next.id);
    setSelection(null);
  }

  function addGroup() {
    const added: DiagramGroup = { id: crypto.randomUUID(), name: `그룹 ${pageGroups.length + 1}`, color: "teal", page: page.id };
    patch({ ...layout, groups: [...layout.groups, added], nodes: layout.nodes.map(item => item.entity === node?.entity && item.page === page.id
      ? { ...item, group: added.id } : item) });
    select({ kind: "group", id: added.id });
  }

  function changeGroup(changes: Partial<DiagramGroup>) {
    patch({ ...layout, groups: layout.groups.map(item => item.id === group?.id ? { ...item, ...changes } : item) });
  }

  function addNote() {
    const added: DiagramNote = { id: crypto.randomUUID(), page: page.id, text: "새 주석", color: "amber",
      x: 38 + layout.notes.filter(item => item.page === page.id).length % 4 * 32, y: 238 };
    patch({ ...layout, notes: [...layout.notes, added] });
    select({ kind: "note", id: added.id });
  }

  function changeLayer(layer: DiagramLayer, changes: Partial<DiagramLayer>) {
    patch({ ...layout, layers: layout.layers.map(item => item.id === layer.id ? { ...item, ...changes } : item) });
  }

  async function save() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await onApply(layout); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="관계도 배치 편집" className="model-layout-dialog" onClose={onClose} busy={busy}>
    <fieldset className="model-layout-editor" disabled={busy}>
      <div className="model-layout-tools">
        <label htmlFor={`${id}-page`}>페이지</label>
        <select id={`${id}-page`} value={page.id} onChange={event => { setPageId(event.target.value); setSelection(null); }}>
          {layout.pages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <button type="button" className="secondary small" disabled={layout.pages.length === 32} onClick={addPage}>페이지 추가</button>
        <button type="button" className="secondary small" disabled={!onPage.length} onClick={() => {
          const coordinates = automaticPositions(onPage.map(item => item.entity), document.relationships);
          patch({ ...layout, nodes: layout.nodes.map(item => ({ ...item, ...coordinates.get(item.entity) })) });
        }}>자동 배치</button>
        <button type="button" className="secondary small" disabled={layout.groups.length === 128} onClick={addGroup}>그룹 추가</button>
        <button type="button" className="secondary small" disabled={layout.notes.length === 256} onClick={addNote}>주석 추가</button>
        <label className="model-layout-zoom" htmlFor={`${id}-zoom`}>확대</label>
        <select id={`${id}-zoom`} value={zoom} onChange={event => setZoom(Number(event.target.value))}>
          {scales.map(scale => <option key={scale} value={scale}>{scale * 100}%</option>)}
        </select>
        <label className="files-check"><input type="checkbox" checked={snap} onChange={event => setSnap(event.target.checked)} /> 정렬 가이드</label>
      </div>
      <div className="model-layout-body">
        <div className="model-layout-canvas-pane">
          <ModelLayoutCanvas key={page.id} layout={layout} page={page.id} tables={diagram.tables} relationships={diagram.relationships}
            selection={selection} onSelect={select} onPosition={updatePosition} zoom={zoom} snap={snap} />
          <p className="form-note">{onPage.length}개 엔터티</p>
          {otherLinks.length > 0 && <details className="model-layout-other-links">
            <summary>다른 페이지로 연결된 관계 {otherLinks.length}개</summary>
            <ul>{otherLinks.map(link => {
              const destination = layout.nodes.find(item => item.entity === (shown.has(link.source) ? link.target : link.source))!;
              return <li key={link.id}><button className="secondary small" type="button" onClick={() => {
                setPageId(destination.page);
                select({ kind: "node", id: destination.entity });
              }}>{diagram.tables.get(link.source)?.label} → {diagram.tables.get(link.target)?.label}</button></li>;
            })}</ul>
          </details>}
        </div>
        <aside className="model-layout-inspector" aria-label="배치 속성">
          <div className="model-layout-tabs" role="group" aria-label="배치 편집 항목">
            <button type="button" className="secondary small" aria-pressed={!settings} onClick={() => setSettings(false)}>항목 속성</button>
            <button type="button" className="secondary small" aria-pressed={settings} onClick={() => setSettings(true)}>페이지와 레이어</button>
          </div>
          {settings ? <>
            <label className="field">현재 페이지 이름<input maxLength={80} value={page.name} onChange={event => {
              const name = event.target.value;
              patch({ ...layout, pages: layout.pages.map(item => item.id === page.id ? { ...item, name } : item) });
            }} /></label>
            {layout.pages.length > 1 && <button type="button" className="secondary small" onClick={removePage}>페이지 삭제 · 첫 페이지로 이동</button>}
            <div className="model-layout-section-head"><h3>레이어</h3>
              <button type="button" className="secondary small" disabled={layout.layers.length === 32} onClick={() => patch({ ...layout,
                layers: [...layout.layers, { id: crypto.randomUUID(), name: `레이어 ${layout.layers.length + 1}`, visible: true }] })}>레이어 추가</button>
            </div>
            {layout.layers.map((layer, index) => <div key={layer.id} className="model-layout-layer">
              <input aria-label={`레이어 ${index + 1} 이름`} value={layer.name} maxLength={80} onChange={event => changeLayer(layer, { name: event.target.value })} />
              <label className="files-check"><input type="checkbox" aria-label={`${layer.name} 표시`} checked={layer.visible}
                onChange={event => changeLayer(layer, { visible: event.target.checked })} /> 표시</label>
              <button type="button" className="secondary small" aria-label={`${layer.name} 삭제`} onClick={() => patch({ ...layout,
                layers: layout.layers.filter(item => item.id !== layer.id),
                nodes: layout.nodes.map(item => item.layer === layer.id ? { ...item, layer: undefined } : item),
                notes: layout.notes.map(item => item.layer === layer.id ? { ...item, layer: undefined } : item),
              })}>삭제</button>
            </div>)}
          </> : <>
            <label className="field"><span id={`${id}-item`}>편집할 항목</span>
              <select aria-labelledby={`${id}-item`} value={selection ? `${selection.kind}/${selection.id}` : ""} onChange={event => {
                if (!event.target.value) { setSelection(null); return; }
                const [kind, id] = event.target.value.split("/") as [LayoutSelection["kind"], string];
                select({ kind, id });
              }}>
                <option value="">항목 선택</option>
                <optgroup label="엔터티">{onPage.map(item => <option key={item.entity} value={`node/${item.entity}`}>{diagram.tables.get(item.entity)?.label}</option>)}</optgroup>
                {pageGroups.length > 0 && <optgroup label="그룹">{pageGroups.map(item => <option key={item.id} value={`group/${item.id}`}>{item.name}</option>)}</optgroup>}
                <optgroup label="주석">{layout.notes.filter(item => item.page === page.id).map(item =>
                  <option key={item.id} value={`note/${item.id}`}>{item.text.split("\n")[0] || "빈 주석"}</option>)}</optgroup>
              </select>
            </label>
            {item && <>
              <label className="field"><span id={`${id}-item-page`}>항목 페이지</span>
                <select aria-labelledby={`${id}-item-page`} value={item.page} onChange={event => moveItem({ page: event.target.value })}>
                  {layout.pages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select></label>
              <label className="field"><span id={`${id}-item-layer`}>레이어</span>
                <select aria-labelledby={`${id}-item-layer`} value={item.layer ?? ""} onChange={event => moveItem({ layer: event.target.value || undefined })}>
                  <option value="">기본 레이어</option>
                  {layout.layers.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select></label>
              <div className="model-layout-coordinates">{(["x", "y"] as const).map(axis => <label key={axis} className="field">{axis.toUpperCase()} 좌표
                <input type="number" min={0} max={diagramBoundary} step={1} value={item[axis]} onChange={event =>
                  moveItem({ [axis]: Math.min(diagramBoundary, Math.max(0, Math.round(Number(event.target.value)))) })} />
              </label>)}</div>
            </>}
            {(item || group) && <label className="field"><span id={`${id}-color`}>색상</span>
              <select aria-labelledby={`${id}-color`} value={item?.color ?? group?.color} onChange={event => {
                const color = event.target.value as DiagramColor;
                if (group) changeGroup({ color }); else moveItem({ color });
              }}>{colorOptions}</select></label>}
            {node && pageGroups.length > 0 && <label className="field"><span id={`${id}-group`}>엔터티 그룹</span>
              <select aria-labelledby={`${id}-group`} value={node.group ?? ""} onChange={event => patch({ ...layout,
                nodes: layout.nodes.map(item => item.entity === node.entity ? { ...item, group: event.target.value || undefined } : item),
              })}>
                <option value="">그룹 없음</option>{pageGroups.map(item => <option value={item.id} key={item.id}>{item.name}</option>)}
              </select></label>}
            {note && <>
              <label className="field"><span id={`${id}-note`}>주석 내용</span><textarea aria-labelledby={`${id}-note`} rows={4} maxLength={2048} value={note.text} onChange={event => patch({ ...layout,
                notes: layout.notes.map(item => item.id === note.id ? { ...item, text: event.target.value } : item),
              })} /></label>
              <button type="button" className="secondary small" onClick={() => { patch({ ...layout, notes: layout.notes.filter(item => item.id !== note.id) }); setSelection(null); }}>주석 삭제</button>
            </>}
            {group && <>
              <label className="field">그룹 이름<input value={group.name} maxLength={80} onChange={event => changeGroup({ name: event.target.value })} /></label>
              <div className="model-layout-members" role="group" aria-label="그룹 구성원">{onPage.map(item => <label key={item.entity} className="files-check">
                <input type="checkbox" checked={item.group === group.id} onChange={event => patch({ ...layout,
                  nodes: layout.nodes.map(node => node.entity === item.entity ? { ...node, group: event.target.checked ? group.id : undefined } : node),
                })} />{modelEntityLabel(document.entities.find(entity => entity.id === item.entity))}
              </label>)}</div>
              <button type="button" className="secondary small" onClick={() => {
                patch({ ...layout, groups: layout.groups.filter(item => item.id !== group.id),
                  nodes: layout.nodes.map(item => item.group === group.id ? { ...item, group: undefined } : item) }); setSelection(null);
              }}>그룹 해제</button>
            </>}
            {!selection && <p className="form-note">엔터티나 주석을 선택해 페이지, 레이어와 색상을 편집하세요.</p>}
          </>}
        </aside>
      </div>
    </fieldset>
    <footer className="model-layout-footer">
      {error && <p className="form-error" role="alert">{error}</p>}
      <button type="button" className="primary" disabled={busy} onClick={() => void save()}>{busy ? "반영 중…" : "배치 반영"}</button>
    </footer>
  </Dialog>;
}

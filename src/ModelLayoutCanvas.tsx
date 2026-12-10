import { useId, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { TableCard } from "./SqlSchemaDiagramDialog";
import { diagramCard, type DiagramRelationship, type DiagramTable } from "./sqlSchemaDiagram";
import { alignedPosition, annotationBounds, shiftPositions, type DiagramPoint, type ModelDiagramLayout } from "./modelDiagramLayout";

export type LayoutSelection = { kind: "node" | "group" | "note"; id: string };
export const placementKey = (kind: "node" | "note", id: string) => `${kind}/${id}`;
const unchanged = (id: string) => id;
type Positioned = DiagramPoint & { key: string };
type Drag = { pointer: number; origin: DiagramPoint; items: Positioned[]; peers: Positioned[]; latest: Positioned[] };
type Guide = { x?: number; y?: number };

function edgePath(from: DiagramPoint, to: DiagramPoint, self: boolean) {
  if (self) {
    const x = from.x + diagramCard.width;
    return `M ${x} ${from.y + 38} C ${x + 50} ${from.y + 38}, ${x + 50} ${from.y + 108}, ${x} ${from.y + 108}`;
  }
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    const start = from.x + (dx >= 0 ? diagramCard.width : 0);
    const end = to.x + (dx >= 0 ? 0 : diagramCard.width);
    const pivot = (start + end) / 2;
    return `M ${start} ${from.y + 68} C ${pivot} ${from.y + 68}, ${pivot} ${to.y + 68}, ${end} ${to.y + 68}`;
  }
  const start = from.y + (dy >= 0 ? diagramCard.height : 0);
  const end = to.y + (dy >= 0 ? 0 : diagramCard.height);
  const pivot = (start + end) / 2;
  return `M ${from.x + 110} ${start} C ${from.x + 110} ${pivot}, ${to.x + 110} ${pivot}, ${to.x + 110} ${end}`;
}

export function ModelLayoutCanvas({ layout, page, tables, relationships, selection, onSelect, onPosition, zoom, snap }: {
  layout: ModelDiagramLayout; page: string; tables: Map<string, DiagramTable>; relationships: DiagramRelationship[];
  selection: LayoutSelection | null; onSelect: (item: LayoutSelection) => void;
  onPosition?: (positions: Map<string, DiagramPoint>) => void; zoom: number; snap?: boolean;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [preview, setPreview] = useState<Map<string, DiagramPoint> | null>(null);
  const [guide, setGuide] = useState<Guide>({});
  const marker = useId();
  const hidden = new Set(layout.layers.filter(layer => !layer.visible).map(layer => layer.id));
  const shown = (item: { page: string; layer?: string }) => item.page === page && (!item.layer || !hidden.has(item.layer));
  const point = (kind: "node" | "note", id: string, base: DiagramPoint) => preview?.get(placementKey(kind, id)) ?? base;
  const nodes = layout.nodes.filter(shown).map(node => ({ ...node, ...point("node", node.entity, node) }));
  const notes = layout.notes.filter(shown).map(note => ({ ...note, ...point("note", note.id, note) }));
  const nodeMap = new Map(nodes.map(node => [node.entity, node]));
  const groups = layout.groups.filter(group => group.page === page).flatMap(group => {
    const members = nodes.filter(node => node.group === group.id);
    if (!members.length) return [];
    const x = Math.max(0, Math.min(...members.map(node => node.x)) - 12);
    const y = Math.max(0, Math.min(...members.map(node => node.y)) - 30);
    return [{ group, x, y, members, width: Math.max(...members.map(node => node.x)) + diagramCard.width + 12 - x,
      height: Math.max(...members.map(node => node.y)) + diagramCard.height + 12 - y }];
  });
  const width = Math.max(760, ...nodes.map(node => node.x + diagramCard.width + 90), ...notes.map(note => note.x + annotationBounds.width + 80));
  const height = Math.max(480, ...nodes.map(node => node.y + diagramCard.height + 90), ...notes.map(note => note.y + annotationBounds.height + 80));
  const edges = relationships.filter(link => nodeMap.has(link.source) && nodeMap.has(link.target));
  const allPoints: Positioned[] = [...nodes.map(node => ({ key: placementKey("node", node.entity), x: node.x, y: node.y })),
    ...notes.map(note => ({ key: placementKey("note", note.id), x: note.x, y: note.y }))];

  function pointerPoint(event: PointerEvent<HTMLButtonElement>) {
    return { x: (event.clientX + (viewport.current?.scrollLeft ?? 0)) / zoom,
      y: (event.clientY + (viewport.current?.scrollTop ?? 0)) / zoom };
  }

  function handlers(selected: LayoutSelection, items: Positioned[]) {
    if (!onPosition) return undefined;
    const commit = (points: Positioned[]) => onPosition(new Map(points.map(item => [item.key, { x: item.x, y: item.y }])));
    function stop(event: PointerEvent<HTMLButtonElement>, apply: boolean) {
      const active = drag.current;
      if (!active || active.pointer !== event.pointerId) return;
      drag.current = null;
      setPreview(null);
      setGuide({});
      if (apply && active.latest.some((item, index) => item.x !== active.items[index].x || item.y !== active.items[index].y)) commit(active.latest);
    }
    return {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        if (event.button !== 0 || !items.length) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        const keys = new Set(items.map(item => item.key));
        drag.current = { pointer: event.pointerId, origin: pointerPoint(event), items, peers: allPoints.filter(item => !keys.has(item.key)), latest: items };
        onSelect(selected);
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        const cursor = pointerPoint(event);
        const first = active.items[0];
        const delta = { x: cursor.x - active.origin.x, y: cursor.y - active.origin.y };
        if (Math.abs(delta.x) + Math.abs(delta.y) < 3 && active.latest === active.items) return;
        const anchor = { x: first.x + delta.x, y: first.y + delta.y };
        const aligned = snap && !event.altKey ? alignedPosition(anchor, active.peers, zoom) : { point: anchor, guides: {} };
        active.latest = shiftPositions(active.items, { x: aligned.point.x - first.x, y: aligned.point.y - first.y });
        setGuide(aligned.guides);
        setPreview(new Map(active.latest.map(item => [item.key, item])));
      },
      onPointerUp(event: PointerEvent<HTMLButtonElement>) { stop(event, true); },
      onPointerCancel(event: PointerEvent<HTMLButtonElement>) { stop(event, false); },
      onLostPointerCapture(event: PointerEvent<HTMLButtonElement>) { stop(event, false); },
      onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
        const amount = event.shiftKey ? 40 : 8;
        const deltas: Record<string, DiagramPoint> = { ArrowLeft: { x: -amount, y: 0 }, ArrowRight: { x: amount, y: 0 },
          ArrowUp: { x: 0, y: -amount }, ArrowDown: { x: 0, y: amount } };
        const delta = deltas[event.key];
        if (!delta || !items.length) return;
        event.preventDefault();
        onSelect(selected);
        commit(shiftPositions(items, delta));
      },
    };
  }

  return <div className="erd-viewport model-layout-viewport" ref={viewport} role="region"
    data-editing={!!onPosition} aria-label={onPosition ? "편집할 관계도 캔버스" : "저장된 배치 캔버스"} tabIndex={0}>
    <div className="erd-extent" style={{ width: width * zoom, height: height * zoom }}>
      <div className="erd-canvas" style={{ width, height, transform: `scale(${zoom})` }}>
        {groups.map(({ group, x, y, width, height, members }) => <div key={group.id} className="model-layout-group" data-color={group.color} style={{ left: x, top: y, width, height }}>
          {onPosition ? <button type="button" aria-pressed={selection?.kind === "group" && selection.id === group.id}
            {...handlers({ kind: "group", id: group.id }, [...members, ...layout.nodes.filter(node => node.group === group.id && !shown(node))]
              .map(node => ({ ...node, key: placementKey("node", node.entity) })))}
            onClick={() => onSelect({ kind: "group", id: group.id })}>{group.name}</button> : <strong>{group.name}</strong>}
        </div>)}
        <svg className="erd-edges" width={width} height={height} aria-hidden="true">
          <defs><marker id={marker} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 10 5 0 10Z" /></marker></defs>
          {edges.map(link => <path key={`${link.source}/${link.id}`} className="erd-link" data-missing={!!link.issue || undefined}
            d={edgePath(nodeMap.get(link.source)!, nodeMap.get(link.target)!, link.source === link.target)} markerEnd={`url(#${marker})`} />)}
          {guide.x !== undefined && <line className="model-layout-guide" x1={guide.x} x2={guide.x} y2={height} />}
          {guide.y !== undefined && <line className="model-layout-guide" y1={guide.y} y2={guide.y} x2={width} />}
        </svg>
        {nodes.map(node => <TableCard key={node.entity} name={node.entity} table={tables.get(node.entity)} x={node.x} y={node.y} color={node.color}
          selected={selection?.kind === "node" && selection.id === node.entity} identifierKey={unchanged}
          move={handlers({ kind: "node", id: node.entity }, [{ ...node, key: placementKey("node", node.entity) }])}
          onSelect={id => onSelect({ kind: "node", id })} />)}
        {notes.map(note => <article key={note.id} className="model-layout-note" data-color={note.color} style={{ left: note.x, top: note.y, ...annotationBounds }}>
          {onPosition ? <button type="button" aria-label={`${note.text.split("\n")[0] || "빈 주석"} 이동`} aria-pressed={selection?.kind === "note" && selection.id === note.id}
            {...handlers({ kind: "note", id: note.id }, [{ ...note, key: placementKey("note", note.id) }])}
            onClick={() => onSelect({ kind: "note", id: note.id })}>주석</button> : <strong>주석</strong>}
          <p>{note.text || "빈 주석"}</p>
        </article>)}
        {nodes.length + notes.length === 0 && <p className="model-layout-empty">이 페이지에 표시할 엔터티나 주석이 없습니다.</p>}
      </div>
    </div>
  </div>;
}

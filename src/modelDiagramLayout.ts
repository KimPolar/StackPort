import type { ModelDocument, ModelEntity, ModelRelation } from "./schemaModel";

export const diagramColors = { neutral: "기본", teal: "청록", blue: "파랑", amber: "노랑", rose: "분홍" } as const;
export type DiagramColor = keyof typeof diagramColors;
export type DiagramPoint = { x: number; y: number };
export type DiagramPage = { id: string; name: string };
export type DiagramLayer = DiagramPage & { visible: boolean };
export type DiagramGroup = DiagramPage & { page: string; color: DiagramColor };
type Placement = DiagramPoint & { page: string; color: DiagramColor; layer?: string };
export type DiagramNode = Placement & { entity: string; group?: string };
export type DiagramNote = Placement & { id: string; text: string };
export type ModelDiagramLayout = { pages: DiagramPage[]; layers: DiagramLayer[]; groups: DiagramGroup[]; nodes: DiagramNode[]; notes: DiagramNote[] };

export const diagramInset = 24;
export const diagramBoundary = 32000;
export const annotationBounds = { width: 210, height: 120 };

export function automaticPositions(ids: string[], relationships: ModelRelation[]) {
  const visible = new Set(ids);
  const linked = new Map(ids.map(id => [id, new Set<string>()]));
  for (const edge of relationships) {
    if (visible.has(edge.source) && visible.has(edge.target)) {
      linked.get(edge.source)!.add(edge.target);
      linked.get(edge.target)!.add(edge.source);
    }
  }
  const sorted = new Set<string>();
  for (const id of ids) {
    if (sorted.has(id)) continue;
    const queue = [id];
    sorted.add(id);
    for (let index = 0; index < queue.length; index++) {
      for (const target of linked.get(queue[index]) ?? []) {
        if (!sorted.has(target)) { sorted.add(target); queue.push(target); }
      }
    }
  }
  const columns = Math.min(4, Math.ceil(Math.sqrt(ids.length)));
  return new Map([...sorted].map((id, index) => [id, { x: 38 + index % columns * 280, y: 48 + Math.floor(index / columns) * 202 }]));
}

export function withoutRemovedEntities(layout: ModelDiagramLayout, entities: ModelEntity[]) {
  const retained = new Set(entities.map(entity => entity.id));
  const nodes = layout.nodes.filter(node => retained.has(node.entity));
  return nodes.length === layout.nodes.length ? layout : { ...layout, nodes };
}

export function modelDiagramLayout(document: ModelDocument): ModelDiagramLayout {
  const layout: ModelDiagramLayout = document.diagram ? withoutRemovedEntities(document.diagram, document.entities)
    : { pages: [{ id: crypto.randomUUID(), name: "페이지 1" }], layers: [], groups: [], nodes: [], notes: [] };
  const placed = new Set(layout.nodes.map(item => item.entity));
  const unplaced = document.entities.filter(entity => !placed.has(entity.id)).map(entity => entity.id);
  const positions = automaticPositions(unplaced, document.relationships);
  const page = layout.pages[0].id;
  const offset = layout.nodes.reduce((size, node) => node.page === page ? Math.max(size, node.y + 176) : size, 0);
  return { ...layout, nodes: [...layout.nodes, ...unplaced.map(entity => {
    const { x, y } = positions.get(entity)!;
    return { entity, page, x, y: Math.min(diagramBoundary, y + offset), color: "neutral" as const };
  })] };
}

export function alignedPosition(point: DiagramPoint, peers: DiagramPoint[], zoom: number) {
  function nearest(axis: keyof DiagramPoint) {
    let distance = 8 / zoom;
    let match: number | undefined;
    for (const peer of peers) {
      const gap = Math.abs(peer[axis] - point[axis]);
      if (gap <= distance) { distance = gap; match = peer[axis]; }
    }
    return match;
  }
  const x = nearest("x");
  const y = nearest("y");
  return { point: { x: x ?? point.x, y: y ?? point.y }, guides: { x, y } };
}

export function shiftPositions<T extends DiagramPoint>(points: T[], delta: DiagramPoint): T[] {
  const x = Math.min(diagramBoundary - Math.max(...points.map(point => point.x)), Math.max(diagramInset - Math.min(...points.map(point => point.x)), delta.x));
  const y = Math.min(diagramBoundary - Math.max(...points.map(point => point.y)), Math.max(diagramInset - Math.min(...points.map(point => point.y)), delta.y));
  return points.map(point => ({ ...point, x: Math.round(point.x + x), y: Math.round(point.y + y) }));
}

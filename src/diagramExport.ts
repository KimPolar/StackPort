import type { ModelDocument } from "./schemaModel";
import { cardinalities, modelDiagram } from "./schemaModel";
import { modelDiagramLayout, type ModelDiagramLayout } from "./modelDiagramLayout";
import { diagramTargetLabel, type DiagramRelationship, type DiagramTable } from "./sqlSchemaDiagram";

type Node = { id: string; label: string; missing: boolean;
  columns: { name: string; data_type: string; primary: number; foreign: boolean }[] };
type Edge = { source: string; target: string; label: string; fields: string; unresolved: boolean };
export type DiagramExportData = { title: string; nodes: Node[]; edges: Edge[]; layout?: ModelDiagramLayout; layout_page?: string };

export function diagramExportData(title: string, tables: readonly DiagramTable[], relationships: readonly DiagramRelationship[],
  relationshipLabel: (link: DiagramRelationship) => string[] = () => []): DiagramExportData {
  const present = new Set(tables.map(table => table.name));
  const missing = new Set<string>();
  const keys = new Map<string, Set<string>>();
  const edges = relationships.flatMap(link => {
    if (!present.has(link.source)) return [];
    if (!present.has(link.target)) missing.add(link.target);
    const source = keys.get(link.source) ?? new Set<string>();
    keys.set(link.source, source);
    const pairs = link.fields.map(field => {
      source.add(field.source);
      return `${field.source || "이름 미지정"} → ${field.target ?? "참조 열 확인 필요"}`;
    });
    const state = link.disabled ? "비활성" : link.validated === false ? "미검증" : "";
    const label = [link.name, ...relationshipLabel(link), state, link.informational && "선언 전용",
      link.issue && "참조 확인 필요", link.onUpdate && `수정 ${link.onUpdate}`,
      link.onDelete && `삭제 ${link.onDelete}`].filter(Boolean).join(" · ");
    return [{ source: link.source, target: link.target, label, fields: pairs.join(", "), unresolved: link.issue !== null }];
  });
  const nodes = tables.map(table => ({ id: table.name, label: table.label || table.name || "이름 미지정", missing: false,
    columns: table.columns.map(column => ({ name: column.name || "이름 미지정", data_type: column.declared_type,
      primary: column.primary_key_position, foreign: keys.get(table.name)?.has(column.name) ?? false })),
  }));
  nodes.push(...Array.from(missing, name => ({ id: name, label: diagramTargetLabel(name) || "이름 미지정", missing: true, columns: [] })));
  return { title, nodes, edges };
}

export function modelDiagramExport(document: ModelDocument) {
  const { tables, relationships } = modelDiagram(document);
  const data = diagramExportData(document.name || "이름 없는 모델", [...tables.values()], relationships, link => {
    const relation = document.relationships[link.id];
    return [cardinalities[relation.cardinality], relation.identifying ? "식별" : "비식별", relation.optional ? "선택" : "필수"];
  });
  if (document.diagram) data.layout = modelDiagramLayout(document);
  return data;
}

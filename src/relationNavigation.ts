import type { Cell } from "./sqlResults";
import type { RelationalEngine } from "./catalogPalette";

export type RelationSource = {
  engine: "sqlite" | "postgres" | "mysql" | RelationalEngine;
  id: string;
  schema: string;
  table: string;
  object: number | null;
};
export type Origin = {
  source: RelationSource;
  number: number;
  columns: string[];
  cells: Cell[];
};
export type Relation = {
  id: string;
  direction: "parent" | "child";
  schema: string;
  table: string;
  object: number | null;
  columns: string[];
  target_columns: string[];
};
export type RelatedPage = { columns: string[]; rows: Cell[][]; has_next: boolean; more_columns: boolean };
type Value = { kind: string; value: string };
export type Link = { relation: Relation; values: Value[]; source: RelationSource; number: number };
export type RelationTab = Link & { key: number };

export const pageSize = 50;
export const tabLimit = 8;
export const tableName = (target: RelationSource | Relation) => target.schema + "." + target.table;
export const directionName = (direction: Relation["direction"]) => direction === "parent" ? "부모" : "자식";

export function sourceArgs({ engine, schema, table, object }: RelationSource) {
  if (engine === "postgres" || engine === "sql_server" || engine === "oracle") return { object };
  if (engine === "snowflake") return { schema, table };
  if (engine === "mysql") return { database: schema, table };
  return { table };
}

export function targetSource({ source, relation }: Link): RelationSource {
  const { table, schema, object } = relation;
  return { engine: source.engine, id: source.id, table, schema, object };
}

type Choice = { link: Link; reason?: never } | { reason: string; link?: never };
const encoder = new TextEncoder();

// Bind column names in FK ordinal order, independent of visible grid layout.
// Use the raw result cells. Formatted values and number conversions lose keys.
export function resolveLink(origin: Origin, relation: Relation): Choice {
  const values: Value[] = [];
  const { columns, cells, source, number } = origin;
  if (!relation.columns.length || relation.columns.length !== relation.target_columns.length) {
    return { reason: "참조 키의 열 구성을 확인할 수 없습니다." };
  }
  for (const name of relation.columns) {
    const cell = cells[columns.indexOf(name)];
    if (!cell) return { reason: name + " 열이 조회 결과에 없습니다. 열 표시 설정을 확인하세요." };
    if (cell.kind === "null") return { reason: name + " 값이 NULL입니다." };
    if (cell.truncated || cell.lossy_text) return { reason: name + " 값이 잘렸거나 원문과 다릅니다." };
    if (!["text", "integer", "real"].includes(cell.kind) || cell.display.includes("\0")) {
      return { reason: name + " 값의 형식을 지원하지 않습니다." };
    }
    if (encoder.encode(cell.display).length > 4096) return { reason: name + " 값이 4,096바이트를 넘습니다." };
    values.push({ kind: cell.kind, value: cell.display });
  }
  return { link: { relation, values, source, number } };
}

// A table can have several relationships to the same target. A row number is
// only a position on screen and must not stand in for the bound key.
export function sameTarget(a: Link, b: Link) {
  return a.source.engine === b.source.engine && a.source.id === b.source.id
    && a.source.schema === b.source.schema && a.source.table === b.source.table && a.source.object === b.source.object
    && a.relation.id === b.relation.id && a.relation.direction === b.relation.direction
    && a.relation.schema === b.relation.schema && a.relation.table === b.relation.table
    && a.relation.object === b.relation.object && a.values.length === b.values.length
    && a.values.every((value, index) => a.relation.columns[index] === b.relation.columns[index]
      && a.relation.target_columns[index] === b.relation.target_columns[index]
      && value.kind === b.values[index].kind && value.value === b.values[index].value);
}

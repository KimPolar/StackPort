import type { DiagramRelationship, DiagramTable } from "./sqlSchemaDiagram";
import type { ModelDiagramLayout } from "./modelDiagramLayout";

export const modelKinds = { conceptual: "개념", logical: "논리", physical: "물리", hybrid: "하이브리드" } as const;
export const cardinalities = { one_to_one: "1:1", one_to_many: "1:N", many_to_one: "N:1", many_to_many: "N:M" } as const;
export const modelEngines = { sqlite: "SQLite", postgres: "PostgreSQL", mysql: "MySQL", maria_db: "MariaDB", sql_server: "SQL Server", oracle: "Oracle", snowflake: "Snowflake" } as const;
export const modelReferenceActions = ["NO ACTION", "RESTRICT", "CASCADE", "SET NULL", "SET DEFAULT"] as const;

export type ModelKind = keyof typeof modelKinds;
export type ModelEngine = keyof typeof modelEngines;
export const isMysqlModel = (engine?: ModelEngine): engine is "mysql" | "maria_db" => engine === "mysql" || engine === "maria_db";
export const modelTypeLimit = (engine?: ModelEngine) => isMysqlModel(engine) ? 65_536 : 256;
export type ModelReferenceAction = typeof modelReferenceActions[number];
export type ModelIdentity = "by_default" | "always";
export type SnowflakeIdentity = { start: string; increment: string; ordered?: boolean };
export type ModelColumn = {
  id: string; name: string; data_type: string; required: boolean; primary_key: boolean;
  primary_key_position?: number; default_sql?: string; comment?: string; identity?: ModelIdentity; snowflake_identity?: SnowflakeIdentity;
};
export type ModelTableConstraint = { id: string; name?: string } & (
  | { kind: "unique"; columns: string[] }
  | { kind: "check"; expression: string }
);
export type ModelIndex = { id: string; name: string; unique: boolean;
  columns: { column: string; descending: boolean }[]; where_sql?: string; include?: string[] };
export type ModelEntity = { id: string; name: string; columns: ModelColumn[]; schema?: string; primary_key_name?: string;
  constraints?: ModelTableConstraint[]; indexes?: ModelIndex[]; snowflake_hybrid?: boolean };
export type ModelRelation = {
  id: string;
  source: string;
  target: string;
  cardinality: keyof typeof cardinalities;
  identifying: boolean;
  optional: boolean;
  fields: { source: string; target: string }[];
  on_delete?: ModelReferenceAction;
  on_update?: ModelReferenceAction;
  name?: string;
};
export type ModelDocument = {
  format: 1 | 2;
  name: string;
  kind: ModelKind;
  engine?: ModelEngine;
  entities: ModelEntity[];
  relationships: ModelRelation[];
  diagram?: ModelDiagramLayout;
};
export type ModelVersion = { revision: number; name: string; saved_at: number };
export type ModelListEntry = ModelVersion & { id: string; has_draft: boolean; draft_stamp: string | null };
export type OpenSchemaModel = {
  revision: number;
  document: ModelDocument;
  draft: { stamp: string; document: ModelDocument } | null;
};

export function modelEntityLabel(entity: ModelEntity | undefined) {
  const name = entity?.name || "이름 없는 엔터티";
  return entity?.schema ? [entity.schema, name].map(identifier => /^[a-z_][a-z0-9_$]*$/.test(identifier)
    ? identifier : `"${identifier.replaceAll('"', '""')}"`).join(".") : name;
}

export function modelCandidateKeys(entity: ModelEntity | undefined, includeIndexes = true) {
  if (!entity) return [];
  const primary = entity.columns.filter(column => column.primary_key)
    .sort((a, b) => (a.primary_key_position ?? Infinity) - (b.primary_key_position ?? Infinity)).map(column => column.id);
  const keys = primary.length ? [{ label: entity.primary_key_name ? `기본 키 · ${entity.primary_key_name}` : "기본 키", columns: primary }] : [];
  for (const rule of entity.constraints ?? []) {
    if (rule.kind === "unique" && rule.columns.length) keys.push({ label: rule.name ? `UNIQUE · ${rule.name}` : "UNIQUE", columns: rule.columns });
  }
  for (const index of entity.indexes ?? []) {
    if (includeIndexes && index.unique && index.where_sql === undefined && index.columns.length) keys.push({ label: `고유 인덱스 · ${index.name}`, columns: index.columns.map(part => part.column) });
  }
  return keys;
}

export function sameModelKey(key: readonly string[], columns: readonly string[]) {
  return key.length === columns.length && key.every(column => columns.includes(column));
}

export function modelDiagram(document: ModelDocument) {
  const tables = new Map<string, DiagramTable>();
  const fields = new Map<string, Map<string, ModelColumn>>();
  const informational = new Set(document.engine === "snowflake"
    ? document.entities.filter(entity => !entity.snowflake_hybrid).map(entity => entity.id) : []);
  for (const entity of document.entities) {
    let primaryKeyPosition = Math.max(0, ...entity.columns.map(column => column.primary_key_position ?? 0));
    tables.set(entity.id, {
      name: entity.id,
      label: modelEntityLabel(entity),
      source: { schema: entity.schema, name: entity.name },
      columns: entity.columns.map(column => ({
        name: column.name, declared_type: column.data_type,
        primary_key_position: column.primary_key ? column.primary_key_position ?? ++primaryKeyPosition : 0,
        not_null: column.required || document.engine !== "snowflake" && !!column.identity,
        identity: column.identity,
        default_sql: column.default_sql ?? null,
      })),
      foreign_keys: [],
    });
    fields.set(entity.id, new Map(entity.columns.map(column => [column.id, column])));
  }
  const relationships: DiagramRelationship[] = [];
  for (const [id, relation] of document.relationships.entries()) {
    const table = tables.get(relation.source);
    if (!table || !tables.has(relation.target)) continue;
    const pairs = relation.fields.flatMap(pair => {
      const source = fields.get(relation.source)?.get(pair.source);
      const target = fields.get(relation.target)?.get(pair.target);
      return source && target ? [{ source: source.name, target: target.name }] : [];
    });
    table.foreign_keys.push(...pairs.map((pair, sequence) => ({
      id, sequence, target_table: relation.target, from_column: pair.source, to_column: pair.target,
      on_delete: relation.on_delete ?? "", on_update: relation.on_update ?? "",
      ...(informational.has(relation.source) && { informational: true }),
    })));
    relationships.push({ id, source: relation.source, target: relation.target,
      issue: pairs.length !== relation.fields.length ? "missing_columns" : null, fields: pairs,
      onDelete: relation.on_delete ?? "", onUpdate: relation.on_update ?? "", name: relation.name,
      ...(informational.has(relation.source) && { informational: true }) });
  }
  return { tables, relationships };
}

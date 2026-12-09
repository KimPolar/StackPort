import type { PostgresSearchHit } from "./PostgresSearchDialog";
import type { DiagramTable } from "./sqlSchemaDiagram";
import type { ForeignKeyInfo } from "./SqlSchemaDetails";

export type PostgresDiagramTable = Pick<PostgresSearchHit, "id" | "schema_id" | "schema" | "name" | "kind">;
type Column = DiagramTable["columns"][number] & { can_change_default: boolean };
export type PostgresDiagram = {
  tables: (PostgresDiagramTable & { columns: Column[]; label: string; can_add_columns: boolean; can_apply_model: boolean; primary_key_name?: string })[];
  foreign_keys: (Omit<ForeignKeyInfo, "target_table"> & { source: number; target: number })[];
};

export const postgresIdentifierKey = (identifier: string) => identifier;

export function postgresDiagramTables(diagram: PostgresDiagram) {
  const tables = new Map(diagram.tables.map(table => [table.id, {
    name: String(table.id), displayTable: table, label: table.label, columns: table.columns, foreign_keys: [] as ForeignKeyInfo[],
    source: { schema: table.schema, name: table.name },
    ...(table.primary_key_name && { primary_key_name: table.primary_key_name }),
  }]));
  for (const { source, target, ...key } of diagram.foreign_keys) {
    tables.get(source)?.foreign_keys.push({ ...key, target_table: String(target) });
  }
  return [...tables.values()];
}

import type { DiagramTable } from "./sqlSchemaDiagram";

export type SqlServerDiagramTable = DiagramTable & {
  id: number;
  source: { schema: string; name: string };
  reference_states?: Record<number, { disabled: boolean; validated: boolean }>;
  coverage?: {
    definition_visible: boolean; unknown_primary_key: boolean; unknown_checks: number;
    unavailable_index_names: string[]; ordinary_table: boolean; ordinary_column_names: string[];
    occupied_index_names: string[]; protected_index_names: string[];
  };
};

export const sqlServerIdentifierKey = (value: string) => value;

export function sqlServerDiagramTables(tables: SqlServerDiagramTable[]): SqlServerDiagramTable[] {
  return tables.map(table => ({ ...table, foreign_keys: table.foreign_keys.map(key => ({
    ...key,
    ...table.reference_states?.[key.id],
    target_column_unknown: key.to_column === null,
  })) }));
}

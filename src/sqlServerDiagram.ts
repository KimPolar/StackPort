import { catalogDiagramTables, type CatalogDiagramTable } from "./sqlSchemaDiagram";

export type SqlServerDiagramTable = CatalogDiagramTable & {
  coverage?: {
    definition_visible: boolean; unknown_primary_key: boolean; unknown_checks: number;
    unavailable_index_names: string[]; ordinary_table: boolean; ordinary_column_names: string[];
    occupied_index_names: string[]; protected_index_names: string[];
  };
};

export { catalogDiagramIdentifierKey as sqlServerIdentifierKey } from "./sqlSchemaDiagram";

export function sqlServerDiagramTables(tables: SqlServerDiagramTable[]): SqlServerDiagramTable[] {
  return catalogDiagramTables(tables);
}

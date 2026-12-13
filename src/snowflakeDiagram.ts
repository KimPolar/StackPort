import { catalogDiagramTables, type CatalogDiagramTable } from "./sqlSchemaDiagram";

export type SnowflakeDiagramTable = CatalogDiagramTable<string> & { hybrid: boolean };

export function snowflakeDiagramTables(tables: SnowflakeDiagramTable[]) {
  return catalogDiagramTables(tables).map(table => ({ ...table, snowflake_hybrid: table.hybrid,
    foreign_keys: table.foreign_keys.map(key => ({ ...key, informational: !table.hybrid })),
  }));
}

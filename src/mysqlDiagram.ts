import type { MysqlObjectInfo } from "./MysqlObjectStructure";
import type { DiagramTable } from "./sqlSchemaDiagram";

export type MysqlDiagramTable = DiagramTable & { schema: string; object: MysqlObjectInfo;
  index_catalog: { name: string; can_drop: boolean }[] };
export const mysqlIdentifierKey = (name: string) => name;

export function mysqlDiagramTables(tables: MysqlDiagramTable[]) {
  return tables.map(table => ({ ...table, label: `${table.schema}.${table.object.name}`,
    source: { schema: table.schema, name: table.object.name } }));
}

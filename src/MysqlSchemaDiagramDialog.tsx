import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { MysqlObjectInfo } from "./MysqlObjectStructure";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import type { DiagramTable } from "./sqlSchemaDiagram";

type MysqlDiagramTable = DiagramTable & { schema: string; object: MysqlObjectInfo };
const exactIdentifier = (name: string) => name;
const quoteIdentifier = (name: string) => `\`${name.replaceAll("`", "``")}\``;

export function MysqlSchemaDiagramDialog({ id, engine, database, connection, initialObject, onOpen, onClose }: {
  id: string;
  engine: "MySQL" | "MariaDB";
  database: string;
  connection: string;
  initialObject: string | null;
  onOpen: (database: string, object: MysqlObjectInfo) => void;
  onClose: () => void;
}) {
  const load = useCallback(async () => {
    const tables = await invoke<MysqlDiagramTable[]>("mysql_schema_diagram", { id, database });
    return tables.map(table => ({ ...table, label: `${table.schema}.${table.object.name}`,
      source: { schema: table.schema, name: table.object.name } }));
  }, [id, database]);

  return <SchemaDiagramDialog title={`${engine} 관계도`} connection={`${connection} · ${database}`} load={load}
    initialTable={initialObject === null ? null : `${quoteIdentifier(database)}.${quoteIdentifier(initialObject)}`}
    identifierKey={exactIdentifier} onOpen={table => onOpen(table.schema, table.object)} onClose={onClose}
    modelEngine={engine === "MariaDB" ? "maria_db" : "mysql"}
    scopeNote="다른 데이터베이스의 직접 연결도 표시합니다." />;
}

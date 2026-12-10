import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { MysqlObjectInfo } from "./MysqlObjectStructure";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import { mysqlDiagramTables, mysqlIdentifierKey, type MysqlDiagramTable } from "./mysqlDiagram";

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
    return mysqlDiagramTables(tables);
  }, [id, database]);

  return <SchemaDiagramDialog title={`${engine} 관계도`} connection={`${connection} · ${database}`} load={load}
    initialTable={initialObject === null ? null : `${quoteIdentifier(database)}.${quoteIdentifier(initialObject)}`}
    identifierKey={mysqlIdentifierKey} onOpen={table => onOpen(table.schema, table.object)} onClose={onClose}
    modelEngine={engine === "MariaDB" ? "maria_db" : "mysql"}
    scopeNote="다른 데이터베이스의 직접 연결도 표시합니다." />;
}

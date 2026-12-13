import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import type { SqlServerRelatedTable } from "./SqlServerObjectStructure";
import { sqlServerDiagramTables, sqlServerIdentifierKey, type SqlServerDiagramTable } from "./sqlServerDiagram";

export function SqlServerSchemaDiagramDialog({ id, schema, connection, initialObject, onOpen, onClose }: {
  id: string;
  schema: string;
  connection: string;
  initialObject: number | null;
  onOpen: (table: SqlServerRelatedTable) => void;
  onClose: () => void;
}) {
  const load = useCallback(async () => {
    const tables = await invoke<SqlServerDiagramTable[]>("sql_server_schema_diagram", { id, schema });
    return sqlServerDiagramTables(tables);
  }, [id, schema]);

  return <SchemaDiagramDialog title="SQL Server 관계도" connection={`${connection} · ${schema}`}
    initialTable={initialObject === null ? null : String(initialObject)} identifierKey={sqlServerIdentifierKey}
    scopeNote="선택한 스키마와 직접 연결된 테이블 중 조회 권한이 있는 테이블을 표시합니다."
    load={load} onOpen={table => onOpen({ id: table.id, schema: table.source.schema, name: table.source.name })}
    onClose={onClose} modelEngine="sql_server" />;
}

import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import { postgresDiagramTables, postgresIdentifierKey, type PostgresDiagram, type PostgresDiagramTable } from "./postgresDiagram";

export function PostgresSchemaDiagramDialog({ id, schema, connection, initialObject, onOpen, onClose }: {
  id: string;
  schema: { id: number; name: string };
  connection: string;
  initialObject: number | null;
  onOpen: (table: PostgresDiagramTable) => void;
  onClose: () => void;
}) {
  const load = useCallback(async () => {
    const response = await invoke<PostgresDiagram>("postgres_schema_diagram", { id, schema: schema.id });
    return postgresDiagramTables(response);
  }, [id, schema.id]);

  return <SchemaDiagramDialog title="PostgreSQL 관계도" connection={`${connection} · ${schema.name}`}
    initialTable={initialObject === null ? null : String(initialObject)} identifierKey={postgresIdentifierKey}
    scopeNote="선택한 스키마와 직접 연결된 다른 스키마의 테이블 중 조회 권한이 있는 테이블을 표시합니다."
    load={load} onOpen={table => onOpen(table.displayTable)} onClose={onClose} modelEngine="postgres" />;
}

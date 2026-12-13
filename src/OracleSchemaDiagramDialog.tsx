import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import { catalogDiagramIdentifierKey, catalogDiagramTables, type CatalogDiagramTable } from "./sqlSchemaDiagram";

export function OracleSchemaDiagramDialog({ id, schema, connection, initialObject, onOpen, onClose }: {
  id: string;
  schema: string;
  connection: string;
  initialObject: number | null;
  onOpen: (table: { id: number; schema: string; name: string }) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState(initialObject === null ? "schema" : "table");
  const object = scope === "table" ? initialObject : null;
  const load = useCallback(async () => {
    const items = await invoke<CatalogDiagramTable[]>("oracle_schema_diagram", { id, schema, object });
    return catalogDiagramTables(items);
  }, [id, schema, object]);

  return <SchemaDiagramDialog title="Oracle 관계도" connection={`${connection} · ${schema}`} catalog="oracle" modelEngine="oracle"
    initialTable={initialObject === null ? null : String(initialObject)} identifierKey={catalogDiagramIdentifierKey}
    scopeControl={initialObject !== null && <select className="erd-load-scope" aria-label="관계도 조회 범위" value={scope}
      onChange={event => setScope(event.target.value)}>
      <option value="table">선택 테이블과 직접 연결</option>
      <option value="schema">스키마 전체</option>
    </select>}
    scopeNote="현재 계정에 공개된 테이블의 직접 참조를 표시합니다."
    load={load} onOpen={table => onOpen({ id: table.id, schema: table.source.schema, name: table.source.name })}
    onClose={onClose} />;
}

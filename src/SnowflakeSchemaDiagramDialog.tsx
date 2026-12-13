import { useCallback, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { SchemaDiagramDialog } from "./SqlSchemaDiagramDialog";
import { catalogDiagramIdentifierKey, catalogDiagramTables, type CatalogDiagramTable } from "./sqlSchemaDiagram";

type SnowflakeDiagramTable = CatalogDiagramTable<string> & { hybrid: boolean };

export function SnowflakeSchemaDiagramDialog({ id, schema, connection, initialObject, onOpen, onClose }: {
  id: string;
  schema: string;
  connection: string;
  initialObject: string | null;
  onOpen: (table: { id: string; schema: string; name: string }) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState(initialObject === null ? "schema" : "table");
  const object = scope === "table" ? initialObject : null;
  const load = useCallback(async () => {
    const tables = await invoke<SnowflakeDiagramTable[]>("snowflake_schema_diagram", { id, schema, object });
    return catalogDiagramTables(tables).map(table => ({ ...table, snowflake_hybrid: table.hybrid,
      foreign_keys: table.foreign_keys.map(key => ({ ...key, informational: !table.hybrid })),
    }));
  }, [id, schema, object]);

  return <SchemaDiagramDialog title="Snowflake 관계도" connection={`${connection} · ${schema}`} catalog="snowflake" modelEngine="snowflake"
    initialTable={initialObject} identifierKey={catalogDiagramIdentifierKey}
    scopeControl={initialObject !== null && <select className="erd-load-scope" aria-label="관계도 조회 범위" value={scope}
      onChange={event => setScope(event.target.value)}>
      <option value="table">선택 테이블과 직접 연결</option>
      <option value="schema">스키마 전체</option>
    </select>}
    scopeNote="현재 역할에 공개된 기본 테이블과 직접 참조를 표시합니다. 표준 테이블의 외래 키는 선언 전용입니다."
    load={load} onOpen={table => onOpen({ id: table.id, schema: table.source.schema, name: table.source.name })}
    onClose={onClose} />;
}

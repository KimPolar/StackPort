import { invoke } from "@tauri-apps/api/core";
import { createSearchRequest } from "./databaseSearchRequest";
import type { RecordPage, RecordScope } from "./recordNavigation";
import type { QueryPage } from "./sqlResults";
import type { DatabasePreviewValue } from "./DatabasePreviewGrid";

type Preview = {
  columns: { name: string; data_type: string }[];
  rows: (DatabasePreviewValue | null)[][];
  more_rows?: boolean; has_next?: boolean; more_columns: boolean;
};
type PostgresPage = {
  columns: { name: string; data_type: string }[];
  rows: { value: string | null; truncated: boolean }[][];
  has_next: boolean; total_columns: number;
};
type Source = {
  scope: RecordScope; id: string; page: number; size: number;
  limited?: boolean; unstable?: boolean;
  initial: () => RecordPage;
  read: (page: number, task: ReturnType<typeof createSearchRequest>) => Promise<RecordPage | null>;
  countArgs: Record<string, unknown>;
};

export type RecordSource = Source;

export function sqliteRecords(scope: RecordScope, data: QueryPage, types: Map<string, string>): Source {
  const names = scope.projection ?? data.columns;
  const request = { ...scope.clauses, object: scope.table };
  function convert(result: QueryPage): RecordPage {
    const columns = names.map(name => result.columns.indexOf(name));
    if (columns.includes(-1)) throw new Error("열 구성이 달라졌습니다. 표를 새로 고친 뒤 다시 여세요.");
    return {
      more: result.has_more, partial: columns.length < result.columns.length,
      rows: result.rows.map(row => columns.map((index, col) => {
        const cell = row[index];
        return { name: names[col], type: types.get(names[col]) || cell.kind,
          value: cell.kind === "null" ? null : cell.display,
          truncated: cell.truncated, lossy: cell.lossy_text || cell.kind === "blob" };
      })),
    };
  }
  return { scope, id: scope.profile, size: 100, page: data.page,
    initial: () => convert(data), countArgs: { request },
    async read(page, task) {
      const reply = await task.run<{ status: "completed"; result: QueryPage } | { status: "cancelled" | "timed_out" }>(
        "run_object_query", { request, page });
      if (!reply || reply.status === "cancelled") return null;
      if (reply.status !== "completed") throw new Error("행을 가져오는 시간이 초과됐습니다. 필터로 범위를 좁혀 보세요.");
      return convert(reply.result);
    },
  };
}

export function postgresRecords(scope: RecordScope, data: PostgresPage & { primary_key_order: boolean },
  args: { id: string; object: number; rowPage: number; columnPage: number; layout: unknown }): Source {
  function convert(result: PostgresPage): RecordPage {
    return {
      more: result.has_next, partial: result.columns.length < result.total_columns,
      rows: result.rows.map(row => row.map((cell, i) => ({ ...cell, name: result.columns[i].name, type: result.columns[i].data_type }))),
    };
  }
  return { scope, id: args.id, page: args.rowPage, size: 100, unstable: !data.primary_key_order,
    initial: () => convert(data), countArgs: { object: args.object, clauses: scope.clauses },
    read: async rowPage => convert(await invoke<PostgresPage>("postgres_page", { ...args, rowPage })),
  };
}

export function previewRecords(scope: RecordScope, data: Preview & { stable_order: boolean },
  id: string, page: number, object?: number | string): Source {
  const { engine, schema, table, clauses } = scope;
  const mysql = engine === "mysql";
  const limited = !mysql && !data.stable_order;
  function convert(result: Preview): RecordPage {
    return {
      more: !!(result.more_rows ?? result.has_next), partial: result.more_columns,
      rows: result.rows.map(row => row.map((field, i) => ({
        name: result.columns[i].name, type: result.columns[i].data_type,
        value: field ? (field.encoding === "hex" ? "HEX " : "") + field.text : null,
        truncated: field?.truncated,
      }))),
    };
  }
  return { scope, id, size: 50, page, limited, unstable: !data.stable_order || engine === "snowflake",
    initial: () => convert(data),
    countArgs: mysql ? { database: schema, table, clauses } : { object, clauses },
    read: async page => convert(mysql
      ? await invoke<Preview>("mysql_table", { id, database: schema, table, includeRows: true, grid: { page, clauses } })
      : await invoke<Preview>(engine + "_data", { id, object, page, clauses })),
  };
}

import { invoke } from "@tauri-apps/api/core";
import type { RelationalEngine } from "./catalogPalette";

export type SearchEngine = "sqlite" | "postgres" | "mysql" | RelationalEngine;

// Each read owns its cancellation ID. Reusing it could stop a subsequent read.
export function createSearchRequest(engine: SearchEngine, id: string) {
  let request = "";
  let cancelled = false;
  let settled = false;
  let started = false;
  let stop: Promise<boolean> | undefined;

  async function interrupt() {
    const [command, args] = engine === "sqlite" ? ["cancel_query", { token: request }] :
      engine === "postgres" ? ["cancel_postgres_sql", { id, request }] :
      [engine === "mysql" ? "cancel_mysql_sql" : `cancel_${engine}_query`, { id, requestId: request }];
    // A network read may still be registering its UUID when Stop is clicked.
    for (const delay of [0, 40, 120]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      if (settled) break;
      if (await invoke<boolean>(command, args).catch(() => false)) return true;
    }
    return false;
  }

  return {
    cancel() {
      if (settled || cancelled) return;
      cancelled = true;
      if (request) stop = interrupt();
    },
    async run<T>(command: string, args: Record<string, unknown>): Promise<T | null> {
      if (started) throw new Error("이미 사용한 검색 요청입니다.");
      started = true;
      if (cancelled) return null;
      try {
        request = engine === "sqlite" ? await invoke<string>("prepare_query") : crypto.randomUUID();
        // Consume a pre-cancelled SQLite token only after confirming it cannot run.
        if (cancelled) {
          stop = interrupt();
          if (!await stop) throw new Error("검색 준비를 중단했습니다.");
        }
        const tableQuery = engine === "sqlite" && (command === "run_object_query" || command === "sqlite_record_count");
        const data = await invoke<T>(command, tableQuery
          ? { ...args, profileId: id, token: request }
          : { ...args, id, request });
        if (!cancelled) return data;
      } catch (cause) {
        if (!cancelled) throw cause;
      } finally {
        settled = true;
      }
      if (!await stop) throw new Error("중단 여부를 확인할 수 없어 검색 결과를 표시하지 않았습니다.");
      return null;
    },
  };
}

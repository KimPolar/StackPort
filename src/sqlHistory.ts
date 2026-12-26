import type { EditorLanguage } from "./editorSyntax";
import { maskHistorySql } from "./sqlHistoryPreview";
import { hasSqlHistorySecret } from "./sqlHistorySecrets";
export { maskHistorySql };

export type SqlHistoryScope = "document" | "selection" | "statement" | "batch" | "plan" | "replay";
export type SqlHistoryLanguage = Exclude<EditorLanguage, "xml" | "json">;
export type SqlSourceRange = { start: number; end: number };
export type HistoryStatus = "completed" | "planned" | "error" | "cancelled" | "timed_out" | "parameters_required";
export type SqlHistoryOutcome = {
  status: HistoryStatus;
  elapsedMs?: number;
  database?: string | null;
  displayedRows?: number;
  affectedRows?: number;
  transaction?: "not_started" | "cleanup_confirmed" | "none_open" | "rolled_back" | "unknown";
  interrupted?: boolean | null;
  errorLine?: number | null;
  batch?: { finished: number; total: number };
};
export type SqlHistoryEntry = {
  id: number;
  profileId: string;
  startedAt: number;
  scope: SqlHistoryScope;
  masked: string;
  sql: string | null;
  withheld?: "masked_only" | "too_long" | "scope_unknown" | "secret";
  outcome: SqlHistoryOutcome;
};
export type StartSqlHistory = (scope: SqlHistoryScope, sql?: string) =>
  (outcome: SqlHistoryOutcome | null, resolvedSql?: string) => void;
export type SqlHistorySubmission = { scope: SqlHistoryScope; sql?: string };

export const sqlHistoryScopeLabels: Record<SqlHistoryScope, string> = {
  document: "문서 전체", selection: "선택 영역", statement: "현재 문장", batch: "현재 배치", plan: "실행 계획", replay: "고정 쿼리 재실행",
};
export const sqlHistoryStatusLabels: Record<HistoryStatus, string> = {
  completed: "완료", planned: "계획 완료", error: "오류",
  cancelled: "중단", timed_out: "시간 초과", parameters_required: "매개변수에서 중단",
};
const maxPerConnection = 30;
const maxEntries = 120;
const maxStatementUnits = 64 * 1024;
const maxTotalUnits = 1024 * 1024;
export type SqlHistoryText = Pick<SqlHistoryEntry, "masked" | "sql" | "withheld">;

export function prepareSqlHistoryText(sql: string | undefined, language: SqlHistoryLanguage, keepSource: boolean): SqlHistoryText {
  if (sql === undefined) return { masked: "…", sql: null, withheld: "scope_unknown" };
  if (sql.length > maxStatementUnits) return { masked: "…", sql: null, withheld: "too_long" };
  if (hasSqlHistorySecret(sql)) return { masked: "…", sql: null, withheld: "secret" };
  try {
    const masked = maskHistorySql(sql, language);
    return keepSource ? { masked, sql } : { masked, sql: null, withheld: "masked_only" };
  } finally {
    // The highlighter also uses RegExp. Drop the last match's input.
    /(?:)/.test("");
  }
}

export function createSqlHistoryEntry(id: number, profileId: string, scope: SqlHistoryScope, sql: string | undefined, startedAt: number,
  outcome: SqlHistoryOutcome, language: SqlHistoryLanguage = "sqlite", keepSource = false): SqlHistoryEntry {
  return { id, profileId, scope, startedAt, ...prepareSqlHistoryText(sql, language, keepSource), outcome };
}

// Search only the same projection the user can see before revealing any SQL.
export function filterSqlHistory(entries: SqlHistoryEntry[], search: string, status: HistoryStatus | "") {
  const terms = search.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(entry => {
    if (status && status !== entry.outcome.status) return false;
    if (!terms.length) return true;
    const preview = [sqlHistoryScopeLabels[entry.scope], sqlHistoryStatusLabels[entry.outcome.status], entry.masked].join(" ").toLowerCase();
    return terms.every(term => preview.includes(term));
  });
}

export function sqlHistorySource(source: string, range?: SqlSourceRange): string | undefined {
  if (!range || !Number.isInteger(range.start) || !Number.isInteger(range.end) || range.start < 0 || range.start >= range.end) return;
  const bytes = new TextEncoder().encode(source);
  if (range.end > bytes.length) return;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(range.start, range.end)); }
  catch { return undefined; }
}

export function sqlHistoryStatus(status: "succeeded" | "failed" | "cancelled" | "timed_out"): HistoryStatus {
  return status === "succeeded" ? "completed" : status === "failed" ? "error" : status;
}

export function sumHistoryCounts(values: Iterable<number | null | undefined>) {
  let total: number | undefined;
  for (const value of values) {
    if (value != null && Number.isSafeInteger(value) && value >= 0) total = (total ?? 0) + value;
  }
  return Number.isSafeInteger(total) ? total : undefined;
}

export function addSqlHistoryEntry(entries: SqlHistoryEntry[], entry: SqlHistoryEntry) {
  const next: SqlHistoryEntry[] = [];
  const count = new Map<string, number>();
  let units = 0;
  for (const item of [entry, ...entries].sort((left, right) => right.id - left.id)) {
    const used = count.get(item.profileId) ?? 0;
    if (used >= maxPerConnection) continue;
    const cost = item.sql?.length ?? 0;
    if (next.length >= maxEntries || units + cost > maxTotalUnits) break;
    units += cost;
    count.set(item.profileId, used + 1);
    next.push(item);
  }
  return next;
}

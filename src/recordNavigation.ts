import type { SearchEngine } from "./databaseSearchRequest";
import type { TableQueryClauses } from "./TableQueryControls";

export type RecordField = { name: string; type: string; value: string | null; truncated?: boolean; lossy?: boolean };
export type RecordPage = { rows: RecordField[][]; more: boolean; partial?: boolean };
export type RecordScope = {
  engine: SearchEngine; profile: string; revision: number | string; schema: string; table: string;
  clauses: TableQueryClauses; projection?: string[];
};
export type Bookmark = { scope: string; row: number; stamp: string; saved: number };
export const recordBookmarkKey = "stackport.record-bookmarks.v1";
const maxBookmarks = 500;
const maxPage = 0xffff_ffff;

export function recordPosition(input: string, size: number) {
  const value = input.trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1)
    throw new Error("1 이상의 행 번호를 입력하세요.");
  const row = Number(value);
  const page = Math.floor((row - 1) / size);
  if (page > maxPage) throw new Error("이동 가능한 행 번호 범위를 넘었습니다.");
  return { row, page, index: (row - 1) % size };
}

// Persist the scope and the row preview as digests. Never write field values,
// filter literals, database paths or connection names to localStorage.
async function digest(data: unknown) {
  const encoded = new TextEncoder().encode(JSON.stringify(data));
  const result = await crypto.subtle.digest("SHA-256", encoded);
  return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function recordScopeKey({ engine, profile, revision, schema, table, clauses, projection }: RecordScope) {
  const { conjunction, filters, sort } = clauses;
  return digest([engine, profile, revision, schema, table, conjunction, filters.map(({ column, condition }) =>
    [column, condition.kind, condition.kind === "between" ? [condition.from, condition.to]
      : "value" in condition ? condition.value : null]),
    sort.map(({ column, direction, nulls }) => [column, direction, nulls]), projection?.slice().sort()]);
}

export function recordStamp(fields: RecordField[]) {
  return digest(fields.map(f => [f.name, f.type, f.value, !!f.truncated, !!f.lossy])
    .sort((a, b) => String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));
}

function isDigest(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export function readBookmarks(storage: Pick<Storage, "getItem">): Bookmark[] {
  const raw = storage.getItem(recordBookmarkKey);
  if (raw === null) return [];
  const data: unknown = JSON.parse(raw);
  if (!Array.isArray(data) || data.length > maxBookmarks) throw new Error("북마크 목록을 확인할 수 없습니다.");
  const seen = new Set<string>();
  return data.map(item => {
    if (!item || !isDigest(item.scope) || !isDigest(item.stamp) || !Number.isSafeInteger(item.saved)
      || item.saved < 0 || item.saved > 8.64e15 || !Number.isSafeInteger(item.row) || item.row < 1
      || item.row > (maxPage + 1) * 100 || seen.has(item.scope + ":" + item.row))
      throw new Error("올바르지 않은 북마크가 있습니다.");
    seen.add(item.scope + ":" + item.row);
    const { scope, row, stamp, saved } = item;
    return { scope, row, stamp, saved };
  });
}

export class BookmarkLimit extends Error {
  oldest: Bookmark;
  constructor(oldest: Bookmark) {
    super("저장된 북마크가 500개입니다.");
    this.oldest = oldest;
  }
}

export function writeBookmark(storage: Pick<Storage, "getItem" | "setItem">, scope: string, row: number,
  stamp: string | null, replace?: Bookmark) {
  const next = readBookmarks(storage).filter(item => item.scope !== scope || item.row !== row);
  if (stamp) {
    if (next.length >= maxBookmarks) {
      const oldest = next.reduce((a, b) => a.saved < b.saved ? a : b);
      // A second window may have changed the list while confirmation was open.
      if (!replace || replace.scope !== oldest.scope || replace.row !== oldest.row ||
          replace.saved !== oldest.saved || replace.stamp !== oldest.stamp) throw new BookmarkLimit(oldest);
      next.splice(next.indexOf(oldest), 1);
    }
    next.unshift({ scope, row, stamp, saved: Date.now() });
  }
  storage.setItem(recordBookmarkKey, JSON.stringify(next));
  return next.filter(item => item.scope === scope);
}

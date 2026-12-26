import { useEffect, type Dispatch, type SetStateAction } from "react";
import type { MysqlObjectInfo } from "./MysqlObjectStructure";
import { postgresObjectLabels } from "./PostgresObjectStructure";
import type { PostgresSearchPage } from "./PostgresSearchDialog";
import type { RedisBytes } from "./RedisEditDialog";

export type RelationalCatalogObject = { id: number | string; schema: string; name: string; kind: "table" | "view" | "materialized_view" };
export const relationalObjectLabels = { table: "테이블", view: "뷰", materialized_view: "구체화 뷰" };
export type RelationalEngine = "sql_server" | "oracle" | "snowflake";
export type MongoCatalogCollection = { name: string; kind: string };
export const mongoCollectionLabel = (kind: string) => kind === "view" ? "뷰" : kind === "timeseries" ? "시계열" : "컬렉션";
export type RedisCatalogKey = { id: string; display: RedisBytes };
export type RedisCatalogPage = { keys: RedisCatalogKey[]; cursor: string; total: number | null };

export type CatalogSource = { id: string; profileId: string; revision: number } &
  ({ engine: "postgres" | RelationalEngine; refreshCatalog?: () => void } | { engine: "mysql"; database: string; product: "MySQL" | "MariaDB" }
    | { engine: "mongo"; database: string } | { engine: "redis"; database: number });

export type PublishCatalogSource = Dispatch<SetStateAction<CatalogSource | null>>;

export function useCatalogSource(source: CatalogSource | null, publish: PublishCatalogSource) {
  useEffect(() => {
    if (!source) return;
    publish(source);
    return () => publish(current => current === source ? null : current);
  }, [source, publish]);
}

export type CatalogObject = {
  id: string; name: string; schema: string; label: string;
} & ({ engine: "postgres" } | { engine: "mysql"; item: MysqlObjectInfo } | { engine: "relational"; item: RelationalCatalogObject } |
  { engine: "mongo"; item: MongoCatalogCollection } | { engine: "redis"; item: RedisCatalogKey });

export type CatalogObjectRequest = { sessionId: string; object: CatalogObject };
export type CatalogPage = PostgresSearchPage | RedisCatalogPage | { items: (MysqlObjectInfo | RelationalCatalogObject | MongoCatalogCollection)[]; has_next: boolean };

export function catalogSearchRequest(source: CatalogSource, term: string, page: number, cursor: string) {
  const { id, engine } = source;
  if (engine === "mysql") return { command: "mysql_objects", args: { id, database: source.database, search: term, page } };
  if (engine === "mongo") return { command: "mongo_collections", args: { id, database: source.database, search: term, page } };
  if (engine === "redis") {
    const literal = term.replace(/[\\*?[\]]/g, "\\$&");
    return { command: "redis_keys", args: { id, input: { cursor, pattern: `*${literal}*`, kind: null } } };
  }
  return {
    command: engine === "postgres" ? "search_postgres_objects" : `${engine}_search_objects`,
    args: { id, input: { schema: null, kind: null, field: "name", term, page } },
  };
}

export function catalogDatabase(source: CatalogSource) {
  return source.engine === "redis" ? `DB ${source.database}` : "database" in source ? source.database : "";
}

export function catalogPageObjects(page: CatalogPage, source: CatalogSource): CatalogObject[] {
  if ("keys" in page) return page.keys.map(item => ({
    engine: "redis", item, id: item.id, name: (item.display.text || "(빈 키)") + (item.display.truncated ? "…" : ""),
    schema: catalogDatabase(source), label: item.display.encoding === "hex" ? "키 · HEX" : "키",
  }));
  if ("hits" in page) return page.hits.map(hit => ({
    engine: "postgres", id: String(hit.id), name: hit.name, schema: hit.schema, label: postgresObjectLabels[hit.kind],
  }));
  const database = catalogDatabase(source);
  return page.items.map(item => {
    if ("schema" in item) return { engine: "relational", item, id: String(item.id), name: item.name,
      schema: item.schema, label: relationalObjectLabels[item.kind] };
    if ("engine" in item) return { engine: "mysql", item, id: item.name, name: item.name,
      schema: database, label: item.kind.endsWith("VIEW") ? "뷰" : "테이블" };
    return { engine: "mongo", item, id: item.name, name: item.name, schema: database, label: mongoCollectionLabel(item.kind) };
  });
}

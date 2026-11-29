import { useEffect, type Dispatch, type SetStateAction } from "react";
import type { MysqlObjectInfo } from "./MysqlObjectStructure";
import { postgresObjectLabels } from "./PostgresObjectStructure";
import type { PostgresSearchPage } from "./PostgresSearchDialog";

export type RelationalCatalogObject = { id: number | string; schema: string; name: string; kind: "table" | "view" | "materialized_view" };
export const relationalObjectLabels = { table: "테이블", view: "뷰", materialized_view: "구체화 뷰" };
type RelationalEngine = "sql_server" | "oracle" | "snowflake";

export type CatalogSource = { id: string; profileId: string; revision: number } &
  ({ engine: "postgres" | RelationalEngine } | { engine: "mysql"; database: string });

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
} & ({ engine: "postgres" } | { engine: "mysql"; item: MysqlObjectInfo } | { engine: "relational"; item: RelationalCatalogObject });

export type CatalogObjectRequest = { sessionId: string; object: CatalogObject };
export type CatalogPage = PostgresSearchPage | { items: (MysqlObjectInfo | RelationalCatalogObject)[]; has_next: boolean };

export function catalogSearchRequest(source: CatalogSource, term: string, page: number) {
  const { id, engine } = source;
  if (engine === "mysql") return { command: "mysql_objects", args: { id, database: source.database, search: term, page } };
  return {
    command: engine === "postgres" ? "search_postgres_objects" : `${engine}_search_objects`,
    args: { id, input: { schema: null, kind: null, field: "name", term, page } },
  };
}

export function catalogPageObjects(page: CatalogPage, source: CatalogSource): CatalogObject[] {
  if ("hits" in page) return page.hits.map(hit => ({
    engine: "postgres", id: String(hit.id), name: hit.name, schema: hit.schema, label: postgresObjectLabels[hit.kind],
  }));
  return page.items.map(item => "schema" in item ? {
    engine: "relational", item, id: String(item.id), name: item.name, schema: item.schema, label: relationalObjectLabels[item.kind],
  } : {
    engine: "mysql", item, id: item.name, name: item.name,
    schema: source.engine === "mysql" ? source.database : "", label: item.kind.endsWith("VIEW") ? "뷰" : "테이블",
  });
}

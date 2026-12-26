import { createContext } from "react";
import type { ModelTarget } from "./ModelDocumentEditor";
import type { PostgresProfile } from "./PostgresWorkspace";

export type ModelProject = { id: string; name: string };
export type ModelPostgresConnection = { id: string; name: string; environment: string; profile: PostgresProfile };
export type ModelMysqlConnection = { id: string; name: string; environment: string; database: string; engine: "mysql" | "maria_db" };
export type ModelSqlServerConnection = { id: string; name: string; environment: string; database: string };
export type ModelOracleConnection = { id: string; name: string; environment: string; service: string };
export type ModelSnowflakeConnection = { id: string; name: string; environment: string; database: string; refreshCatalog?: () => void };
export const SchemaModelImportContext = createContext<{
  project: ModelProject;
  onCreated: (target: ModelTarget) => void;
} | null>(null);

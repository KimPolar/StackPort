import { createContext } from "react";
import type { ModelTarget } from "./ModelDocumentEditor";
import type { PostgresProfile } from "./PostgresWorkspace";

export type ModelProject = { id: string; name: string };
export type ModelPostgresConnection = { id: string; name: string; environment: string; profile: PostgresProfile };
export const SchemaModelImportContext = createContext<{
  project: ModelProject;
  onCreated: (target: ModelTarget) => void;
} | null>(null);

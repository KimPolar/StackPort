import { createContext } from "react";
import type { ModelTarget } from "./ModelDocumentEditor";

export type ModelProject = { id: string; name: string };
export type ModelPostgresConnection = { id: string; name: string; environment: string };
export const SchemaModelImportContext = createContext<{
  project: ModelProject;
  onCreated: (target: ModelTarget) => void;
} | null>(null);

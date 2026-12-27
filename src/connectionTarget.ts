import type { FolderEngine } from "./DatabaseFolderDialog";
import { databaseEngineLabels } from "./databaseCatalog";

export type ConnectionProfileTarget = { kind: "database"; engine: FolderEngine; id: string } | { kind: "ssh"; id: string };

export const connectionTargetKey = (target: ConnectionProfileTarget) => `${target.kind === "database" ? target.engine : "ssh"}:${target.id}`;
export const connectionTargetLabel = (target: ConnectionProfileTarget) => target.kind === "database" ? databaseEngineLabels[target.engine] : "SSH";

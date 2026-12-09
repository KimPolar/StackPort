import type { FolderEngine } from "./DatabaseFolderDialog";
import { backupPlanEngineLabels } from "./backupPlanTarget";

export type ConnectionProfileTarget = { kind: "database"; engine: FolderEngine; id: string } | { kind: "ssh"; id: string };
const connectionEngineLabels = { ...backupPlanEngineLabels, snowflake: "Snowflake" };

export const connectionTargetKey = (target: ConnectionProfileTarget) => `${target.kind === "database" ? target.engine : "ssh"}:${target.id}`;
export const connectionTargetLabel = (target: ConnectionProfileTarget) => target.kind === "database" ? connectionEngineLabels[target.engine] : "SSH";

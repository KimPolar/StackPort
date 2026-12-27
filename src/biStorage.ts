import { createContext } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { BiLayout, restoreLayout } from "./biLayout";
import type { SqlParameter, SqlParameterValue } from "./SqlParameterFields";
import type { QueryPage } from "./sqlResults";
import { preparedRead, type DatasetMetrics } from "./biRefresh";

export type BiProject = { id: string; name: string };
export const BiProjectContext = createContext<BiProject | null>(null);
export type DashboardSource =
  | { kind: "result" }
  | { kind: "sqlite_object"; profile_id: string; object: string }
  | { kind: "sqlite_template"; profile_id: string; template_id: string; template_revision: number };
export type DashboardSummary = {
  id: string; name: string; revision: number; updated_at: string; chart_count: number; source: DashboardSource;
};
export function sameSource(left: DashboardSource, right: DashboardSource) {
  if (left.kind === "result" || right.kind === "result") return left.kind === right.kind;
  if (left.profile_id !== right.profile_id) return false;
  if (left.kind === "sqlite_object") return right.kind === "sqlite_object" && left.object === right.object;
  return right.kind === "sqlite_template" && left.template_id === right.template_id
    && left.template_revision === right.template_revision;
}
export type SavedDashboard = DashboardSummary & { layout: BiLayout; latest_revision: number };
export type DashboardSelection = Awaited<ReturnType<typeof restoreLayout>> & { saved: SavedDashboard };
export type DashboardProfile = { id: string; project_id: string; name: string; path: string; environment: string };
export type DashboardRun = {
  projectId: string; id: string; revision: number; profile: DashboardProfile; parameters?: SqlParameterValue[];
};
export type DatasetReply = { status: "completed"; result: QueryPage & { metrics?: DatasetMetrics } }
  | { status: "parameters_required"; parameters: SqlParameter[] }
  | { status: "cancelled" | "timed_out" };

export function runDashboard(token: string, request: DashboardRun) {
  return invoke<DatasetReply>("read_dashboard_dataset", { ...request, token });
}

export function queryDataset(signal: AbortSignal, read: (token: string) => Promise<DatasetReply>) {
  return preparedRead(signal, () => invoke<string>("prepare_query"), token => invoke("cancel_query", { token }), read);
}

export async function readMasks() {
  const settings = await invoke<{ locked: string[]; active: string[] }>("column_mask_settings");
  return [...settings.locked, ...settings.active];
}

import { createContext, useCallback, useContext, useEffect, useId, useRef } from "react";
import type { QueryActivity } from "./WorkspaceStatus";

type ReportQuery = (source: string, activity: QueryActivity) => void;
export const NetworkQueryContext = createContext<ReportQuery | null>(null);

// Hidden SQL tabs and MongoDB previews can stay mounted together in a single connection.
export function useNetworkQueryReporter(onChange: (activity: QueryActivity) => void) {
  const active = useRef(new Map<string, NonNullable<QueryActivity>>());
  return useCallback<ReportQuery>((source, activity) => {
    const queries = active.current;
    if (activity) queries.set(source, activity);
    else if (!queries.delete(source)) return;
    onChange([...queries.values()].includes("cancelling") ? "cancelling" : queries.size ? "running" : null);
  }, [onChange]);
}

export function useNetworkQueryActivity(running: boolean, cancelling = false, local?: { id: string; report: ReportQuery }) {
  const reportNetwork = useContext(NetworkQueryContext);
  const sourceId = useId();
  // The SQLite file dialog lives outside the per-connection network pane.
  const report = local?.report ?? reportNetwork;
  const source = local?.id ?? sourceId;
  const activity = running ? cancelling ? "cancelling" : "running" : null;
  useEffect(() => { report?.(source, activity); }, [report, source, activity]);
  useEffect(() => () => report?.(source, null), [report, source]);
}

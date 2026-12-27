import { useCallback, useEffect, useMemo, useState } from "react";
import type { DashboardSummary } from "./biStorage";
import { projectItems, projectItemLabels, type ProjectItemKind } from "./projectItems";
import type { ModelListEntry } from "./schemaModel";
import type { SqlTemplateSummary } from "./sqlTemplateMetadata";
import { useNativeRead } from "./usePostgresRead";
import type { ProjectBackupPlan } from "./workspaceLink";

const changed = "stackport:project-item-changed";

export function notifyProjectItemChange(kind: ProjectItemKind) {
  window.dispatchEvent(new CustomEvent(changed, { detail: kind }));
}

export function useProjectItems(projectId: string) {
  const args = useMemo(() => projectId ? { projectId } : null, [projectId]);
  const [revision, setRevision] = useState({ model: 0, dashboard: 0, query: 0, backup: 0 });
  const refresh = useCallback(() => setRevision(r => ({
    model: r.model + 1, dashboard: r.dashboard + 1, query: r.query + 1, backup: r.backup + 1,
  })), []);
  useEffect(() => {
    if (!args) return;
    const invalidate = (event: Event) => {
      const kind = (event as CustomEvent<ProjectItemKind>).detail;
      if (Object.hasOwn(projectItemLabels, kind)) setRevision(r => ({ ...r, [kind]: r[kind] + 1 }));
    };
    window.addEventListener("focus", refresh);
    window.addEventListener(changed, invalidate);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener(changed, invalidate);
    };
  }, [args, refresh]);

  const models = useNativeRead<ModelListEntry[]>("list_schema_models", args, revision.model, true);
  const dashboards = useNativeRead<DashboardSummary[]>("list_dashboards", args, revision.dashboard, true);
  const templates = useNativeRead<SqlTemplateSummary[]>("list_sql_templates", args, revision.query, true);
  const plans = useNativeRead<ProjectBackupPlan[]>("list_project_backup_plans", args, revision.backup, true);
  const items = useMemo(() => projectItems(projectId, models.data ?? [], dashboards.data ?? [], templates.data ?? [], plans.data ?? []),
    [projectId, models.data, dashboards.data, templates.data, plans.data]);
  const failed = [models.error && projectItemLabels.model, dashboards.error && projectItemLabels.dashboard,
    templates.error && projectItemLabels.query, plans.error && projectItemLabels.backup].filter(Boolean);
  return { items, refresh, loading: models.loading || dashboards.loading || templates.loading || plans.loading,
    error: failed.length ? failed.join(", ") + " 목록을 불러오지 못했습니다." : "" };
}

export type ProjectCatalog = ReturnType<typeof useProjectItems>;

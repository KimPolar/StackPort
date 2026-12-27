import type { DashboardSummary } from "./biStorage";
import { backupPlanEngineLabels } from "./databaseCatalog";
import type { ModelListEntry } from "./schemaModel";
import { sqlTemplateDialects, type SqlTemplateSummary } from "./sqlTemplateMetadata";
import type { ProjectBackupPlan } from "./workspaceLink";
import { matchesWorkspaceSearch } from "./workspaceSearch";

export const projectItemLabels = {
  model: "데이터 모델", dashboard: "대시보드", query: "SQL 템플릿", backup: "백업 계획",
};
export type ProjectItemKind = keyof typeof projectItemLabels;
export type ProjectItem = {
  id: string; name: string; detail: string; revision: number; keywords: string;
} & ({ kind: "model" | "dashboard" | "query" } |
     { kind: "backup"; engine: keyof typeof backupPlanEngineLabels; environment: string });

const engines = Object.keys(backupPlanEngineLabels) as (keyof typeof backupPlanEngineLabels)[];
const byName = new Intl.Collator("ko", { numeric: true, sensitivity: "base" });

export function projectItems(projectId: string, models: ModelListEntry[], dashboards: DashboardSummary[],
  templates: SqlTemplateSummary[], plans: ProjectBackupPlan[]): ProjectItem[] {
  // Never spread catalog records into the search index. They may contain
  // source object names, draft stamps or other data unrelated to navigation.
  const items: ProjectItem[] = [];
  for (const { id, name, revision, has_draft } of models) {
    items.push({ kind: "model", id, name, revision, detail: "v" + revision + (has_draft ? " · 초안" : ""),
      keywords: "schema model ERD 관계도" });
  }
  for (const { id, name, revision, chart_count } of dashboards) {
    items.push({ kind: "dashboard", id, name, revision, detail: "차트 " + chart_count + "개 · v" + revision,
      keywords: "BI dashboard 분석" });
  }
  for (const { id, name, revision, folder, dialect } of templates) {
    items.push({ kind: "query", id, name, revision, detail: [folder, sqlTemplateDialects[dialect].label].filter(Boolean).join(" · "),
      keywords: "저장 쿼리 saved query template" });
  }
  for (const plan of plans) {
    if (plan.project_id !== projectId) continue;
    const engine = engines.find(key => backupPlanEngineLabels[key] === plan.engine);
    if (!engine) continue;
    items.push({ kind: "backup", id: plan.profile_id, name: plan.profile_name, revision: plan.revision,
      engine, environment: plan.environment, detail: plan.engine + " · " + plan.environment, keywords: "backup plan" });
  }
  return items.sort((a, b) => byName.compare(a.name, b.name) || a.kind.localeCompare(b.kind)
    || byName.compare(a.detail, b.detail) || a.id.localeCompare(b.id));
}

export function matchesProjectItem(terms: string[], item: ProjectItem) {
  return matchesWorkspaceSearch(terms, item.name, projectItemLabels[item.kind], item.detail, item.keywords);
}

export function checkProjectPlan(projectId: string, item: Extract<ProjectItem, { kind: "backup" }>, plans: ProjectBackupPlan[]) {
  const found = plans.filter(plan => plan.project_id === projectId && plan.profile_id === item.id);
  if (found.length !== 1 || found[0].revision !== item.revision || found[0].profile_name !== item.name
      || found[0].engine !== backupPlanEngineLabels[item.engine] || found[0].environment !== item.environment) {
    throw new Error("백업 계획이 변경되었거나 삭제되었습니다. 목록에서 다시 선택하세요.");
  }
}

import type { BiProject, DashboardSummary } from "./biStorage";
import { networkAddressText } from "./quickConnect";
import { sqlTemplateDialects, type SqlTemplateSummary } from "./sqlTemplateMetadata";
import type { SshProfile } from "./ssh-profile-types";

export type LinkKind = "project" | "ssh" | "database" | "query" | "dashboard" | "backup";
export type WorkspaceLink = { projectId: string; kind: LinkKind; targetId: string | null };
type Profile = Pick<SshProfile, "id" | "project_id" | "name" | "environment"> & { path: string };
type Plan = {
  project_id: string; project_name: string; profile_id: string; profile_name: string;
  environment: string; engine: string; revision: number; requires_review: boolean;
};
export type LinkTarget = {
  link: WorkspaceLink;
  projectName: string;
  name: string;
  detail: string;
  environment?: string;
  revision?: number;
  ssh?: SshProfile;
  profile?: Profile;
};
type Invoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const invalid = "올바른 StackPort 작업 공간 링크가 아닙니다.";
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
const kinds = new Set<LinkKind>(["project", "ssh", "database", "query", "dashboard", "backup"]);

// Keep this format aligned with the native parser. Names and addresses are
// resolved from this workspace only, never taken from the incoming URI.
export function linkUri({ projectId, kind, targetId }: WorkspaceLink): string {
  if (!validId(projectId) || !kinds.has(kind) || (kind === "project" ? targetId !== null : !validId(targetId))) {
    throw new Error(invalid);
  }
  const base = "stackport://open/" + projectId;
  return kind === "project" ? base : base + "/" + kind + "/" + targetId;
}

export async function listLinkTargets(projectId: string, kind: LinkKind, invoke: Invoker): Promise<LinkTarget[]> {
  if (!validId(projectId) || !kinds.has(kind)) throw new Error(invalid);
  const args = { projectId };
  async function read<T>(command: string, scope?: typeof args): Promise<T[]> {
    try { return await invoke<T[]>(command, scope); }
    catch { throw new Error("작업 공간 목록을 읽을 수 없습니다. 잠시 후 다시 시도하세요."); }
  }
  const project = (await read<BiProject>("list_projects")).find(item => item.id === projectId);
  if (!project) throw new Error("현재 작업 공간에서 프로젝트를 찾을 수 없습니다. 보관 여부를 확인하세요.");
  const projectName = project.name;
  function target(targetId: string | null, name: string, detail: string): LinkTarget {
    return { link: { projectId, kind, targetId }, projectName, name, detail };
  }
  switch (kind) {
    case "project":
      return [target(null, projectName, "프로젝트")];
    case "ssh":
      return (await read<SshProfile>("list_ssh_profiles", args))
        .filter(item => item.project_id === projectId && validId(item.id))
        .map(({ id, project_id, name, environment, revision, username, host, port }) => ({
          ...target(id, name, username + "@" + networkAddressText({ host, port })), environment, revision,
          ssh: { id, project_id, name, environment, revision, username, host, port },
        }));
    case "query":
      return (await read<SqlTemplateSummary>("list_sql_templates", args))
        .filter(item => validId(item.id))
        .map(({ id, name, dialect, folder, revision }) => ({
          ...target(id, name, [sqlTemplateDialects[dialect].label, folder].filter(Boolean).join(" · ")), revision,
        }));
    case "dashboard":
      return (await read<DashboardSummary>("list_dashboards", args))
        .filter(item => validId(item.id))
        .map(({ id, name, chart_count, revision }) => ({ ...target(id, name, "차트 " + chart_count + "개"), revision }));
    case "database":
    case "backup": {
      const profiles = (await read<Profile>("list_profiles", args))
        .filter(item => item.project_id === projectId && validId(item.id))
        .map(({ id, project_id, name, environment, path }) => ({
          ...target(id, name, path), environment, profile: { id, project_id, name, environment, path },
        }));
      if (kind === "database") return profiles;
      // The plan catalog spans every project and engine. Match the current
      // SQLite profile too, in case either list changed between reads.
      const byId = new Map(profiles.map(item => [item.profile.id, item]));
      const plans: LinkTarget[] = [];
      for (const plan of await read<Plan>("list_batch_backup_plans")) {
        if (plan.engine !== "SQLite" || plan.project_id !== projectId || plan.project_name !== projectName) continue;
        const item = byId.get(plan.profile_id);
        if (!item || plan.profile_name !== item.name || plan.environment !== item.environment) continue;
        plans.push({ ...item, revision: plan.revision, detail: item.detail + (plan.requires_review ? " · 재확인 필요" : "") });
      }
      return plans;
    }
  }
}

export async function resolveLink(link: WorkspaceLink, invoke: Invoker): Promise<LinkTarget> {
  linkUri(link);
  const { projectId, kind, targetId } = link;
  const items = (await listLinkTargets(projectId, kind, invoke)).filter(item => item.link.targetId === targetId);
  if (items.length !== 1) throw new Error("이 프로젝트에서 링크 대상을 찾을 수 없습니다. 새 링크를 요청하세요.");
  return items[0];
}

export function sameLinkTarget(a: LinkTarget, b: LinkTarget): boolean {
  return a.link.projectId === b.link.projectId && a.link.kind === b.link.kind && a.link.targetId === b.link.targetId
    && a.projectName === b.projectName && a.name === b.name && a.detail === b.detail
    && a.revision === b.revision && a.environment === b.environment && a.profile?.path === b.profile?.path
    && a.ssh?.username === b.ssh?.username && a.ssh?.host === b.ssh?.host && a.ssh?.port === b.ssh?.port;
}

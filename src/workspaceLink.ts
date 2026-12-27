import type { BiProject, DashboardSummary } from "./biStorage";
import { databaseEngineLabels, readNetworkDatabase, type DatabaseCandidate } from "./databaseCatalog";
import type { FolderEngine } from "./DatabaseFolderDialog";
import type { NetworkDatabase } from "./DatabaseNetworkPane";
import type { ModelListEntry } from "./schemaModel";
import { networkAddressText } from "./quickConnect";
import { sqlTemplateDialects, type SqlTemplateSummary } from "./sqlTemplateMetadata";
import type { SshProfile } from "./ssh-profile-types";

export type LinkKind = "project" | "ssh" | "database" | "query" | "dashboard" | "backup" | "model";
export type WorkspaceLink = { projectId: string; kind: LinkKind; targetId: string | null };
export type LinkTab = { projectId: string; id: string; name: string } & (
  | { kind: "database"; engine: "sqlite" }
  | { kind: "database"; engine: Exclude<FolderEngine, "sqlite">; revision: number }
  | { kind: "ssh"; revision?: number }
);
type Profile = Pick<SshProfile, "id" | "project_id" | "name" | "environment"> & { path: string };
export type ProjectBackupPlan = {
  project_id: string; project_name: string; profile_id: string; profile_name: string;
  environment: string; engine: string; revision: number; requires_review: boolean; requires_desktop_tunnel: boolean;
};
export type LinkTarget = {
  link: WorkspaceLink;
  projectName: string;
  name: string;
  detail: string;
  environment?: string;
  revision?: number;
  engine?: FolderEngine;
  connectionRevision?: number;
  requiresReview?: boolean;
  requiresDesktopTunnel?: boolean;
  model?: Pick<ModelListEntry, "revision" | "draft_stamp">;
  ssh?: SshProfile;
  profile?: Profile;
};
export type ApprovedLink = LinkTarget & { network?: NetworkDatabase };
type Invoker = <T>(command: string, args?: Record<string, unknown>) => Promise<T>;

const invalid = "올바른 StackPort 작업 공간 링크가 아닙니다.";
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validId = (id: unknown): id is string => typeof id === "string" && idPattern.test(id);
const kinds = new Set<LinkKind>(["project", "ssh", "database", "query", "dashboard", "backup", "model"]);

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
    case "model":
      return (await read<ModelListEntry>("list_schema_models", args))
        .filter(item => validId(item.id))
        .map(({ id, name, revision, draft_stamp }) => ({
          ...target(id, name, draft_stamp ? "보관된 초안 있음" : "저장된 버전"), revision,
          model: { revision, draft_stamp },
        }));
    case "dashboard":
      return (await read<DashboardSummary>("list_dashboards", args))
        .filter(item => validId(item.id))
        .map(({ id, name, chart_count, revision }) => ({ ...target(id, name, "차트 " + chart_count + "개"), revision }));
    case "database":
    case "backup": {
      const [candidates, files] = await Promise.all([
        read<DatabaseCandidate>("list_database_exchange_candidates", args),
        read<Profile>("list_profiles", args),
      ]);
      // A database link stores only the ID. Never guess an engine when
      // multiple catalog rows claim the same identifier.
      const unique = new Map<string, DatabaseCandidate | null>();
      for (const entry of candidates) {
        const id = entry.source.id;
        if (validId(id)) unique.set(id, unique.has(id) ? null : entry);
      }
      const sqlite = new Map(files.filter(file => file.project_id === projectId).map(file => [file.id, file]));
      const profiles: LinkTarget[] = [];
      for (const entry of unique.values()) {
        if (!entry) continue;
        const { source: { engine, id, revision }, name, environment } = entry;
        if (engine === "sqlite") {
          const profile = sqlite.get(id);
          if (revision !== null || !profile || profile.name !== name || profile.environment !== environment) continue;
          profiles.push({ ...target(id, name, profile.path), environment, engine, profile });
        } else if (Object.hasOwn(databaseEngineLabels, engine) && revision !== null && Number.isSafeInteger(revision) && revision > 0) {
          // MongoDB's catalog description is a URI. Display only the server
          // authority, omitting user info, database paths and driver options.
          const detail = engine === "mongodb" ? entry.target.replace(/^mongodb(?:\+srv)?:\/\//i, "")
            .split(/[/?#]/, 1)[0].split("@").at(-1)! : entry.target;
          profiles.push({ ...target(id, name, detail), environment, engine, connectionRevision: revision, revision });
        }
      }
      if (kind === "database") return profiles;
      const byId = new Map(profiles.map(item => [item.link.targetId, item]));
      const plans: LinkTarget[] = [];
      for (const plan of await read<ProjectBackupPlan>("list_project_backup_plans", args)) {
        if (plan.project_id !== projectId || plan.project_name !== projectName) continue;
        const item = byId.get(plan.profile_id);
        if (!item?.engine || item.engine === "snowflake" || databaseEngineLabels[item.engine] !== plan.engine
          || plan.profile_name !== item.name || plan.environment !== item.environment) continue;
        plans.push({ ...item, revision: plan.revision, requiresReview: plan.requires_review, requiresDesktopTunnel: plan.requires_desktop_tunnel });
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

export function linkTabIndex(items: LinkTarget[], source: LinkTab): number {
  const index = items.findIndex(item => item.link.projectId === source.projectId && item.link.kind === source.kind
    && item.link.targetId === source.id);
  const item = items[index];
  if (!item || item.name !== source.name || (source.kind === "database" && source.engine !== item.engine)
    || ("revision" in source && source.revision !== undefined && item.revision !== source.revision)) {
    throw new Error("탭을 연 뒤 저장된 연결이 바뀌었거나 삭제되었습니다. 연결을 다시 확인하세요.");
  }
  return index;
}

export function sameLinkTarget(a: LinkTarget, b: LinkTarget): boolean {
  return a.link.projectId === b.link.projectId && a.link.kind === b.link.kind && a.link.targetId === b.link.targetId
    && a.projectName === b.projectName && a.name === b.name && a.detail === b.detail
    && a.engine === b.engine && a.connectionRevision === b.connectionRevision
    && a.model?.draft_stamp === b.model?.draft_stamp
    && a.requiresReview === b.requiresReview && a.requiresDesktopTunnel === b.requiresDesktopTunnel
    && a.revision === b.revision && a.environment === b.environment && a.profile?.path === b.profile?.path
    && a.ssh?.username === b.ssh?.username && a.ssh?.host === b.ssh?.host && a.ssh?.port === b.ssh?.port;
}

export async function approveLinkTarget(review: LinkTarget, invoke: Invoker): Promise<ApprovedLink> {
  const current = await resolveLink(review.link, invoke);
  const changed = "확인 중에 대상이 변경되었습니다. 대상을 다시 확인하세요.";
  if (!sameLinkTarget(review, current)) throw new Error(changed);
  if (!current.engine || current.engine === "sqlite") return current;
  const { projectId, targetId } = current.link;
  const network = await readNetworkDatabase(projectId, targetId!, current.engine, invoke)
    .catch(() => { throw new Error("연결 정보를 다시 불러올 수 없습니다. 대상을 다시 확인하세요."); });
  const { settings, revision } = network.profile;
  if (revision !== current.connectionRevision || settings.name !== current.name || settings.environment !== current.environment) {
    throw new Error(changed);
  }
  return { ...current, network };
}

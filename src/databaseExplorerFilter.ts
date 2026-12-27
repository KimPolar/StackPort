import type { folderEngines } from "./DatabaseFolderDialog";

export type ExplorerEngine = keyof typeof folderEngines;
export type DatabaseFilter = { engine: ExplorerEngine | ""; environment: string };
export const allDatabases: DatabaseFilter = { engine: "", environment: "" };

type Profile = { project_id: string } & ({ environment: string } | { settings: { environment: string } });
const environmentOf = (profile: Profile) => "settings" in profile ? profile.settings.environment : profile.environment;

// Options reflect the entire project even when a search or a second filter has no matches.
export function databaseExplorerFilter(
  profiles: Record<ExplorerEngine, Profile[]>, projectId: string, desktop: boolean, filter: DatabaseFilter,
) {
  const engines = new Set<ExplorerEngine>();
  const environments = new Set<string>();
  for (const engine of Object.keys(profiles) as ExplorerEngine[]) {
    if (!desktop && engine !== "sqlite" && engine !== "postgres") continue;
    for (const profile of profiles[engine]) {
      if (profile.project_id !== projectId) continue;
      engines.add(engine);
      environments.add(environmentOf(profile));
    }
  }
  function matches(engine: ExplorerEngine, profile: Profile) {
    return engines.has(engine) && profile.project_id === projectId &&
      (!filter.engine || filter.engine === engine) && (!filter.environment || filter.environment === environmentOf(profile));
  }
  return { engines, environments, matches };
}

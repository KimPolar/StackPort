import type { DatabaseConnectionRef, FolderEngine } from "./DatabaseFolderDialog";
import type { NetworkDatabase } from "./DatabaseNetworkPane";

export const backupPlanEngineLabels = {
  sqlite: "SQLite", postgres: "PostgreSQL", mysql: "MySQL · MariaDB", redis: "Redis",
  mongodb: "MongoDB", sql_server: "SQL Server", oracle: "Oracle",
} as const;
export const databaseEngineLabels = { ...backupPlanEngineLabels, snowflake: "Snowflake" } satisfies Record<FolderEngine, string>;

export type DatabaseCandidate = {
  source: DatabaseConnectionRef & { revision: number | null };
  name: string;
  target: string;
  environment: string;
};

type ReadCatalog = <T>(command: string, args: { projectId: string }) => Promise<T>;
type ProfileFor<E> = Extract<NetworkDatabase, { engine: E }>["profile"];

// Profile and backup links use the same project-scoped catalogs as the explorer.
// Only the selected engine needs to provide its full settings after review.
export async function readNetworkDatabase(
  projectId: string, id: string, engine: Exclude<FolderEngine, "sqlite">, invoke: ReadCatalog,
): Promise<NetworkDatabase> {
  async function find<E extends NetworkDatabase["engine"]>(key: E, command: string) {
    const profiles = await invoke<ProfileFor<E>[]>(command, { projectId });
    const matches = profiles.filter(profile => profile.project_id === projectId && profile.id === id);
    if (matches.length !== 1) throw new Error("이 프로젝트에서 연결을 찾을 수 없습니다.");
    return { engine: key, profile: matches[0] };
  }
  switch (engine) {
    case "postgres": return find("postgres", "list_postgres_profiles");
    case "mysql": return find("mysql", "list_mysql_profiles");
    case "redis": return find("redis", "list_redis_profiles");
    case "mongodb": return find("mongo", "list_mongo_profiles");
    case "sql_server": return find("sqlServer", "list_sql_server_profiles");
    case "oracle": return find("oracle", "list_oracle_profiles");
    case "snowflake": return find("snowflake", "list_snowflake_profiles");
  }
}

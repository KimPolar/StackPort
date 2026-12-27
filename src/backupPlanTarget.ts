import { invoke } from "@tauri-apps/api/core";
import { backupPlanEngineLabels, readNetworkDatabase } from "./databaseCatalog";
import type { NetworkDatabase } from "./DatabaseNetworkPane";
import { mongoAddress, type MongoProfile } from "./MongoProfileDialog";
import type { MysqlProfile } from "./MysqlProfileDialog";
import type { OracleProfile } from "./OracleProfileDialog";
import type { PostgresProfile } from "./PostgresWorkspace";
import { networkAddressText } from "./quickConnect";
import type { RedisProfile } from "./RedisProfileDialog";
import type { SqlServerProfile } from "./SqlServerProfileDialog";

export { backupPlanEngineLabels };
export type BackupPlanEngine = keyof typeof backupPlanEngineLabels;
type Profile = { id: string; name: string; path: string; environment: string };
export type BackupPlanTarget = { projectId: string; profile: Profile; postgres?: PostgresProfile; mysql?: MysqlProfile; redis?: RedisProfile;
  mongo?: MongoProfile; sqlServer?: SqlServerProfile; oracle?: OracleProfile };

export async function loadBackupPlanTarget(projectId: string, profileId: string, engine: BackupPlanEngine): Promise<BackupPlanTarget> {
  if (engine === "sqlite") {
    const profiles = await invoke<(Profile & { project_id: string })[]>("list_profiles", { projectId });
    const profile = profiles.find(item => item.id === profileId && item.project_id === projectId);
    if (!profile) throw new Error("백업 계획의 연결을 찾을 수 없습니다.");
    return { projectId, profile };
  }
  const database = await readNetworkDatabase(projectId, profileId, engine, invoke);
  if (database.engine === "snowflake") throw new Error("이 연결에서는 백업 계획을 열 수 없습니다.");
  return networkBackupPlan(database);
}

export function networkBackupPlan(database: Exclude<NetworkDatabase, { engine: "snowflake" }>): BackupPlanTarget {
  const { id: profileId, project_id: projectId } = database.profile;
  function profile({ name, environment }: { name: string; environment: string }, path: string): Profile {
    return { id: profileId, name, environment, path };
  }
  switch (database.engine) {
    case "postgres": {
      const postgres = database.profile;
      return { projectId, postgres, profile: profile(postgres.settings, `${networkAddressText(postgres.settings)} / ${postgres.settings.database}`) };
    }
    case "mysql": {
      const mysql = database.profile;
      return { projectId, mysql, profile: profile(mysql.settings, [networkAddressText(mysql.settings), mysql.settings.database].filter(Boolean).join(" / ")) };
    }
    case "redis": {
      const redis = database.profile;
      return { projectId, redis, profile: profile(redis.settings, networkAddressText(redis.settings)) };
    }
    case "mongo": {
      const mongo = database.profile;
      return { projectId, mongo, profile: profile(mongo.settings, mongoAddress(mongo.settings.uri)) };
    }
    case "sqlServer": {
      const sqlServer = database.profile;
      return { projectId, sqlServer, profile: profile(sqlServer.settings, `${networkAddressText(sqlServer.settings)} / ${sqlServer.settings.database}`) };
    }
    case "oracle": {
      const oracle = database.profile;
      return { projectId, oracle, profile: profile(oracle.settings, `${networkAddressText(oracle.settings)} / ${oracle.settings.service}`) };
    }
  }
}

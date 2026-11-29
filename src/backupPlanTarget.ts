import { invoke } from "@tauri-apps/api/core";
import { mongoAddress, type MongoProfile } from "./MongoProfileDialog";
import type { MysqlProfile } from "./MysqlProfileDialog";
import type { OracleProfile } from "./OracleProfileDialog";
import type { PostgresProfile } from "./PostgresWorkspace";
import { networkAddressText } from "./quickConnect";
import type { RedisProfile } from "./RedisProfileDialog";
import type { SqlServerProfile } from "./SqlServerProfileDialog";

export const backupPlanEngineLabels = { sqlite: "SQLite", postgres: "PostgreSQL", mysql: "MySQL · MariaDB", redis: "Redis",
  mongodb: "MongoDB", sql_server: "SQL Server", oracle: "Oracle" } as const;
export type BackupPlanEngine = keyof typeof backupPlanEngineLabels;
type Profile = { id: string; name: string; path: string; environment: string };
export type BackupPlanTarget = { projectId: string; profile: Profile; postgres?: PostgresProfile; mysql?: MysqlProfile; redis?: RedisProfile;
  mongo?: MongoProfile; sqlServer?: SqlServerProfile; oracle?: OracleProfile };

export async function loadBackupPlanTarget(projectId: string, profileId: string, engine: BackupPlanEngine): Promise<BackupPlanTarget> {
  async function find<T extends { id: string }>(command: string) {
    const profiles = await invoke<T[]>(command, { projectId });
    const profile = profiles.find(item => item.id === profileId);
    if (!profile) throw new Error("백업 계획의 연결을 찾을 수 없습니다.");
    return profile;
  }
  function profile({ name, environment }: { name: string; environment: string }, path: string): Profile {
    return { id: profileId, name, environment, path };
  }
  switch (engine) {
    case "sqlite": return { projectId, profile: await find<Profile>("list_profiles") };
    case "postgres": {
      const postgres = await find<PostgresProfile>("list_postgres_profiles");
      return { projectId, postgres, profile: profile(postgres.settings, `${networkAddressText(postgres.settings)} / ${postgres.settings.database}`) };
    }
    case "mysql": {
      const mysql = await find<MysqlProfile>("list_mysql_profiles");
      return { projectId, mysql, profile: profile(mysql.settings, [networkAddressText(mysql.settings), mysql.settings.database].filter(Boolean).join(" / ")) };
    }
    case "redis": {
      const redis = await find<RedisProfile>("list_redis_profiles");
      return { projectId, redis, profile: profile(redis.settings, networkAddressText(redis.settings)) };
    }
    case "mongodb": {
      const mongo = await find<MongoProfile>("list_mongo_profiles");
      return { projectId, mongo, profile: profile(mongo.settings, mongoAddress(mongo.settings.uri)) };
    }
    case "sql_server": {
      const sqlServer = await find<SqlServerProfile>("list_sql_server_profiles");
      return { projectId, sqlServer, profile: profile(sqlServer.settings, `${networkAddressText(sqlServer.settings)} / ${sqlServer.settings.database}`) };
    }
    case "oracle": {
      const oracle = await find<OracleProfile>("list_oracle_profiles");
      return { projectId, oracle, profile: profile(oracle.settings, `${networkAddressText(oracle.settings)} / ${oracle.settings.service}`) };
    }
  }
}

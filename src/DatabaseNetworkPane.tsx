import { useCallback, useEffect } from "react";
import { PostgresWorkspace, type PostgresConnection, type PostgresProfile } from "./PostgresWorkspace";
import { MysqlWorkspace } from "./MysqlWorkspace";
import { RedisWorkspace } from "./RedisWorkspace";
import { MongoWorkspace } from "./MongoWorkspace";
import { RelationalWorkspace } from "./RelationalWorkspace";
import { ORACLE_TCP_NOTE, type OracleProfile } from "./OracleProfileDialog";
import type { MysqlProfile } from "./MysqlProfileDialog";
import type { RedisProfile } from "./RedisProfileDialog";
import type { MongoProfile } from "./MongoProfileDialog";
import type { SqlServerProfile } from "./SqlServerProfileDialog";
import type { SnowflakeProfile } from "./SnowflakeProfileDialog";
import type { CatalogObjectRequest, PublishCatalogSource } from "./catalogPalette";
import type { SqlEditorState } from "./SqlTabs";
import type { GridEditExitGuard } from "./Dialog";
import type { FavoriteScope, NetworkObjectFavorite, PostgresFavorite, WorkspaceFavorites } from "./workspaceFavorites";
import type { QueryActivity } from "./WorkspaceStatus";
import { NetworkQueryContext, useNetworkQueryReporter } from "./networkQueryActivity";
import type { DatabaseConnectionStatus, ReportDatabaseConnection } from "./DatabaseConnectionTabs";

export type NetworkDatabase =
  | { engine: "postgres"; profile: PostgresProfile }
  | { engine: "mysql"; profile: MysqlProfile }
  | { engine: "redis"; profile: RedisProfile }
  | { engine: "mongo"; profile: MongoProfile }
  | { engine: "sqlServer"; profile: SqlServerProfile }
  | { engine: "oracle"; profile: OracleProfile }
  | { engine: "snowflake"; profile: SnowflakeProfile };

export function DatabaseNetworkPane({ target, editor, visible, initialLogin, catalogObjectRequest, objectRequest, postgresObjectRequest,
  onObjectHandled, onPostgresObjectHandled, favorites, favoriteScope, displayPath, onOpenTunnels, onSqlServerBackup, onOracleBackup,
  setBusy, setStatus, setCatalog, setPostgres, setActivity, setEditGuard }: {
  target: NetworkDatabase; editor: SqlEditorState; visible: boolean; initialLogin: boolean;
  catalogObjectRequest: CatalogObjectRequest | null; objectRequest: NetworkObjectFavorite | null; postgresObjectRequest: PostgresFavorite | null;
  onObjectHandled: (target: NetworkObjectFavorite, opened?: boolean) => void;
  onPostgresObjectHandled: (target: PostgresFavorite, opened?: boolean) => void;
  favorites: WorkspaceFavorites; favoriteScope: FavoriteScope; displayPath: (path: string) => string;
  onOpenTunnels: () => void; onSqlServerBackup: (profile: SqlServerProfile) => void; onOracleBackup: (profile: OracleProfile) => void;
  setBusy: (id: string, busy: boolean) => void; setCatalog: (id: string, update: Parameters<PublishCatalogSource>[0]) => void;
  setStatus: (id: string, status: DatabaseConnectionStatus | null) => void;
  setPostgres: (id: string, connection: PostgresConnection | null) => void;
  setActivity: (id: string, activity: QueryActivity) => void; setEditGuard: (id: string, guard: GridEditExitGuard | null) => void;
}) {
  const id = target.profile.id;
  const onBusy = useCallback((busy: boolean) => setBusy(id, busy), [id, setBusy]);
  const onStatusChange = useCallback<ReportDatabaseConnection>(status => setStatus(id, status), [id, setStatus]);
  const publishCatalogSource = useCallback<PublishCatalogSource>(update => setCatalog(id, update), [id, setCatalog]);
  const onConnectionChange = useCallback((connection: PostgresConnection | null) => setPostgres(id, connection), [id, setPostgres]);
  const onQueryActivity = useCallback((activity: QueryActivity) => setActivity(id, activity), [id, setActivity]);
  const reportQuery = useNetworkQueryReporter(onQueryActivity);
  const onEditExitGuard = useCallback((guard: GridEditExitGuard | null) => setEditGuard(id, guard), [id, setEditGuard]);
  useEffect(() => () => { onBusy(false); onEditExitGuard(null); onStatusChange(null); }, [onBusy, onEditExitGuard, onStatusChange]);
  const request = visible && objectRequest?.profile_id === id ? objectRequest : null;
  const catalog = { catalogObjectRequest: visible ? catalogObjectRequest : null, publishCatalogSource, initialLogin, onStatusChange };
  const favoritesProps = { favorites, favoriteScope, onFavoriteHandled: onObjectHandled };

  function workspace() {
    switch (target.engine) {
      case "postgres": return <PostgresWorkspace profile={target.profile} editor={editor} visible={visible} initialLogin={initialLogin}
        onOpenTunnels={onOpenTunnels} onConnectionChange={onConnectionChange} onQueryActivity={onQueryActivity} onStatusChange={onStatusChange}
        onFileBusy={onBusy} onEditExitGuard={onEditExitGuard} favorites={favorites} favoriteScope={favoriteScope}
        objectRequest={visible && postgresObjectRequest?.profile_id === id ? postgresObjectRequest : null} onObjectHandled={onPostgresObjectHandled} />;
      case "mysql": return <MysqlWorkspace profile={target.profile} editor={editor} visible={visible} {...catalog} {...favoritesProps}
        favoriteRequest={request?.kind === "mysql_object" ? request : null} onOpenTunnels={onOpenTunnels} displayPath={displayPath} onFileBusy={onBusy} />;
      case "redis": return <RedisWorkspace profile={target.profile} {...catalog} displayPath={displayPath} onBusy={onBusy} />;
      case "mongo": return <MongoWorkspace profile={target.profile} {...catalog} {...favoritesProps}
        favoriteRequest={request?.kind === "mongodb_object" ? request : null} displayPath={displayPath} onBusy={onBusy} />;
      case "sqlServer": return <RelationalWorkspace profile={target.profile} editor={editor} {...catalog} {...favoritesProps}
        engine="SQL Server" prefix="sql_server" database={target.profile.settings.database} onFileBusy={onBusy}
        favoriteRequest={request?.kind === "native_relational_object" && request.engine === "sql_server" ? request : null}
        passwordless={target.profile.settings.authentication === "windows"} onBackupPlan={() => onSqlServerBackup(target.profile)} />;
      case "oracle": return <RelationalWorkspace profile={target.profile} editor={editor} {...catalog} {...favoritesProps}
        engine="Oracle Database" prefix="oracle" database={target.profile.settings.service} passwordLimit={256} onFileBusy={onBusy}
        favoriteRequest={request?.kind === "native_relational_object" && request.engine === "oracle" ? request : null}
        transportNote={target.profile.settings.transport === "tcp" ? ORACLE_TCP_NOTE : undefined} onBackupPlan={() => onOracleBackup(target.profile)} />;
      case "snowflake": return <RelationalWorkspace profile={target.profile} editor={editor} {...catalog} {...favoritesProps}
        engine="Snowflake" prefix="snowflake" database={target.profile.settings.database} onFileBusy={onBusy}
        favoriteRequest={request?.kind === "native_relational_object" && request.engine === "snowflake" ? request : null}
        tokenLabel={target.profile.settings.auth === "pat" ? "Snowflake 액세스 토큰 (PAT)" : "Snowflake OAuth 액세스 토큰"} />;
    }
  }

  return <NetworkQueryContext value={reportQuery}>{workspace()}</NetworkQueryContext>;
}

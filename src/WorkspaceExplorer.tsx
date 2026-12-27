import { useContext, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { navigateExplorer } from "./explorerNavigation";
import { ShortcutContext } from "./ShortcutContext";
import { shortcutAria, shortcutTitle } from "./workspaceShortcuts";
import {
  Archive, Boxes, ChartNoAxesCombined, ChevronDown, ChevronRight, Copy, Database, Ellipsis, FileCode2, FileDown, FileUp, Folder, FolderInput, FolderOpen, FolderPlus,
  KeyRound, ListChecks, Pencil, Plug, Plus, RefreshCw, RotateCcw, Search, Star, Table2, Tags, TerminalSquare, Trash2, X, type LucideIcon,
} from "lucide-react";
import type { DatabaseObject } from "./SqlSchemaDetails";
import { DatabaseFolderDialog, databaseFolderPaths, folderEngines, type DatabaseConnectionRef, type DatabaseFolder, type DatabaseFolderState, type FolderAction } from "./DatabaseFolderDialog";
import type { PostgresProfile, PostgresProfileAction, PostgresConnection } from "./PostgresWorkspace";
import type { RedisProfile, RedisProfileAction } from "./RedisProfileDialog";
import type { PostgresSearchPage } from "./PostgresSearchDialog";
import { postgresObjectLabels } from "./PostgresObjectStructure";
import type { MysqlProfile, MysqlProfileAction } from "./MysqlProfileDialog";
import { mongoAddress, type MongoProfile, type MongoProfileAction } from "./MongoProfileDialog";
import type { SqlServerProfile, SqlServerProfileAction } from "./SqlServerProfileDialog";
import type { OracleProfile, OracleProfileAction } from "./OracleProfileDialog";
import type { SnowflakeProfile, SnowflakeProfileAction } from "./SnowflakeProfileDialog";
import { duplicateProfileAction, type ProfileExchangeRequest } from "./profileActions";
import { PostgresPager } from "./PostgresPager";
import { useNativeRead, usePostgresRead } from "./usePostgresRead";
import type { SshProfile } from "./ssh-profile-types";
import { matchesProjectItem, projectItemLabels, type ProjectItem } from "./projectItems";
import type { ProjectCatalog } from "./useProjectItems";
import { networkAddressText } from "./quickConnect";
import { matchesWorkspaceSearch, workspaceSearchTerms } from "./workspaceSearch";
import { sessionKey, sessionKeywords, type SessionRow } from "./sessionNavigation";
import { favoriteKey, favoriteScopeNames as scopeNames, workspaceTargetCommandId, type FavoriteScope, type FavoriteTarget,
  type NetworkObjectFavorite, type PostgresFavorite, type TaskFavoriteTarget, type WorkspaceFavorites } from "./workspaceFavorites";
import { queryPresetDescription } from "./tableQueryShortcuts";
import { backupPlanEngineLabels } from "./backupPlanTarget";
import { CommandPalette, type WorkspaceCommand } from "./CommandPalette";
import { useWorkspaceGroups, WorkspaceGroupButton, type GroupTarget } from "./WorkspaceGroups";
import type { BackupBatchConnection } from "./BackupBatchView";
import { ConnectionDeleteDialog, type ConnectionDeleteTarget, type LocalSqlImpact } from "./ConnectionDeleteDialog";
import { ConnectionRenameDialog, type ConnectionName } from "./ConnectionRenameDialog";
import { connectionTargetKey, type ConnectionProfileTarget } from "./connectionTarget";
import { allDatabases, databaseExplorerFilter, type DatabaseFilter, type ExplorerEngine } from "./databaseExplorerFilter";
import "./workspaceExplorer.css";
import "./databaseExplorerFilter.css";

type Project = { id: string; name: string };
type SqliteProfile = { id: string; project_id: string; name: string; path: string; environment: string };
export type ExplorerProjectAction = "create" | "rename" | "duplicate" | "archive" | "delete" | "archived" | "copy";
export type ExplorerSshAction = "create" | "duplicate" | "edit" | "delete" | "refresh" | "import" | "export";

type ExplorerProps = {
  onOpenDashboards: () => void;
  desktop: boolean;
  hidden: boolean;
  projectId: string;
  projects: Project[];
  favorites: WorkspaceFavorites;
  favoriteScope: FavoriteScope;
  onFavoriteScope: (scope: FavoriteScope) => void;
  onOpenNetworkObject: (target: NetworkObjectFavorite) => void;
  onOpenTaskFavorite: (target: TaskFavoriteTarget, scope: FavoriteScope) => void;
  onOpenQueryPreset: (id: string) => void;
  onOpenSqlScript: (id: string, scope: FavoriteScope) => void;
  commandPalette?: ComponentProps<typeof CommandPalette>;
  projectCatalog: ProjectCatalog;
  sessions: SessionRow[];
  onSelectSession: (row: SessionRow) => void;
  terminalVisible: boolean;
  filesVisible: boolean;
  onOpenProjectItem: (item: ProjectItem) => void;
  onRevealExplorer: () => void;
  sqlite: {
    profiles: SqliteProfile[]; loadedId: string; active: boolean; objects: DatabaseObject[];
    selected: string | undefined; loading: boolean; displayPath: (path: string) => string;
    open: (id: string) => void; openObject: (item: DatabaseObject) => void; openPinnedObject: (id: string, name: string) => void; refresh: () => void;
    restore: () => void; duplicate: (id: string) => void;
  };
  postgres: {
    profiles: PostgresProfile[]; activeId: string; connection: PostgresConnection | null;
    open: (id: string) => void; openObject: (object: PostgresFavorite) => void; action: (action: PostgresProfileAction) => void;
  };
  redis: { profiles: RedisProfile[]; activeId: string; open: (id: string) => void; action: (action: RedisProfileAction) => void };
  mysql: { profiles: MysqlProfile[]; activeId: string; open: (id: string) => void; action: (action: MysqlProfileAction) => void };
  mongo: { profiles: MongoProfile[]; activeId: string; open: (id: string) => void; action: (action: MongoProfileAction) => void };
  sqlServer: { profiles: SqlServerProfile[]; activeId: string; open: (id: string) => void; action: (action: SqlServerProfileAction) => void };
  oracle: { profiles: OracleProfile[]; activeId: string; open: (id: string) => void; action: (action: OracleProfileAction) => void };
  snowflake: { profiles: SnowflakeProfile[]; activeId: string; open: (id: string) => void; action: (action: SnowflakeProfileAction) => void };
  ssh: { profiles: SshProfile[]; open: (item: SshProfile) => void; action: (mode: ExplorerSshAction, item?: SshProfile) => void };
  onProjectSelect: (id: string) => void;
  onProjectAction: (action: ExplorerProjectAction) => void;
  onAddDatabase: () => void;
  onDatabaseExchange: (request: ProfileExchangeRequest<DatabaseConnectionRef>) => void;
  onSshExport: (profileIds: string[]) => void;
  onSshGroupOpen: (profileIds: string[]) => void;
  onDatabaseGroupOpen: (targets: DatabaseConnectionRef[]) => void;
  onBackupBatch: (connections: BackupBatchConnection[]) => void;
  localSqlImpact: (profileId: string) => LocalSqlImpact;
  onDeletedConnections: (projectId: string, targets: ConnectionDeleteTarget[]) => void;
  checkRenameBusy: (targets: ConnectionProfileTarget[]) => boolean;
  onRenamedConnections: (projectId: string, names: ConnectionName[]) => void;
};

const projectActions = [
  { id: "rename", label: "이름 변경", Icon: Pencil },
  { id: "duplicate", label: "복제", Icon: Copy },
  { id: "archive", label: "보관", Icon: Archive },
  { id: "delete", label: "삭제", Icon: Trash2 },
  { id: "archived", label: "보관된 프로젝트", Icon: Archive },
  { id: "copy", label: "데이터 복사", Icon: FileDown },
] as const;
const connectionEngineLabels = { ...backupPlanEngineLabels, snowflake: "Snowflake", ssh: "SSH" };
const databaseEngineNames = new Set<string>(Object.values(folderEngines));
const profileEngines = Object.keys(folderEngines) as ExplorerEngine[];

function DatabaseFilters({ value, engines, environments, change }: {
  value: DatabaseFilter; engines: Set<ExplorerEngine>; environments: Set<string>; change: (next: DatabaseFilter) => void;
}) {
  const engine = useRef<HTMLSelectElement>(null);
  const environment = useRef<HTMLSelectElement>(null);
  const active = Boolean(value.engine || value.environment);
  if (!active && engines.size < 2 && environments.size < 2) return null;
  function clear() {
    if (engines.size > 1) engine.current?.focus();
    else if (environments.size > 1) environment.current?.focus();
    else document.querySelector<HTMLElement>('[aria-controls="explorer-databases"], .explorer-search input')?.focus();
    change(allDatabases);
  }
  return <div className="database-explorer-filters" role="group" aria-label="데이터베이스 연결 필터">
    {(engines.size > 1 || value.engine) && <select ref={engine} aria-label="엔진 필터" value={value.engine}
      title={value.engine ? connectionEngineLabels[folderEngines[value.engine]] : "전체 엔진"} data-active={!!value.engine}
      onChange={event => change({ ...value, engine: event.target.value as DatabaseFilter["engine"] })}>
      <option value="">전체 엔진</option>
      {profileEngines.filter(key => engines.has(key) || key === value.engine).map(key =>
        <option key={key} value={key}>{connectionEngineLabels[folderEngines[key]]}</option>)}
    </select>}
    {(environments.size > 1 || value.environment) && <select ref={environment} aria-label="환경 필터" value={value.environment}
      title={value.environment || "전체 환경"} data-active={!!value.environment}
      onChange={event => change({ ...value, environment: event.target.value })}>
      <option value="">전체 환경</option>
      {["DEV", "STAGING", "PROD"].filter(key => environments.has(key) || key === value.environment).map(key =>
        <option key={key}>{key}</option>)}
    </select>}
    {active && <ExplorerButton label="데이터베이스 필터 지우기" Icon={X} onClick={clear} />}
  </div>;
}

function ExplorerButton({ label, Icon, onClick, disabled, pressed, busy }: {
  label: string; Icon: LucideIcon; onClick: () => void; disabled?: boolean; pressed?: boolean; busy?: boolean;
}) {
  return <button type="button" className="icon-button" aria-label={label} title={label} onClick={busy ? undefined : onClick}
    disabled={disabled} aria-disabled={busy || undefined} aria-pressed={pressed}>
    <Icon size={15} aria-hidden />
  </button>;
}

function ExplorerGroup({ id, name, label = name, Icon, count, filtering, actions, children, unit = "연결", showEmpty = false, emptyHint, disclosure, defaultExpanded = true }: {
  id: string; name: string; label?: string; Icon: LucideIcon; count: number; filtering: boolean; actions: ReactNode; children: ReactNode; unit?: string;
  showEmpty?: boolean;
  emptyHint?: string;
  disclosure?: { expanded: boolean; change: (expanded: boolean) => void };
  defaultExpanded?: boolean;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const open = filtering || (disclosure?.expanded ?? expanded);
  const empty = !count && !!emptyHint && !showEmpty;
  return <section className="explorer-group" hidden={filtering && !count && !showEmpty}>
    <div className="explorer-group-heading">
      {filtering || empty ? <div className="explorer-group-title" title={empty ? emptyHint : undefined}>
        <Icon size={14} aria-hidden /><strong>{name}</strong>{!empty && <span>{count}</span>}
      </div> :
        <button type="button" className="explorer-group-title" aria-label={label}
          aria-description={`${unit} ${count}개`} aria-expanded={open} aria-controls={id} onClick={() => (disclosure?.change ?? setExpanded)(!open)}>
          {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          <strong>{name}</strong><span aria-hidden>{count}</span>
        </button>}
      <div className="explorer-group-actions">{actions}</div>
    </div>
    {!empty && <div className="explorer-group-content" hidden={!open} id={id}>{children}</div>}
  </section>;
}

const projectIcons = { model: Boxes, dashboard: ChartNoAxesCombined, query: FileCode2, backup: Archive };
const projectItemLimit = 10;

function projectCommandId(item: ProjectItem) {
  if (item.kind === "query") return workspaceTargetCommandId({ kind: "sql_template", template_id: item.id });
  if (item.kind === "backup") return workspaceTargetCommandId({ kind: "backup_plan", profile_id: item.id });
  return item.kind + ":" + item.id;
}

function ProjectRows({ items, open }: { items: ProjectItem[]; open: (item: ProjectItem) => void }) {
  const [showAll, setShowAll] = useState(false);
  return <>
    {(showAll ? items : items.slice(0, projectItemLimit)).map(item => {
      const Icon = projectIcons[item.kind];
      const label = projectItemLabels[item.kind];
      return <button type="button" key={projectCommandId(item)} className="explorer-project-item"
        aria-label={label + " " + item.name + " 열기"} aria-description={item.detail}
        title={item.name + " · " + label + " · " + item.detail} onClick={() => open(item)}>
        <Icon size={15} aria-hidden />
        <span>{item.name}</span><small>{label}</small>
        <span className="explorer-item-detail">{item.detail}</span>
      </button>;
    })}
    {items.length > projectItemLimit && <button type="button" className="explorer-items-more" onClick={() => setShowAll(!showAll)}>
      {showAll ? "간략히 보기" : (items.length - projectItemLimit) + "개 더 보기"}
    </button>}
  </>;
}

type ProfileCheck = { label: string; checked: boolean; change: (checked: boolean) => void };

function ExplorerProfile({ name, environment, detail, engine, label, selected, Icon, onOpen, children, compactActions = false, check }: {
  name: string; environment?: string; detail: string; label?: string; selected?: boolean; Icon: LucideIcon;
  engine?: string;
  onOpen: () => void; children?: ReactNode; compactActions?: boolean;
  check?: ProfileCheck;
}) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const actionsId = useId();
  const actionLabel = `${engine ? `${engine} ` : ""}${name} 연결 작업`;
  return <><div className="explorer-profile">
    {check && <input type="checkbox" className="explorer-profile-select" aria-label={check.label} checked={check.checked}
      onChange={event => check.change(event.target.checked)} />}
    <button type="button" className="profile-row" aria-current={selected ? "true" : undefined}
      aria-label={label ?? [name, environment].filter(Boolean).join(" ")} aria-description={[engine, detail, label && environment].filter(Boolean).join(" · ")}
      title={detail} onClick={onOpen}>
      <Icon size={15} aria-hidden />
      <span className="explorer-profile-text"><strong>{name}</strong><small>
        {engine && <span className="explorer-profile-engine">{engine}</span>}<span>{detail}</span>
      </small></span>
      {environment && <span className={`environment ${environment.toLowerCase()}`}>{environment}</span>}
    </button>
    {!check && children && <span className="explorer-profile-actions">{compactActions ?
      <button type="button" className="icon-button" aria-label={actionLabel} title={actionLabel}
        aria-expanded={actionsOpen} aria-controls={actionsId} onClick={() => setActionsOpen(!actionsOpen)}>
        <Ellipsis size={15} aria-hidden />
      </button> : children}</span>}
  </div>
  {!check && compactActions && children && <div id={actionsId} className="explorer-profile-actions database-profile-action-strip"
    role="group" aria-label={actionLabel} hidden={!actionsOpen}>{children}</div>}
  </>;
}

function ObjectGroup({ name, items, selected, onOpen, favoriteAction }: {
  name: string; items: DatabaseObject[]; selected: string | undefined; onOpen: (item: DatabaseObject) => void;
  favoriteAction: (item: DatabaseObject) => ReactNode;
}) {
  return items.length > 0 && <div className="object-group">
    <div className="group-title">{name} <span>{items.length}</span></div>
    {items.map(item => <div className="explorer-object" key={item.name}>
      <button type="button" className="object-row" title={item.name}
        aria-current={item.name === selected ? "true" : undefined} onClick={() => onOpen(item)}>
        <Table2 size={13} aria-hidden /><span>{item.name}</span>
      </button>
      {favoriteAction(item)}
    </div>)}
  </div>;
}

export function WorkspaceExplorer({ desktop, hidden, projectId, projects, favorites, favoriteScope, onFavoriteScope, onOpenNetworkObject, onOpenTaskFavorite, onOpenQueryPreset, onOpenSqlScript, commandPalette, projectCatalog, onOpenProjectItem, onRevealExplorer, onOpenDashboards,
  sessions, onSelectSession, terminalVisible, filesVisible,
  sqlite, postgres, redis, mysql, mongo, sqlServer, oracle, snowflake, ssh, onProjectSelect, onProjectAction, onAddDatabase, onDatabaseExchange, onSshExport,
  onSshGroupOpen, onDatabaseGroupOpen, onBackupBatch, localSqlImpact, onDeletedConnections, checkRenameBusy, onRenamedConnections }: ExplorerProps) {
  const [query, setQuery] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [remoteSearch, setRemoteSearch] = useState<{ id: string; term: string; page: number } | null>(null);
  const [folderAction, setFolderAction] = useState<FolderAction | null>(null);
  const [folderRevision, setFolderRevision] = useState(0);
  const [closedFolders, setClosedFolders] = useState<Set<string>>(() => new Set());
  const [databaseFilter, setDatabaseFilter] = useState(allDatabases);
  const [filteredClosedFolders, setFilteredClosedFolders] = useState<Set<string>>(() => new Set());
  const filteringDatabases = Boolean(databaseFilter.engine || databaseFilter.environment);
  const [databasesExpanded, setDatabasesExpanded] = useState(true);
  const [selection, setSelection] = useState<{ projectId: string; keys: Set<string> } | null>(null);
  const [deleteReview, setDeleteReview] = useState<{ projectId: string; targets: ConnectionDeleteTarget[] } | null>(null);
  const [renameReview, setRenameReview] = useState<{ projectId: string; targets: ConnectionProfileTarget[] } | null>(null);
  const selected = selection?.projectId === projectId ? selection.keys : null;
  const input = useRef<HTMLInputElement>(null);
  const shortcuts = useContext(ShortcutContext);
  const menuButton = useRef<HTMLButtonElement>(null);
  const scopeButtons = useRef<HTMLDivElement>(null);
  const project = projects.find(item => item.id === projectId);
  const terms = useMemo(() => workspaceSearchTerms(query), [query]);
  const filtering = terms.length > 0;
  const sessionMatches = sessions.filter(row =>
    matchesWorkspaceSearch(terms, "열린 세션", row.title, row.detail, row.environment, sessionKeywords(row)));
  const matchingItems = useMemo(() => filtering ? projectCatalog.items.filter(item => matchesProjectItem(terms, item))
    : projectCatalog.items, [filtering, terms, projectCatalog.items]);

  useEffect(() => {
    setQuery(""); setMenuOpen(false); setRemoteSearch(null); setFolderAction(null); setClosedFolders(new Set()); setSelection(null); setDeleteReview(null); setRenameReview(null);
    changeDatabaseFilter(allDatabases);
  }, [projectId]);

  const folderArgs = useMemo(() => desktop && projectId ? { projectId } : null, [desktop, projectId]);
  const folderRead = useNativeRead<DatabaseFolderState>("list_database_folders", folderArgs, folderRevision, true);
  useEffect(() => {
    if (!folderArgs) return;
    const refreshOnFocus = () => setFolderRevision(value => value + 1);
    window.addEventListener("focus", refreshOnFocus);
    return () => window.removeEventListener("focus", refreshOnFocus);
  }, [folderArgs]);
  const layout = folderRead.data;
  const compactDatabaseActions = Boolean(layout?.folders.length);
  const paths = useMemo(() => databaseFolderPaths(layout?.folders ?? []), [layout]);
  const placements = useMemo(() => new Map(layout?.placements.map(item => [`${item.engine}:${item.profile_id}`, item.folder_id])), [layout]);
  const byFolderId = useMemo(() => new Map(layout?.folders.map(item => [item.id, item])), [layout]);
  const placement = (engine: keyof typeof folderEngines, id: string) => placements.get(`${folderEngines[engine]}:${id}`) ?? null;
  const folderName = (engine: keyof typeof folderEngines, id: string) => paths.get(placement(engine, id) ?? "");

  const databaseProfiles = { sqlite: sqlite.profiles, postgres: postgres.profiles, redis: redis.profiles, mysql: mysql.profiles,
    mongo: mongo.profiles, sqlServer: sqlServer.profiles, oracle: oracle.profiles, snowflake: snowflake.profiles };
  const db = databaseExplorerFilter(databaseProfiles, projectId, desktop, databaseFilter);
  const hasSavedDatabase = db.engines.size > 0;
  const sqliteProfiles = sqlite.profiles.filter(item => db.matches("sqlite", item));
  const postgresProfiles = postgres.profiles.filter(item => db.matches("postgres", item));
  const pg = postgres.connection;
  const activePostgres = pg && postgresProfiles.find(item => item.id === postgres.activeId && item.id === pg.profileId && item.revision === pg.revision);
  const term = query.trim();
  const submitted = activePostgres && remoteSearch?.id === pg?.id && remoteSearch?.term === term ? remoteSearch : null;
  const remoteArgs = useMemo(() => submitted && ({ id: submitted.id,
    input: { schema: null, kind: null, field: "name", term: submitted.term, page: submitted.page } }), [submitted]);
  const pgSearch = usePostgresRead<PostgresSearchPage>("search_postgres_objects", remoteArgs);
  const sshProfiles = ssh.profiles.filter(item => item.project_id === projectId);
  const loaded = sqliteProfiles.find(item => item.id === sqlite.loadedId);
  const sqliteFields = (item: SqliteProfile) => [item.name, item.environment, sqlite.displayPath(item.path), "SQLite 데이터베이스", folderName("sqlite", item.id)];
  const sqliteMatches = sqliteProfiles.filter(item => matchesWorkspaceSearch(terms, ...sqliteFields(item)));
  const sqliteContext = loaded ? sqliteFields(loaded) : [];
  const objects = loaded && !sqlite.loading ? sqlite.objects.filter(item => matchesWorkspaceSearch(terms,
    item.name, item.kind === "table" ? "테이블 table" : "뷰 view", ...sqliteContext)) : [];
  const visibleSqlite = objects.length && loaded && !sqliteMatches.includes(loaded)
    ? sqliteProfiles.filter(item => item === loaded || sqliteMatches.includes(item)) : sqliteMatches;
  const postgresMatches = postgresProfiles.filter(item => matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.port, item.settings.database, item.settings.environment, "PostgreSQL 데이터베이스", folderName("postgres", item.id)));
  const visiblePostgres = submitted && activePostgres && !postgresMatches.includes(activePostgres)
    ? postgresProfiles.filter(item => item === activePostgres || postgresMatches.includes(item)) : postgresMatches;
  const sshMatches = sshProfiles.filter(item => matchesWorkspaceSearch(terms,
    item.name, item.host, item.port, item.environment, "SSH 서버"));
  const redisMatches = redis.profiles.filter(item => db.matches("redis", item) && matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.port, item.settings.database, item.settings.environment, "Redis 데이터베이스", folderName("redis", item.id)));
  const mysqlMatches = mysql.profiles.filter(item => db.matches("mysql", item) && matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.port, item.settings.database ?? undefined, item.settings.environment, "MySQL MariaDB 데이터베이스", folderName("mysql", item.id)));
  const mongoMatches = mongo.profiles.filter(item => db.matches("mongo", item) && matchesWorkspaceSearch(terms,
    item.settings.name, mongoAddress(item.settings.uri), item.settings.environment, "MongoDB 데이터베이스", folderName("mongo", item.id)));
  const sqlServerMatches = sqlServer.profiles.filter(item => db.matches("sqlServer", item) && matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.port, item.settings.database, item.settings.environment, "SQL Server MSSQL 데이터베이스", folderName("sqlServer", item.id)));
  const oracleMatches = oracle.profiles.filter(item => db.matches("oracle", item) && matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.port, item.settings.service, item.settings.environment, "Oracle Database 데이터베이스", folderName("oracle", item.id)));
  const snowflakeMatches = snowflake.profiles.filter(item => db.matches("snowflake", item) && matchesWorkspaceSearch(terms,
    item.settings.name, item.settings.host, item.settings.database, item.settings.warehouse ?? undefined, item.settings.role ?? undefined,
    item.settings.environment, "Snowflake 데이터베이스", folderName("snowflake", item.id)));
  const databaseItems = [
    ...visibleSqlite.map(item => ({ engine: "sqlite" as const, name: item.name, item })),
    ...visiblePostgres.map(item => ({ engine: "postgres" as const, name: item.settings.name, item })),
    ...(desktop ? mysqlMatches.map(item => ({ engine: "mysql" as const, name: item.settings.name, item })) : []),
    ...(desktop ? redisMatches.map(item => ({ engine: "redis" as const, name: item.settings.name, item })) : []),
    ...(desktop ? mongoMatches.map(item => ({ engine: "mongo" as const, name: item.settings.name, item })) : []),
    ...(desktop ? sqlServerMatches.map(item => ({ engine: "sqlServer" as const, name: item.settings.name, item })) : []),
    ...(desktop ? oracleMatches.map(item => ({ engine: "oracle" as const, name: item.settings.name, item })) : []),
    ...(desktop ? snowflakeMatches.map(item => ({ engine: "snowflake" as const, name: item.settings.name, item })) : []),
  ].sort((left, right) => left.name.localeCompare(right.name, "ko", { numeric: true }));
  const entriesByFolder = new Map<string | null, typeof databaseItems>();
  for (const entry of databaseItems) {
    const folderId = placement(entry.engine, entry.item.id);
    const location = folderId && byFolderId.has(folderId) ? folderId : null;
    const entries = entriesByFolder.get(location);
    if (entries) entries.push(entry);
    else entriesByFolder.set(location, [entry]);
  }
  const childrenByFolder = new Map<string | null, DatabaseFolder[]>();
  for (const folder of layout?.folders ?? []) {
    const children = childrenByFolder.get(folder.parent_id);
    if (children) children.push(folder);
    else childrenByFolder.set(folder.parent_id, [folder]);
  }
  const connections = sqliteMatches.length + postgresMatches.length + redisMatches.length + mysqlMatches.length
    + mongoMatches.length + sqlServerMatches.length + oracleMatches.length + snowflakeMatches.length + sshMatches.length;
  const selectedDb = selected?.size ? profileEngines.flatMap(engine => databaseProfiles[engine]
    .filter(item => item.project_id === projectId && selected.has(`${folderEngines[engine]}:${item.id}`))
    .map(item => ({ engine: folderEngines[engine], id: item.id, name: "name" in item ? item.name : item.settings.name,
      folderId: placement(engine, item.id) }))) : [];
  const selectedSsh = selected?.size ? sshProfiles.filter(item => selected.has(`ssh:${item.id}`)).map(item => item.id) : [];
  const selectedCount = selectedDb.length + selectedSsh.length;
  function selectedTargets(): ConnectionProfileTarget[] {
    return [
      ...selectedDb.map(({ engine, id }) => ({ kind: "database" as const, engine, id })),
      ...selectedSsh.map(id => ({ kind: "ssh" as const, id })),
    ];
  }
  const matchingKeys = selected ? [
    ...databaseItems.filter(entry => {
      if (entry.engine === "sqlite") return sqliteMatches.includes(entry.item);
      if (entry.engine === "postgres") return postgresMatches.includes(entry.item);
      return true;
    }).map(entry => `${folderEngines[entry.engine]}:${entry.item.id}`),
    ...(filteringDatabases ? [] : sshMatches.map(item => `ssh:${item.id}`)),
  ] : [];
  // An existing selection survives filtering. Let the user narrow its scope before a batch action.
  const visibleSelection = selectedCount && (filtering || filteringDatabases) ? new Set([
    ...databaseItems.map(entry => `${folderEngines[entry.engine]}:${entry.item.id}`),
    ...sshMatches.map(item => `ssh:${item.id}`),
  ].filter(key => selected?.has(key))) : null;
  const pinned = new Set(favorites.items.filter(item => item.scope === favoriteScope).map(item => favoriteKey(item.target)));
  const groups = useWorkspaceGroups();

  function selectionFor(engine: DatabaseConnectionRef["engine"] | "ssh", id: string, name: string): ProfileCheck | undefined {
    if (!selected) return;
    const key = `${engine}:${id}`;
    return { label: `${connectionEngineLabels[engine]} ${name} 선택`, checked: selected.has(key), change(checked) {
      setSelection(current => {
        if (current?.projectId !== projectId) return current;
        const keys = new Set(current.keys);
        if (checked) keys.add(key);
        else keys.delete(key);
        return { projectId, keys };
      });
    } };
  }

  function serverFavorite<T extends { id: string; project_id: string; settings: { name: string; environment: string } }>(
    section: { profiles: T[]; open: (id: string) => void }, id: string, engine: string,
    address: (settings: T["settings"]) => string, Icon = Database,
  ) {
    const profile = section.profiles.find(item => item.id === id && item.project_id === projectId);
    if (!profile) return undefined;
    return { name: profile.settings.name, detail: `${engine} · ${address(profile.settings)}`, environment: profile.settings.environment,
      Icon, open: () => section.open(id) };
  }

  function favoriteEntry({ target, scope, detail, query_preset, sql_script }: WorkspaceFavorites["items"][number]) {
    if (target.kind === "sql_script") {
      return sql_script && { name: sql_script.name, detail: `SQL 파일 · ${sql_script.profile_name}`,
        environment: undefined, Icon: FileCode2, open: () => onOpenSqlScript(target.script_id, scope) };
    }
    if (target.kind === "query_preset") {
      return query_preset && { name: query_preset.name, detail: `저장된 조회 조건 · ${queryPresetDescription(query_preset)}`,
        environment: undefined, Icon: FileCode2, open: () => onOpenQueryPreset(target.preset_id) };
    }
    if (target.kind === "backup_plan" || target.kind === "backup_batch_template") {
      if (!detail) return;
      const label = target.kind === "backup_plan" ? "백업 계획" : "백업 배치 템플릿";
      return { name: detail.name, detail: [label, detail.engine && backupPlanEngineLabels[detail.engine]].filter(Boolean).join(" · "),
        environment: undefined, Icon: Archive, open: () => onOpenTaskFavorite(target, scope) };
    }
    if (target.kind === "sql_template") {
      const template = projectCatalog.items.find(item => item.kind === "query" && item.id === target.template_id);
      return template && { name: template.name, detail: "SQL 템플릿 · " + template.detail,
        environment: undefined, Icon: FileCode2, open: () => onOpenProjectItem(template) };
    }
    if (target.kind === "database_folder") {
      const folder = byFolderId.get(target.folder_id);
      return folder && { name: folder.name, detail: `연결 폴더 · ${paths.get(folder.id) ?? folder.name}`, environment: undefined,
        Icon: Folder, open: () => openFavoriteFolder(folder.id) };
    }
    return explorerTarget(target);
  }

  function explorerTarget(target: GroupTarget) {
    if (target.kind === "ssh") {
      const profile = sshProfiles.find(item => item.id === target.profile_id);
      return profile && { name: profile.name, detail: `SSH · ${networkAddressText(profile)}`, environment: profile.environment,
        Icon: TerminalSquare, open: () => ssh.open(profile) };
    }
    if (target.kind === "postgres" || target.kind === "postgres_object") {
      const profile = postgres.profiles.find(item => item.project_id === projectId && item.id === target.profile_id);
      if (target.kind === "postgres_object") return profile && { name: `${target.schema_name}.${target.object_name}`,
        detail: `PostgreSQL · ${profile.settings.name}`, environment: profile.settings.environment,
        Icon: Table2, open: () => postgres.openObject(target) };
      return profile && { name: profile.settings.name, detail: `PostgreSQL · ${networkAddressText(profile.settings)} / ${profile.settings.database}`, environment: profile.settings.environment,
        Icon: Database, open: () => postgres.open(profile.id) };
    }
    if (target.kind === "mysql_object" || target.kind === "mongodb_object" || target.kind === "native_relational_object") {
      const sources = {
        mysql_object: ["MySQL · MariaDB", mysql.profiles], mongodb_object: ["MongoDB", mongo.profiles],
        sql_server: ["SQL Server", sqlServer.profiles], oracle: ["Oracle Database", oracle.profiles], snowflake: ["Snowflake", snowflake.profiles],
      } as const;
      const [engine, profiles] = sources[target.kind === "native_relational_object" ? target.engine : target.kind];
      const profile = profiles.find(item => item.project_id === projectId && item.id === target.profile_id);
      return profile && { name: `${target.schema_name}.${target.object_name}`, detail: `${engine} · ${profile.settings.name}`,
        environment: profile.settings.environment, Icon: Table2, open: () => onOpenNetworkObject(target) };
    }
    const { profile_id: id } = target;
    switch (target.kind) {
      case "mysql": return serverFavorite(mysql, id, "MySQL · MariaDB", settings => [networkAddressText(settings), settings.database].filter(Boolean).join(" / "));
      case "redis": return serverFavorite(redis, id, "Redis", settings => `${networkAddressText(settings)} / DB ${settings.database}`, KeyRound);
      case "mongodb": return serverFavorite(mongo, id, "MongoDB", settings => mongoAddress(settings.uri));
      case "sql_server": return serverFavorite(sqlServer, id, "SQL Server", settings => `${networkAddressText(settings)} / ${settings.database}`);
      case "oracle": return serverFavorite(oracle, id, "Oracle Database", settings => `${networkAddressText(settings)} / ${settings.service}`);
      case "snowflake": return serverFavorite(snowflake, id, "Snowflake", settings => `${settings.host} / ${settings.database}`);
    }
    const profile = sqlite.profiles.find(item => item.project_id === projectId && item.id === id);
    if (!profile) return undefined;
    if (target.kind === "sqlite_object") return { name: target.object_name, detail: `SQLite · ${profile.name}`, environment: profile.environment,
      Icon: Table2, open: () => sqlite.openPinnedObject(profile.id, target.object_name) };
    return { name: profile.name, detail: `SQLite · ${sqlite.displayPath(profile.path)}`, environment: profile.environment,
      Icon: Database, open: () => sqlite.open(profile.id) };
  }

  function commandsWithFavorites(commands: WorkspaceCommand[]) {
    const originals = new Map(commands.map(command => [command.id, command]));
    for (const row of sessions) {
      const id = sessionKey(row);
      originals.set(id, { id, title: row.title, group: "열린 세션", detail: [row.detail, row.environment].filter(Boolean).join(" · "), keywords: sessionKeywords(row),
        Icon: row.kind === "terminal" ? TerminalSquare : FolderOpen, run: () => onSelectSession(row) });
    }
    for (const item of projectCatalog.items) {
      const id = projectCommandId(item);
      originals.set(id, { id, title: item.name, group: projectItemLabels[item.kind], detail: item.detail,
        keywords: item.keywords, Icon: projectIcons[item.kind], run: () => onOpenProjectItem(item) });
    }
    const targets = new Map<string, { item: WorkspaceFavorites["items"][number]; scopes: Set<FavoriteScope> }>();
    for (const item of favorites.items) {
      const id = workspaceTargetCommandId(item.target);
      const known = targets.get(id);
      if (known) known.scopes.add(item.scope);
      else targets.set(id, { item, scopes: new Set([item.scope]) });
    }
    const shortcuts: WorkspaceCommand[] = [];
    for (const [id, { item, scopes }] of targets) {
      const { target } = item;
      const entry = favoriteEntry(item);
      if (!entry) continue;
      const original = originals.get(id);
      originals.delete(id);
      const description = original ? [original.group, original.detail] : [entry.detail, entry.environment];
      shortcuts.push({
        id, title: original?.title ?? (target.kind === "database_folder" ? `${entry.name} 폴더` : entry.name),
        group: "즐겨찾기",
        detail: [...Array.from(scopes, scope => scopeNames[scope]), ...description].filter(Boolean).join(" · "),
        keywords: ["favorite pinned 별표", original?.keywords].filter(Boolean).join(" "),
        Icon: entry.Icon, run: entry.open,
      });
    }
    return [...shortcuts, ...originals.values()];
  }

  const visibleFavorites = favorites.items.flatMap(item => {
    if (!filtering && item.scope !== favoriteScope) return [];
    const entry = favoriteEntry(item);
    return entry && matchesWorkspaceSearch(terms, entry.name, entry.detail, entry.environment, scopeNames[item.scope], "즐겨찾기")
      ? [{ ...item, ...entry, id: `${item.scope}:${favoriteKey(item.target)}` }] : [];
  });
  const groupedEntries = groups?.groups.map(group => {
    const matchesName = matchesWorkspaceSearch(terms, group.name, "가상 그룹");
    const entries = group.members.flatMap(target => {
      const entry = explorerTarget(target);
      return entry && (matchesName || matchesWorkspaceSearch(terms, group.name, entry.name, entry.environment))
        ? [{ ...entry, target }] : [];
    });
    return { group, entries, visible: matchesName || entries.length > 0 };
  }) ?? [];
  const visibleGroupCount = groupedEntries.filter(entry => entry.visible).length;

  function favoriteButton(target: FavoriteTarget, name: string, sessionId?: string) {
    const current = pinned.has(favoriteKey(target));
    return desktop && <>
      <ExplorerButton Icon={Star} label={`${name} ${scopeNames[favoriteScope]} 즐겨찾기`} pressed={current}
        disabled={!favorites.ready} busy={favorites.busy} onClick={() => void favorites.change(favoriteScope, target, !current, sessionId)} />
      {"profile_id" in target && target.kind !== "backup_plan" && <WorkspaceGroupButton target={target} name={name} sessionId={sessionId} />}
    </>;
  }

  function clearSearch() {
    setQuery("");
    setRemoteSearch(null);
    input.current?.focus();
  }

  function changeDatabaseFilter(next: DatabaseFilter) {
    setDatabaseFilter(next);
    setFilteredClosedFolders(new Set());
    // Clearing a local filter must not resubmit a previously hidden server search.
    if (activePostgres && ((next.engine && next.engine !== "postgres") ||
      (next.environment && next.environment !== activePostgres.settings.environment))) setRemoteSearch(null);
  }

  function duplicateButton(name: string, engine: string, onClick: () => void) {
    return desktop ? <ExplorerButton label={`${name} ${engine} 연결 복제`} Icon={Copy} onClick={onClick} /> : null;
  }

  function moveFolderButton(entry: (typeof databaseItems)[number]) {
    if (!layout?.folders.length) return null;
    return <ExplorerButton label={`${entry.name} 연결을 폴더로 이동`} Icon={FolderInput} onClick={() => setFolderAction({
      kind: "place", engine: folderEngines[entry.engine], name: entry.name, id: entry.item.id, folderId: placement(entry.engine, entry.item.id),
    })} />;
  }

  function toggleFolder(id: string) {
    const update = filteringDatabases ? setFilteredClosedFolders : setClosedFolders;
    update(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function expandFolderPath(folderId: string | null) {
    setClosedFolders(current => {
      const next = new Set(current);
      for (let id = folderId; id; id = byFolderId.get(id)?.parent_id ?? null) next.delete(id);
      return next;
    });
  }

  function openFavoriteFolder(folderId: string) {
    onRevealExplorer();
    setQuery(""); setRemoteSearch(null);
    changeDatabaseFilter(allDatabases);
    setDatabasesExpanded(true);
    expandFolderPath(folderId);
    requestAnimationFrame(() => {
      const button = document.getElementById(`explorer-folder-toggle-${folderId}`);
      button?.focus();
    });
  }

  function finishFolderAction(parent: string | null) {
    setFolderAction(null);
    setFolderRevision(value => value + 1);
    setFilteredClosedFolders(new Set());
    expandFolderPath(parent);
    void favorites.refresh();
  }

  function folderBranches(parent: string | null, depth = 0): { rows: ReactNode[]; count: number; matches: number } {
    const rows: ReactNode[] = [];
    let count = 0;
    let matches = 0;
    for (const folder of childrenByFolder.get(parent) ?? []) {
      const children = folderBranches(folder.id, depth + 1);
      const entries = entriesByFolder.get(folder.id) ?? [];
      const total = entries.length + children.count;
      if (filteringDatabases && !total) continue;
      const pathMatch = filtering && matchesWorkspaceSearch(terms, paths.get(folder.id));
      if (filtering && !total && !children.rows.length && !pathMatch) continue;
      count += total;
      matches += children.matches + Number(pathMatch);
      const open = filtering || !(filteringDatabases ? filteredClosedFolders : closedFolders).has(folder.id);
      const contentId = `explorer-database-folder-${folder.id}`;
      rows.push(<div key={folder.id} className="database-folder-branch">
        <div className="database-folder-row">
          <button type="button" id={`explorer-folder-toggle-${folder.id}`} className="database-folder-toggle" aria-label={`${folder.name} 폴더`}
            title={paths.get(folder.id)} aria-description={`연결 ${total}개`} aria-expanded={open} aria-controls={contentId}
            onClick={() => toggleFolder(folder.id)}>
            {open ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            {open ? <FolderOpen size={15} aria-hidden /> : <Folder size={15} aria-hidden />}
            <strong>{folder.name}</strong><span aria-hidden>{total}</span>
          </button>
          {favoriteButton({ kind: "database_folder", folder_id: folder.id }, `${folder.name} 폴더`)}
          <ExplorerButton Icon={Ellipsis} label={`${folder.name} 폴더 설정`} onClick={() => setFolderAction({ kind: "edit", folder })} />
        </div>
        <div id={contentId} className={depth < 3 ? "database-folder-contents database-folder-indent" : "database-folder-contents"}
          role="group" aria-label={`${folder.name} 폴더 내용`} hidden={!open}>
          {children.rows}
          {entries.map(databaseEntry)}
          {!children.rows.length && !entries.length && <p className="sidebar-empty">빈 폴더</p>}
        </div>
      </div>);
    }
    return { rows, count, matches };
  }

  function databaseEntry(entry: (typeof databaseItems)[number]) {
    const favorite = favoriteButton({ kind: folderEngines[entry.engine], profile_id: entry.item.id }, entry.name);
    const check = selectionFor(folderEngines[entry.engine], entry.item.id, entry.name);
    if (entry.engine === "sqlite") {
      const item = entry.item;
      return <div key={`sqlite:${item.id}`}>
        <ExplorerProfile name={item.name} environment={item.environment} detail={sqlite.displayPath(item.path)} engine="SQLite" compactActions={compactDatabaseActions} check={check}
          Icon={Database} selected={sqlite.active && item === loaded} onOpen={() => sqlite.open(item.id)}>
          {favorite}
          {duplicateButton(item.name, "SQLite", () => sqlite.duplicate(item.id))}
          {moveFolderButton(entry)}
        </ExplorerProfile>
        {item === loaded && (sqlite.active || filtering) && <div className="object-list">
          <div className="object-toolbar"><span>객체</span>
            <ExplorerButton label="객체 새로고침" Icon={RefreshCw} onClick={sqlite.refresh} disabled={sqlite.loading} />
          </div>
          {sqlite.loading ? <p className="sidebar-empty" role="status">불러오는 중…</p> :
            !objects.length ? <p className="sidebar-empty">{filtering ? "일치하는 객체가 없습니다." : "테이블이나 뷰가 없습니다."}</p> : <>
              <ObjectGroup name="테이블" items={objects.filter(item => item.kind === "table")} selected={sqlite.selected} onOpen={sqlite.openObject}
                favoriteAction={object => favoriteButton({ kind: "sqlite_object", profile_id: item.id, object_name: object.name }, object.name)} />
              <ObjectGroup name="뷰" items={objects.filter(item => item.kind === "view")} selected={sqlite.selected} onOpen={sqlite.openObject}
                favoriteAction={object => favoriteButton({ kind: "sqlite_object", profile_id: item.id, object_name: object.name }, object.name)} />
            </>}
        </div>}
      </div>;
    }
    if (entry.engine === "postgres") {
      const item = entry.item;
      return <div key={`postgres:${item.id}`}>
        <ExplorerProfile name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
          detail={`${networkAddressText(item.settings)} / ${item.settings.database}`} engine="PostgreSQL" label={`PostgreSQL ${item.settings.name} 열기`}
          Icon={Database} selected={item.id === postgres.activeId} onOpen={() => postgres.open(item.id)}>
          {favorite}
          <ExplorerButton label={`${item.settings.name} PostgreSQL 연결 수정`} Icon={Pencil} onClick={() => postgres.action({ kind: "edit", profile: item })} />
          {duplicateButton(item.settings.name, "PostgreSQL", () => postgres.action(duplicateProfileAction(item, postgres.profiles)))}
          {moveFolderButton(entry)}
          <ExplorerButton label={`${item.settings.name} PostgreSQL 연결 삭제`} Icon={Trash2} onClick={() => postgres.action({ kind: "delete", profile: item })} />
        </ExplorerProfile>
        {item === activePostgres && submitted && <div className="object-list explorer-postgres-results" role="group" aria-label="PostgreSQL 서버 검색 결과">
          {pgSearch.loading && <p className="sidebar-empty" role="status">PostgreSQL 객체를 검색하는 중…</p>}
          {pgSearch.error && <p className="sidebar-empty" role="alert">{pgSearch.error}</p>}
          {pgSearch.data && <>
            {pgSearch.data.hits.length ? <p className="group-title">객체 {pgSearch.data.hits.length}개</p> :
              <p className="sidebar-empty" role="status">일치하는 PostgreSQL 객체가 없습니다.</p>}
            {pgSearch.data.hits.map(hit => {
              const target: PostgresFavorite = { kind: "postgres_object", profile_id: item.id, schema_name: hit.schema, object_name: hit.name };
              const qualified = `${hit.schema}.${hit.name}`;
              return <div className="explorer-object" key={hit.id}>
                <button type="button" className="object-row explorer-postgres-object" title={qualified}
                  aria-label={`PostgreSQL 객체 ${qualified} 열기`} onClick={() => postgres.openObject(target)}>
                  <Table2 size={13} aria-hidden />
                  <span><strong>{hit.name}</strong><small>{hit.schema} · {postgresObjectLabels[hit.kind]}</small></span>
                </button>
                {favoriteButton(target, `검색 결과 ${qualified}`, submitted.id)}
            </div>;
            })}
            <PostgresPager label="PostgreSQL 객체" page={submitted.page} next={pgSearch.data.has_next}
              change={page => setRemoteSearch({ ...submitted, page })} />
          </>}
        </div>}
      </div>;
    }
    if (entry.engine === "mysql") {
      const item = entry.item;
      return <ExplorerProfile key={`mysql:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
        detail={networkAddressText(item.settings)} engine="MySQL · MariaDB" label={`MySQL ${item.settings.name} 열기`}
        Icon={Database} selected={item.id === mysql.activeId} onOpen={() => mysql.open(item.id)}>
        {favorite}
        <ExplorerButton label={`${item.settings.name} MySQL 연결 수정`} Icon={Pencil} onClick={() => mysql.action({ kind: "edit", profile: item })} />
        {duplicateButton(item.settings.name, "MySQL · MariaDB", () => mysql.action(duplicateProfileAction(item, mysql.profiles)))}
        {moveFolderButton(entry)}
        <ExplorerButton label={`${item.settings.name} MySQL 연결 삭제`} Icon={Trash2} onClick={() => mysql.action({ kind: "delete", profile: item })} />
      </ExplorerProfile>;
    }
    if (entry.engine === "mongo") {
      const item = entry.item;
      return <ExplorerProfile key={`mongo:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
        detail={mongoAddress(item.settings.uri)} engine="MongoDB" label={`MongoDB ${item.settings.name} 열기`}
        Icon={Database} selected={item.id === mongo.activeId} onOpen={() => mongo.open(item.id)}>
        {favorite}
        <ExplorerButton label={`${item.settings.name} MongoDB 연결 수정`} Icon={Pencil} onClick={() => mongo.action({ kind: "edit", profile: item })} />
        {duplicateButton(item.settings.name, "MongoDB", () => mongo.action(duplicateProfileAction(item, mongo.profiles)))}
        {moveFolderButton(entry)}
        <ExplorerButton label={`${item.settings.name} MongoDB 연결 삭제`} Icon={Trash2} onClick={() => mongo.action({ kind: "delete", profile: item })} />
      </ExplorerProfile>;
    }
    if (entry.engine === "sqlServer") {
      const item = entry.item;
      return <ExplorerProfile key={`sqlServer:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
        detail={`${networkAddressText(item.settings)} / ${item.settings.database}`} engine="SQL Server"
        label={`SQL Server ${item.settings.name} 열기`} Icon={Database}
        selected={item.id === sqlServer.activeId} onOpen={() => sqlServer.open(item.id)}>
        {favorite}
        <ExplorerButton label={`${item.settings.name} SQL Server 연결 수정`} Icon={Pencil} onClick={() => sqlServer.action({ kind: "edit", profile: item })} />
        {duplicateButton(item.settings.name, "SQL Server", () => sqlServer.action(duplicateProfileAction(item, sqlServer.profiles)))}
        {moveFolderButton(entry)}
        <ExplorerButton label={`${item.settings.name} SQL Server 연결 삭제`} Icon={Trash2} onClick={() => sqlServer.action({ kind: "delete", profile: item })} />
      </ExplorerProfile>;
    }
    if (entry.engine === "oracle") {
      const item = entry.item;
      return <ExplorerProfile key={`oracle:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
        detail={`${networkAddressText(item.settings)} / ${item.settings.service}`} engine="Oracle Database"
        label={`Oracle Database ${item.settings.name} 열기`} Icon={Database}
        selected={item.id === oracle.activeId} onOpen={() => oracle.open(item.id)}>
        {favorite}
        <ExplorerButton label={`${item.settings.name} Oracle Database 연결 수정`} Icon={Pencil} onClick={() => oracle.action({ kind: "edit", profile: item })} />
        {duplicateButton(item.settings.name, "Oracle Database", () => oracle.action(duplicateProfileAction(item, oracle.profiles)))}
        {moveFolderButton(entry)}
        <ExplorerButton label={`${item.settings.name} Oracle Database 연결 삭제`} Icon={Trash2} onClick={() => oracle.action({ kind: "delete", profile: item })} />
      </ExplorerProfile>;
    }
    if (entry.engine === "snowflake") {
      const item = entry.item;
      return <ExplorerProfile key={`snowflake:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
        detail={`${item.settings.host} / ${item.settings.database}`} engine="Snowflake"
        label={`Snowflake ${item.settings.name} 열기`} Icon={Database}
        selected={item.id === snowflake.activeId} onOpen={() => snowflake.open(item.id)}>
        {favorite}
        <ExplorerButton label={`${item.settings.name} Snowflake 연결 수정`} Icon={Pencil} onClick={() => snowflake.action({ kind: "edit", profile: item })} />
        {duplicateButton(item.settings.name, "Snowflake", () => snowflake.action(duplicateProfileAction(item, snowflake.profiles)))}
        {moveFolderButton(entry)}
        <ExplorerButton label={`${item.settings.name} Snowflake 연결 삭제`} Icon={Trash2} onClick={() => snowflake.action({ kind: "delete", profile: item })} />
      </ExplorerProfile>;
    }
    const item = entry.item;
    return <ExplorerProfile key={`redis:${item.id}`} name={item.settings.name} environment={item.settings.environment} compactActions={compactDatabaseActions} check={check}
      detail={`${networkAddressText(item.settings)} / DB ${item.settings.database}`} engine="Redis" label={`Redis ${item.settings.name} 열기`}
      Icon={KeyRound} selected={item.id === redis.activeId} onOpen={() => redis.open(item.id)}>
      {favorite}
      <ExplorerButton label={`${item.settings.name} Redis 연결 수정`} Icon={Pencil} onClick={() => redis.action({ kind: "edit", profile: item })} />
      {duplicateButton(item.settings.name, "Redis", () => redis.action(duplicateProfileAction(item, redis.profiles)))}
      {moveFolderButton(entry)}
      <ExplorerButton label={`${item.settings.name} Redis 연결 삭제`} Icon={Trash2} onClick={() => redis.action({ kind: "delete", profile: item })} />
    </ExplorerProfile>;
  }

  const { rows: folders, matches: matchingFolders } = folderBranches(null);
  return <><aside className="explorer" id="workspace-explorer" aria-label="작업 공간 탐색기" hidden={hidden}
    onKeyDown={event => navigateExplorer(event, input.current, filtering)}>
    <div className="explorer-fixed">
      <div className="explorer-top">
        <label className="select-label" htmlFor="project-select">프로젝트</label>
        <div className="explorer-header-actions">
          {desktop && project && <ExplorerButton label="저장한 대시보드" Icon={ChartNoAxesCombined} onClick={onOpenDashboards} />}
          {desktop && project && <ExplorerButton label="여러 연결 선택" Icon={ListChecks} pressed={Boolean(selected)}
            disabled={!selected && !hasSavedDatabase && !sshProfiles.length}
            onClick={() => setSelection(selected ? null : { projectId, keys: new Set() })} />}
          <ExplorerButton label="새 프로젝트" Icon={Plus} onClick={() => onProjectAction("create")} disabled={!desktop} />
          <div className="explorer-project-menu" onBlur={event => {
            if (!event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false);
          }} onKeyDown={event => {
            if (event.key !== "Escape" || !menuOpen) return;
            event.stopPropagation(); setMenuOpen(false); menuButton.current?.focus();
          }}>
            <button type="button" ref={menuButton} className="icon-button" aria-label="프로젝트 관리" title="프로젝트 관리"
              aria-expanded={menuOpen} aria-controls="explorer-project-actions" disabled={!desktop} onClick={() => setMenuOpen(open => !open)}>
              <Ellipsis size={16} aria-hidden />
            </button>
            <div className="explorer-project-actions" id="explorer-project-actions" hidden={!menuOpen}>
              {projectActions.filter(action => project || action.id === "archived" || action.id === "copy").map(({ id, label, Icon }) =>
                <button type="button" className={id === "delete" ? "explorer-delete" : ""} key={id} onClick={() => {
                  setMenuOpen(false); menuButton.current?.focus(); onProjectAction(id);
                }}><Icon size={14} aria-hidden />{label}</button>)}
            </div>
          </div>
        </div>
      </div>
      <div className="project-selector">
        <FolderOpen size={16} aria-hidden />
        <select id="project-select" value={projectId} onChange={event => onProjectSelect(event.target.value)} disabled={!projects.length}>
          {!projects.length && <option value="">프로젝트 없음</option>}
          {projects.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>
        <ChevronDown size={14} aria-hidden />
      </div>
      {(project || sessions.length > 0 || filtering) && <div className="object-search explorer-search" role="search" aria-label="프로젝트 탐색기 필터">
        <Search size={15} aria-hidden />
        <input ref={input} type="search" aria-label="탐색기 검색" value={query} onChange={event => { setQuery(event.target.value); setRemoteSearch(null); }}
          aria-keyshortcuts={shortcutAria(shortcuts.explorerSearch)} title={shortcutTitle("탐색기 검색", shortcuts.explorerSearch)}
          placeholder={project ? "연결, 세션, 객체, 항목 찾기" : "열린 세션 찾기"} autoComplete="off" spellCheck={false}
          onKeyDown={event => {
            if (event.key !== "Escape" || !query || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault(); event.stopPropagation(); clearSearch();
          }} />
        {query && <ExplorerButton label="탐색기 검색 지우기" Icon={X} onClick={clearSearch} />}
      </div>}
      {selected && <div className="explorer-batch" role="group" aria-label="선택한 연결 작업">
        <div className="explorer-batch-summary">
          <strong role="status">연결 {selectedCount}개 선택</strong>
          <button type="button" className="explorer-batch-clear" disabled={!selected.size}
            onClick={() => setSelection({ projectId, keys: new Set() })}>선택 해제</button>
        </div>
        {visibleSelection && visibleSelection.size < selectedCount && <div className="explorer-filtered-selection">
          <span role="status">필터로 숨긴 연결 {selectedCount - visibleSelection.size}개 포함</span>
          <button type="button" aria-label="숨긴 연결만 선택 해제" className="explorer-batch-clear"
            onClick={() => {
              setSelection({ projectId, keys: visibleSelection });
              input.current?.focus();
            }}>제외</button>
        </div>}
        <div className="explorer-batch-actions">
          <button type="button" className="secondary small" disabled={matchingKeys.every(key => selected.has(key))}
            onClick={() => setSelection({ projectId, keys: new Set([...selected, ...matchingKeys]) })}>
            {filteringDatabases ? "DB 결과 선택" : filtering ? "검색 결과 선택" : "모두 선택"}
          </button>
          <button type="button" className="secondary small" disabled={selectedSsh.length < 2}
            onClick={() => onSshGroupOpen(selectedSsh)}>SSH 그룹 접속</button>
          <button type="button" className="secondary small" disabled={selectedDb.length < 2}
            onClick={() => onDatabaseGroupOpen(selectedDb.map(({ engine, id }) => ({ engine, id })))}>DB 그룹 접속</button>
          <button type="button" className="secondary small" disabled={!selectedDb.length || !layout?.folders.length}
            onClick={() => setFolderAction({ kind: "place_many", connections: selectedDb })}>DB 폴더 이동</button>
          <button type="button" className="secondary small" disabled={!selectedCount}
            onClick={() => setRenameReview({ projectId, targets: selectedTargets() })}>이름 변경…</button>
          <button type="button" className="secondary small" disabled={!selectedDb.length}
            onClick={() => onDatabaseExchange({ mode: "export", selection: selectedDb.map(({ engine, id }) => ({ engine, id })) })}>
            DB 내보내기
          </button>
          <button type="button" className="secondary small" disabled={!selectedSsh.length}
            onClick={() => onSshExport(selectedSsh)}>SSH 내보내기</button>
          <button type="button" className="secondary small" disabled={!selectedDb.length}
            onClick={() => onBackupBatch(selectedDb.map(({ engine, id, name }) => ({ engine, id, name })))}>DB 백업 배치</button>
          <button type="button" className="secondary small" disabled={!selectedCount}
            onClick={() => setDeleteReview({ projectId, targets: selectedTargets() })}>연결 삭제…</button>
        </div>
      </div>}
    </div>
    <div className="explorer-scroll">
        {filtering && <p className="explorer-search-status" role="status">
          {connections || objects.length || visibleFavorites.length || matchingFolders || visibleGroupCount || matchingItems.length || sessionMatches.length ? [
            ...((!matchingItems.length && !sessionMatches.length) || connections || objects.length ? [`연결 ${connections}개`, `객체 ${objects.length}개`] : []),
            sessionMatches.length ? `열린 세션 ${sessionMatches.length}개` : "",
            matchingFolders ? `폴더 ${matchingFolders}개` : "",
            visibleGroupCount ? `가상 그룹 ${visibleGroupCount}개` : "", visibleFavorites.length ? `즐겨찾기 ${visibleFavorites.length}개` : "",
            matchingItems.length ? `프로젝트 항목 ${matchingItems.length}개` : "",
          ].filter(Boolean).join(" · ") :
            sqlite.loading && loaded ? "SQLite 객체를 불러오는 중…" : submitted ? "로컬 탐색기 결과 0개" :
              projectCatalog.loading ? "프로젝트 항목을 불러오는 중…" :
              filteringDatabases ? "검색어와 DB 필터를 함께 적용했습니다." :
              projectCatalog.items.length || sessions.length ? "일치하는 항목이 없습니다." : "일치하는 연결이나 객체가 없습니다."}
        </p>}
        {sessions.length > 0 && <ExplorerGroup id="explorer-sessions" name="열린 세션" unit="세션" Icon={TerminalSquare}
          count={sessionMatches.length} filtering={filtering} actions={null}>
          {sessionMatches.map(row => {
            const terminal = row.kind === "terminal";
            const Icon = terminal ? TerminalSquare : FolderOpen;
            const selected = row.active && (terminal ? terminalVisible : filesVisible);
            const detail = [row.detail, row.environment].filter(Boolean).join(" · ");
            return <button key={sessionKey(row)} type="button" className="explorer-session"
              aria-label={row.title + (terminal ? " 탭으로 이동" : " 파일 탐색으로 이동")}
              aria-description={detail} aria-current={selected ? "true" : undefined}
              title={row.title + " · " + detail} onClick={() => onSelectSession(row)}>
              <Icon size={15} aria-hidden /><span>{row.title}</span>
              <small data-unread={row.unread || undefined}>{row.detail}</small>
              {row.environment && <span className={"environment " + row.environment.toLowerCase()}>{row.environment}</span>}
            </button>;
          })}
        </ExplorerGroup>}
      {!project ? <p className="sidebar-empty">프로젝트를 선택하거나 새 프로젝트를 만드세요.</p> : <>
        {filtering && activePostgres && pg && <button type="button" className="secondary small explorer-postgres-search"
          aria-label={`PostgreSQL ${activePostgres.settings.name}에서 객체 검색`} title={activePostgres.settings.database}
          onClick={() => setRemoteSearch({ id: pg.id, term, page: 0 })}>
          <Database size={14} aria-hidden /><span>{activePostgres.settings.name}에서 검색</span>
        </button>}
        {favorites.error && <div className="explorer-favorite-error">
          <p role="alert">{favorites.error}</p>
          <button type="button" className="secondary small" onClick={() => void favorites.refresh()}>즐겨찾기 다시 읽기</button>
        </div>}
        {desktop && <ExplorerGroup id="explorer-favorites" name="즐겨찾기" unit="즐겨찾기" Icon={Star}
          emptyHint={favorites.ready ? "별표를 눌러 즐겨찾기에 추가하세요." : undefined}
          count={visibleFavorites.length} filtering={filtering} actions={<div ref={scopeButtons} className="explorer-favorite-scopes" role="group" aria-label="즐겨찾기 범위">
            {(Object.entries(scopeNames) as [FavoriteScope, string][]).map(([scope, label]) =>
              <button type="button" key={scope} aria-pressed={scope === favoriteScope} onClick={() => onFavoriteScope(scope)}>{label}</button>)}
          </div>}>
          {!favorites.ready && !visibleFavorites.length && <p className="sidebar-empty">즐겨찾기를 불러오는 중…</p>}
          {visibleFavorites.map(entry => <ExplorerProfile key={entry.id} name={entry.name} environment={entry.environment}
            detail={filtering ? `${scopeNames[entry.scope]} · ${entry.detail}` : entry.detail}
            label={`${scopeNames[entry.scope]} 즐겨찾기 ${entry.name}${entry.target.kind === "database_folder" ? " 폴더" : ""} 열기`} Icon={entry.Icon} onOpen={entry.open}>
            <ExplorerButton Icon={Star} pressed={true} label={`${entry.name}${entry.target.kind === "database_folder" ? " 폴더" : ""} ${scopeNames[entry.scope]} 즐겨찾기 해제`}
              busy={favorites.busy} onClick={() => {
                if (filtering) input.current?.focus();
                else scopeButtons.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')?.focus();
                void favorites.change(entry.scope, entry.target, false);
              }} />
          </ExplorerProfile>)}
        </ExplorerGroup>}
        {groups && desktop && <ExplorerGroup id="explorer-virtual-groups" name="가상 그룹" unit="그룹" Icon={Tags}
          emptyHint={groups.loading ? undefined : "그룹을 만들어 연결과 객체를 모아 보세요."}
          count={visibleGroupCount} filtering={filtering} showEmpty={Boolean(groups.error)}
          actions={<ExplorerButton label="가상 그룹 만들기" Icon={Plus} onClick={() => groups.open({ kind: "create" })} />}>
          {groups.error && <div className="explorer-favorite-error">
            <p role="alert">{groups.error}</p>
            <button type="button" className="secondary small" onClick={groups.refresh}>그룹 다시 읽기</button>
          </div>}
          {groups.loading && !visibleGroupCount && <p className="sidebar-empty" role="status">그룹을 불러오는 중…</p>}
          {groupedEntries.map(({ group, entries, visible }) => {
            const sshIds = group.members.filter(target => target.kind === "ssh").map(target => target.profile_id);
            const dbTargets = group.members.flatMap(target => databaseEngineNames.has(target.kind)
              ? [{ engine: target.kind as DatabaseConnectionRef["engine"], id: target.profile_id }] : []);
            return <div key={group.id} className="explorer-virtual-group" hidden={!visible}>
              <ExplorerGroup id={`workspace-group-${group.id}`} name={group.name} Icon={Tags} count={entries.length}
                unit="항목" filtering={filtering} defaultExpanded={false} showEmpty actions={<>
                  {sshIds.length >= 2 && <ExplorerButton Icon={Plug} label={`${group.name} SSH 그룹 접속`} onClick={() => onSshGroupOpen(sshIds)} />}
                  {dbTargets.length >= 2 && <ExplorerButton Icon={Database} label={`${group.name} DB 그룹 접속`} onClick={() => onDatabaseGroupOpen(dbTargets)} />}
                  <ExplorerButton Icon={Pencil} label={`${group.name} 그룹 이름 변경`} onClick={() => groups.open({ kind: "rename", group })} />
                  <ExplorerButton Icon={Trash2} label={`${group.name} 그룹 삭제`} onClick={() => groups.open({ kind: "delete", group })} />
                </>}>
                {!entries.length && <p className="sidebar-empty">연결이나 객체의 가상 그룹 설정에서 추가하세요.</p>}
                {entries.map(entry => <ExplorerProfile key={favoriteKey(entry.target)} name={entry.name} environment={entry.environment}
                  detail={entry.detail} label={`${group.name} 그룹의 ${entry.name} 열기`} Icon={entry.Icon} onOpen={entry.open}>
                  <WorkspaceGroupButton target={entry.target} name={`${group.name} 그룹의 ${entry.name}`} />
                </ExplorerProfile>)}
              </ExplorerGroup>
              </div>;
            })}
        </ExplorerGroup>}
        <ExplorerGroup id="explorer-databases" name="데이터베이스" label="데이터베이스 연결 목록" Icon={Database} count={databaseItems.length} filtering={filtering}
          disclosure={{ expanded: databasesExpanded, change: setDatabasesExpanded }} showEmpty={folders.length > 0 || filteringDatabases} actions={<>
          {desktop && <>
            <ExplorerButton label="연결 폴더 만들기" Icon={FolderPlus} disabled={folderRead.loading && !layout}
              onClick={() => setFolderAction({ kind: "create", parentId: null })} />
            <ExplorerButton label="데이터베이스 연결 가져오기" Icon={FileUp} onClick={() => onDatabaseExchange({ mode: "import" })} />
            <ExplorerButton label="데이터베이스 연결 내보내기" Icon={FileDown} disabled={!hasSavedDatabase} onClick={() => onDatabaseExchange({ mode: "export" })} />
          </>}
          <ExplorerButton label="SQLite 백업 복원" Icon={RotateCcw} onClick={sqlite.restore} />
          <ExplorerButton label="데이터베이스 연결 추가" Icon={Plus} onClick={onAddDatabase} />
        </>}>
          <DatabaseFilters value={databaseFilter} engines={db.engines} environments={db.environments} change={changeDatabaseFilter} />
          {folderRead.error && <div className="explorer-favorite-error">
            <p role="alert">{folderRead.error}</p>
            <button type="button" className="secondary small" onClick={() => setFolderRevision(value => value + 1)}>폴더 다시 읽기</button>
          </div>}
          {!databaseItems.length && !folders.length && <p className="sidebar-empty" role="status">
            {filteringDatabases ? "조건에 맞는 연결이 없습니다." : "저장된 데이터베이스 연결이 없습니다."}
          </p>}
          {folders}
          {entriesByFolder.get(null)?.map(databaseEntry)}
        </ExplorerGroup>
        <ExplorerGroup id="explorer-ssh" name="SSH" Icon={TerminalSquare} count={sshMatches.length}
          emptyHint="SSH 연결을 추가하거나 가져오세요." filtering={filtering} actions={<>
          <ExplorerButton label="SSH 연결 가져오기" Icon={FileUp} onClick={() => ssh.action("import")} />
          <ExplorerButton label="SSH 연결 내보내기" Icon={FileDown} onClick={() => ssh.action("export")}
            disabled={!sshProfiles.length} />
          <ExplorerButton label="SSH 연결 새로고침" Icon={RefreshCw} onClick={() => ssh.action("refresh")} />
          <ExplorerButton label="SSH 연결 추가" Icon={Plus} onClick={() => ssh.action("create")} />
        </>}>
          {sshMatches.map(item => <ExplorerProfile key={item.id} name={item.name} environment={item.environment} check={selectionFor("ssh", item.id, item.name)}
            detail={`${item.username}@${networkAddressText(item)}`} label={`SSH ${item.name} 연결`} Icon={TerminalSquare} onOpen={() => ssh.open(item)}>
            {favoriteButton({ kind: "ssh", profile_id: item.id }, item.name)}
            <ExplorerButton label={`${item.name} SSH 연결 수정`} Icon={Pencil} onClick={() => ssh.action("edit", item)} />
            {duplicateButton(item.name, "SSH", () => ssh.action("duplicate", item))}
            <ExplorerButton label={`${item.name} SSH 연결 삭제`} Icon={Trash2} onClick={() => ssh.action("delete", item)} />
          </ExplorerProfile>)}
        </ExplorerGroup>
        {desktop && (projectCatalog.items.length > 0 || projectCatalog.error) && <ExplorerGroup key={projectId}
          id="explorer-project-items" name="프로젝트 항목" unit="항목" Icon={FolderOpen} count={matchingItems.length}
          filtering={filtering} showEmpty={!!projectCatalog.error} actions={<ExplorerButton label="프로젝트 항목 새로고침"
            Icon={RefreshCw} busy={projectCatalog.loading} onClick={projectCatalog.refresh} />}>
          {projectCatalog.error && <p className="sidebar-empty" role="alert">{projectCatalog.error}</p>}
          <ProjectRows key={query} items={matchingItems} open={onOpenProjectItem} />
        </ExplorerGroup>}
      </>}
    </div>
    {project && folderAction && <DatabaseFolderDialog key={`${projectId}:${folderAction.kind}`} projectId={projectId} action={folderAction}
      paths={paths} onClose={() => setFolderAction(null)} onChanged={finishFolderAction}
      onSubfolder={parentId => setFolderAction({ kind: "create", parentId })} />}
    {project && deleteReview?.projectId === projectId && <ConnectionDeleteDialog projectId={projectId} targets={deleteReview.targets}
      localSqlImpact={localSqlImpact} onClose={() => setDeleteReview(null)} onDeleted={targets => {
        const removed = new Set(targets.map(connectionTargetKey));
        setSelection(current => current?.projectId === projectId ? { projectId, keys: new Set([...current.keys].filter(key => !removed.has(key))) } : current);
        onDeletedConnections(projectId, targets);
        groups?.refresh();
        setFolderRevision(value => value + 1);
      }} />}
    {project && renameReview?.projectId === projectId && <ConnectionRenameDialog projectId={projectId} targets={renameReview.targets}
      checkBusy={checkRenameBusy} onClose={() => setRenameReview(null)} onRenamed={names => {
        onRenamedConnections(projectId, names);
        groups?.refresh();
      }} />}
  </aside>
    {commandPalette && <CommandPalette {...commandPalette} commands={commandsWithFavorites(commandPalette.commands)} />}
  </>;
}

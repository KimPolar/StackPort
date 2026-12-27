import React, { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { windowToken } from "./terminalMirror";
import { WindowFullscreen } from "./WindowFullscreen";
import { ShortcutContext } from "./ShortcutContext";
import { KeyboardShortcutsDialog } from "./KeyboardShortcutsDialog";
import { DiagnosticJournal } from "./DiagnosticJournal";
import {
  readShortcuts, saveShortcuts, shortcutActions, shortcutAria, shortcutFor, shortcutTitle, type ShortcutAction, type ShortcutMap,
} from "./workspaceShortcuts";
import {
  ArrowLeft, ArrowLeftRight, ArrowRight, Archive, ChartNoAxesCombined, ChevronDown, ChevronRight,
  Activity, Database, FileCode2, FileDown, FileUp, Focus, FolderOpen, HardDrive, History, Layers3, LayoutTemplate, PanelLeftClose, PanelLeftOpen, PanelsTopLeft,
  Keyboard, Link2, Plug, Plus, RefreshCw, Search, Settings, ShieldCheck, Table2, TerminalSquare, Trash2, Workflow, Play,
} from "lucide-react";
import type { ApprovedLink, LinkTab, ProjectBackupPlan, WorkspaceLink } from "./workspaceLink";
import { checkProjectPlan, type ProjectItem } from "./projectItems";
import { notifyProjectItemChange, useProjectItems } from "./useProjectItems";
import type { SshProfile } from "./ssh-profile-types";
import { SshProfileExchange } from "./SshProfileExchange";
import { DatabaseProfileExchange } from "./DatabaseProfileExchange";
import type { ConnectionDeleteTarget } from "./ConnectionDeleteDialog";
import type { ConnectionName } from "./ConnectionRenameDialog";
import type { ConnectionProfileTarget } from "./connectionTarget";
import { folderEngines, type DatabaseConnectionRef } from "./DatabaseFolderDialog";
import { DatabaseProfileTest } from "./DatabaseProfileTest";
import { DatabaseProfileFields } from "./DatabaseProfileFields";
import { DatabasePicker, databaseChoices } from "./DatabasePicker";
import { DatabaseConnectionTabs, databasePanelId, type DatabaseConnectionStatus, type DatabaseConnectionTab, type DatabaseTabRef } from "./DatabaseConnectionTabs";
import { movePinnedTab, togglePinnedTab } from "./pinnedTabs";
import { DatabaseNetworkPane, type NetworkDatabase } from "./DatabaseNetworkPane";
import { duplicateConnectionName, profileActionVerb, profileSubmitVerb, type ProfileExchangeRequest } from "./profileActions";
import { Dialog, type GridEditExitGuard } from "./Dialog";
import { GridColumnLayoutDialog } from "./GridColumnLayoutDialog";
import { GridStatistics } from "./GridStatisticsDialog";
import { GridFindButton, SearchableGrid, useGridFind } from "./GridFindBar";
import { sqliteStatCell } from "./gridStatistics";
import { BiLaunch } from "./BiLaunch";
import { BiProjectContext } from "./biStorage";
import { gridGeometry, useGridLayout, visibleColumns } from "./GridColumnLayout";
import { gridDisplay, gridTypeLabels, rawCellFormat, sqliteGridValueType } from "./gridValuePresentation";
import { TableQueryControls, defaultTableQuery, type TableQuery } from "./TableQueryControls";
import { SqliteRestoreDialog, restoreCounts, type RestoreReport } from "./SqliteRestoreDialog";
import { BackupPlanDialog } from "./BackupPlanDialog";
import { BackupBatchView, type BackupBatchHandle, type BackupBatchStart } from "./BackupBatchView";
import type { BackupBatchTemplateLocation } from "./BackupBatchTemplateDialog";
import { loadBackupPlanTarget, networkBackupPlan, type BackupPlanTarget } from "./backupPlanTarget";
import { BackupHistoryView, type BackupHistoryViewProps } from "./BackupHistoryView";
import { SqliteEditDialog, sqliteEditValue, type EditKey, type SqliteEditRequest, type SqliteEditResult } from "./SqliteEditDialog";
import { GridPasteDialog, type GridPasteRequest, type GridPasteResult } from "./GridPasteDialog";
import { GridCopyControls, GridSelectionButton, GridSelectPage, GridSelectRow, sqliteCopyCell, useGridRowSelection } from "./GridRowSelection";
import { RowChangeDialog, RowChangeFields, type RowChangeRequest, type RowChangeResult } from "./RowChangeDialog";
import { SqlParameterFields, type SqlParameter, type SqlParameterValue } from "./SqlParameterFields";
import { SqliteQueryPlan, type QueryPlan } from "./SqliteQueryPlan";
import { SqlFileDialog } from "./SqlFileDialog";
import { SqlScriptFavoriteButton } from "./SqlScriptFavoriteButton";
import { SqlFileExecutionDialog } from "./SqlFileExecutionDialog";
import type { SqlTemplateDialect } from "./sqlTemplateMetadata";
import { useNativeRead } from "./usePostgresRead";
import {
  addSqlTab, CloseSqlTabDialog, emptySqlDocument, emptySqlTabs, isSqlDraftDirty,
  restoreSqlTabSets, saveSqlTabSets, SqlFileResumePane, SqlTabStrip, useSqlTabCycle,
  sqlDocumentEditorId, sqlTabButtonId, sqlTabId, sqlTabPanelId, sqlTabTitle,
  type SqlDocument, type SqlDraft, type SqlEditorState, type SqlTabSet, type SqlTarget,
} from "./SqlTabs";
import { ResultExportDialog, type ExportReport, type ExportSource } from "./ResultExportDialog";
import { ArchivedProjectsDialog } from "./ArchivedProjectsDialog";
import type { WorkspaceCommand } from "./CommandPalette";
import type { CatalogObject, CatalogObjectRequest, CatalogSource, PublishCatalogSource } from "./catalogPalette";
import { auditOperationNames, auditOutcomeNames, type AuditLocation } from "./auditSearch";
import { EditHistoryView } from "./EditHistoryView";
import { QuickConnectDialog } from "./QuickConnectDialog";
import { matchesMongoAddress, matchesNetworkAddress, networkAddressText,
  type NetworkAddress, type QuickDatabaseTarget, type QuickFtpTarget, type QuickTarget } from "./quickConnect";
import { CodeTextarea } from "./CodeTextarea";
import { sqlAliasRenameTarget, sqlCompletionContext, sqlCompletionSuggestions, sqlDefinitionReference, sqliteNameKey, type SqlAliasRenameTarget, type SqlCompletionCatalog, type SqlDefinitionReference, type SqlReferenceRange } from "./sqlCompletion";
import { SqlDiagnostics } from "./SqlDiagnostics";
import { SqlDefinitionDialog, type SqlDefinitionResult } from "./SqlDefinitionDialog";
import { SqlFormatDialog } from "./SqlFormatDialog";
import { SqlAliasRenameDialog } from "./SqlAliasRenameDialog";
import { SchemaDetails, type DatabaseObject, type ObjectDetails } from "./SqlSchemaDetails";
import { RelationalObjectSearchDialog } from "./RelationalObjectSearchDialog";
import { DatabaseValueSearch } from "./DatabaseValueSearch";
import { RelationButton } from "./RelationBrowser";
import { RecordFormButton } from "./RecordForm";
import { sqliteRecords } from "./recordData";
import { revealEditorRange } from "./editorSearch";
import type { EditorHoverInfo } from "./editorHover";
import { sumHistoryCounts, type SqlHistoryLanguage, type SqlHistoryScope } from "./sqlHistory";
import { SqlHistorySession } from "./sqlHistorySession";
import type { ResultComparisonSource } from "./SqlResultComparison";
import { SqlQueryMetrics } from "./SqlQueryMetrics";
import { resultPageBytes, type QueryPage, type Cell } from "./sqlResults";
import { NetworkWorkspace } from "./NetworkWorkspace";
import type { PostgresProfile, PostgresProfileAction, PostgresConnection } from "./PostgresWorkspace";
import { RedisProfileDialog, type RedisProfile, type RedisProfileAction } from "./RedisProfileDialog";
import { MongoProfileDialog, mongoAddress, type MongoProfile, type MongoProfileAction } from "./MongoProfileDialog";
import { SqlServerProfileDialog, type SqlServerProfile, type SqlServerProfileAction } from "./SqlServerProfileDialog";
import { OracleProfileDialog, type OracleProfile, type OracleProfileAction } from "./OracleProfileDialog";
import { SnowflakeProfileDialog, type SnowflakeProfile, type SnowflakeProfileAction } from "./SnowflakeProfileDialog";
import { MysqlProfileDialog, type MysqlProfile, type MysqlProfileAction } from "./MysqlProfileDialog";
import { PostgresProfileDialog } from "./PostgresProfileDialog";
import { RdpWorkspace } from "./RdpWorkspace";
import { SftpWorkspace, type SftpOpenRequest } from "./SftpWorkspace";
import { recoveredTerminalId, type TerminalDirectory, type TerminalFileTabs, type TerminalOpenRequest } from "./terminalDirectory";
import { sessionRows, type SessionRow, type SelectSession } from "./sessionNavigation";
import { WorkspaceCopyDialog } from "./WorkspaceCopyDialog";
import { WorkspaceExitDialog } from "./WorkspaceExitDialog";
import { SqlRecoveryDialog } from "./SqlRecoveryDialog";
import { useSqlDraftRecovery, type SqlRecoveryDraft } from "./useSqlDraftRecovery";
import { WorkspaceNavigation, workspaceTools, type WorkspacePage } from "./WorkspaceNavigation";
import { defaultToolPreferences, readToolPreferences, saveToolPreferences, subscribeToolPreferences, suggestedTools } from "./toolPreferences";
import { WorkspaceExplorer, type ExplorerProjectAction, type ExplorerSshAction } from "./WorkspaceExplorer";
import { WorkspaceGroups } from "./WorkspaceGroups";
import { SchemaModelImportContext } from "./schemaModelNavigation";
import type { ModelRequest } from "./ModelWorkspace";
import { WorkspaceStatus, type QueryActivity } from "./WorkspaceStatus";
import { OperationsContext } from "./OperationsButton";
import { OperationsOverview } from "./OperationsOverview";
import type { TunnelActivity } from "./sshTunnel";
import { useWorkspaceFavorites, WorkspaceFavoriteContext, workspaceTargetCommandId, type FavoriteScope, type NetworkObjectFavorite,
  type PostgresFavorite, type SqlScriptFavoriteDetails, type TaskFavoriteDetails, type TaskFavoriteTarget } from "./workspaceFavorites";
import { queryPresetDescription, QueryPresetRequestContext, type QueryPresetShortcut } from "./tableQueryShortcuts";
import { WorkspacePanes, WorkspaceSplitControls } from "./WorkspaceSplit";
import {
  editTool, paneTools, removePaneTool, replacePaneTool, resizePane, splitPane, startupLayout, toolPane,
  type SplitDirection, type WorkspaceLayout,
} from "./WorkspaceLayout";
import { restoreLayout, saveLayout, useWorkspaceResume, type ResumeDatabaseSelection, type ResumeRdpClient, type ResumeRecord, type ResumeSftpSelection, type ResumeTerminalSelection } from "./WorkspaceResume";
import {
  applyColorScheme, ColorSchemeContext, readDensityPreference, readThemePreference, saveDensityPreference, saveThemePreference,
  subscribeSystemTheme, systemTheme,
} from "./appearance";
import { readTerminalAppearance, saveTerminalAppearance } from "./terminalAppearance";
import { readTerminalInput, saveTerminalInput } from "./terminalInput";
import { saveSshTerminalOverrides } from "./sshTerminalSettings";
import { AppearanceDialog } from "./AppearanceDialog";
import { ProfileMark, StartupMessage, noPreset, useWorkspaceProfile, type PresentationPreset } from "./WorkspaceProfile";
import { QuickTerminalBar, useQuickTerminal } from "./QuickTerminalBar";
import "./theme.css";
import "./styles.css";

type Project = { id: string; name: string };

function withReviewedItem<T extends { id: string }>(items: T[], item: T): T[] {
  return items.some(entry => entry.id === item.id)
    ? items.map(entry => entry.id === item.id ? item : entry)
    : [...items, item];
}
type RuntimeInfo = { version: string; data_mode: "standard" | "custom" | "portable"; data_directory: string };
type Profile = { id: string; project_id: string; name: string; path: string; environment: "DEV" | "STAGING" | "PROD" };
type BatchStop = SqlReferenceRange & { status: "error" | "cancelled" | "timed_out" | "parameters_required"; message: string };
type SqlBatchOutcome = { status: "batch"; total: number; items: (SqlReferenceRange & { result: QueryPage })[]; stopped: BatchStop | null };
type QueryOutcome = SqlBatchOutcome | { status: "completed"; result: QueryPage } | { status: "plan"; plan: QueryPlan } | { status: "parameters_required"; parameters: SqlParameter[]; parameter_scope: string } | { status: "cancelled" | "timed_out" };
type SqlDocumentRange = { source: string; offset: number };
type SqlQueryTarget = { kind: "sql"; tabId: string; sql: string; parameters?: SqlParameterValue[]; planSource?: string; document?: SqlDocumentRange; batchIndex?: number; replayedFrom?: number };
type QueryTarget = SqlQueryTarget | { kind: "table"; request: TableQuery };
type QueryResult = { profileId: string; page: QueryPage; target: QueryTarget };
type SqlBatchView = {
  profileId: string;
  document: SqlDocumentRange;
  total: number;
  items: QueryResult[];
  stopped: BatchStop | null;
  active: number;
};
type PinnedSqlResult = { id: number; profileId: string; page: QueryPage; target: SqlQueryTarget; bytes: number };
type SqlQueryView = {
  result: QueryResult | null;
  plan: { sql: string; data: QueryPlan } | null;
  batch: SqlBatchView | null;
  pins: PinnedSqlResult[];
  pinId: number | null;
};
type ActiveQuery = { kind: QueryTarget["kind"]; token: string | null; cancelRequested: boolean; cancellation: Promise<void> | null };
type SqlFileAction = { mode: "open"; target: SqlTarget; reopen?: SqlDraft } | { mode: "save"; draft: SqlDraft; closeAfter?: boolean }
  | { mode: "save_recovery"; draft: SqlRecoveryDraft };
type SqlDefinitionRequest = { profileId: string; tabId: string; source: string; result: Promise<SqlDefinitionResult> };
type SqlDraftSnapshot = { profileId: string; tabId: string; source: string };
type SqlFormatSelection = SqlDraftSnapshot & SqlReferenceRange;
type SqlAliasRenameRequest = SqlDraftSnapshot & { target: SqlAliasRenameTarget | null };
type BackupReport = { path: string; size_bytes: number; integrity: "ok"; audit_warning: string | null };
type AuditEvent = { sequence: number; id: string; correlation_id: string; occurred_at: string; actor: string; operation: string; project_id: string | null; profile_id: string | null; environment: string | null; object_name: string | null; display_outcome: string; policy: string; affected_count: number | null };
type AuditPage = { events: AuditEvent[]; next_cursor: number | null };
type SshTrustEvent = { sequence: number; id: string; host: string; port: number; action: "accepted" | "replaced"; previous_fingerprint: string | null; fingerprint: string; occurred_at: string };
type SshTrustPage = { events: SshTrustEvent[]; next_cursor: number | null };
type Modal = "project" | "profile" | "duplicateProfile" | "rename" | "duplicateProject" | "archiveProject" | "deleteProject" | "deleteProfile" | "backup" | null;
type NetworkEngine = Exclude<keyof typeof folderEngines, "sqlite">;
const networkEngines: Record<Exclude<DatabaseConnectionRef["engine"], "sqlite">, NetworkEngine> = {
  postgres: "postgres", mysql: "mysql", redis: "redis", mongodb: "mongo", sql_server: "sqlServer", oracle: "oracle", snowflake: "snowflake",
};
type SshProfileMode = "create" | "duplicate" | "edit" | "delete";
type SshProfileDraft = NetworkAddress & Partial<Pick<SshProfile, "name" | "environment">>;

const desktop = isTauri();
const initialTheme = readThemePreference();
applyColorScheme(initialTheme === "system" ? systemTheme() : initialTheme);
const TerminalWorkspace = React.lazy(() => import("./TerminalWorkspace").then(module => ({ default: module.TerminalWorkspace })));
const SqlResultComparison = React.lazy(() => import("./SqlResultComparison").then(module => ({ default: module.SqlResultComparison })));
const SqlTemplateLibrary = React.lazy(() => import("./SqlTemplateLibrary").then(module => ({ default: module.SqlTemplateLibrary })));
const BiProjectLibrary = React.lazy(() => import("./BiProjectLibrary"));
const WorkspaceLinkDialog = React.lazy(() => import("./WorkspaceLinkDialog"));
const SqlHistoryDialog = React.lazy(() => import("./SqlHistoryDialog").then(module => ({ default: module.SqlHistoryDialog })));
const SqlQueryBuilderDialog = React.lazy(() => import("./SqlQueryBuilderDialog").then(module => ({ default: module.SqlQueryBuilderDialog })));
const SqlSchemaDiagramDialog = React.lazy(() => import("./SqlSchemaDiagramDialog").then(module => ({ default: module.SqlSchemaDiagramDialog })));
const ModelWorkspace = React.lazy(() => import("./ModelWorkspace").then(module => ({ default: module.ModelWorkspace })));
const SchemaDocumentDialog = React.lazy(() => import("./SchemaDocumentDialog").then(module => ({ default: module.SchemaDocumentDialog })));
const SchemaComparisonDialog = React.lazy(() => import("./SchemaComparisonDialog").then(module => ({ default: module.SchemaComparisonDialog })));
const SqliteDataComparisonDialog = React.lazy(() => import("./SqliteDataComparisonDialog").then(module => ({ default: module.SqliteDataComparisonDialog })));
const call = <T,>(command: string, args?: Record<string, unknown>): Promise<T> => invoke<T>(command, args);
const errorText = (error: unknown) => typeof error === "string" ? error : String(error);
const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const objectSelectSql = (name: string) => `SELECT *\nFROM ${quoteIdentifier(name)};`;
const displayPath = (path: string) => path.startsWith("\\\\?\\UNC\\") ? `\\\\${path.slice(8)}` : path.startsWith("\\\\?\\") ? path.slice(4) : path;
const initialSqlTabs = (target: SqlTarget) => addSqlTab(emptySqlTabs, target);
const hasDirtySqlTabs = (groups: Record<string, SqlTabSet>) => Object.values(groups).some(group => group.tabs.some(isSqlDraftDirty));
const emptySqlQueryView: SqlQueryView = { result: null, plan: null, batch: null, pins: [], pinId: null };
const maxResultPins = 8;
const maxPinnedResultBytes = 8 * 1024 * 1024;

function updateNetworkSlot<T>(slots: Record<string, T>, id: string, value: T | null) {
  if ((slots[id] ?? null) === value) return slots;
  if (value !== null) return { ...slots, [id]: value };
  const next = { ...slots };
  delete next[id];
  return next;
}

function WorkspaceRoot() {
  const [bindings, setBindings] = useState(readShortcuts);
  return <ShortcutContext value={bindings}><App onShortcuts={setBindings} /></ShortcutContext>;
}

function App({ onShortcuts }: { onShortcuts: (bindings: ShortcutMap) => void }) {
  const shortcuts = React.useContext(ShortcutContext);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [operations, setOperations] = useState<"workspace" | "nested" | null>(null);
  const inspectOperation = useCallback(() => setOperations("nested"), []);
  const toolFocus = useRef(new Map<string, WeakRef<HTMLElement>>());
  const [theme, setTheme] = useState(initialTheme);
  const [density, setDensity] = useState(readDensityPreference);
  const [appearanceSection, setAppearanceSection] = useState<"general" | "terminal" | "mask" | "tools" | "profile" | null>(null);
  const [preset, setPreset] = useState<PresentationPreset | null>(null);
  const [personalTools, setTools] = useState(() => desktop ? readToolPreferences() : defaultToolPreferences);
  const tools = useMemo(() => ({ ...personalTools, hidden: preset?.hidden ?? personalTools.hidden,
    startup: preset?.startup ?? personalTools.startup }), [personalTools, preset]);
  const startupTool = useRef(personalTools.startup);
  useEffect(() => desktop ? subscribeToolPreferences(setTools) : undefined, []);
  const [terminalAppearance, setTerminalAppearance] = useState(readTerminalAppearance);
  const [terminalInput, setTerminalInput] = useState(readTerminalInput);
  const [snippetsOpen, setSnippetsOpen] = useState(false);
  const [focusMode, setFocusMode] = useState(false);
  const focusToggle = useRef<HTMLButtonElement>(null);
  const osTheme = useSyncExternalStore(subscribeSystemTheme, systemTheme);
  const colorScheme = theme === "system" ? osTheme : theme;
  useLayoutEffect(() => applyColorScheme(colorScheme), [colorScheme]);
  useEffect(() => {
    if (desktop) void getCurrentWindow().setTheme(theme === "system" ? null : theme).catch(error => {
      console.warn("창 테마를 적용하지 못했습니다.", error);
    });
  }, [theme]);

  const [layout, setLayout] = useState<WorkspaceLayout>(() => toolPane("workspace"));
  const toolsInLayout = paneTools(layout);
  const page = toolsInLayout[0];
  const lastPair = useRef<{ direction: SplitDirection; size: number }>({ direction: "side", size: 50 });
  const nextSplit = useRef(0);
  const [explorerOpen, setExplorerOpen] = useState(true);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [quickConnectOpen, setQuickConnectOpen] = useState(false);
  const [rdpTarget, setRdpTarget] = useState<NetworkAddress | null>(null);
  const [sftpTarget, setSftpTarget] = useState<SftpOpenRequest | null>(null);
  const [ftpTarget, setFtpTarget] = useState<QuickFtpTarget | null>(null);
  const [recentCommands, setRecentCommands] = useState<string[]>([]);
  const [{ tabs: terminalTabCount, live: terminalLiveCount, logs: terminalLogCount }, setTerminalCounts] = useState({ tabs: 0, live: 0, logs: 0 });
  const [terminalResume, setTerminalResume] = useState<ResumeTerminalSelection | null>(null);
  const [sftpResume, setSftpResume] = useState<ResumeSftpSelection | null>(null);
  const [terminalSessions, setTerminalSessions] = useState<SessionRow[]>([]);
  const [fileSessions, setFileSessions] = useState<SessionRow[]>([]);
  const selectTerminal: SelectSession = useRef(null);
  const selectFiles: SelectSession = useRef(null);
  const [sessionNotice, setSessionNotice] = useState("");
  const [sftpRecoveryOpen, setSftpRecoveryOpen] = useState(false);
  const [rdpClientCount, setRdpClientCount] = useState(0);
  const [rdpResume, setRdpResume] = useState<ResumeRdpClient[]>([]);
  const [tunnels, setTunnels] = useState<TunnelActivity>({ running: 0, stopping: 0, connecting: false, clients: 0, stale: false });
  const sshTunnelCount = tunnels.running + tunnels.stopping + Number(tunnels.connecting);
  const [postgresConnections, setPostgresConnections] = useState<Record<string, PostgresConnection>>({});
  const [catalogSources, setCatalogSources] = useState<Record<string, CatalogSource>>({});
  const [databaseConnectionStatuses, setDatabaseConnectionStatuses] = useState<Record<string, DatabaseConnectionStatus>>({});
  const [catalogObjectRequest, setCatalogObjectRequest] = useState<CatalogObjectRequest | null>(null);
  const [queryActivities, setQueryActivities] = useState<Record<string, Exclude<QueryActivity, null>>>({});
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const workspaceProfile = useWorkspaceProfile(runtime, preset);
  const [workspaceCopyOpen, setWorkspaceCopyOpen] = useState(false);
  const [loadedPages, setLoadedPages] = useState<ReadonlySet<WorkspacePage>>(() => new Set(["workspace"]));
  const [tunnelViewRequest, setTunnelViewRequest] = useState(0);
  const [projects, setProjects] = useState<Project[]>([]);
  const [startupLoaded, setStartupLoaded] = useState(!desktop);
  const [resumeReadError, setResumeReadError] = useState(false);
  const [archivedProjectsOpen, setArchivedProjectsOpen] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [dashboardProject, setDashboardProject] = useState<{ id: string; initialId?: string } | null>(null);
  const [links, setLinks] = useState<{ startup?: WorkspaceLink; invalid?: boolean; fromTab?: LinkTab } | null>(null);
  const [approvedLink, setApprovedLink] = useState<ApprovedLink | null>(null);
  const startupLink = useRef<Promise<WorkspaceLink | null> | null>(null);
  const projectCatalog = useProjectItems(desktop ? projectId : "");
  const refreshProjectCatalog = projectCatalog.refresh;
  const refreshTemplateCatalog = useCallback(() => notifyProjectItemChange("query"), []);
  const paletteProject = useMemo(() => desktop && paletteOpen && projectId ? { projectId } : null, [paletteOpen, projectId]);
  const queryPresetCatalog = useNativeRead<QueryPresetShortcut[]>("list_query_preset_shortcuts", paletteProject);
  const [queryPresetRequest, setQueryPresetRequest] = useState<{ shortcut: QueryPresetShortcut; ready: boolean } | null>(null);
  const [queryPresetError, setQueryPresetError] = useState("");
  const queryPresetGeneration = useRef(0);
  const finishQueryPresetObject = useCallback((profileId: string, schema: string | null, object: string, opened: boolean) => {
    setQueryPresetRequest(current => {
      if (!current) return null;
      const { target } = current.shortcut;
      if (target.profile_id !== profileId || target.object !== object || (target.engine === "sqlite" ? null : target.schema) !== schema) return current;
      return opened ? { ...current, ready: true } : null;
    });
  }, []);
  const favorites = useWorkspaceFavorites(projectId, desktop, refreshTemplateCatalog);
  const refreshFavorites = favorites.refresh;
  useEffect(() => {
    if (!paletteOpen) return;
    refreshProjectCatalog();
    void refreshFavorites();
  }, [paletteOpen, refreshProjectCatalog, refreshFavorites]);
  const [favoriteScope, setFavoriteScope] = useState<FavoriteScope>("personal");
  const [postgresObjectRequest, setPostgresObjectRequest] = useState<PostgresFavorite | null>(null);
  const finishPostgresObject = useCallback((request: PostgresFavorite, opened = false) => {
    setPostgresObjectRequest(current => current === request ? null : current);
    finishQueryPresetObject(request.profile_id, request.schema_name, request.object_name, opened);
  }, [finishQueryPresetObject]);
  const [networkObjectRequest, setNetworkObjectRequest] = useState<NetworkObjectFavorite | null>(null);
  const finishNetworkObject = useCallback((request: NetworkObjectFavorite, opened = false) => {
    setNetworkObjectRequest(current => current === request ? null : current);
    finishQueryPresetObject(request.profile_id, request.schema_name, request.object_name, opened);
  }, [finishQueryPresetObject]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [networkProfile, setNetworkProfile] = useState<{ engine: NetworkEngine; id: string } | null>(null);
  const [databaseTabs, setDatabaseTabs] = useState<DatabaseTabRef[]>([]);
  const [databaseProject, setDatabaseProject] = useState("");
  const [databaseLoginRequests, setDatabaseLoginRequests] = useState<ReadonlySet<string>>(() => new Set());
  const [recentDatabaseTabs, setRecentDatabaseTabs] = useState<DatabaseConnectionRef[]>([]);
  const [databaseTabNotice, setDatabaseTabNotice] = useState("");
  const [postgresProfiles, setPostgresProfiles] = useState<PostgresProfile[]>([]);
  const postgresId = networkProfile?.engine === "postgres" ? networkProfile.id : "";
  const postgresConnection = postgresConnections[postgresId] ?? null;
  const [postgresAction, setPostgresAction] = useState<PostgresProfileAction | null>(null);
  const postgresProfile = postgresProfiles.find(item => item.id === postgresId && item.project_id === projectId);
  const modelPostgresConnections = useMemo(() => postgresProfiles.flatMap(profile => {
    const connection = postgresConnections[profile.id];
    if (profile.project_id !== projectId || !connection || profile.revision !== connection.revision) return [];
    return [{ id: connection.id, name: profile.settings.name, environment: profile.settings.environment, profile }];
  }), [postgresConnections, postgresProfiles, projectId]);
  const [redisProfiles, setRedisProfiles] = useState<RedisProfile[]>([]);
  const redisId = networkProfile?.engine === "redis" ? networkProfile.id : "";
  const [redisAction, setRedisAction] = useState<RedisProfileAction | null>(null);
  const redisProfile = redisProfiles.find(item => item.id === redisId && item.project_id === projectId);
  const [mysqlProfiles, setMysqlProfiles] = useState<MysqlProfile[]>([]);
  const modelMysqlConnections = useMemo(() => mysqlProfiles.flatMap(profile => {
    const connection = catalogSources[profile.id];
    if (profile.project_id !== projectId || connection?.engine !== "mysql" || profile.revision !== connection.revision) return [];
    return [{ id: connection.id, name: profile.settings.name, environment: profile.settings.environment,
      database: connection.database, engine: connection.product === "MariaDB" ? "maria_db" as const : "mysql" as const }];
  }), [catalogSources, mysqlProfiles, projectId]);
  const mysqlId = networkProfile?.engine === "mysql" ? networkProfile.id : "";
  const [mysqlAction, setMysqlAction] = useState<MysqlProfileAction | null>(null);
  const [databasePicker, setDatabasePicker] = useState(false);
  const [databaseExchange, setDatabaseExchange] = useState<ProfileExchangeRequest<DatabaseConnectionRef> | null>(null);
  const mysqlProfile = mysqlProfiles.find(item => item.id === mysqlId && item.project_id === projectId);
  const [mongoProfiles, setMongoProfiles] = useState<MongoProfile[]>([]);
  const [mongoAction, setMongoAction] = useState<MongoProfileAction | null>(null);
  const mongoId = networkProfile?.engine === "mongo" ? networkProfile.id : "";
  const mongoProfile = mongoProfiles.find(item => item.id === mongoId && item.project_id === projectId);
  const [sqlServerProfiles, setSqlServerProfiles] = useState<SqlServerProfile[]>([]);
  const modelSqlServerConnections = useMemo(() => sqlServerProfiles.flatMap(profile => {
    const connection = catalogSources[profile.id];
    if (profile.project_id !== projectId || connection?.engine !== "sql_server" || profile.revision !== connection.revision) return [];
    return [{ id: connection.id, name: profile.settings.name, environment: profile.settings.environment, database: profile.settings.database }];
  }), [catalogSources, sqlServerProfiles, projectId]);
  const [sqlServerAction, setSqlServerAction] = useState<SqlServerProfileAction | null>(null);
  const sqlServerId = networkProfile?.engine === "sqlServer" ? networkProfile.id : "";
  const sqlServerProfile = sqlServerProfiles.find(item => item.id === sqlServerId && item.project_id === projectId);
  const [oracleProfiles, setOracleProfiles] = useState<OracleProfile[]>([]);
  const modelOracleConnections = useMemo(() => oracleProfiles.flatMap(profile => {
    const connection = catalogSources[profile.id];
    if (profile.project_id !== projectId || connection?.engine !== "oracle" || profile.revision !== connection.revision) return [];
    return [{ id: connection.id, name: profile.settings.name, environment: profile.settings.environment, service: profile.settings.service }];
  }), [catalogSources, oracleProfiles, projectId]);
  const [oracleAction, setOracleAction] = useState<OracleProfileAction | null>(null);
  const oracleId = networkProfile?.engine === "oracle" ? networkProfile.id : "";
  const oracleProfile = oracleProfiles.find(item => item.id === oracleId && item.project_id === projectId);
  const [snowflakeProfiles, setSnowflakeProfiles] = useState<SnowflakeProfile[]>([]);
  const modelSnowflakeConnections = useMemo(() => snowflakeProfiles.flatMap(profile => {
    const connection = catalogSources[profile.id];
    if (profile.project_id !== projectId || connection?.engine !== "snowflake" || profile.revision !== connection.revision) return [];
    return [{ id: connection.id, name: profile.settings.name, environment: profile.settings.environment,
      database: profile.settings.database, refreshCatalog: connection.refreshCatalog }];
  }), [catalogSources, snowflakeProfiles, projectId]);
  const [snowflakeAction, setSnowflakeAction] = useState<SnowflakeProfileAction | null>(null);
  const snowflakeId = networkProfile?.engine === "snowflake" ? networkProfile.id : "";
  const snowflakeProfile = snowflakeProfiles.find(item => item.id === snowflakeId && item.project_id === projectId);
  const postgresCatalogSource = useMemo<CatalogSource | null>(() => postgresConnection && { ...postgresConnection, engine: "postgres" }, [postgresConnection]);
  const catalogProfile = postgresProfile ?? mysqlProfile ?? sqlServerProfile ?? oracleProfile ?? snowflakeProfile ?? mongoProfile ?? redisProfile;
  const activeCatalog = postgresProfile ? postgresCatalogSource : catalogSources[networkProfile?.id ?? ""];
  const availableCatalog = activeCatalog && catalogProfile?.id === activeCatalog.profileId && catalogProfile.revision === activeCatalog.revision
    ? { source: activeCatalog, name: catalogProfile.settings.name, environment: catalogProfile.settings.environment, open: openCatalogObject }
    : undefined;
  const sqliteWorkspace = !postgresProfile && !redisProfile && !mysqlProfile && !mongoProfile && !sqlServerProfile && !oracleProfile && !snowflakeProfile;
  const [sshProfiles, setSshProfiles] = useState<SshProfile[]>([]);
  const [sshProfileDialog, setSshProfileDialog] = useState<{ mode: SshProfileMode; profile?: SshProfile; initial?: SshProfileDraft } | null>(null);
  const [sshExchange, setSshExchange] = useState<ProfileExchangeRequest<string> | null>(null);
  const [terminalRequest, setTerminalRequest] = useState<TerminalOpenRequest | null>(null);
  const [terminalDirectory, setTerminalDirectory] = useState<TerminalDirectory | null>(null);
  const directoryInputRef = useRef<((terminalId: string, path: string) => boolean) | null>(null);
  const [terminalFileTabs, setTerminalFileTabs] = useState<TerminalFileTabs>(() => ({ active: null, liveIds: new Set() }));
  const terminalFiles = terminalFileTabs.active;
  // A deliberate disconnect also disables native SFTP preparation at the
  // next retry. Keep the choice while the exited tab is awaiting recovery.
  const pausedFileTabs = useRef(new Set<string>());
  const isFilePaused = useCallback((id: string) => pausedFileTabs.current.has(id), []);
  const setFilePaused = useCallback((id: string, paused: boolean) => {
    if (paused) pausedFileTabs.current.add(id);
    else pausedFileTabs.current.delete(id);
  }, []);
  const updateTerminalFileTabs = useCallback((next: TerminalFileTabs) => {
    if (pausedFileTabs.current.size) {
      const retained = next.tabIds ?? next.liveIds;
      pausedFileTabs.current = new Set([...pausedFileTabs.current]
        .map(id => recoveredTerminalId(id, next.recoveries))
        .filter(id => retained.has(id)));
    }
    setTerminalFileTabs(current => current.active === next.active && current.liveIds.size === next.liveIds.size &&
      [...current.liveIds].every(id => next.liveIds.has(id)) ? current : next);
  }, []);
  const [profileId, setProfileId] = useState("");
  const [catalog, setCatalog] = useState<{ profileId: string; objects: DatabaseObject[]; failed?: boolean } | null>(null);
  const [favoriteObject, setFavoriteObject] = useState<{ projectId: string; profileId: string; name: string } | null>(null);
  const objects = catalog?.profileId === profileId ? catalog.objects : [];
  const [selectedObject, setSelectedObject] = useState<DatabaseObject | null>(null);
  const [initialTableQuery, setInitialTableQuery] = useState<TableQuery>();
  const sqliteResults = useRef<HTMLElement>(null);
  const [schemaDetailsOpen, setSchemaDetailsOpen] = useState(false);
  const [sqliteSearchProfile, setSqliteSearchProfile] = useState<string | null>(null);
  const sqliteSearchTrigger = useRef<HTMLButtonElement>(null);
  const sqliteSearchSummary = useRef<HTMLElement>(null);
  const sqliteSearchDefinition = useRef<HTMLPreElement>(null);
  const sqliteSearchFocus = useRef<"object" | "definition" | null>(null);
  const [sqliteLayoutDialog, setSqliteLayoutDialog] = useState<string | null>(null);
  const sqliteLayoutButton = useRef<HTMLButtonElement>(null);
  const [objectDetails, setObjectDetails] = useState<ObjectDetails | null>(null);
  const [detailsError, setDetailsError] = useState("");
  const [detailsLoading, setDetailsLoading] = useState(false);
  useLayoutEffect(() => {
    if (sqliteSearchProfile || !sqliteSearchFocus.current) return;
    const definition = sqliteSearchFocus.current === "definition";
    if (definition && !sqliteSearchDefinition.current && detailsLoading) return;
    (definition ? sqliteSearchDefinition.current ?? sqliteSearchSummary.current : sqliteSearchSummary.current)?.focus();
    sqliteSearchFocus.current = null;
  }, [sqliteSearchProfile, objectDetails, detailsLoading]);
  const [sqlTabSets, setSqlTabSets] = useState<Record<string, SqlTabSet>>({});
  const sqlRecovery = useSqlDraftRecovery(desktop, sqlTabSets);
  const { close: closeSqlRecovery, cancelClose: cancelSqlRecoveryClose } = sqlRecovery;
  const [sqlRecoveryOpen, setSqlRecoveryOpen] = useState(false);
  const [recoveryTarget, setRecoveryTarget] = useState<{ projectId: string; profileId: string; engine: DatabaseConnectionRef["engine"] } | null>(null);
  const [sqlFileAction, setSqlFileAction] = useState<SqlFileAction | null>(null);
  const [sqlScriptReveal, setSqlScriptReveal] = useState<{ profileId: string; request: number } | null>(null);
  const [sqlScriptError, setSqlScriptError] = useState("");
  const sqlScriptGeneration = useRef(0);
  const [sqliteFileRun, setSQLiteFileRun] = useState<Profile | null>(null);
  const sqlFocusRequest = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = sqlFocusRequest.current;
    if (!id || sqlFileAction) return;
    sqlFocusRequest.current = null;
    document.getElementById(id)?.focus({ preventScroll: true });
  }, [sqlTabSets, sqlFileAction]);
  const [templateLibrary, setTemplateLibrary] = useState<{
    projectId: string; profileId: string | null; source: string; selection: boolean; dialect: SqlTemplateDialect;
    initialTemplateId?: string;
  } | null>(null);
  const [historySession] = useState(() => new SqlHistorySession());
  const { entries: sqlHistory, nextExpiry } = useSyncExternalStore(historySession.subscribe, historySession.snapshot);
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = window.setTimeout(historySession.expire, Math.max(0, nextExpiry - Date.now()) + 5);
    document.addEventListener("visibilitychange", historySession.expire);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", historySession.expire);
    };
  }, [historySession, nextExpiry]);
  const [sqlHistoryProfile, setSqlHistoryProfile] = useState<string | null>(null);
  const [sqlBuilderProfile, setSqlBuilderProfile] = useState<string | null>(null);
  const [diagramProfile, setDiagramProfile] = useState<string | null>(null);
  const [schemaDocumentRequest, setSchemaDocumentRequest] = useState<{ profileId: string; object: string | null } | null>(null);
  const [schemaComparisonSource, setSchemaComparisonSource] = useState<string | null>(null);
  const [dataComparisonSource, setDataComparisonSource] = useState<string | null>(null);
  const [definition, setDefinition] = useState<SqlDefinitionRequest | null>(null);
  const [formatSelection, setFormatSelection] = useState<SqlFormatSelection | null>(null);
  const [aliasRename, setAliasRename] = useState<SqlAliasRenameRequest | null>(null);
  const [closingSqlTab, setClosingSqlTab] = useState<SqlDraft | null>(null);
  const [exitPrompt, setExitPrompt] = useState(false);
  const [exitClosing, setExitClosing] = useState(false);
  const [exitError, setExitError] = useState("");
  const [sqlEditorOpen, setSqlEditorOpen] = useState(true);
  const [sqlSelection, setSqlSelection] = useState<{ start: number; end: number } | null>(null);
  const sqlEditor = useRef<HTMLTextAreaElement>(null);
  const statementRequest = useRef(0);
  const [sqlQueryViews, setSqlQueryViews] = useState<Record<string, SqlQueryView>>({});
  const nextResultPin = useRef(0);
  const [resultComparison, setResultComparison] = useState<{ tabId: string; sources: ResultComparisonSource[]; initial: number } | null>(null);
  const [tableQueryResult, setTableQueryResult] = useState<QueryResult | null>(null);
  const [resultMode, setResultMode] = useState<QueryTarget["kind"]>("sql");
  const [exportRequest, setExportRequest] = useState<{ profile: Profile; query: ExportSource } | null>(null);
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);
  const [parameterRequest, setParameterRequest] = useState<{ target: SqlQueryTarget; parameters: SqlParameter[]; parameterScope: string; scope?: SqlHistoryScope } | null>(null);
  const [modal, setModal] = useState<Modal>(null);
  const sqliteProfileForm = modal === "profile" || modal === "duplicateProfile";
  const sqliteNameInput = useRef<HTMLInputElement>(null);
  const modalSaving = useRef(false);
  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [environment, setEnvironment] = useState<Profile["environment"]>("DEV");
  const [loading, setLoading] = useState(false);
  const [querying, setQuerying] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [queryNotice, setQueryNotice] = useState("");
  const [error, setError] = useState("");
  const [formError, setFormError] = useState("");
  const [backupReport, setBackupReport] = useState<BackupReport | null>(null);
  const [backupPlanOpen, setBackupPlanOpen] = useState(false);
  const [favoritePlan, setFavoritePlan] = useState<BackupPlanTarget | null>(null);
  const favoriteTaskRequest = useRef(0);
  const [favoriteTaskError, setFavoriteTaskError] = useState<{ projectId: string; title?: string; message: string } | null>(null);
  const [sqlServerBackupPlan, setSqlServerBackupPlan] = useState<SqlServerProfile | null>(null);
  const [oracleBackupPlan, setOracleBackupPlan] = useState<OracleProfile | null>(null);
  const [backupNotice, setBackupNotice] = useState("");
  const [restoreOpen, setRestoreOpen] = useState(false);
  const [restoreReport, setRestoreReport] = useState<RestoreReport | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const batchPanel = useRef<BackupBatchHandle>(null);
  const [auditPosition, setAuditPosition] = useState<{ location?: AuditLocation; request: number; batchStart?: BackupBatchStart; edits?: boolean; backupRequest?: number }>({ request: 0 });
  const [editRequest, setEditRequest] = useState<SqliteEditRequest | null>(null);
  const [editReport, setEditReport] = useState<SqliteEditResult | null>(null);
  const [rowChange, setRowChange] = useState<Extract<RowChangeRequest, { engine: "sqlite" }> | null>(null);
  const [pasteRequest, setPasteRequest] = useState<Extract<GridPasteRequest, { engine: "sqlite" }> | null>(null);
  const [pasteReport, setPasteReport] = useState<{ profile: string; table: string; result: GridPasteResult } | null>(null);
  const [rowReport, setRowReport] = useState<{ profile: string; table: string; result: RowChangeResult } | null>(null);
  const rowChangeTrigger = useRef<HTMLButtonElement | null>(null);
  const rowAddButton = useRef<HTMLButtonElement>(null);
  const [saving, setSaving] = useState(false);
  const queryGeneration = useRef(0);
  const activeQuery = useRef<ActiveQuery | null>(null);
  const objectGeneration = useRef(0);
  const detailsGeneration = useRef(0);
  const terminalCount = useRef(0);
  const pendingTerminalLogs = useRef(0);
  const rdpCount = useRef(0);
  const tunnelCount = useRef(0);
  const terminalRequestSequence = useRef(0);
  const selectedProject = useRef(projectId);
  selectedProject.current = projectId;
  const closeApproved = useRef(false);
  const closePending = useRef(false);
  const exitPromptOpen = useRef(exitPrompt);
  exitPromptOpen.current = exitPrompt;
  const sftpExitGuard = useRef<(() => void) | null>(null);
  const gridEditExitGuard = useRef<GridEditExitGuard | null>(null);
  const modelExitGuard = useRef<{ projectId: string; guard: GridEditExitGuard } | null>(null);
  const [modelRequest, setModelRequest] = useState<ModelRequest | null>(null);
  const consumeModelRequest = useCallback(() => setModelRequest(null), []);
  const localFileBusy = useRef(false);
  const networkBusy = useRef(new Set<string>());
  const networkEditGuards = useRef(new Map<string, GridEditExitGuard>());
  const startupDatabase = useRef<{ projectId: string; profileId: string | null; selection: ResumeDatabaseSelection | null } | null>(null);
  const updateTerminalCount = useCallback((tabs: number, live: number, logs: number) => {
    terminalCount.current = live;
    pendingTerminalLogs.current = logs;
    setTerminalCounts(current => current.tabs === tabs && current.live === live && current.logs === logs ? current : { tabs, live, logs });
  }, []);
  const updateTerminalResume = useCallback((selection: ResumeTerminalSelection | null) => {
    setTerminalResume(current => JSON.stringify(current) === JSON.stringify(selection) ? current : selection);
  }, []);
  const updateRdpCount = useCallback((count: number) => {
    rdpCount.current = count;
    setRdpClientCount(count);
  }, []);
  const updateTunnelCount = useCallback((activity: TunnelActivity) => {
    tunnelCount.current = activity.running + activity.stopping + Number(activity.connecting);
    setTunnels(activity);
  }, []);
  const consumeTerminalRequest = useCallback((sequence: number) => {
    setTerminalRequest(current => current?.sequence === sequence ? null : current);
  }, []);
  const consumeRdpTarget = useCallback(() => { setRdpTarget(null); }, []);
  const consumeSftpTarget = useCallback(() => { setSftpTarget(null); }, []);
  const consumeFtpTarget = useCallback(() => { setFtpTarget(null); }, []);
  const setSftpExitGuard = useCallback((guard: (() => void) | null) => { sftpExitGuard.current = guard; }, []);
  const setGridEditExitGuard = useCallback((guard: GridEditExitGuard | null) => { gridEditExitGuard.current = guard; }, []);
  const setModelExitGuard = useCallback((projectId: string | undefined, guard: GridEditExitGuard | null) => {
    modelExitGuard.current = projectId && guard ? { projectId, guard } : null;
  }, []);
  const setNetworkBusy = useCallback((id: string, busy: boolean) => {
    if (busy) networkBusy.current.add(id);
    else networkBusy.current.delete(id);
  }, []);
  const updateRdpBusy = useCallback((busy: boolean) => setNetworkBusy("rdp", busy), [setNetworkBusy]);
  const setNetworkStatus = useCallback((id: string, status: DatabaseConnectionStatus | null) => {
    setDatabaseConnectionStatuses(current => updateNetworkSlot(current, id, status));
  }, []);
  const setNetworkEditGuard = useCallback((id: string, guard: GridEditExitGuard | null) => {
    if (guard) networkEditGuards.current.set(id, guard);
    else networkEditGuards.current.delete(id);
  }, []);
  const setNetworkCatalog = useCallback((id: string, update: Parameters<PublishCatalogSource>[0]) => {
    setCatalogSources(current => updateNetworkSlot(current, id, typeof update === "function" ? update(current[id] ?? null) : update));
  }, []);
  const setNetworkPostgres = useCallback((id: string, connection: PostgresConnection | null) => {
    setPostgresConnections(current => updateNetworkSlot(current, id, connection));
  }, []);
  const setNetworkActivity = useCallback((id: string, activity: QueryActivity) => {
    setQueryActivities(current => updateNetworkSlot(current, id, activity));
  }, []);
  // Drafts stay in memory: SQL can contain sensitive literals, so the editor
  // must not silently write them to browser storage or workspace metadata.
  const drafts = useRef(sqlTabSets);
  drafts.current = sqlTabSets;
  const project = projects.find(item => item.id === projectId);
  const sessions = useMemo(() => sessionRows(projectId, terminalSessions, fileSessions, sftpResume),
    [projectId, terminalSessions, fileSessions, sftpResume]);
  const profile = profiles.find(item => item.id === profileId && item.project_id === projectId);
  const networkDatabases = useMemo(() => new Map<string, NetworkDatabase>([
    ...postgresProfiles.map(profile => ({ engine: "postgres" as const, profile })),
    ...mysqlProfiles.map(profile => ({ engine: "mysql" as const, profile })),
    ...redisProfiles.map(profile => ({ engine: "redis" as const, profile })),
    ...mongoProfiles.map(profile => ({ engine: "mongo" as const, profile })),
    ...sqlServerProfiles.map(profile => ({ engine: "sqlServer" as const, profile })),
    ...oracleProfiles.map(profile => ({ engine: "oracle" as const, profile })),
    ...snowflakeProfiles.map(profile => ({ engine: "snowflake" as const, profile })),
  ].filter(item => item.profile.project_id === projectId).map(item => [item.profile.id, item])),
  [projectId, postgresProfiles, mysqlProfiles, redisProfiles, mongoProfiles, sqlServerProfiles, oracleProfiles, snowflakeProfiles]);
  const activeNetwork = networkProfile ? networkDatabases.get(networkProfile.id) : undefined;
  const activeDatabase: DatabaseConnectionRef | undefined = activeNetwork ? { engine: folderEngines[activeNetwork.engine], id: activeNetwork.profile.id } :
    profile ? { engine: "sqlite", id: profile.id } : undefined;
  const connectionTabs = databaseTabs.flatMap(tab => databaseTab(tab, tab.pinned) ?? []);
  const sqliteActivity: QueryActivity = cancelling ? "cancelling" : querying ? "running" : null;
  const monitoredTabs = connectionTabs.map(tab => ({ ...tab,
    activity: tab.engine === "sqlite" && tab.id === profileId && sqliteActivity ? sqliteActivity : queryActivities[tab.id] ?? null }));
  const recentConnectionTabs = recentDatabaseTabs.flatMap(tab => databaseTab(tab) ?? []);
  const networkTabs = databaseTabs.flatMap(tab => lookupNetworkDatabase(tab) ?? []);
  useEffect(() => {
    if (!desktop) return;
    let timer: number | undefined;
    let live = true;
    const subscribed = listen<[string, string]>("backup-finished", ({ payload: [engine, status] }) => {
      if (!live) return;
      window.clearTimeout(timer);
      const outcome = status === "succeeded" ? "완료" : status === "cancelled" ? "취소" : status === "timed_out" ? "시간 초과" :
        status === "skipped" ? "건너뜀" : status === "interrupted" ? "완료 확인 필요" : "실패";
      setBackupNotice(`${engine} 예약 백업 ${outcome}`);
      timer = window.setTimeout(() => setBackupNotice(""), 15000);
    });
    void subscribed.catch(() => {});
    return () => {
      live = false;
      window.clearTimeout(timer);
      void subscribed.then(unlisten => unlisten(), () => {});
    };
  }, []);
  const sqlTarget = profile && project ? {
    profileId: profile.id, projectId: project.id, projectName: project.name, profileName: profile.name,
  } : null;
  const networkSqlProfile = postgresProfile ?? mysqlProfile ?? sqlServerProfile ?? oracleProfile ?? snowflakeProfile;
  const networkSqlTarget = networkSqlProfile && project ? {
    profileId: networkSqlProfile.id, projectId: project.id, projectName: project.name, profileName: networkSqlProfile.settings.name,
  } : null;
  const networkSqlLanguage: SqlHistoryLanguage = postgresProfile ? "postgres" : mysqlProfile ? "mysql"
    : sqlServerProfile ? "tsql" : oracleProfile ? "oracle" : "snowflake";
  const networkSqlEditor = networkSqlTarget && sqlEditorState(networkSqlTarget, networkSqlLanguage);
  const historyTarget = networkSqlTarget ?? (sqliteWorkspace ? sqlTarget : null);
  const templateTarget = templateLibrary?.projectId === historyTarget?.projectId &&
    templateLibrary?.profileId === historyTarget?.profileId ? historyTarget : null;
  const historyEnvironment = networkSqlProfile?.settings.environment ?? profile?.environment;
  const sqlTabs = sqlTarget ? sqlTabSets[sqlTarget.profileId] ?? initialSqlTabs(sqlTarget) : emptySqlTabs;
  const cycleSql = useSqlTabCycle(sqlTabs, selectSqlTab, false, true);
  const sqlDraft = sqlTabs.tabs.find(draft => draft.id === sqlTabs.activeId);
  const sqlView = sqlQueryViews[sqlTabs.activeId] ?? emptySqlQueryView;
  const batch = resultMode === "sql" && sqlView.batch?.profileId === profileId ? sqlView.batch : null;
  const pinned = resultMode === "sql" ? sqlView.pins.find(pin => pin.id === sqlView.pinId && pin.profileId === profileId) : undefined;
  const visibleQueryResult = resultMode === "table" ? tableQueryResult : batch ? batch.items[batch.active] : sqlView.result;
  const liveQueryResult = visibleQueryResult?.profileId === profileId ? visibleQueryResult : null;
  const queryResult = pinned ?? liveQueryResult;
  const result = queryResult?.page ?? null;
  const executedQuery = queryResult?.target ?? null;
  const alreadyPinned = !!liveQueryResult && sqlView.pins.some(pin => pin.page === liveQueryResult.page);
  const queryPlan = sqlView.plan;
  const sql = sqlDraft?.document.text ?? "";
  const fileTarget = sqlFileAction && (sqlFileAction.mode === "open" ? sqlFileAction.target : sqlFileAction.mode === "save" ? sqlFileAction.draft
    : { projectName: sqlFileAction.draft.project_name, profileName: sqlFileAction.draft.profile_name });
  const sqlToRun = sqlSelection ? sql.slice(sqlSelection.start, sqlSelection.end) : sql;
  const selectedDatabase: DatabaseConnectionRef | null = networkProfile ? { engine: folderEngines[networkProfile.engine], id: networkProfile.id }
    : profileId ? { engine: "sqlite", id: profileId } : null;
  const { initialize: initializeResume, flush: flushResume, notice: resumeNotice, retry: retryResume } = useWorkspaceResume(
    desktop && startupLoaded && databaseProject === projectId ? {
      project_id: project?.id ?? null,
      profile_id: selectedDatabase?.engine === "sqlite" ? selectedDatabase.id : null,
      explorer_open: explorerOpen,
      layout: saveLayout(layout),
      database_selection: databaseTabs.length ? { active: selectedDatabase, tabs: databaseTabs } : null,
      terminal_selection: terminalResume,
      sftp_selection: sftpResume,
      rdp_selection: rdpResume.length ? rdpResume : null,
      sql_tabs: saveSqlTabSets(sqlTabSets),
    } : null,
  );

  const reloadProjects = useCallback(async (select?: string) => {
    const next = await call<Project[]>("list_projects");
    setProjects(next);
    setProjectId(current => select ?? (next.some(item => item.id === current) ? current : next[0]?.id ?? ""));
  }, []);

  const reloadProfiles = useCallback(async (id: string, select?: string) => {
    const next = await call<Profile[]>("list_profiles", { projectId: id });
    if (selectedProject.current !== id) return;
    setProfiles(next);
    setProfileId(current => select ?? (next.some(item => item.id === current) ? current : ""));
  }, []);

  const reloadSshProfiles = useCallback(async (id: string) => {
    const next = await call<SshProfile[]>("list_ssh_profiles", { projectId: id });
    if (selectedProject.current === id) setSshProfiles(next);
  }, []);

  const reloadDatabaseProfiles = useCallback(async (id: string, live: () => boolean) => {
    const load = <T,>(command: string, accept: (items: T[]) => void) => {
      return call<T[]>(command, { projectId: id }).then(items => {
        if (live()) accept(items);
      }).catch(e => { if (live()) setError(errorText(e)); });
    };
    const sqlite = load<Profile>("list_profiles", setProfiles);
    const loads = [sqlite, load<PostgresProfile>("list_postgres_profiles", setPostgresProfiles)];
    if (desktop) {
      loads.push(
        load<RedisProfile>("list_redis_profiles", setRedisProfiles),
        load<MysqlProfile>("list_mysql_profiles", setMysqlProfiles),
        load<MongoProfile>("list_mongo_profiles", setMongoProfiles),
        load<SqlServerProfile>("list_sql_server_profiles", setSqlServerProfiles),
        load<OracleProfile>("list_oracle_profiles", setOracleProfiles),
        load<SnowflakeProfile>("list_snowflake_profiles", setSnowflakeProfiles),
      );
    }
    await Promise.all(loads);
  }, []);

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    void Promise.allSettled([call<Project[]>("list_projects"), call<ResumeRecord>("get_workspace_resume"),
      call<PresentationPreset>("get_workspace_presentation")]).then(([projectResult, resume, presentation]) => {
      if (!live) return;
      const managed = presentation.status === "fulfilled" ? presentation.value : noPreset;
      setPreset(managed);
      if (presentation.status === "rejected") setError(errorText(presentation.reason));
      const saved = resume.status === "fulfilled" ? resume.value.state : null;
      const previous = saved ? restoreLayout(saved.layout, () => ++nextSplit.current) : toolPane("workspace");
      const restored = startupLayout(previous, managed.startup ?? startupTool.current);
      if (projectResult.status === "fulfilled") {
        const next = projectResult.value;
        const restoredProject = next.find(item => item.id === saved?.project_id);
        const initialProject = restoredProject?.id ?? next[0]?.id ?? "";
        const initialSelection = restoredProject ? saved?.database_selection ?? null : null;
        const active = initialSelection?.active;
        const initialProfile = active?.engine === "sqlite" ? active.id : !active && restoredProject ? saved?.profile_id ?? null : null;
        if (restoredProject) startupDatabase.current = { projectId: initialProject, profileId: initialProfile, selection: initialSelection };
        setProjects(next);
        setProjectId(initialProject);
        if (resume.status === "fulfilled") initializeResume(resume.value, {
          project_id: initialProject || null,
          profile_id: initialProfile,
          explorer_open: saved?.explorer_open ?? true,
          layout: saveLayout(restored),
          database_selection: initialSelection,
          terminal_selection: saved?.terminal_selection ?? null,
          sftp_selection: saved?.sftp_selection ?? null,
          rdp_selection: saved?.rdp_selection ?? null,
          sql_tabs: saved?.sql_tabs ?? null,
        });
      } else {
        setError(errorText(projectResult.reason));
      }
      if (resume.status === "rejected") setResumeReadError(true);
      if (saved) {
        setExplorerOpen(saved.explorer_open);
        setTerminalResume(saved.terminal_selection ?? null);
        setSftpResume(saved.sftp_selection ?? null);
        setRdpResume(saved.rdp_selection ?? []);
        setSqlTabSets(restoreSqlTabSets(saved.sql_tabs ?? null));
        setTerminalCounts({ tabs: saved.terminal_selection?.tabs.length ?? 0, live: 0, logs: 0 });
      }
      const pages = new Set<WorkspacePage>(["workspace", ...paneTools(restored)]);
      if (saved?.terminal_selection?.tabs.length) pages.add("terminal");
      setLoadedPages(pages);
      setLayout(restored);
      setStartupLoaded(true);
    });
    return () => { live = false; };
  }, [initializeResume]);

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    call<RuntimeInfo>("get_runtime_info").then(info => { if (live) setRuntime(info); }).catch(e => {
      if (live) setError(errorText(e));
    });
    return () => { live = false; };
  }, []);

  // Clear the previous project's SSH forms before the new explorer can
  // accept a click. A deferred reset could close a newly opened form.
  useLayoutEffect(() => {
    setSshProfileDialog(null);
    setSshExchange(null);
  }, [projectId]);

  useEffect(() => {
    let live = true;
    const saved = startupDatabase.current?.projectId === projectId ? startupDatabase.current : null;
    startupDatabase.current = null;
    const active = saved?.selection?.active;
    const savedTabs = saved?.selection?.tabs ?? [];
    const restored: DatabaseConnectionRef | null = active ?? (saved?.profileId ? { engine: "sqlite", id: saved.profileId } : null);
    resetActiveQuery();
    objectGeneration.current++;
    favoriteTaskRequest.current++;
    clearQueryPresetRequest(); setQueryPresetError("");
    clearSqlScriptRequest(); setSqlScriptError("");
    setFavoritePlan(null); setFavoriteTaskError(null);
    setAuditPosition(current => current.batchStart ? { request: current.request + 1 } : current);
    setProfiles([]); setSshProfiles([]); setPostgresProfiles([]); setPostgresAction(null); setPostgresObjectRequest(null);
    setRedisProfiles([]); setRedisAction(null);
    setMysqlProfiles([]); setMysqlAction(null); setDatabasePicker(false); setDatabaseExchange(null);
    setMongoProfiles([]); setMongoAction(null); setNetworkObjectRequest(null);
    setNetworkProfile(active && active.engine !== "sqlite" ? { engine: networkEngines[active.engine], id: active.id } : null);
    setDatabaseTabs(restored && !savedTabs.some(tab => tab.id === restored.id) ? [...savedTabs, { ...restored, pinned: false }] : savedTabs);
    setDatabaseLoginRequests(new Set());
    setRecentDatabaseTabs([]); setDatabaseTabNotice("");
    setSqlServerProfiles([]); setSqlServerAction(null);
    setOracleProfiles([]); setOracleAction(null);
    setSnowflakeProfiles([]); setSnowflakeAction(null);
    setModal(current => current === "duplicateProfile" ? null : current);
    setProfileId(saved?.profileId ?? ""); setCatalog(null); setTableQueryResult(null);
    setDatabaseProject(projectId);
    setRestoreReport(null);
    if (projectId) {
      void reloadDatabaseProfiles(projectId, () => live);
      call<SshProfile[]>("list_ssh_profiles", { projectId }).then(items => { if (live) setSshProfiles(items); }).catch(e => { if (live) setError(errorText(e)); });
    }
    return () => { live = false; };
  }, [projectId, reloadDatabaseProfiles]);

  useEffect(() => {
    let live = true;
    resetActiveQuery();
    const generation = ++objectGeneration.current;
    setCatalog(null); setTableQueryResult(null); setResultMode("sql"); setError("");
    setSqlEditorOpen(true);
    setSqlSelection(null);
    setParameterRequest(null);
    setSqlHistoryProfile(null);
    setSqlBuilderProfile(null);
    setExportReport(null);
    detailsGeneration.current++; setSelectedObject(null); setObjectDetails(null); setDetailsError(""); setDetailsLoading(false);
    setBackupReport(null);
    setEditReport(null);
    setRowReport(null);
    if (profileId) {
      setLoading(true);
      call<DatabaseObject[]>("list_objects", { profileId })
        .then(items => { if (live && objectGeneration.current === generation) setCatalog({ profileId, objects: items }); })
        .catch(e => {
          if (live && objectGeneration.current === generation) {
            setCatalog({ profileId, objects: [], failed: true });
            setError(errorText(e));
          }
        })
        .finally(() => { if (live && objectGeneration.current === generation) setLoading(false); });
    } else setLoading(false);
    return () => { live = false; };
  }, [profileId]);

  useEffect(() => {
    function warnBeforeClose(event: BeforeUnloadEvent) {
      if (!closeApproved.current && (localFileBusy.current || networkBusy.current.size || gridEditExitGuard.current || networkEditGuards.current.size || sftpExitGuard.current || modelExitGuard.current || terminalCount.current > 0 || rdpCount.current > 0 || tunnelCount.current > 0 || hasDirtySqlTabs(drafts.current))) {
        event.preventDefault();
        event.returnValue = "";
      }
    }
    window.addEventListener("beforeunload", warnBeforeClose);
    return () => window.removeEventListener("beforeunload", warnBeforeClose);
  }, []);

  const finishAppClose = useCallback((keepDrafts = false) => {
    if (closeApproved.current || closePending.current || localFileBusy.current || networkBusy.current.size) return;
    closePending.current = true;
    setExitClosing(true);
    setExitError("");
    void closeSqlRecovery(keepDrafts).then(flushResume).then(() => {
      closeApproved.current = true;
      return getCurrentWindow().destroy();
    }).catch(e => {
      closeApproved.current = false;
      cancelSqlRecoveryClose();
      const message = `창을 닫을 수 없습니다. ${errorText(e)}`;
      if (exitPromptOpen.current) setExitError(message);
      else setError(message);
    }).finally(() => {
      closePending.current = false;
      setExitClosing(false);
    });
  }, [flushResume, closeSqlRecovery, cancelSqlRecoveryClose]);

  const requestAppClose: () => void = useCallback(() => {
    if (closeApproved.current || closePending.current || localFileBusy.current || networkBusy.current.size || exitPromptOpen.current) return;
    const guard = gridEditExitGuard.current ?? networkEditGuards.current.values().next().value;
    if (guard) {
      guard(requestAppClose);
      return;
    }
    if (sftpExitGuard.current) {
      sftpExitGuard.current();
      return;
    }
    if (modelExitGuard.current) {
      modelExitGuard.current.guard(requestAppClose);
      return;
    }
    if (hasDirtySqlTabs(drafts.current)) {
      setSqlFileAction(null);
      setClosingSqlTab(null);
      setExitError("");
      setExitPrompt(true);
      return;
    }
    const notes: string[] = [];
    if (terminalCount.current) notes.push(`열린 터미널 ${terminalCount.current}개와 연결된 작업이 종료됩니다.`);
    if (pendingTerminalLogs.current) notes.push(`저장하지 않은 시간 로그 ${pendingTerminalLogs.current}개가 사라집니다.`);
    if (rdpCount.current) notes.push(`열린 RDP 클라이언트 ${rdpCount.current}개가 종료됩니다.`);
    if (tunnelCount.current) notes.push(`실행 중이거나 준비 중인 SSH 터널 ${tunnelCount.current}개가 종료됩니다.`);
    if (notes.length && !globalThis.confirm(`${notes.join("\n")}\n앱을 종료하시겠습니까?`)) return;
    finishAppClose();
  }, [finishAppClose]);

  const popup = useQuickTerminal(desktop && startupLoaded, () => {
    setLoadedPages(current => current.has("terminal") ? current : new Set([...current, "terminal"]));
  }, requestAppClose, terminalFileTabs);
  const runShortcut = useEffectEvent(async (action: ShortcutAction) => {
    if (action === "quickTerminal") { await popup.request("toggle"); return; }
    if (popup.busy || (popup.layout && !await popup.request("workspace"))) return;
    switch (action) {
      case "quickConnect": setQuickConnectOpen(true); break;
      case "palette": setPaletteOpen(true); break;
      case "shortcuts": setShortcutsOpen(true); break;
      case "settings": setAppearanceSection("general"); break;
      case "focus": toggleFocusMode(); break;
      case "explorer": if (!focusMode) setExplorerOpen(open => !open); break;
      case "explorerSearch": focusExplorerSearch(); break;
      case "workspace": case "terminal": case "rdp": case "network": case "files": case "models":
        // Switching focus between visible tools must not reorder the split.
        const previous = document.activeElement;
        const priorPane = previous?.closest('[id^="workspace-pane-"]');
        if (previous instanceof HTMLElement && priorPane) toolFocus.current.set(priorPane.id, new WeakRef(previous));
        showTool(action);
        requestAnimationFrame(() => {
          if (document.querySelector("dialog[open]")) return;
          const pane = document.getElementById("workspace-pane-" + action);
          const saved = pane && toolFocus.current.get(pane.id)?.deref();
          if (saved && pane?.contains(saved) && saved.getClientRects().length && !saved.matches(":disabled")) {
            saved.focus({ preventScroll: true });
            return;
          }
          const control = pane?.querySelector<HTMLElement>(action === "terminal"
            ? '.terminal-cell[data-active="true"] :is(.terminal-detached-placeholder button, .xterm-helper-textarea, .terminal-resume button)'
            : '.database-connection-tab [aria-selected="true"]');
          const first = !control && pane ? Array.from(pane.querySelectorAll<HTMLElement>("button:enabled")).find(button => button.getClientRects().length) : null;
          (control ?? first ??
            document.querySelector<HTMLElement>('.tool-tab[aria-current="page"]'))?.focus({ preventScroll: true });
        });
    }
  });
  useEffect(() => {
    function workspaceKey(event: globalThis.KeyboardEvent) {
      const action = shortcutFor(event, shortcuts);
      if (!action || action === "terminalSearch" || action === "previousTab" || action === "nextTab"
          || (!desktop && "desktop" in shortcutActions[action]) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void runShortcut(action);
    }
    window.addEventListener("keydown", workspaceKey, true);
    return () => window.removeEventListener("keydown", workspaceKey, true);
  }, [shortcuts]);

  useEffect(() => {
    if (!desktop) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    const window = getCurrentWindow();
    window.onCloseRequested(event => {
      if (closeApproved.current) return;
      event.preventDefault();
      requestAppClose();
    }).then(remove => { if (live) unlisten = remove; else remove(); }).catch(e => { if (live) setError(`창 종료 확인을 설정할 수 없습니다: ${errorText(e)}`); });
    return () => { live = false; unlisten?.(); };
  }, [requestAppClose]);

  function changeSql(value: string) {
    if (!sqlDraft || !sqlTarget) return;
    statementRequest.current++;
    editSqlTabs(sqlTarget, group => ({
      ...group, tabs: group.tabs.map(draft => draft.id === sqlDraft.id
        ? { ...draft, document: { ...draft.document, text: value } } : draft),
    }));
    setSqlSelection(null);
    if (queryPlan) editSqlQueryView(sqlDraft.id, { plan: null });
  }

  async function completeSql(value: string, position: number) {
    const context = sqlCompletionContext(value, position);
    if (!context || !profileId) return null;
    const generation = objectGeneration.current;
    const sources = [...new Set(context.sources.map(source => source.name))].slice(0, 12);
    const catalog = await call<SqlCompletionCatalog>("sql_completion_catalog", { profileId, prefix: context.prefix, sources });
    if (objectGeneration.current !== generation) return null;
    return { start: context.start, end: context.end, items: sqlCompletionSuggestions(context, catalog) };
  }

  async function readSqlDefinition(reference: SqlDefinitionReference, targetProfile: string): Promise<SqlDefinitionResult> {
    const { column } = reference;
    let candidates = reference.sources;
    if (column && candidates.length > 1) {
      const sources = [...new Set(candidates.map(source => source.name))];
      if (sources.length > 12) return { error: "테이블 이름이나 별칭을 붙여 확인할 열을 지정하세요." };
      const catalog = await call<SqlCompletionCatalog>("sql_completion_catalog", { profileId: targetProfile, prefix: column, sources });
      const owners = new Set(catalog.columns.filter(item => item.names.some(name => sqliteNameKey(name) === sqliteNameKey(column)))
        .map(item => sqliteNameKey(item.relation)));
      candidates = candidates.filter(candidate => owners.has(sqliteNameKey(candidate.name)));
    }
    if (candidates.length > 1) return { error: "여러 테이블이 이 이름을 사용합니다. 테이블 이름이나 별칭을 붙여 확인할 열을 지정하세요." };
    const target = candidates[0];
    if (!target) return { error: "현재 문장에서 이 열의 테이블을 찾을 수 없습니다." };
    const details = await call<ObjectDetails>("describe_object", { profileId: targetProfile, name: target.name });
    const matching = column && details.columns.find(item => item.hidden !== 1 && sqliteNameKey(item.name) === sqliteNameKey(column));
    if (column && !matching) return { error: "현재 테이블 또는 뷰에서 이 열을 찾을 수 없습니다." };
    return { details, column: matching ? matching.name : null, uses: target.uses };
  }

  function openSqlDefinition() {
    const editor = sqlEditor.current;
    if (!editor || !sqlDraft || !profile) return;
    const source = editor.value;
    const caret = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
    const reference = sqlDefinitionReference(source, caret);
    const result = reference ? readSqlDefinition(reference, profile.id).catch(error => ({ error: errorText(error) }))
      : Promise.resolve({ error: "현재 문장의 테이블, 별칭 또는 열 이름에 커서를 두세요." });
    setDefinition({ profileId: profile.id, tabId: sqlDraft.id, source, result });
  }

  async function inspectSql(source: string, position: number): Promise<EditorHoverInfo | null> {
    if (!profile || !sqlDraft) return null;
    const reference = sqlDefinitionReference(source, position);
    if (!reference) return null;
    const generation = objectGeneration.current;
    const snapshot = { profileId: profile.id, tabId: sqlDraft.id, source };
    const answer = await readSqlDefinition(reference, profile.id);
    if ("error" in answer || objectGeneration.current !== generation) return null;
    const { details, column } = answer;
    const field = column && details.columns.find(item => item.name === column);
    const kind = details.object.kind === "view" ? "뷰" : "테이블";
    const detail = field ? [
      field.declared_type || "형식 지정 없음", field.not_null && "NOT NULL",
      !!field.primary_key_position && `PK ${field.primary_key_position}`,
      field.hidden === 2 ? "가상 생성 열" : field.hidden === 3 ? "저장 생성 열" : null,
    ].filter(Boolean).join(" · ") : `main · ${kind} · 열 ${details.columns.length}개`;
    return {
      heading: column ? `${details.object.name} · ${column}` : details.object.name,
      detail,
      openDefinition: () => {
        if (objectGeneration.current === generation && sqlEditor.current?.value === source) {
          setDefinition({ ...snapshot, result: Promise.resolve(answer) });
        }
      },
    };
  }

  function openSqlFormat() {
    const editor = sqlEditor.current;
    if (!editor || !sqlDraft || !profile || !editor.value.trim()) return;
    const source = editor.value;
    const selected = editor.selectionStart !== editor.selectionEnd;
    setFormatSelection({ profileId: profile.id, tabId: sqlDraft.id, source,
      start: selected ? editor.selectionStart : 0, end: selected ? editor.selectionEnd : source.length });
  }

  function openSqlAliasRename() {
    const editor = sqlEditor.current;
    if (!editor || !sqlDraft || !profile || !editor.value.trim()) return;
    const source = editor.value;
    const caret = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
    setAliasRename({ profileId: profile.id, tabId: sqlDraft.id, source, target: sqlAliasRenameTarget(source, caret) });
  }

  function replaceSqlDraftRange(snapshot: SqlDraftSnapshot, range: SqlReferenceRange, text: string, reveal?: SqlReferenceRange) {
    const editor = sqlEditor.current;
    if (!editor || profile?.id !== snapshot.profileId || sqlDraft?.id !== snapshot.tabId || editor.value !== snapshot.source) {
      setError("SQL 탭이나 내용이 바뀌었습니다. 편집 내용을 다시 확인하세요.");
      return;
    }
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(range.start, range.end);
    if (!document.execCommand("insertText", false, text)) {
      setError("SQL 편집기에 변경을 적용할 수 없습니다.");
    } else if (reveal) {
      revealEditorRange(editor, reveal.start, reveal.end);
    }
  }

  function editSqlTabs(target: SqlTarget, edit: (group: SqlTabSet) => SqlTabSet) {
    setSqlTabSets(current => ({
      ...current, [target.profileId]: edit(current[target.profileId] ?? initialSqlTabs(target)),
    }));
  }

  function requestNewSqlTabFocus(target: SqlTarget) {
    const group = sqlTabSets[target.profileId] ?? initialSqlTabs(target);
    sqlFocusRequest.current = target.profileId === profileId ? "sql-editor" : sqlDocumentEditorId(sqlTabId(target.profileId, group.nextNumber));
  }

  function sqlEditorState(target: SqlTarget, language: SqlHistoryLanguage): SqlEditorState {
    return {
      tabs: sqlTabSets[target.profileId] ?? initialSqlTabs(target),
      revealRequest: sqlScriptReveal?.profileId === target.profileId ? sqlScriptReveal.request : undefined,
      select: id => editSqlTabs(target, group => ({ ...group, activeId: id })),
      add: (text = "", templateName) => {
        requestNewSqlTabFocus(target);
        editSqlTabs(target, group => addSqlTab(group, target, { ...emptySqlDocument, text }, { templateName }));
      },
      close: requestCloseSqlTab,
      edit: (id, text) => editSqlTabs(target, group => ({
        ...group, tabs: group.tabs.map(draft => draft.id === id ? { ...draft, document: { ...draft.document, text } } : draft),
      })),
      openFile: () => setSqlFileAction({ mode: "open", target }),
      reopenFile: draft => reopenSqlFile(draft, target),
      saveFile: draft => { if (!draft.awaitingFile) setSqlFileAction({ mode: "save", draft: { ...draft, ...target } }); },
      openTemplates: editor => showSqlTemplates(editor, target, language),
      openHistory: () => {
        historySession.expire();
        setSqlHistoryProfile(target.profileId);
      },
      startHistory: (scope, sql) => historySession.start(target.profileId, language, scope, sql),
    };
  }

  function editSqlQueryView(id: string, changes: Partial<SqlQueryView>) {
    setSqlQueryViews(current => ({ ...current, [id]: { ...(current[id] ?? emptySqlQueryView), ...changes } }));
  }

  function forgetSqlQueryViews(ids: Set<string>) {
    setSqlQueryViews(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.has(id))));
  }

  function pinResult() {
    if (!sqlDraft || !liveQueryResult || liveQueryResult.target.kind !== "sql" || alreadyPinned ||
      querying || sqlView.pins.length >= maxResultPins) return;
    const { page, profileId, target: { sql, parameters } } = liveQueryResult;
    const bytes = resultPageBytes(page) + sql.length * 2 + (parameters ?? []).reduce(
      (size, parameter) => size + ("value" in parameter ? parameter.value.length * 2 : 0), 0);
    if (bytes + sqlView.pins.reduce((total, pin) => total + pin.bytes, 0) > maxPinnedResultBytes) {
      setError("이 SQL 탭에 고정할 수 있는 결과 크기를 초과했습니다. 고정 결과를 해제하거나 조회 열을 줄이세요.");
      return;
    }
    const pin: PinnedSqlResult = { id: ++nextResultPin.current, page, profileId, bytes,
      target: { kind: "sql", tabId: sqlDraft.id, sql, parameters } };
    editSqlQueryView(sqlDraft.id, { pins: [...sqlView.pins, pin] });
    setError("");
  }

  function showResultComparison() {
    const sources: ResultComparisonSource[] = sqlView.pins.map(pin => ({ id: pin.id, label: `고정 ${pin.id}`, page: pin.page }));
    if (liveQueryResult) sources.unshift({ id: 0, label: "현재 결과", page: liveQueryResult.page });
    const initial = pinned?.id ?? sqlView.pins.at(-1)?.id;
    if (sqlDraft && sources.length > 1 && initial !== undefined) setResultComparison({ tabId: sqlDraft.id, sources, initial });
  }

  function selectResultPin(id: number | null) {
    if (sqlDraft) editSqlQueryView(sqlDraft.id, { pinId: id });
    setExportReport(null);
  }

  function removeSqlConnections(ids: Set<string>) {
    forgetDatabaseTabs(ids);
    if (ids.has(profileId)) {
      resetActiveQuery();
      setParameterRequest(null);
    }
    const tabs = [...ids].flatMap(id => sqlTabSets[id]?.tabs ?? []);
    setSqlTabSets(current => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.has(id))));
    forgetSqlQueryViews(new Set(tabs.map(draft => draft.id)));
    historySession.clear(ids, true);
  }

  function applyDeletedConnections(project: string, targets: ConnectionDeleteTarget[]) {
    const dbIds = new Set(targets.filter(target => target.kind === "database").map(target => target.id));
    if (dbIds.size) removeSqlConnections(dbIds);
    if (selectedProject.current !== project) return;
    if (dbIds.size) {
      notifyProjectItemChange("backup");
      setProfileId(current => dbIds.has(current) ? "" : current);
      setNetworkProfile(current => current && dbIds.has(current.id) ? null : current);
      void reloadDatabaseProfiles(project, () => selectedProject.current === project);
    }
    const sshIds = new Set(targets.filter(target => target.kind === "ssh").map(target => target.id));
    if (sshIds.size) {
      setTerminalRequest(current => current && "profile" in current && sshIds.has(current.profile.id) ? null : current);
      void reloadSshProfiles(project).catch(e => { if (selectedProject.current === project) setError(errorText(e)); });
    }
    void refreshFavorites();
  }

  function checkRenameBusy(targets: ConnectionProfileTarget[]) {
    return targets.some(target => target.kind === "database" && target.engine !== "sqlite" &&
      (networkBusy.current.has(target.id) || networkEditGuards.current.has(target.id)));
  }

  function applyRenamedConnections(project: string, names: ConnectionName[]) {
    const databaseNames = new Map(names.flatMap(({ target, name }) => target.kind === "database" ? [[target.id, name] as const] : []));
    if (databaseNames.size) setSqlTabSets(current => Object.fromEntries(Object.entries(current).map(([id, group]) => {
      const profileName = databaseNames.get(id);
      return [id, profileName === undefined ? group : { ...group, tabs: group.tabs.map(tab => ({ ...tab, profileName })) }];
    })));
    if (selectedProject.current !== project) return;
    const networkIds = names.flatMap(({ target }) => target.kind === "database" && target.engine !== "sqlite" ? [target.id] : []);
    if (networkIds.length) clearDatabaseLoginRequests(new Set(networkIds));
    if (databaseNames.size) {
      notifyProjectItemChange("backup");
      void reloadDatabaseProfiles(project, () => selectedProject.current === project);
    }
    if (names.some(({ target }) => target.kind === "ssh")) {
      void reloadSshProfiles(project).catch(e => { if (selectedProject.current === project) setError(errorText(e)); });
    }
    void refreshFavorites();
  }

  function activateSqlView() {
    if (resultMode !== "sql") setExportReport(null);
    setResultMode("sql");
  }

  function resetSqlView() {
    statementRequest.current++;
    activateSqlView();
    setSqlSelection(null);
    setParameterRequest(null);
    setResultComparison(null);
    setExportReport(null);
    if (activeQuery.current?.kind === "sql") resetActiveQuery();
    else if (!activeQuery.current) setQueryNotice("");
  }

  function selectSqlTab(id: string) {
    if (!sqlTarget) return;
    if (id === sqlTabs.activeId) {
      activateSqlView();
      return;
    }
    resetSqlView();
    editSqlTabs(sqlTarget, group => ({ ...group, activeId: id }));
  }

  function newSqlTab() {
    if (!sqlTarget) return;
    resetSqlView();
    requestNewSqlTabFocus(sqlTarget);
    editSqlTabs(sqlTarget, group => addSqlTab(group, sqlTarget));
  }

  function removeSqlTab(draft: SqlDraft) {
    const group = sqlTabSets[draft.profileId] ?? initialSqlTabs(draft);
    const index = group.tabs.findIndex(item => item.id === draft.id);
    if (index < 0) return;
    const remaining = group.tabs.filter(item => item.id !== draft.id);
    const wasActive = group.activeId === draft.id;
    const activeId = wasActive ? (remaining[index] ?? remaining[index - 1])?.id ?? "" : group.activeId;
    if (wasActive && draft.profileId === profileId) resetSqlView();
    sqlFocusRequest.current = activeId ? sqlTabButtonId(activeId) : "new-sql-tab";
    editSqlTabs(draft, previous => ({ ...previous, tabs: previous.tabs.filter(item => item.id !== draft.id), activeId }));
    if (draft.recoverySourceId) sqlRecovery.remove(draft.recoverySourceId);
    forgetSqlQueryViews(new Set([draft.id]));
    setClosingSqlTab(null);
  }

  function requestCloseSqlTab(draft: SqlDraft) {
    if (isSqlDraftDirty(draft)) setClosingSqlTab(draft);
    else removeSqlTab(draft);
  }

  function openSqlFileDialog(mode: "open" | "save") {
    if (!sqlTarget) return;
    if (mode === "open") setSqlFileAction({ mode, target: sqlTarget });
    else if (sqlDraft && !sqlDraft.awaitingFile) setSqlFileAction({ mode, draft: { ...sqlDraft, ...sqlTarget } });
  }

  function reopenSqlFile(draft: SqlDraft, target: SqlTarget) {
    setSqlFileAction({ mode: "open", target, reopen: draft });
  }

  function openSqlTemplates(initialTemplateId?: string) {
    if (networkSqlTarget && networkSqlEditor) {
      const editor = document.getElementById(sqlDocumentEditorId(networkSqlEditor.tabs.activeId));
      if (editor instanceof HTMLTextAreaElement && editor.getClientRects().length) {
        showSqlTemplates(editor, networkSqlTarget, networkSqlLanguage, "", initialTemplateId);
        return;
      }
    }
    const target = sqliteWorkspace ? sqlTarget : null;
    showSqlTemplates(target && sqlEditorOpen ? sqlEditor.current : null, target, target ? "sqlite" : "common", target ? sql : "", initialTemplateId);
  }

  function showSqlTemplates(editor: HTMLTextAreaElement | null, target: SqlTarget | null, dialect: SqlTemplateDialect, fallback = "", initialTemplateId?: string) {
    if (!desktop || !project) return;
    const selection = !!editor && editor.selectionStart !== editor.selectionEnd;
    const source = selection ? editor.value.slice(editor.selectionStart, editor.selectionEnd) : editor?.value ?? fallback;
    setTemplateLibrary({ projectId: project.id, profileId: target?.profileId ?? null, source, selection, dialect, initialTemplateId });
  }

  function openSqlTemplate(template: { name: string; sql: string }) {
    if (!templateTarget) return;
    openSqlDraft(template.sql.replace(/\r\n?/g, "\n"), template.name);
    setTemplateLibrary(null);
  }

  function openSqlDraft(text: string, templateName?: string) {
    if (networkSqlEditor && networkSqlTarget) {
      showTool("workspace");
      networkSqlEditor.add(text, templateName);
      setSqlScriptReveal({ profileId: networkSqlTarget.profileId, request: ++sqlScriptGeneration.current });
      return;
    }
    if (!sqlTarget) return;
    showTool("workspace");
    setSqlEditorOpen(true);
    resetSqlView();
    editSqlTabs(sqlTarget, group => addSqlTab(group, sqlTarget, {
      ...emptySqlDocument, text: text.replace(/\r\n?/g, "\n"),
    }, { templateName }));
    requestAnimationFrame(() => document.getElementById("sql-editor")?.focus());
  }

  function openSqlHistory() {
    if (!desktop || !historyTarget) return;
    historySession.expire();
    if (networkSqlEditor) {
      const button = document.getElementById("sql-history-" + networkSqlEditor.tabs.activeId);
      if (button instanceof HTMLButtonElement && button.disabled) {
        setError("현재 SQL 작업을 마친 뒤 실행 기록을 여세요.");
        return;
      }
    }
    setSqlHistoryProfile(historyTarget.profileId);
  }

  function openSqlBuilder() {
    if (desktop && profile) setSqlBuilderProfile(profile.id);
  }

  function finishSqlFile(action: SqlFileAction, contents: SqlDocument, path: string) {
    if (action.mode === "save_recovery") {
      sqlRecovery.remove(action.draft.id);
    } else if (action.mode === "open") {
      if (action.target.profileId === profileId) resetSqlView();
      const restored = action.reopen;
      if (restored) {
        sqlFocusRequest.current = action.target.profileId === profileId ? "sql-editor" : sqlDocumentEditorId(restored.id);
        editSqlTabs(action.target, group => ({
          ...group,
          tabs: group.tabs.map(draft => draft.id === restored.id && draft.awaitingFile
            ? { ...draft, ...action.target, document: contents, savedText: contents.text, savedPath: path, awaitingFile: false }
            : draft),
        }));
      } else {
        requestNewSqlTabFocus(action.target);
        editSqlTabs(action.target, group => addSqlTab(group, action.target, contents, { path }));
      }
    } else if (action.closeAfter) {
      removeSqlTab(action.draft);
    } else {
      if (action.draft.recoverySourceId) sqlRecovery.remove(action.draft.recoverySourceId);
      editSqlTabs(action.draft, group => ({
        ...group, tabs: group.tabs.map(draft => draft.id === action.draft.id
          ? { ...draft, document: { ...draft.document, encoding: contents.encoding, bom: contents.bom },
            savedText: contents.text, savedPath: path, recoveryTitle: undefined, recoverySourceId: undefined }
          : draft),
      }));
    }
    setSqlFileAction(null);
  }

  async function recoverSqlDraft(draft: SqlRecoveryDraft) {
    const resolved = await call<{ project_name: string; profile_name: string; engine: DatabaseConnectionRef["engine"] } | null>(
      "sql_recovery_target", { projectId: draft.project_id, profileId: draft.profile_id });
    if (!resolved) throw new Error("원래 데이터베이스 연결을 찾을 수 없습니다. 초안을 SQL 파일로 저장하세요.");
    const target = { projectId: draft.project_id, profileId: draft.profile_id, projectName: resolved.project_name, profileName: resolved.profile_name };
    editSqlTabs(target, group => {
      const next = addSqlTab(group, target, draft.document);
      return { ...next, tabs: next.tabs.map(item => item.id === next.activeId ? { ...item, recoveryTitle: draft.title, recoverySourceId: draft.id } : item) };
    });
    setSqlRecoveryOpen(false);
    setProjectId(target.projectId);
    setRecoveryTarget({ projectId: target.projectId, profileId: target.profileId, engine: resolved.engine });
  }

  function openObject(object: DatabaseObject, revealSchema = false, request = defaultTableQuery(object.name)) {
    setFavoriteObject(null);
    setNetworkProfile(null);
    setEditReport(null);
    showTool("workspace");
    setSqlEditorOpen(false);
    if (revealSchema || selectedObject?.name !== object.name) setSchemaDetailsOpen(revealSchema);
    const generation = ++detailsGeneration.current;
    setInitialTableQuery(request);
    setSelectedObject(object); setObjectDetails(null); setDetailsError(""); setDetailsLoading(true);
    call<ObjectDetails>("describe_object", { profileId, name: object.name })
      .then(details => { if (detailsGeneration.current === generation) setObjectDetails(details); })
      .catch(e => { if (detailsGeneration.current === generation) setDetailsError(errorText(e)); })
      .finally(() => { if (detailsGeneration.current === generation) setDetailsLoading(false); });
    void executeQuery({ kind: "table", request });
  }

  const openFavoriteFromCatalog = useEffectEvent((name: string, items: DatabaseObject[]) => {
    const object = items.find(item => item.name === name);
    finishQueryPresetObject(profileId, null, name, Boolean(object));
    if (object) openObject(object);
    else setError(`즐겨찾기 대상 ‘${name}’을 찾을 수 없습니다. 객체 이름과 데이터베이스를 확인하세요.`);
  });

  useEffect(() => {
    if (!favoriteObject) return;
    if (favoriteObject.projectId !== projectId || favoriteObject.profileId !== profileId) {
      setFavoriteObject(null);
      return;
    }
    if (loading || catalog?.profileId !== profileId) return;
    setFavoriteObject(null);
    if (!catalog.failed) openFavoriteFromCatalog(favoriteObject.name, catalog.objects);
    else finishQueryPresetObject(profileId, null, favoriteObject.name, false);
  }, [favoriteObject, projectId, profileId, loading, catalog, finishQueryPresetObject]);

  function openPinnedObject(connectionId: string, name: string) {
    selectSqliteProfile(connectionId);
    setFavoriteObject({ projectId, profileId: connectionId, name });
  }

  async function refreshObjects() {
    if (!profileId) return;
    const generation = ++objectGeneration.current;
    detailsGeneration.current++; setSelectedObject(null); setObjectDetails(null); setDetailsError(""); setDetailsLoading(false);
    setLoading(true); setError("");
    try {
      const items = await call<DatabaseObject[]>("list_objects", { profileId });
      if (objectGeneration.current === generation) setCatalog({ profileId, objects: items });
    } catch (e) { if (objectGeneration.current === generation) setError(errorText(e)); }
    finally { if (objectGeneration.current === generation) setLoading(false); }
  }

  function requestCancellation(task: ActiveQuery): Promise<void> {
    task.cancelRequested = true;
    if (!task.token) return Promise.resolve();
    if (!task.cancellation) {
      task.cancellation = call<boolean>("cancel_query", { token: task.token }).then(() => {}).catch(e => {
        task.cancelRequested = false;
        task.cancellation = null;
        if (activeQuery.current === task) { setCancelling(false); setQueryNotice(""); setError(`중단 요청에 실패했습니다: ${errorText(e)}`); }
      });
    }
    return task.cancellation;
  }

  function abandonQuery() {
    const task = activeQuery.current;
    if (task) { activeQuery.current = null; void requestCancellation(task); }
  }

  function resetActiveQuery() {
    statementRequest.current++;
    abandonQuery();
    queryGeneration.current++;
    setQuerying(false);
    setCancelling(false);
    setQueryNotice("");
    setResultComparison(null);
  }

  function cancelCurrentQuery() {
    const task = activeQuery.current;
    if (!task || task.cancelRequested) return;
    setCancelling(true); setQueryNotice("중단 요청 중입니다. 실행 결과를 확인하고 있습니다.");
    void requestCancellation(task);
  }

  function runQuery(query: string, scope: SqlHistoryScope, document?: SqlDocumentRange) {
    if (!sqlDraft || !query.trim()) return;
    if (queryPlan) editSqlQueryView(sqlDraft.id, { plan: null });
    void executeQuery({ kind: "sql", tabId: sqlDraft.id, sql: query, planSource: scope === "plan" ? sql : undefined, document }, 0, scope);
  }

  function runDocument(start: number, end: number) {
    runQuery(sql.slice(start, end), start === 0 && end === sql.length ? "document" : "selection", { source: sql, offset: start });
  }

  async function runCurrentStatement() {
    const editor = sqlEditor.current;
    if (!editor || !sqlDraft || querying) return;
    const request = ++statementRequest.current;
    const caret = editor.selectionDirection === "backward" ? editor.selectionStart : editor.selectionEnd;
    try {
      const statement = await call<string | null>("current_sql_statement", { sql, caret });
      if (request !== statementRequest.current) return;
      if (statement) runQuery(statement, "statement");
      else setError("커서를 실행할 SQL 문장 안에 두세요.");
    } catch (error) {
      if (request === statementRequest.current) setError(errorText(error));
    }
  }

  async function executeQuery(target: QueryTarget, page = 0, scope?: SqlHistoryScope) {
    if (!profileId || (target.kind === "sql" && target.tabId !== sqlDraft?.id)) return;
    statementRequest.current++;
    abandonQuery();
    const generation = ++queryGeneration.current;
    const task: ActiveQuery = { kind: target.kind, token: null, cancelRequested: false, cancellation: null };
    const finishHistory = scope && target.kind === "sql" ? historySession.start(profileId, "sqlite", scope, target.sql) : () => {};
    activeQuery.current = task;
    setQuerying(true); setCancelling(false); setQueryNotice(""); setError("");
    const planning = target.kind === "sql" && target.planSource !== undefined;
    if (!planning) {
      if (resultMode !== target.kind) setExportReport(null);
      setResultMode(target.kind);
      if (target.kind === "table" && target !== tableQueryResult?.target) setTableQueryResult(null);
    }
    try {
      task.token = await call<string>("prepare_query");
      if (task.cancelRequested || queryGeneration.current !== generation) await requestCancellation(task);
      const args = { token: task.token, profileId, page };
      const response = target.kind === "sql"
        ? await call<QueryOutcome>("run_query", { ...args, sql: target.sql, parameters: target.parameters, explain: planning, document: !!target.document })
        : await call<QueryOutcome>("run_object_query", { ...args, request: target.request });
      if (response.status === "parameters_required") finishHistory(null);
      else if (response.status === "completed") finishHistory({ status: "completed", displayedRows: response.result.rows.length });
      else if (response.status === "plan") finishHistory({ status: "planned" });
      else if (response.status === "batch") finishHistory({ status: response.stopped?.status ?? "completed",
        displayedRows: sumHistoryCounts(response.items.map(item => item.result.rows.length)),
        batch: { finished: response.items.length, total: response.total } });
      else finishHistory({ status: response.status });
      if (queryGeneration.current === generation) {
        if (response.status === "completed") {
          if (target.kind === "sql") {
            const result = { profileId, page: response.result, target: { ...target, document: undefined } };
            const batch = sqlView.batch;
            if (target.batchIndex !== undefined && batch) {
              const items = batch.items.map((item, index) => index === target.batchIndex ? result : item);
              editSqlQueryView(target.tabId, { batch: { ...batch, items } });
            } else editSqlQueryView(target.tabId, { result, batch: null, pinId: null });
          } else setTableQueryResult({ profileId, page: response.result, target });
          setQueryNotice(task.cancelRequested ? "중단 요청 전에 쿼리가 완료되었습니다." : "");
        } else if (response.status === "batch" && target.kind === "sql" && target.document) {
          const items = response.items.map((item, batchIndex) => ({
            profileId, page: item.result, target: {
              kind: "sql" as const, tabId: target.tabId, sql: target.sql.slice(item.start, item.end), batchIndex,
            },
          }));
          editSqlQueryView(target.tabId, { result: null, pinId: null, batch: {
            profileId, document: target.document, total: response.total, stopped: response.stopped, items, active: 0,
          } });
          if (task.cancelRequested && !response.stopped) setQueryNotice("중단 요청 전에 일괄 실행이 완료되었습니다.");
        } else if (response.status === "plan" && target.kind === "sql" && target.planSource !== undefined) {
          editSqlQueryView(target.tabId, { plan: { sql: target.planSource, data: response.plan } });
        } else if (response.status === "parameters_required" && target.kind === "sql") {
          if (!task.cancelRequested) setParameterRequest({ target, parameters: response.parameters, parameterScope: response.parameter_scope, scope });
          else setQueryNotice("쿼리 실행을 중단했습니다.");
        } else if (response.status === "cancelled") {
          setQueryNotice("쿼리가 중단되었습니다. 읽기 전용 연결이 닫혔습니다.");
        } else {
          setQueryNotice("쿼리 실행 시간 10초를 초과해 중단되었습니다. 조건을 줄여 다시 실행하세요.");
        }
      }
    } catch (e) {
      finishHistory({ status: "error" });
      if (queryGeneration.current === generation) { setQueryNotice(""); setError(errorText(e)); }
    }
    finally {
      if (activeQuery.current === task) activeQuery.current = null;
      if (queryGeneration.current === generation) { setQuerying(false); setCancelling(false); }
    }
  }

  function openModal(next: Modal) {
    const model = modelExitGuard.current;
    if (model && model.projectId === projectId && (next === "archiveProject" || next === "deleteProject")) {
      model.guard(() => openModal(next));
      return;
    }
    setFormError("");
    setName(next === "rename" ? project?.name ?? "" : next === "duplicateProject" && project ? `${project.name} 복사본` : "");
    setPath(""); setEnvironment("DEV"); setModal(next);
  }

  function duplicateSqliteProfile(id: string) {
    const source = profiles.find(item => item.id === id && item.project_id === projectId);
    if (!source) return;
    openModal("duplicateProfile");
    const peers = profiles.filter(item => item.project_id === source.project_id).map(item => item.name);
    setName(duplicateConnectionName(source.name, peers));
    setPath(source.path);
    setEnvironment(source.environment);
  }

  function applyLayout(next: WorkspaceLayout) {
    const tools = paneTools(next);
    setLoadedPages(current => tools.every(tool => current.has(tool)) ? current : new Set([...current, ...tools]));
    setLayout(next);
  }

  function openPage(next: WorkspacePage) {
    if (next === "workspace") setHistoryOpen(false);
    if (next !== page) applyLayout(replacePaneTool(layout, page, next));
  }

  function showTool(next: WorkspacePage) {
    if (!toolVisible(next)) openPage(next);
    else if (next === "workspace") setHistoryOpen(false);
  }

  function focusExplorerSearch() {
    setExplorerOpen(true);
    setFocusMode(false);
    requestAnimationFrame(() => {
      if (document.querySelector("dialog[open]")) return;
      const search = document.querySelector<HTMLInputElement>("#workspace-explorer input[type=search]");
      if (search) {
        search.focus();
        search.select();
      } else document.querySelector<HTMLElement>("#workspace-explorer .explorer-header-actions button")?.focus();
    });
  }

  function goToSession(row: SessionRow) {
    if (row.projectId !== undefined && row.projectId !== selectedProject.current) return;
    if (row.kind === "terminal") {
      if (!selectTerminal.current?.(row)) {
        setSessionNotice("터미널 탭이 닫혔습니다. 열린 세션 목록을 확인하세요.");
        return;
      }
      showTool("terminal");
      return;
    }
    const restored = row.kind === "resume" && !selectFiles.current && sftpResume?.profile_id === row.id
      && sftpResume.project_id === row.projectId;
    if (!restored && !selectFiles.current?.(row)) {
      setSessionNotice("파일 연결이 종료되었거나 작업 중입니다. 열린 세션 목록과 진행 중인 작업을 확인하세요.");
      return;
    }
    if (row.terminalId && toolVisible("terminal")) showTerminalFiles();
    else showTool("files");
  }

  function showTerminalFiles() {
    setLoadedPages(current => current.has("files") ? current : new Set([...current, "files"]));
    if (popup.layout) {
      popup.showFiles();
      return;
    }
    const id = ++nextSplit.current;
    setLayout(current => {
      const tools = paneTools(current);
      if (tools.includes("files") || !tools.includes("terminal")) return current;
      const pane = tools.length === 4
        ? splitPane(id, "stack", toolPane("terminal"), toolPane("files"))
        : { ...splitPane(id, "side", toolPane("files"), toolPane("terminal")), size: 36 };
      return editTool(current, tool => tool === "terminal" ? pane : toolPane(tool));
    });
  }

  function openTunnels() {
    setTunnelViewRequest(request => request + 1);
    showTool("network");
  }

  function changePaneTool(previous: WorkspacePage, next: WorkspacePage) {
    if (previous === next) return;
    if (next === "workspace" && !toolVisible(next)) setHistoryOpen(false);
    applyLayout(replacePaneTool(layout, previous, next));
  }

  function toggleFocusMode() {
    if (!focusMode && document.activeElement?.closest("#workspace-toolbar, #workspace-explorer, #workspace-status")) {
      focusToggle.current?.focus();
    }
    setFocusMode(current => !current);
  }

  function toggleSplit() {
    if (layout.kind === "split") {
      if (toolsInLayout.length === 2) lastPair.current = { direction: layout.direction, size: layout.size };
      applyLayout(toolPane(page));
      return;
    }
    const second = suggestedTools(tools, [page])[0];
    if (second === "workspace") setHistoryOpen(false);
    const pair = splitPane(++nextSplit.current, lastPair.current.direction, layout, toolPane(second));
    applyLayout({ ...pair, size: lastPair.current.size });
  }

  function addPane(target: WorkspacePage, direction: SplitDirection) {
    if (toolsInLayout.length >= 4) return;
    const next = suggestedTools(tools, toolsInLayout)[0];
    if (!next) return;
    if (next === "workspace") setHistoryOpen(false);
    const divider = splitPane(++nextSplit.current, direction, toolPane(target), toolPane(next));
    applyLayout(editTool(layout, tool => tool === target ? divider : toolPane(tool)));
  }

  function closePane(target: WorkspacePage) {
    const next = removePaneTool(layout, target);
    if (next) applyLayout(next);
  }

  function openGrid() {
    if (!toolVisible("workspace")) setHistoryOpen(false);
    const available = suggestedTools(tools, toolsInLayout);
    const [first, second, third, fourth] = [...toolsInLayout, ...available].slice(0, 4).map(toolPane);
    const top = splitPane(++nextSplit.current, "side", first, second);
    const bottom = splitPane(++nextSplit.current, "side", third, fourth);
    applyLayout(splitPane(++nextSplit.current, "stack", top, bottom));
  }

  function toolVisible(tool: WorkspacePage) {
    return (popup.layout ? paneTools(popup.layout) : toolsInLayout).includes(tool);
  }

  function clearQueryPresetRequest() {
    queryPresetGeneration.current++;
    setQueryPresetRequest(null);
  }

  function clearSqlScriptRequest() {
    sqlScriptGeneration.current++;
    setSqlScriptReveal(null);
  }

  function selectSqliteProfile(id: string) {
    clearQueryPresetRequest();
    clearSqlScriptRequest();
    setFavoriteObject(null);
    setPostgresObjectRequest(null);
    setNetworkObjectRequest(null);
    setSqliteSearchProfile(null);
    setNetworkProfile(null);
    setProfileId(id);
    if (id) addDatabaseTabs([{ engine: "sqlite", id }]);
    showTool("workspace");
  }

  function selectNetworkProfile(engine: NetworkEngine, id: string) {
    clearQueryPresetRequest();
    clearSqlScriptRequest();
    setFavoriteObject(null);
    setPostgresObjectRequest(null);
    setNetworkObjectRequest(null);
    setSqliteSearchProfile(null);
    setNetworkProfile({ engine, id });
    addDatabaseTabs([{ engine: folderEngines[engine], id }]);
    setHistoryOpen(false);
    showTool("workspace");
  }

  function lookupNetworkDatabase(target: DatabaseConnectionRef) {
    const saved = networkDatabases.get(target.id);
    return saved && folderEngines[saved.engine] === target.engine ? saved : undefined;
  }

  useEffect(() => {
    if (!desktop || !startupLoaded) return;
    let live = true;
    // The native launch request can be consumed once, even if React remounts effects.
    startupLink.current ??= call<WorkspaceLink | null>("take_startup_link");
    void startupLink.current.then(startup => {
      if (live && startup) setLinks({ startup });
    }).catch(() => { if (live) setLinks({ invalid: true }); });
    return () => { live = false; };
  }, [startupLoaded]);

  function approveLink(item: ApprovedLink) {
    const { kind, targetId } = item.link;
    const switching = projectId !== item.link.projectId;
    const leavesHistory = kind === "database" || kind === "project" || (switching && auditPosition.batchStart);
    if (leavesHistory && batchPanel.current?.hasPendingBatch) {
      throw new Error("백업 배치 작업을 마치거나 편집 내용을 템플릿으로 저장한 뒤 링크를 열어 주세요.");
    }
    if (switching || (kind === "database" && targetId !== profileId)) {
      if (gridEditExitGuard.current || (switching && networkEditGuards.current.size)) {
        throw new Error("저장하지 않은 데이터 변경이 있습니다. 편집을 마친 뒤 링크를 열어 주세요.");
      }
      if (localFileBusy.current || activeQuery.current || (switching && (networkBusy.current.size || Object.keys(queryActivities).length))) {
        throw new Error("진행 중인 작업이 있습니다. 작업이 끝난 뒤 링크를 열어 주세요.");
      }
    }
    if (!switching && kind === "database" && item.network) {
      const tab = databaseTabs.find(tab => tab.id === targetId);
      if (tab && (tab.engine !== item.engine || lookupNetworkDatabase(tab)?.profile.revision !== item.connectionRevision)) {
        throw new Error("열려 있는 탭의 연결 설정이 다릅니다. 기존 탭을 닫고 대상을 다시 확인하세요.");
      }
    }
    // resolveLink has just checked the current catalog twice. The window's
    // cached list may predate a project created or renamed in another window.
    const project = { id: item.link.projectId, name: item.projectName };
    setProjects(current => withReviewedItem(current, project));
    setLinks(null);
    setProjectId(item.link.projectId);
    setApprovedLink(item);
  }

  const revealLink = useEffectEvent((item: ApprovedLink) => {
    const { kind, targetId } = item.link;
    const { profile, ssh, network } = item;
    if (ssh) setSshProfiles(current => withReviewedItem(current, ssh));
    switch (kind) {
      case "project":
        setExplorerOpen(true);
        showTool("workspace");
        break;
      case "database":
        if (profile) {
          setProfiles(current => withReviewedItem(current, profile));
          selectSqliteProfile(profile.id);
        } else if (network) {
          // Reuse a live tab without replacing its session. New tabs stay
          // disconnected even if a previous group login was pending.
          if (networkDatabases.get(network.profile.id)?.profile.revision !== network.profile.revision) {
            switch (network.engine) {
              case "postgres": setPostgresProfiles(current => withReviewedItem(current, network.profile)); break;
              case "mysql": setMysqlProfiles(current => withReviewedItem(current, network.profile)); break;
              case "redis": setRedisProfiles(current => withReviewedItem(current, network.profile)); break;
              case "mongo": setMongoProfiles(current => withReviewedItem(current, network.profile)); break;
              case "sqlServer": setSqlServerProfiles(current => withReviewedItem(current, network.profile)); break;
              case "oracle": setOracleProfiles(current => withReviewedItem(current, network.profile)); break;
              case "snowflake": setSnowflakeProfiles(current => withReviewedItem(current, network.profile)); break;
            }
          }
          clearDatabaseLoginRequests(new Set([network.profile.id]));
          selectNetworkProfile(network.engine, network.profile.id);
        }
        break;
      case "ssh":
        if (item.ssh) openSavedSsh(item.ssh);
        break;
      case "model":
        setModelRequest({ projectId, projectName: item.projectName, id: targetId!, reviewed: item.model });
        showTool("models");
        break;
      case "dashboard":
        setDashboardProject({ id: projectId, initialId: targetId! });
        break;
      case "query":
        showSqlTemplates(null, null, "common", "", targetId!);
        break;
      case "backup":
        if (profile) setFavoritePlan({ projectId, profile });
        else if (network && network.engine !== "snowflake") setFavoritePlan(networkBackupPlan(network));
        break;
    }
    setApprovedLink(null);
  });
  useEffect(() => {
    if (!approvedLink) return;
    if (approvedLink.link.projectId !== projectId) { setApprovedLink(null); return; }
    // A project switch clears dialogs and connection tabs. Reveal the destination
    // only after that reset, so it cannot be opened in the previous project.
    if (databaseProject === projectId) revealLink(approvedLink);
  }, [approvedLink, projectId, databaseProject]);

  const revealRecoveredSql = useEffectEvent((target: NonNullable<typeof recoveryTarget>) => {
    if (target.engine === "sqlite") {
      selectSqliteProfile(target.profileId);
      setSqlEditorOpen(true);
      setHistoryOpen(false);
      requestAnimationFrame(() => sqlEditor.current?.focus({ preventScroll: true }));
    } else {
      selectNetworkProfile(networkEngines[target.engine], target.profileId);
      setSqlScriptReveal({ profileId: target.profileId, request: sqlScriptGeneration.current });
    }
    setRecoveryTarget(null);
  });
  useEffect(() => {
    if (!recoveryTarget) return;
    if (projectId !== recoveryTarget.projectId) { setRecoveryTarget(null); return; }
    if (databaseProject !== projectId) return;
    if (recoveryTarget.engine === "sqlite" ? profiles.some(item => item.id === recoveryTarget.profileId) : networkDatabases.has(recoveryTarget.profileId)) {
      revealRecoveredSql(recoveryTarget);
    }
  }, [recoveryTarget, projectId, databaseProject, profiles, networkDatabases]);

  function databaseTab(target: DatabaseConnectionRef, pinned = false): DatabaseConnectionTab | undefined {
    const name = target.engine === "sqlite" ? profiles.find(item => item.id === target.id && item.project_id === projectId)?.name
      : lookupNetworkDatabase(target)?.profile.settings.name;
    return name === undefined ? undefined : { ...target, name, pinned, status: databaseConnectionStatuses[target.id] };
  }

  function createDatabaseLink({ id, engine, name }: DatabaseConnectionTab) {
    if (engine === "sqlite") {
      setLinks({ fromTab: { kind: "database", projectId, id, engine, name } });
    } else {
      const current = lookupNetworkDatabase({ id, engine });
      if (current) setLinks({ fromTab: { kind: "database", projectId, id, engine, name, revision: current.profile.revision } });
    }
  }

  function clearDatabaseLoginRequests(ids: Set<string>) {
    setDatabaseLoginRequests(current => new Set([...current].filter(id => !ids.has(id))));
  }

  function requestDatabaseLogins(targets: DatabaseConnectionRef[]) {
    const ids = targets.filter(tab => tab.engine !== "sqlite").map(tab => tab.id);
    if (ids.length) setDatabaseLoginRequests(current => new Set([...current, ...ids]));
  }

  function removeDatabaseTabs(ids: Set<string>) {
    setDatabaseTabs(current => current.filter(tab => !ids.has(tab.id)));
    clearDatabaseLoginRequests(ids);
  }

  function forgetDatabaseTabs(ids: Set<string>) {
    removeDatabaseTabs(ids);
    setRecentDatabaseTabs(current => current.filter(tab => !ids.has(tab.id)));
  }

  function activateDatabaseTab(target: DatabaseConnectionRef) {
    if (target.engine === "sqlite") selectSqliteProfile(target.id);
    else {
      const saved = lookupNetworkDatabase(target);
      if (saved) selectNetworkProfile(saved.engine, target.id);
    }
  }

  function openDatabaseTab(target: DatabaseConnectionRef) {
    if (!databaseTab(target)) return;
    requestDatabaseLogins([target]);
    activateDatabaseTab(target);
  }

  function openDatabaseGroup(targets: DatabaseConnectionRef[]) {
    const available = targets.filter(target => databaseTab(target));
    if (available.length < 2) return;
    addDatabaseTabs(available);
    requestDatabaseLogins(available);
    activateDatabaseTab(available[0]);
  }

  function addDatabaseTabs(targets: DatabaseConnectionRef[]) {
    const incoming = new Set(targets.map(tab => tab.id));
    setDatabaseTabs(current => {
      const open = new Map(current.map(tab => [tab.id, tab]));
      for (const target of targets) {
        if (!open.has(target.id)) open.set(target.id, { ...target, pinned: false });
      }
      return open.size === current.length ? current : Array.from(open.values());
    });
    setRecentDatabaseTabs(current => current.some(tab => incoming.has(tab.id)) ? current.filter(tab => !incoming.has(tab.id)) : current);
    setDatabaseTabNotice("");
  }

  function closeDatabaseTabs(targets: DatabaseConnectionRef[]) {
    const ids = new Set(targets.map(tab => tab.id));
    if (!ids.size) return;
    if (targets.some(tab => networkBusy.current.has(tab.id) ||
        (tab.engine === "sqlite" && tab.id === profileId && localFileBusy.current))) {
      setDatabaseTabNotice("진행 중인 작업이 있습니다. 작업이 끝난 뒤 탭을 닫으세요.");
      return;
    }
    function close() {
      if (selectedProject.current !== projectId) return;
      setDatabaseTabNotice("");
      removeDatabaseTabs(ids);
      setRecentDatabaseTabs(current => [...targets.map(({ id, engine }) => ({ id, engine })), ...current.filter(tab => !ids.has(tab.id))]);
      if (ids.has(profileId)) setProfileId("");
      if (!activeDatabase || !ids.has(activeDatabase.id)) return;
      const index = connectionTabs.findIndex(tab => tab.id === activeDatabase.id);
      const next = connectionTabs.slice(index + 1).find(tab => !ids.has(tab.id)) ??
        connectionTabs.slice(0, index).reverse().find(tab => !ids.has(tab.id));
      if (next) activateDatabaseTab(next);
      else selectSqliteProfile("");
    }
    const guardedClose = targets.reduceRight((proceed, target) => {
      const guard = target.engine === "sqlite" && activeDatabase?.id === target.id ? gridEditExitGuard.current : networkEditGuards.current.get(target.id);
      return guard ? () => guard(proceed) : proceed;
    }, close);
    guardedClose();
  }

  const selectPostgresProfile = (id: string) => selectNetworkProfile("postgres", id);
  const selectRedisProfile = (id: string) => selectNetworkProfile("redis", id);
  const selectMysqlProfile = (id: string) => selectNetworkProfile("mysql", id);
  const selectMongoProfile = (id: string) => selectNetworkProfile("mongo", id);
  const selectSqlServerProfile = (id: string) => selectNetworkProfile("sqlServer", id);
  const selectOracleProfile = (id: string) => selectNetworkProfile("oracle", id);
  const selectSnowflakeProfile = (id: string) => selectNetworkProfile("snowflake", id);

  function openPostgresObject(target: PostgresFavorite) {
    selectPostgresProfile(target.profile_id);
    setPostgresObjectRequest({ ...target });
  }

  function openNetworkObject(target: NetworkObjectFavorite) {
    const engines = { sql_server: "sqlServer", oracle: "oracle", snowflake: "snowflake" } as const;
    const engine = target.kind === "native_relational_object" ? engines[target.engine] : target.kind === "mysql_object" ? "mysql" : "mongo";
    selectNetworkProfile(engine, target.profile_id);
    setNetworkObjectRequest({ ...target });
  }

  async function openQueryPreset(id: string) {
    const request = ++queryPresetGeneration.current;
    const current = () => selectedProject.current === projectId && queryPresetGeneration.current === request;
    setQueryPresetRequest(null);
    setQueryPresetError("");
    try {
      const shortcut = await call<QueryPresetShortcut>("resolve_query_preset_shortcut", { projectId, id });
      if (!current()) return;
      const { target } = shortcut;
      if (target.engine === "sqlite") {
        openPinnedObject(target.profile_id, target.object);
      } else {
        const address = { profile_id: target.profile_id, schema_name: target.schema, object_name: target.object };
        if (target.engine === "postgres") openPostgresObject({ kind: "postgres_object", ...address });
        else if (target.engine === "mysql") openNetworkObject({ kind: "mysql_object", ...address });
        else openNetworkObject({ kind: "native_relational_object", engine: target.engine, ...address });
      }
      setQueryPresetRequest({ shortcut, ready: false });
    } catch (cause) {
      if (current()) {
        setQueryPresetError(errorText(cause));
        void refreshFavorites();
      }
    }
  }

  function openCatalogObject(object: CatalogObject) {
    if (!availableCatalog) return;
    if (object.engine === "postgres") {
      openPostgresObject({ kind: "postgres_object", profile_id: availableCatalog.source.profileId, schema_name: object.schema, object_name: object.name });
    } else {
      setNetworkObjectRequest(null);
      setCatalogObjectRequest({ sessionId: availableCatalog.source.id, object });
      showTool("workspace");
    }
  }

  function savePostgresProfile(saved: PostgresProfile | null) {
    if (!postgresAction) return;
    const previous = "profile" in postgresAction ? postgresAction.profile.id : null;
    setPostgresProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]
      .sort((left, right) => left.settings.name.localeCompare(right.settings.name)));
    if (postgresAction.kind === "create" && saved) selectPostgresProfile(saved.id);
    if (previous === postgresId) setPostgresObjectRequest(null);
    if (!saved && previous) {
      removeSqlConnections(new Set([previous]));
      if (previous === postgresId) setNetworkProfile(null);
    }
    setPostgresAction(null);
  }

  function saveRedisProfile(saved: RedisProfile | null) {
    if (!redisAction) return;
    const previous = "profile" in redisAction ? redisAction.profile.id : null;
    setRedisProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]
      .sort((left, right) => left.settings.name.localeCompare(right.settings.name)));
    if (redisAction.kind === "create" && saved) selectRedisProfile(saved.id);
    if (!saved && previous) {
      forgetDatabaseTabs(new Set([previous]));
      if (previous === redisId) setNetworkProfile(null);
    }
    setRedisAction(null);
  }

  function saveMysqlProfile(saved: MysqlProfile | null) {
    if (!mysqlAction) return;
    const previous = "profile" in mysqlAction ? mysqlAction.profile.id : null;
    setMysqlProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]
      .sort((left, right) => left.settings.name.localeCompare(right.settings.name)));
    if (mysqlAction.kind === "create" && saved) selectMysqlProfile(saved.id);
    if (!saved && previous) {
      removeSqlConnections(new Set([previous]));
      if (previous === mysqlId) setNetworkProfile(null);
    }
    setMysqlAction(null);
  }

  function saveMongoProfile(saved: MongoProfile | null) {
    if (!mongoAction) return;
    const previous = "profile" in mongoAction ? mongoAction.profile.id : null;
    setMongoProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]);
    if (mongoAction.kind === "create" && saved) selectMongoProfile(saved.id);
    if (!saved && previous) {
      forgetDatabaseTabs(new Set([previous]));
      if (previous === mongoId) setNetworkProfile(null);
    }
    setMongoAction(null);
  }

  function saveSqlServerProfile(saved: SqlServerProfile | null) {
    if (!sqlServerAction) return;
    const previous = "profile" in sqlServerAction ? sqlServerAction.profile.id : null;
    setSqlServerProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]);
    if (sqlServerAction.kind === "create" && saved) selectSqlServerProfile(saved.id);
    if (!saved && previous) {
      removeSqlConnections(new Set([previous]));
      if (previous === sqlServerId) setNetworkProfile(null);
    }
    setSqlServerAction(null);
  }

  function saveOracleProfile(saved: OracleProfile | null) {
    if (!oracleAction) return;
    const previous = "profile" in oracleAction ? oracleAction.profile.id : null;
    setOracleProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]);
    if (oracleAction.kind === "create" && saved) selectOracleProfile(saved.id);
    if (!saved && previous) {
      removeSqlConnections(new Set([previous]));
      if (previous === oracleId) setNetworkProfile(null);
    }
    setOracleAction(null);
  }

  function saveSnowflakeProfile(saved: SnowflakeProfile | null) {
    if (!snowflakeAction) return;
    const previous = "profile" in snowflakeAction ? snowflakeAction.profile.id : null;
    setSnowflakeProfiles(current => [...current.filter(item => item.id !== previous), ...(saved ? [saved] : [])]);
    if (snowflakeAction.kind === "create" && saved) selectSnowflakeProfile(saved.id);
    if (!saved && previous) {
      removeSqlConnections(new Set([previous]));
      if (previous === snowflakeId) setNetworkProfile(null);
    }
    setSnowflakeAction(null);
  }

  function openSavedSsh(item: SshProfile) {
    setTerminalRequest({ profile: item, sequence: ++terminalRequestSequence.current });
    showTool("terminal");
  }

  function openSshGroup(ids: string[]) {
    const selected = new Set(ids);
    const profiles = sshProfiles.filter(item => item.project_id === projectId && selected.has(item.id));
    if (profiles.length < 2) return;
    setTerminalRequest({ group: { projectId, profiles }, sequence: ++terminalRequestSequence.current });
    showTool("terminal");
  }

  function runExplorerProjectAction(action: ExplorerProjectAction) {
    if (action === "archived") setArchivedProjectsOpen(true);
    else if (action === "copy") setWorkspaceCopyOpen(true);
    else {
      const modals = { create: "project", rename: "rename", duplicate: "duplicateProject", archive: "archiveProject", delete: "deleteProject" } as const;
      openModal(modals[action]);
    }
  }

  function runExplorerSshAction(action: ExplorerSshAction, item?: SshProfile) {
    if (action === "import" || action === "export") setSshExchange({ mode: action });
    else if (action === "refresh") {
      if (projectId) void reloadSshProfiles(projectId).catch(error => setError(errorText(error)));
    } else if (action === "duplicate") {
      if (!item) return;
      const peers = sshProfiles.filter(profile => profile.project_id === item.project_id).map(profile => profile.name);
      const { host, port, username, environment } = item;
      setSshProfileDialog({ mode: "duplicate", initial: { host, port, username, environment, name: duplicateConnectionName(item.name, peers) } });
    } else setSshProfileDialog({ mode: action, profile: item });
  }

  function quickConnectMatches(target: QuickTarget) {
    function match(id: string, name: string, environment: string, open: () => void) {
      return { id, name, environment, open: () => { setQuickConnectOpen(false); open(); } };
    }
    switch (target.kind) {
      case "ssh":
      case "sftp":
        return sshProfiles.filter(item => item.project_id === projectId && matchesNetworkAddress(target, item))
          .map(item => match(item.id, item.name, item.environment, () => {
            if (target.kind === "ssh") openSavedSsh(item);
            else openQuickSftp({ address: target, profile: item });
          }));
      case "sqlite":
        return profiles.filter(item => item.project_id === projectId && displayPath(item.path) === target.path)
          .map(item => match(item.id, item.name, item.environment, () => selectSqliteProfile(item.id)));
      case "ftp":
      case "rdp":
        return [];
      default:
        return Array.from(networkDatabases.values()).filter(item => matchesQuickDatabase(target, item))
          .map(({ engine, profile }) => match(profile.id, profile.settings.name, profile.settings.environment,
            () => selectNetworkProfile(engine, profile.id)));
    }
  }

  function matchesQuickDatabase(target: QuickDatabaseTarget, saved: NetworkDatabase) {
    if (target.kind !== saved.engine) return false;
    const { settings } = saved.profile;
    if (target.kind === "mongo") return "uri" in settings && matchesMongoAddress(target, settings);
    if (target.kind === "snowflake") {
      return "warehouse" in settings && target.host === settings.host && (!target.database || target.database === settings.database);
    }
    if (!("port" in settings) || !matchesNetworkAddress(target, settings)) return false;
    if (target.kind === "oracle") {
      return "service" in settings && (!target.transport || target.transport === settings.transport)
        && (!target.service || (settings.target === "service_name" && target.service === settings.service));
    }
    if (target.kind === "redis") {
      return "tls" in settings && (target.tls === undefined || target.tls === settings.tls)
        && (target.database === null || target.database === settings.database);
    }
    return "database" in settings && (!target.database || target.database === settings.database);
  }

  function openQuickTarget(target: QuickTarget, saveSsh: boolean) {
    setQuickConnectOpen(false);
    if (target.kind === "ssh") {
      if (saveSsh) setSshProfileDialog({ mode: "create", initial: target });
      else {
        setTerminalRequest({ target, sequence: ++terminalRequestSequence.current });
        showTool("terminal");
      }
    } else if (target.kind === "sftp") {
      openQuickSftp({ address: target });
    } else if (target.kind === "ftp") {
      setFtpTarget(target);
      showTool("files");
    } else if (target.kind === "rdp") {
      setRdpTarget(target);
      showTool("rdp");
    } else if (target.kind === "sqlite") {
      openModal("profile");
      setName(target.name);
      setPath(target.path);
    } else {
      openQuickDatabaseDraft(target);
    }
  }

  function openQuickSftp(request: SftpOpenRequest) {
    setSftpTarget(request);
    showTool("files");
  }

  function openQuickDatabaseDraft(target: QuickDatabaseTarget) {
    if (target.kind === "mongo") {
      const name = mongoAddress(target.uri).split(",")[0].slice(0, 80);
      setMongoAction({ kind: "create", initial: { name, uri: target.uri, username: target.username || null } });
      return;
    }
    const { host } = target;
    const location = "service" in target ? target.service : target.database;
    const name = (typeof location === "string" && location ? location : host).slice(0, 80);
    if (target.kind === "snowflake") {
      setSnowflakeAction({ kind: "create", initial: { name, host, database: target.database } });
      return;
    }
    const { port, username } = target;
    const initial = { name, host, port, username };
    switch (target.kind) {
      case "postgres":
        setPostgresAction({ kind: "create", initial: { ...initial, database: target.database } });
        break;
      case "mysql":
        setMysqlAction({ kind: "create", initial: { ...initial, database: target.database || null } });
        break;
      case "sqlServer":
        setSqlServerAction({ kind: "create", initial: { ...initial, username: username || null,
          ...(target.database ? { database: target.database } : {}) } });
        break;
      case "oracle":
        setOracleAction({ kind: "create", initial: { ...initial, service: target.service,
          ...(target.transport ? { transport: target.transport } : {}) } });
        break;
      case "redis":
        setRedisAction({ kind: "create", initial: { ...initial, database: target.database ?? 0,
          ...(target.tls === undefined ? {} : { tls: target.tls }) } });
        break;
    }
  }

  function showHistory(location?: AuditLocation, batchStart?: BackupBatchStart, edits = false) {
    showTool("workspace");
    setAuditPosition(current => ({ location, batchStart, edits, request: current.request + 1 }));
    setHistoryOpen(true);
  }

  function showBackupHistory() {
    showTool("workspace");
    // Switch the existing history panel in place so a draft batch is not discarded.
    setAuditPosition(current => historyOpen ? { ...current, backupRequest: (current.backupRequest ?? 0) + 1 }
      : { request: current.request + 1, backupRequest: 1 });
    setHistoryOpen(true);
  }

  function openBackupTemplates(location: BackupBatchTemplateLocation | null = null) {
    if (batchPanel.current && toolVisible("workspace")) batchPanel.current.openTemplates(location);
    else showHistory(undefined, { kind: "template", location });
  }

  async function openProjectItem(item: ProjectItem) {
    if (!project || selectedProject.current !== projectId) return;
    const request = ++favoriteTaskRequest.current;
    switch (item.kind) {
      case "model":
        setModelRequest({ projectId, projectName: project.name, id: item.id });
        showTool("models");
        return;
      case "dashboard":
        setDashboardProject({ id: projectId, initialId: item.id });
        return;
      case "query":
        openSqlTemplates(item.id);
        return;
      case "backup": {
        const current = () => selectedProject.current === projectId && favoriteTaskRequest.current === request;
        setFavoriteTaskError(null);
        try {
          const plans = await call<ProjectBackupPlan[]>("list_project_backup_plans", { projectId });
          if (!current()) return;
          checkProjectPlan(projectId, item, plans);
          const plan = await loadBackupPlanTarget(projectId, item.id, item.engine);
          if (plan.profile.name !== item.name || plan.profile.environment !== item.environment) {
            throw new Error("연결이 변경되었습니다. 목록에서 다시 선택하세요.");
          }
          if (current()) setFavoritePlan(plan);
        } catch (cause) {
          if (!current()) return;
          setFavoriteTaskError({ projectId, title: "백업 계획", message: errorText(cause) });
          notifyProjectItemChange("backup");
        }
      }
    }
  }

  async function openTaskFavorite(target: TaskFavoriteTarget, scope: FavoriteScope) {
    const request = ++favoriteTaskRequest.current;
    const current = () => selectedProject.current === projectId && favoriteTaskRequest.current === request;
    setFavoriteTaskError(null);
    try {
      const detail = await call<TaskFavoriteDetails>("resolve_workspace_task_favorite", { projectId, scope, target });
      if (!current()) return;
      if (target.kind === "backup_batch_template" && detail.revision !== undefined) {
        openBackupTemplates({ id: target.template_id, revision: detail.revision });
      } else if (target.kind === "backup_plan" && detail.engine) {
        const plan = await loadBackupPlanTarget(projectId, target.profile_id, detail.engine);
        if (current()) setFavoritePlan(plan);
      } else throw new Error("백업 즐겨찾기 대상을 확인할 수 없습니다.");
    } catch (cause) {
      if (!current()) return;
      setFavoriteTaskError({ projectId, message: errorText(cause) });
      void refreshFavorites();
    }
  }

  async function openSqlScript(scriptId: string, scope: FavoriteScope) {
    if (!project) return;
    const request = ++sqlScriptGeneration.current;
    const current = () => selectedProject.current === projectId && sqlScriptGeneration.current === request;
    setSqlScriptError("");
    try {
      const opened = await call<{ detail: SqlScriptFavoriteDetails; path: string; document: SqlDocument }>(
        "open_sql_script_favorite", { projectId, scriptId, scope });
      if (!current()) return;
      const { engine, profile_id: profileId, profile_name: profileName } = opened.detail;
      const target = { profileId, profileName, projectId, projectName: project.name };
      if (engine === "sqlite") {
        selectSqliteProfile(profileId);
        setSqlEditorOpen(true);
        resetSqlView();
        sqlFocusRequest.current = "sql-editor";
      } else {
        selectNetworkProfile(engine === "sql_server" ? "sqlServer" : engine, profileId);
        setSqlScriptReveal({ profileId, request });
      }
      editSqlTabs(target, group => addSqlTab(group, target, opened.document, { path: opened.path }));
    } catch (cause) {
      if (current()) setSqlScriptError(errorText(cause));
    }
  }

  function newDatabaseChoices() {
    return databaseChoices(desktop, {
      sqlite: () => openModal("profile"),
      postgres: () => setPostgresAction({ kind: "create" }),
      mysql: () => setMysqlAction({ kind: "create" }),
      redis: () => setRedisAction({ kind: "create" }),
      mongo: () => setMongoAction({ kind: "create" }),
      sqlServer: () => setSqlServerAction({ kind: "create" }),
      oracle: () => setOracleAction({ kind: "create" }),
      snowflake: () => setSnowflakeAction({ kind: "create" }),
    });
  }

  function workspaceCommands(): WorkspaceCommand[] {
    const commands: WorkspaceCommand[] = workspaceTools.filter(tool => desktop || !("native" in tool)).map(tool => ({
      id: `tool:${tool.id}`, title: tool.label, group: "도구", detail: shortcuts[tool.id], keywords: tool.keywords, Icon: tool.Icon, run: () => openPage(tool.id),
    }));
    if (!focusMode) commands.push({
      id: "toggle:explorer", title: explorerOpen ? "탐색기 접기" : "탐색기 펼치기", group: "작업",
      detail: shortcuts.explorer, keywords: "explorer sidebar", Icon: explorerOpen ? PanelLeftClose : PanelLeftOpen, run: () => setExplorerOpen(open => !open),
    });
    commands.push({
      id: "open:explorer-search", title: "탐색기 검색", group: "작업",
      detail: shortcuts.explorerSearch, keywords: "연결 세션 explorer search", Icon: Search, run: focusExplorerSearch,
    });
    commands.push({
      id: "toggle:focus", title: focusMode ? "집중 모드 끄기" : "집중 모드 켜기", group: "작업",
      detail: shortcuts.focus, keywords: "focus mode", Icon: Focus, run: toggleFocusMode,
    });
    commands.push({
      id: "open:appearance", title: "화면 설정", group: "작업", keywords: "테마 라이트 다크 밀도 컴팩트 theme density appearance",
      detail: shortcuts.settings, Icon: Settings, run: () => setAppearanceSection("general"),
    });
    commands.push({
      id: "open:shortcuts", title: "키보드 단축키", group: "작업", keywords: "도움말 검색 변경 설정 keyboard shortcuts keys help",
      detail: shortcuts.shortcuts, Icon: Keyboard, run: () => setShortcutsOpen(true),
    });
    if (desktop) {
      commands.push(
        { id: "open:operations", title: "작업 현황", group: "작업", keywords: "세션 연결 터널 전송 쿼리 예약 백업 모니터 operations activity monitor", Icon: Activity, run: () => setOperations("workspace") },
        { id: "open:backup-history", title: "백업 실행 기록", group: "작업", keywords: "예약 결과 이력 backup history", Icon: History, run: showBackupHistory },
        { id: "open:diagnostic-journal", title: "진단 기록", group: "작업", keywords: "연결 테스트 오류 로그 서버 SSH SFTP DB 네트워크 JSON diagnostics logs report", Icon: History, run: () => setDiagnosticsOpen(true) },
        { id: "open:quick-terminal", title: "빠른 터미널", group: "작업", detail: shortcuts.quickTerminal, keywords: "팝업 트레이 항상 위 quick terminal popup", Icon: TerminalSquare,
          run: () => requestAnimationFrame(() => void popup.request("open")) },
        { id: "open:terminal-appearance", title: "터미널 화면 설정", group: "작업", keywords: "글꼴 글자 크기 색상표 커서 스크롤백 terminal font cursor scrollback", Icon: TerminalSquare, run: () => setAppearanceSection("terminal") },
        { id: "open:tool-preferences", title: "작업 도구 설정", group: "작업", detail: "화면 설정", keywords: "도구 모음 순서 숨김 더보기 시작 도구 toolbar startup", Icon: PanelsTopLeft, run: () => setAppearanceSection("tools") },
        { id: "open:workspace-profile", title: "작업 공간 프로필", group: "작업", detail: "화면 설정", keywords: "앱 표시 이름 로고 시작 메시지 profile logo", Icon: Layers3, run: () => setAppearanceSection("profile") },
        { id: "open:column-mask", title: "열 마스킹", group: "작업", detail: "화면 설정", keywords: "개인정보 가리기 보호 데이터베이스 열 이름 column mask privacy", Icon: ShieldCheck, run: () => setAppearanceSection("mask") },
        { id: "open:terminal-snippets", title: "터미널 명령 스니펫", group: "작업", keywords: "명령어 템플릿 변수 terminal command snippets", Icon: TerminalSquare, run: () => {
          showTool("terminal");
          setSnippetsOpen(true);
        } },
        { id: "open:workspace-link", title: "작업 공간 링크", group: "작업", keywords: "링크 만들기 열기 복사 바로가기 stackport:// url uri link", Icon: Link2, run: () => setLinks({}) },
        { id: "open:quick-connect", title: "빠른 연결", group: "작업", detail: shortcuts.quickConnect, keywords: "quick connect 주소 ssh sftp rdp postgres sqlite mysql mariadb redis mongodb sql server oracle snowflake", Icon: Plug, run: () => setQuickConnectOpen(true) },
        { id: "open:sql-recovery", title: "SQL 초안 복구", group: "작업", keywords: "자동 저장 recovery autosave", Icon: History, run: () => setSqlRecoveryOpen(true) },
        { id: "open:sftp-recovery", title: "SFTP 초안 복구", group: "작업", keywords: "원격 파일 자동 저장 recovery autosave", Icon: History, run: () => {
          showTool("files");
          setSftpRecoveryOpen(true);
        } },
        { id: "open:history", title: "작업 기록", group: "작업", keywords: "audit history", Icon: History, run: showHistory },
        { id: "open:edit-history", title: "행 편집 기록", group: "작업", keywords: "SQL 변경 커밋 롤백 edit history commit rollback", Icon: History, run: () => showHistory(undefined, undefined, true) },
        { id: "open:backup-templates", title: "백업 배치 템플릿", group: "작업", keywords: "backup batch templates 가져오기", Icon: LayoutTemplate, run: () => openBackupTemplates() },
        { id: "toggle:split", title: layout.kind === "split" ? "화면 분할 해제" : "화면 분할", group: "작업", keywords: "split pane", Icon: PanelsTopLeft, run: toggleSplit },
        { id: "create:project", title: "새 프로젝트", group: "작업", Icon: Plus, run: () => openModal("project") },
        { id: "open:archived", title: "보관된 프로젝트", group: "작업", Icon: Archive, run: () => setArchivedProjectsOpen(true) },
      );
    }
    if (project) {
      commands.push(
        { id: "create:database", title: "데이터베이스 연결 추가", group: "작업", keywords: "db database", Icon: Database, run: () => setDatabasePicker(true) },
        ...newDatabaseChoices().map(({ key, name, keywords, Icon, open }) => ({
          id: `create:${key === "sqlServer" ? "sql-server" : key}`, title: `${key === "mysql" ? "MySQL 계열" : name} 연결 추가`,
          group: "작업", keywords, Icon, run: open,
        })),
        { id: "create:ssh", title: "SSH 연결 추가", group: "작업", Icon: TerminalSquare, run: () => setSshProfileDialog({ mode: "create" }) },
      );
      if (desktop) commands.push(
        { id: "import:database-connections", title: "데이터베이스 연결 가져오기", group: "작업", Icon: FileUp, run: () => setDatabaseExchange({ mode: "import" }) },
        { id: "export:database-connections", title: "데이터베이스 연결 내보내기", group: "작업", Icon: FileDown, run: () => setDatabaseExchange({ mode: "export" }) },
      );
      if (desktop) commands.push({ id: "open:dashboards", title: "저장한 대시보드", group: "작업",
        keywords: "BI dashboard 차트 데이터 분석", Icon: ChartNoAxesCombined, run: () => setDashboardProject({ id: projectId }) });
      if (desktop) commands.push({ id: "open:sql-templates", title: "SQL 템플릿", group: "작업",
        keywords: "query templates snippets favorites", Icon: FileCode2, run: openSqlTemplates });
      for (const preset of queryPresetCatalog.data ?? []) commands.push({
        id: workspaceTargetCommandId({ kind: "query_preset", preset_id: preset.id }), title: preset.name, group: "저장된 조회 조건",
        detail: queryPresetDescription(preset), keywords: "저장 쿼리 saved query preset filter sort", Icon: FileCode2,
        run: () => void openQueryPreset(preset.id),
      });
    }
    for (const item of projects) commands.push({
      id: `project:${item.id}`, title: item.name, group: "프로젝트",
      Icon: FolderOpen, run: () => setProjectId(item.id),
    });
    for (const item of profiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "sqlite", profile_id: item.id }), title: item.name, group: "SQLite 연결", detail: item.environment,
      Icon: Database, run: () => selectSqliteProfile(item.id),
    });
    for (const item of postgresProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "postgres", profile_id: item.id }), title: item.settings.name, group: "PostgreSQL 연결", detail: item.settings.environment,
      Icon: Database, run: () => selectPostgresProfile(item.id),
    });
    for (const item of redisProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "redis", profile_id: item.id }), title: item.settings.name, group: "Redis 연결", detail: `DB ${item.settings.database} · ${item.settings.environment}`,
      Icon: Database, run: () => selectRedisProfile(item.id),
    });
    for (const item of mysqlProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "mysql", profile_id: item.id }), title: item.settings.name, group: "MySQL 계열 연결", detail: `${item.settings.host} · ${item.settings.environment}`,
      Icon: Database, run: () => selectMysqlProfile(item.id),
    });
    for (const item of mongoProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "mongodb", profile_id: item.id }), title: item.settings.name, group: "MongoDB 연결", detail: `${mongoAddress(item.settings.uri)} · ${item.settings.environment}`,
      Icon: Database, run: () => selectMongoProfile(item.id),
    });
    for (const item of sqlServerProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "sql_server", profile_id: item.id }), title: item.settings.name, group: "SQL Server 연결",
      detail: `${networkAddressText(item.settings)} / ${item.settings.database} · ${item.settings.environment}`,
      Icon: Database, run: () => selectSqlServerProfile(item.id),
    });
    for (const item of oracleProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "oracle", profile_id: item.id }), title: item.settings.name, group: "Oracle Database 연결",
      detail: `${networkAddressText(item.settings)} / ${item.settings.service} · ${item.settings.environment}`,
      Icon: Database, run: () => selectOracleProfile(item.id),
    });
    for (const item of snowflakeProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "snowflake", profile_id: item.id }), title: item.settings.name, group: "Snowflake 연결",
      detail: `${item.settings.host} / ${item.settings.database} · ${item.settings.environment}`,
      Icon: Database, run: () => selectSnowflakeProfile(item.id),
    });
    for (const item of sshProfiles.filter(item => item.project_id === projectId)) commands.push({
      id: workspaceTargetCommandId({ kind: "ssh", profile_id: item.id }), title: item.name, group: "SSH 연결", detail: item.environment,
      Icon: TerminalSquare, run: () => openSavedSsh(item),
    });
    if (desktop && historyTarget) commands.push({ id: "open:sql-history", title: "최근 SQL", group: "작업",
      detail: historyTarget.profileName, keywords: "실행 기록 원문 보관 query history recent sql", Icon: History, run: openSqlHistory });
    if (desktop && profile && sqliteWorkspace) commands.push({ id: "open:sql-builder", title: "쿼리 빌더", group: "작업",
      keywords: "query builder join group select sql", Icon: Table2, run: openSqlBuilder });
    if (desktop && profile && sqliteWorkspace) commands.push({ id: "open:schema-diagram", title: "SQLite 관계도", group: "작업",
      keywords: "erd schema diagram foreign key 외래 키", Icon: Workflow, run: () => setDiagramProfile(profile.id) });
    if (desktop && profile && sqliteWorkspace) commands.push({ id: "open:schema-document", title: "SQLite 데이터 사전", group: "작업",
      keywords: "schema data dictionary markdown html 구조 문서", Icon: FileDown,
      run: () => setSchemaDocumentRequest({ profileId: profile.id, object: selectedObject?.name ?? null }) });
    if (desktop && profile && sqliteWorkspace) commands.push({ id: "open:schema-comparison", title: "SQLite 스키마 비교", group: "작업",
      keywords: "schema compare diff 구조 차이", Icon: ArrowLeftRight, run: () => setSchemaComparisonSource(profile.id) });
    if (desktop && profile && sqliteWorkspace) commands.push({ id: "open:sqlite-data-comparison", title: "SQLite 데이터 비교", group: "작업",
      keywords: "data compare sync diff 행 동기화", Icon: ArrowLeftRight, run: () => setDataComparisonSource(profile.id) });
    if (profile?.project_id === projectId && !loading) {
      for (const item of objects) commands.push({
        id: workspaceTargetCommandId({ kind: "sqlite_object", profile_id: profile.id, object_name: item.name }), title: item.name, group: item.kind === "view" ? "뷰" : "테이블",
        detail: profile.name, keywords: `sqlite ${item.kind}`, Icon: Table2, run: () => openObject(item),
      });
    }
    return commands;
  }

  function runWorkspaceCommand(command: WorkspaceCommand) {
    setPaletteOpen(false);
    setRecentCommands(current => [command.id, ...current.filter(id => id !== command.id)].slice(0, 12));
    command.run();
  }

  async function submitForm(event: React.FormEvent) {
    event.preventDefault();
    if (modalSaving.current) return;
    modalSaving.current = true;
    setSaving(true); setFormError("");
    try {
      if (modal === "project") {
        const created = await call<Project>("create_project", { name });
        await reloadProjects(created.id);
      } else if (modal === "duplicateProject" && project) {
        const duplicate = await call<Project>("duplicate_project", { source: project.id, name });
        await reloadProjects(duplicate.id);
      } else if (modal === "archiveProject" && project) {
        await call("archive_project", { id: project.id });
        await reloadProjects();
      } else if (modal === "rename" && project) {
        await call("rename_project", { id: project.id, name });
        await reloadProjects(project.id);
      } else if (sqliteProfileForm && project) {
        const created = await call<Profile>("create_sqlite_profile", { projectId: project.id, name, path, environment });
        if (modal === "duplicateProfile") {
          if (selectedProject.current === project.id) setProfiles(current => [...current, created]);
        } else {
          await reloadProfiles(project.id, created.id);
          if (selectedProject.current === project.id) selectSqliteProfile(created.id);
        }
      } else if (modal === "deleteProject" && project) {
        await call("delete_project", { id: project.id });
        const removedProfiles = Object.entries(sqlTabSets).filter(([, group]) => group.tabs[0]?.projectId === project.id).map(([id]) => id);
        removeSqlConnections(new Set([...removedProfiles, ...profiles.map(item => item.id), ...networkDatabases.keys()]));
        await reloadProjects();
      } else if (modal === "deleteProfile" && project && profile) {
        await call("delete_profile", { id: profile.id });
        removeSqlConnections(new Set([profile.id]));
        await reloadProfiles(project.id, "");
      } else if (modal === "backup" && profile) {
        const report = await call<BackupReport>("backup_sqlite", { profileId: profile.id, destination: path });
        setBackupReport(report);
      }
      setModal(null);
    } catch (e) { setFormError(errorText(e)); }
    finally { modalSaving.current = false; setSaving(false); }
  }

  const primaryKeys = objectDetails?.columns.filter(column => column.primary_key_position > 0).sort((a, b) => a.primary_key_position - b.primary_key_position) ?? [];
  const resultForObject = selectedObject && (
    executedQuery?.kind === "table" ? executedQuery.request.object === selectedObject.name
      : executedQuery?.kind === "sql" && executedQuery.sql === objectSelectSql(selectedObject.name) && sql === executedQuery.sql
  );
  const maskedColumns = new Set(result?.masked_columns);
  const canEditRows = Boolean(!pinned && profile && selectedObject?.kind === "table" && objectDetails && primaryKeys.length && result && resultForObject && !maskedColumns.size);
  const tableLayoutTarget = profile && resultForObject && result && !pinned && executedQuery?.kind === "table"
    ? { engine: "sqlite" as const, profile: profile.id, object: executedQuery.request.object } : null;
  const rowChangeTable = canEditRows && tableLayoutTarget && !objectDetails?.columns.some(column => column.hidden !== 0)
    ? tableLayoutTarget.object : null;
  const currentRowReport = rowReport && tableLayoutTarget?.profile === rowReport.profile && tableLayoutTarget.object === rowReport.table
    ? rowReport.result : null;
  const currentPasteReport = pasteReport && tableLayoutTarget?.profile === pasteReport.profile && tableLayoutTarget.object === pasteReport.table
    ? pasteReport.result : null;
  const tableLayoutKey = tableLayoutTarget ? JSON.stringify([tableLayoutTarget.profile, tableLayoutTarget.object]) : null;
  const sqliteGrid = useGridLayout(tableLayoutTarget);
  const sourceColumns = new Map(result?.columns.map((name, index) => [name, index]));
  const displayColumns = tableLayoutTarget && result ? visibleColumns(result.columns, sqliteGrid.layout.active)
    .map(column => ({ name: column.name, index: sourceColumns.get(column.name)!, pinned: column.pinned, format: column.format }))
    : result?.columns.map((name, index) => ({ name, index, pinned: false, format: rawCellFormat })) ?? [];
  const declaredTypes = new Map(tableLayoutTarget && sqliteGrid.layout.typeColors
    ? objectDetails?.columns.map(column => [column.name, column.declared_type]) : undefined);
  const rowSelection = useGridRowSelection(result, result?.rows.length ?? 0);
  const gridFind = useGridFind();
  const rowNumberWidth = rowSelection.active ? 76 : 50;
  const relationTable = selectedObject?.kind === "table" ? tableLayoutTarget : null;
  const actionWidth = (canEditRows ? 96 : 24) + (relationTable ? 36 : 0);
  const sqliteGeometry = tableLayoutTarget && gridGeometry(displayColumns.map(column => column.name), sqliteGrid.layout.active,
    displayColumns.filter(column => column.pinned).length, rowNumberWidth + (canEditRows || relationTable ? actionWidth : 0));
  function closeSqliteLayout() {
    setSqliteLayoutDialog(null);
    requestAnimationFrame(() => sqliteLayoutButton.current?.focus());
  }
  function openRowChange(change: Extract<RowChangeRequest, { engine: "sqlite" }>["change"], trigger: HTMLButtonElement) {
    if (!profile || !rowChangeTable) return;
    rowChangeTrigger.current = trigger;
    setRowReport(null);
    setPasteReport(null);
    setRowChange({ engine: "sqlite", profileId: profile.id, profileName: profile.name, location: displayPath(profile.path),
      environment: profile.environment, table: rowChangeTable, change });
  }
  function closeRowChange(applied = false) {
    const trigger = rowChangeTrigger.current;
    setRowChange(null);
    requestAnimationFrame(() => {
      if (trigger?.isConnected && !applied) trigger.focus();
      else rowAddButton.current?.focus();
    });
  }
  function openRowBatch(trigger: HTMLButtonElement, source: GridPasteRequest["source"]) {
    if (!profile || !rowChangeTable) return;
    rowChangeTrigger.current = trigger;
    setRowReport(null);
    setPasteReport(null);
    setEditReport(null);
    setPasteRequest({ engine: "sqlite", source, profileId: profile.id, profileName: profile.name, location: displayPath(profile.path),
      environment: profile.environment, table: rowChangeTable });
  }
  function closeRowPaste() {
    const trigger = rowChangeTrigger.current;
    setPasteRequest(null);
    requestAnimationFrame(() => {
      if (trigger?.isConnected && !trigger.disabled) trigger.focus();
      else sqliteLayoutButton.current?.focus();
    });
  }
  const editUnavailableReason = !pinned && selectedObject && objectDetails && result && !canEditRows
    ? maskedColumns.size && resultForObject ? "마스킹한 열이 있어 이 표는 읽기 전용입니다."
      : selectedObject.kind !== "table" ? "뷰는 편집할 수 없습니다."
      : !primaryKeys.length ? "기본 키가 없는 테이블은 편집할 수 없습니다."
      : "행 편집은 선택한 테이블의 조회 결과에서 사용할 수 있습니다."
    : null;
  function keysForRow(row: Cell[]): EditKey[] | null {
    if (!result || !canEditRows) return null;
    const keys: EditKey[] = [];
    for (const column of primaryKeys) {
      const index = result.columns.indexOf(column.name);
      const cell = row[index];
      if (index < 0 || !cell || cell.truncated || cell.lossy_text || !["integer", "real", "text"].includes(cell.kind)) return null;
      keys.push({ name: column.name, kind: cell.kind, value: cell.display });
    }
    return keys;
  }
  const selectedRowsForEdit = result && rowSelection.active && rowChangeTable
    ? [...rowSelection.rows].sort((first, second) => first - second).flatMap(index => {
      const keys = keysForRow(result.rows[index]);
      return keys ? [{ keys, number: result.page * 100 + index + 1 }] : [];
    })
    : [];
  const canEditSelection = selectedRowsForEdit.length >= 2 && selectedRowsForEdit.length === rowSelection.rows.size;
  const editedCellCount = editReport?.rows.reduce((count, row) => count + row.cells.length, 0) ?? 0;

  if (!startupLoaded) return <main className="empty-state" role="status">작업 공간을 불러오는 중…</main>;

  const sqlEditorFooter = <>
    <div className="sql-file-actions">
      <button type="button" className="secondary small" onClick={() => openSqlFileDialog("open")}><FolderOpen size={14} aria-hidden /> SQL 파일 열기</button>
      {profile && <button type="button" className="secondary small" aria-haspopup="dialog" disabled={querying}
        onClick={() => setSQLiteFileRun(profile)}>SQL 파일 실행</button>}
      <button type="button" className="secondary small" disabled={!sqlDraft || sqlDraft.awaitingFile} onClick={() => openSqlFileDialog("save")}><FileDown size={14} aria-hidden /> SQL 파일로 저장</button>
      {sqlDraft && !sqlDraft.awaitingFile && <SqlScriptFavoriteButton draft={sqlDraft} />}
      <button type="button" className="secondary small" onClick={() => openSqlTemplates()}><FileCode2 size={14} aria-hidden /> SQL 템플릿</button>
      <button type="button" className="secondary small" onClick={openSqlHistory}><History size={14} aria-hidden /> 최근 SQL</button>
      <button type="button" className="secondary small" onClick={openSqlBuilder}><Table2 size={14} aria-hidden /> 쿼리 빌더</button>
      {sqlDraft && <button type="button" className="secondary small" title="F12" disabled={!sql.trim()} onClick={openSqlDefinition}>정의 보기</button>}
      {sqlDraft && <button type="button" className="secondary small" title="F2" disabled={!sql.trim()} onClick={openSqlAliasRename}>별칭 변경</button>}
      {sqlDraft && <button type="button" className="secondary small" title="Ctrl+Alt+F" disabled={!sql.trim()} onClick={openSqlFormat}>SQL 서식</button>}
    </div>
    {sqlDraft && !sqlDraft.awaitingFile && <span className="sql-file-state" role="status" title={sqlDraft.savedPath || undefined}>
      {isSqlDraftDirty(sqlDraft) ? "저장하지 않은 변경" : sqlDraft.savedPath ? "파일과 동일" : "Ctrl + Enter 실행"}
    </span>}
  </>;

  const databasePane = <div id="workspace-pane-workspace" className="main-content">
    {restoreReport && !historyOpen && sqliteWorkspace && <div className="success-banner restore-result" role="status">
      <strong>SQLite 복원 완료 · 검증 통과</strong>
      <span>{displayPath(restoreReport.path)}</span>
      <span>{restoreCounts(restoreReport)} · 무결성 및 SHA-256 일치</span>
      <code>{restoreReport.sha256}</code>
      {restoreReport.audit_warning && <strong className="audit-warning">{restoreReport.audit_warning}</strong>}
    </div>}
    {!historyOpen && (connectionTabs.length > 0 || recentConnectionTabs.length > 0) && <DatabaseConnectionTabs tabs={connectionTabs}
      activeId={activeDatabase?.id ?? ""} recent={recentConnectionTabs} notice={databaseTabNotice}
      onOpen={openDatabaseTab} onClose={closeDatabaseTabs} onReopen={openDatabaseTab}
      onLink={desktop ? createDatabaseLink : undefined}
      onPin={id => setDatabaseTabs(current => togglePinnedTab(current, id))}
      onMove={(id, destination) => setDatabaseTabs(current => movePinnedTab(current, id, destination))} />}
    {networkTabs.map(target => {
      const id = target.profile.id;
      const selected = activeNetwork?.profile.id === id;
      const visible = selected && !historyOpen && toolVisible("workspace");
      const language: SqlHistoryLanguage = target.engine === "sqlServer" ? "tsql" :
        target.engine === "mongo" || target.engine === "redis" ? "sqlite" : target.engine;
      const editor = sqlEditorState({ profileId: id, projectId, projectName: project?.name ?? "", profileName: target.profile.settings.name }, language);
      return <div key={`${id}:${target.profile.revision}`} id={databasePanelId(id)} hidden={!selected || historyOpen}
        role="tabpanel" aria-label={target.profile.settings.name}>
        <DatabaseNetworkPane target={target} editor={editor} visible={visible} initialLogin={visible && databaseLoginRequests.has(id)}
          displayPath={displayPath} onOpenTunnels={openTunnels} onSqlServerBackup={setSqlServerBackupPlan} onOracleBackup={setOracleBackupPlan}
          catalogObjectRequest={catalogObjectRequest} objectRequest={networkObjectRequest} postgresObjectRequest={postgresObjectRequest}
          onObjectHandled={finishNetworkObject} onPostgresObjectHandled={finishPostgresObject} favorites={favorites} favoriteScope={favoriteScope}
          setBusy={setNetworkBusy} setStatus={setNetworkStatus} setCatalog={setNetworkCatalog} setPostgres={setNetworkPostgres} setActivity={setNetworkActivity} setEditGuard={setNetworkEditGuard} />
      </div>;
    })}
    {connectionTabs.filter(tab => tab.engine === "sqlite" && tab.id !== activeDatabase?.id).map(tab =>
      <div key={tab.id} id={databasePanelId(tab.id)} role="tabpanel" aria-label={tab.name} hidden />)}
    {historyOpen ? <AuditPanel key={auditPosition.request} batchRef={batchPanel} location={auditPosition.location} backupRequest={auditPosition.backupRequest}
      edits={auditPosition.edits} profileNames={new Map([...profiles, ...postgresProfiles, ...mysqlProfiles]
        .map(profile => [profile.id, "settings" in profile ? profile.settings.name : profile.name]))}
      batchStart={auditPosition.batchStart} onBack={() => setHistoryOpen(false)} backup={{
      displayPath, onFileBusy: busy => { localFileBusy.current = busy; },
      onOpenTunnels: targetProject => { setProjectId(targetProject); openTunnels(); },
    }} /> : !desktop ? <EmptyState title="데스크톱 앱에서 시작하세요" text="브라우저에서 로컬 파일에 직접 연결할 수 없습니다. 브라우저용 게이트웨이는 아직 제공되지 않습니다." /> :
    !project ? <EmptyState title="첫 프로젝트를 만드세요" text="데이터베이스와 SSH 연결을 프로젝트별로 관리할 수 있습니다." action="프로젝트 만들기" onAction={() => openModal("project")} /> :
    !sqliteWorkspace ? null :
    !profile ? <EmptyState title="데이터베이스를 연결하세요" text="저장된 연결을 탐색기에서 열 수 있습니다." action="데이터베이스 연결 추가" onAction={() => setDatabasePicker(true)} /> :
    <div id={databasePanelId(profile.id)} className="sqlite-database-pane" role="tabpanel" aria-label={profile.name}>
      <div className="content-header"><div className="database-target"><h1><Database size={21} aria-hidden /><span title={profile.name}>{profile.name}</span><span className={`environment ${profile.environment.toLowerCase()}`}>{profile.environment}</span></h1><p className="path"><HardDrive size={13} aria-hidden /><span title={displayPath(profile.path)}>{displayPath(profile.path)}</span></p></div>
        <div className="header-actions"><span className="readonly"><ShieldCheck size={15} /> SQL 조회 전용</span>
          <button type="button" ref={sqliteSearchTrigger} className="secondary" aria-haspopup="dialog"
            onClick={() => setSqliteSearchProfile(profile.id)}><Search size={14} aria-hidden /> 객체 검색</button>
          <DatabaseValueSearch key={profile.id} engine="sqlite" id={profile.id} connection={`SQLite · ${profile.name}`}
            onOpen={(hit, clauses) => {
              openObject(objects.find(item => item.name === hit.table) ?? { name: hit.table, kind: "table", ddl: null },
                false, { object: hit.table, ...clauses });
              requestAnimationFrame(() => sqliteResults.current?.focus());
            }} />
          <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setDiagramProfile(profile.id)}><Workflow size={14} aria-hidden /> 관계도</button>
          <button type="button" className="secondary" aria-haspopup="dialog" onClick={() => setDataComparisonSource(profile.id)}><ArrowLeftRight size={14} aria-hidden /> 데이터 비교</button>
          <button className="secondary" onClick={() => openModal("backup")}><Archive size={14} /> 백업</button><button className="icon-button" aria-label="연결 삭제" onClick={() => openModal("deleteProfile")}><Trash2 size={16} /></button></div>
      </div>
      {sqliteSearchProfile === profile.id && <RelationalObjectSearchDialog id={profile.id} title="SQLite 객체 검색"
        command="sqlite_search_objects" overallScope={`현재 데이터베이스 · ${profile.name}`} fixedScope
        commentLabel="생성 SQL의 주석" definition={{ label: "생성 SQL" }}
        onClose={() => { setSqliteSearchProfile(null); sqliteSearchTrigger.current?.focus(); }}
        onOpen={(hit, field) => {
          setSqliteSearchProfile(null);
          sqliteSearchFocus.current = field === "definition" || field === "comment" ? "definition" : "object";
          openObject(objects.find(item => item.name === hit.name) ?? { name: hit.name, kind: hit.kind, ddl: null }, field !== "name");
        }} />}
      {backupReport && <div className="success-banner" role="status"><strong>백업 생성 완료 · 무결성 검사 통과</strong><span>{displayPath(backupReport.path)} · {new Intl.NumberFormat("ko-KR").format(backupReport.size_bytes)} bytes</span><span>별도 파일에 복원해 검증할 수 있습니다.</span>{backupReport.audit_warning && <strong className="audit-warning">{backupReport.audit_warning}</strong>}</div>}
      {exportReport && <div className="success-banner" role="status">
        <strong>{exportReport.format} 내보내기 완료</strong>
        <span>{displayPath(exportReport.path)} · {exportReport.rows.toLocaleString("ko-KR")}행 · {exportReport.size_bytes.toLocaleString("ko-KR")} bytes</span>
        {exportReport.protected_fields > 0 && <span>수식처럼 보이는 텍스트 {exportReport.protected_fields.toLocaleString("ko-KR")}개를 보호했습니다.</span>}
        {exportReport.masked_fields > 0 && <span>마스킹 {exportReport.masked_fields.toLocaleString("ko-KR")}개</span>}
        {exportReport.audit_warning && <strong className="audit-warning">{exportReport.audit_warning}</strong>}
      </div>}
      {editReport && <div className="sqlite-edit-report">
        <div className="success-banner" role="status">
          <strong>{editReport.rows[0]?.number !== undefined && `행 ${editReport.rows.length}개 · `}
            {editedCellCount === 1 ? "셀 변경 완료" : `${editedCellCount}개 셀 변경 완료`} · 저장 값 검증됨</strong>
          {editReport.audit_warning && <strong className="audit-warning">{editReport.audit_warning}</strong>}
        </div>
        <details><summary>저장된 값 보기</summary>
          {editReport.rows.map(row => <div key={row.number ?? 0}>
            {row.number !== undefined && <p className="form-note">편집 당시 {row.number}행</p>}
            <dl className="row-change-values">
              {row.cells.map(({ column, actual }) => <div key={column}><dt>{column}</dt><dd>{sqliteEditValue(actual)}</dd></div>)}
            </dl>
          </div>)}
        </details>
      </div>}
      <div className="editor-card">
        <div className="panel-heading">
          <button type="button" className="sql-editor-toggle" aria-expanded={sqlEditorOpen} aria-controls="sql-editor-panel"
            onClick={() => setSqlEditorOpen(open => !open)}>
            <FileCode2 size={16} aria-hidden /> SQL 편집기
            {sqlEditorOpen ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
          </button>
          {querying ? <button className="secondary small" disabled={cancelling} onClick={cancelCurrentQuery}>{cancelling ? "중단 요청 중…" : "쿼리 중단"}</button>
          : sqlEditorOpen && <div className="sql-editor-actions">
          <button className="secondary small" disabled={!sqlToRun.trim()} onClick={() => runQuery(sqlToRun, "plan")}>실행 계획</button>
          <button type="button" className="secondary small" disabled={!sql.trim()} title="Ctrl+Shift+Enter"
            onClick={() => void runCurrentStatement()} aria-label="현재 문장 실행">현재 문장</button>
          {sqlSelection && <button type="button" className="secondary small" disabled={!sql.trim()} title="Ctrl+Alt+Enter"
            onClick={() => runDocument(0, sql.length)}>문서 전체 실행</button>}
          <button className="primary small" disabled={!sqlToRun.trim()} title="Ctrl+Enter"
            onClick={() => runDocument(sqlSelection?.start ?? 0, sqlSelection?.end ?? sql.length)}>
            <Play size={14} fill="currentColor" /> {sqlSelection ? "선택 영역 실행" : "쿼리 실행"}
          </button>
          </div>}
        </div>
        <div id="sql-editor-panel" hidden={!sqlEditorOpen} onKeyDownCapture={cycleSql}>
          <SqlTabStrip group={sqlTabs} onSelect={selectSqlTab} onNew={newSqlTab} onClose={requestCloseSqlTab} />
          {sqlTabs.tabs.map(draft => <div key={draft.id} role="tabpanel" id={sqlTabPanelId(draft.id)}
            aria-labelledby={sqlTabButtonId(draft.id)} hidden={draft.id !== sqlTabs.activeId}>
            {draft.id === sqlTabs.activeId && (draft.awaitingFile ? <>
              <SqlFileResumePane draft={draft} onReopen={() => reopenSqlFile(draft, sqlTarget ?? draft)} />
              <div className="editor-footer">{sqlEditorFooter}</div>
            </> : <>
              <label className="sr-only" htmlFor="sql-editor">SQL 쿼리</label>
              <CodeTextarea id="sql-editor" editorRef={sqlEditor} spellCheck={false} value={sql} language="sqlite" complete={completeSql}
                inspect={inspectSql} inspectContext={`${profileId}:${draft.id}`}
                footer={sqlEditorFooter} onChange={event => changeSql(event.target.value)}
                onSelect={event => {
                  const { selectionStart: start, selectionEnd: end } = event.currentTarget;
                  setSqlSelection(start === end ? null : { start, end });
                }} onKeyDown={event => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "F2" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                    event.preventDefault();
                    openSqlAliasRename();
                    return;
                  }
                  if (event.key === "F12" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey) {
                    event.preventDefault();
                    if (sql.trim()) openSqlDefinition();
                    return;
                  }
                  if (!(event.ctrlKey || event.metaKey)) return;
                  if (event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
                    event.preventDefault();
                    openSqlFormat();
                    return;
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    const { selectionStart, selectionEnd } = event.currentTarget;
                    if (event.shiftKey) void runCurrentStatement();
                    else if (!querying) {
                      const whole = event.altKey || selectionStart === selectionEnd;
                      runDocument(whole ? 0 : selectionStart, whole ? sql.length : selectionEnd);
                    }
                  } else if (event.key.toLowerCase() === "s") {
                    event.preventDefault();
                    openSqlFileDialog("save");
                  }
                }} placeholder={'SELECT *\nFROM 테이블_이름;'} />
            </>)}
          </div>)}
          {sqlDraft && !sqlDraft.awaitingFile && <SqlDiagnostics profileId={profile.id} sql={sql} enabled={sqlEditorOpen && toolVisible("workspace")} editorRef={sqlEditor} />}
          {!sqlDraft && <>
            <p className="sql-tabs-empty">열린 SQL 탭이 없습니다.</p>
            <div className="editor-footer">{sqlEditorFooter}</div>
          </>}
        </div>
      </div>
      {queryNotice && <div className="query-notice" role="status">{queryNotice}</div>}
      {error && <div className="error-banner" role="alert"><strong>작업을 완료하지 못했습니다.</strong> {error}</div>}
      {selectedObject && <SchemaDetails key={selectedObject.name} object={selectedObject} details={objectDetails} loading={detailsLoading}
        error={detailsError} open={schemaDetailsOpen} onToggle={setSchemaDetailsOpen}
        summaryRef={sqliteSearchSummary} ddlRef={sqliteSearchDefinition} />}
      {sqlEditorOpen && sqlDraft && queryPlan?.sql === sql && <SqliteQueryPlan plan={queryPlan.data}
        dismiss={() => editSqlQueryView(sqlDraft.id, { plan: null })} />}
      <section ref={sqliteResults} tabIndex={-1} className="results-card database-results" aria-label={resultMode === "sql" && sqlDraft ? `${sqlTabTitle(sqlDraft)} 쿼리 결과` : "쿼리 결과"}
        aria-busy={querying && activeQuery.current?.kind === resultMode}><div className="panel-heading">
        <div className="result-identity">
          <Table2 size={16} aria-hidden />
          <strong title={executedQuery?.kind === "table" ? executedQuery.request.object : undefined}>
            {executedQuery?.kind === "table" ? executedQuery.request.object : "쿼리 결과"}
          </strong>
          {executedQuery?.kind === "sql" && sqlDraft && <span className="sql-result-source" title={sqlTabTitle(sqlDraft)}>{sqlTabTitle(sqlDraft)}</span>}
          {!pinned && executedQuery?.kind === "sql" && executedQuery.replayedFrom !== undefined &&
            <span className="sql-result-source">고정 {executedQuery.replayedFrom} 재실행</span>}
          {result && <span className="result-count">{result.rows.length}개 행</span>}
        </div>
        <div className="results-actions">
          {Boolean(result?.rows.length) && <GridSelectionButton selection={rowSelection} disabled={querying} />}
          {rowSelection.active && rowChangeTable && profile && <button type="button" className="secondary small"
            disabled={querying || !canEditSelection} onClick={() => {
              setEditReport(null);
              setEditRequest({ profileId: profile.id, profileName: profile.name, location: displayPath(profile.path),
                environment: profile.environment, table: rowChangeTable, rows: selectedRowsForEdit });
            }}>선택한 행 편집</button>}
          {rowChangeTable && <button type="button" ref={rowAddButton} className="secondary small" disabled={querying}
            onClick={event => openRowChange({ kind: "insert" }, event.currentTarget)}><Plus size={14} aria-hidden /> 행 추가</button>}
          {rowChangeTable && <button type="button" className="secondary small" disabled={querying}
            onClick={event => openRowBatch(event.currentTarget, "clipboard")}>행 붙여넣기</button>}
          {rowChangeTable && <button type="button" className="secondary small" disabled={querying}
            onClick={event => openRowBatch(event.currentTarget, "file")}>파일 가져오기</button>}
          {tableLayoutKey && !!result?.columns.length && <button ref={sqliteLayoutButton} type="button" className="secondary small"
            onClick={() => setSqliteLayoutDialog(tableLayoutKey)}>열 설정</button>}
          {tableLayoutTarget && profile && executedQuery?.kind === "table" && !!result?.rows.length &&
            <RecordFormButton snapshot={result} disabled={querying} selected={rowSelection.rows}
              source={sqliteRecords({ engine: "sqlite", profile: profile.id, revision: profile.path,
                schema: "main", table: tableLayoutTarget.object, clauses: executedQuery.request,
                projection: displayColumns.map(column => column.name) }, result,
                new Map(objectDetails?.columns.map(column => [column.name, column.declared_type ?? ""])))} />}
          {!!result?.rows.length && <GridFindButton find={gridFind} disabled={querying} />}
          {result && <GridStatistics snapshot={result} columns={displayColumns.map(item => item.name)}
            rowCount={result.rows.length} selected={rowSelection.rows} disabled={querying}
            readCell={(row, col) => sqliteStatCell(result.rows[row][displayColumns[col].index])}
            table={tableLayoutTarget && executedQuery?.kind === "table"
              ? { profileId: tableLayoutTarget.profile, request: executedQuery.request } : undefined} />}
          {result && executedQuery && <BiLaunch snapshot={result} disabled={querying} source={{
            title: [profile.name, profile.environment, executedQuery.kind === "table" ? executedQuery.request.object
              : pinned ? "고정 " + pinned.id : sqlDraft ? sqlTabTitle(sqlDraft) : "SQL"].join(" · "),
            columns: displayColumns.map(item => item.name), count: result.rows.length, offset: result.page * 100, selected: rowSelection.rows,
            read: (row, col) => sqliteStatCell(result.rows[row][displayColumns[col].index]),
            masked: displayColumns.flatMap((item, i) => maskedColumns.has(item.index) ? [i] : []),
            sqlite: pinned ? undefined : {
              profileId: profile.id, schema: result.columns, projection: displayColumns.map(column => column.index),
              query: executedQuery.kind === "table" ? executedQuery : {
                kind: "sql", sql: executedQuery.sql, parameters: executedQuery.parameters,
              },
            },
          }} />}
          {!pinned && liveQueryResult?.target.kind === "sql" && <button type="button" className="secondary small"
            disabled={querying || alreadyPinned || sqlView.pins.length >= maxResultPins}
            title={sqlView.pins.length >= maxResultPins ? "SQL 탭마다 최대 8개 페이지를 고정할 수 있습니다." : "현재 조회 페이지를 메모리에 고정합니다."}
            onClick={pinResult}>{alreadyPinned ? "현재 페이지 고정됨" : "현재 페이지 고정"}</button>}
          {!pinned && result && executedQuery && <button className="secondary small" disabled={querying} onClick={() => {
            setExportReport(null);
            const query: ExportSource = executedQuery.kind === "table" ? executedQuery : {
              kind: "sql", sql: executedQuery.sql, parameters: executedQuery.parameters,
            };
            setExportRequest({ profile, query });
          }}><FileDown size={14} /> 결과 내보내기</button>}
        </div>
      </div>
        {resultMode === "sql" && sqlDraft && sqlView.pins.length > 0 && <div className="sql-pinned-results">
          <div className="sql-pinned-tabs" role="group" aria-label="고정 결과">
            <button type="button" className="secondary small" aria-pressed={!pinned} disabled={querying}
              onClick={() => selectResultPin(null)}>현재 결과</button>
            {sqlView.pins.map(pin => <button key={pin.id} type="button" className="secondary small" aria-pressed={pinned?.id === pin.id}
              title={`${pin.page.page + 1}페이지 · ${pin.page.rows.length}개 행`} disabled={querying}
              onClick={() => selectResultPin(pin.id)}>고정 {pin.id}</button>)}
          </div>
          <button type="button" className="secondary small" disabled={querying || sqlView.pins.length + Number(!!liveQueryResult) < 2}
            onClick={showResultComparison}>결과 비교</button>
        </div>}
        {pinned && sqlDraft && <div className="sql-pinned-detail">
          <div className="sql-pinned-actions">
            <span>고정된 {pinned.page.page + 1}페이지</span>
            <button type="button" className="secondary small" disabled={querying}
              onClick={() => void executeQuery({ ...pinned.target, replayedFrom: pinned.id }, pinned.page.page, "replay")}>고정 쿼리 재실행</button>
            <button type="button" className="secondary small" disabled={querying} onClick={() => {
              editSqlQueryView(sqlDraft.id, { pins: sqlView.pins.filter(pin => pin.id !== pinned.id), pinId: null });
              setExportReport(null);
            }}>고정 해제</button>
          </div>
          <details><summary>고정된 SQL</summary><pre aria-label="고정된 SQL">{pinned.target.sql}</pre></details>
        </div>}
        {!pinned && batch && sqlDraft && <div className="sql-batch-results" aria-label="일괄 실행 결과" role="group">
          <p>{batch.total}개 문장 중 {batch.items.length}개 완료</p>
          {!!batch.items.length && <div className="sql-batch-statements" aria-label="문장별 결과" role="group">
            {batch.items.map((item, index) => <button key={index} type="button" className="secondary small"
              aria-pressed={batch.active === index} disabled={querying} title={item.page.columns.join(", ")}
              onClick={() => { editSqlQueryView(sqlDraft.id, { batch: { ...batch, active: index } }); setExportReport(null); }}>
              문장 {index + 1}
            </button>)}
          </div>}
          {batch.stopped && <div className="sql-batch-stop">
            <span role={batch.stopped.status === "cancelled" ? "status" : "alert"}>
              문장 {batch.items.length + 1} · {batch.stopped.message}
            </span>
            {sql === batch.document.source && <button type="button" className="secondary small" onClick={() => {
              const editor = sqlEditor.current;
              const { stopped, document: { offset, source } } = batch;
              if (editor?.value === source && stopped) {
                setSqlEditorOpen(true);
                requestAnimationFrame(() => {
                  if (sqlEditor.current === editor && editor.value === source) {
                    revealEditorRange(editor, offset + stopped.start, offset + stopped.end);
                  }
                });
              }
            }}>중단 위치로 이동</button>}
          </div>}
        </div>}
        {profile && selectedObject && objectDetails && <TableQueryControls key={detailsGeneration.current}
          initialClauses={initialTableQuery?.object === selectedObject.name ? initialTableQuery : undefined}
          target={{ engine: "sqlite", profile_id: profile.id, object: selectedObject.name }}
          columns={objectDetails.columns.filter(column => column.hidden !== 1).map(column => column.name)} busy={querying}
          apply={clauses => void executeQuery({ kind: "table", request: { object: selectedObject.name, ...clauses } })} />}
        {result?.generated_sql && executedQuery?.kind === "table" && <details className="table-query-sql">
          <summary>{executedQuery.request.object} · 조회 SQL{executedQuery.request.filters.length > 0 && ` · 필터 ${executedQuery.request.filters.length}개`}{executedQuery.request.sort.length > 0 && ` · 정렬 ${executedQuery.request.sort.length}개`}</summary>
          <pre>{result.generated_sql}</pre>
          {executedQuery.request.filters.length > 0 && <p>물음표에는 필터 값을 매개변수로 전달합니다.</p>}
        </details>}
        {result?.metrics && <SqlQueryMetrics metrics={result.metrics} />}
        {editUnavailableReason && <p className="edit-unavailable">{editUnavailableReason}</p>}
        {currentPasteReport && <p className="success-banner" role="status">행 {currentPasteReport.rows}개 {currentPasteReport.source === "file" ? "가져오기" : "붙여넣기"} 완료
          {currentPasteReport.audit_warning && <strong className="audit-warning">{currentPasteReport.audit_warning}</strong>}</p>}
        {currentRowReport && <div className="sqlite-row-report">
          <p className="success-banner" role="status">{currentRowReport.fields.length ? "행 1개 추가 완료" : "행 1개 삭제 완료"}
            {currentRowReport.audit_warning && <strong className="audit-warning">{currentRowReport.audit_warning}</strong>}</p>
          {!!currentRowReport.fields.length && <details><summary>저장된 행 보기</summary><RowChangeFields fields={currentRowReport.fields} /></details>}
        </div>}
        {sqliteGrid.error && <p className="form-note" role="status">{sqliteGrid.error}</p>}
        {rowSelection.active && rowChangeTable && rowSelection.rows.size > selectedRowsForEdit.length &&
          <p className="form-note">편집할 행마다 전체 기본 키 값이 필요합니다.</p>}
        {result && rowSelection.active && Boolean(result.rows.length) && <GridCopyControls selection={rowSelection} disabled={querying}
          engine="sqlite" table={executedQuery?.kind === "table" ? executedQuery.request.object : undefined}
          columns={displayColumns.map(column => column.name)} startRow={result.page * 100 + 1}
          readCell={(row, column) => sqliteCopyCell(result.rows[row][displayColumns[column].index])} />}
        {result ? <><SearchableGrid find={gridFind} label="SQLite 데이터 스크롤" snapshot={result} leading={1}
          columns={displayColumns.map(item => item.name)} count={result.rows.length} offset={result.page * 100}
          selected={rowSelection.rows} read={(row, col) => {
            const cell = result.rows[row][displayColumns[col].index];
            return cell.kind === "null" || cell.kind === "blob" ? null : cell.display;
          }}><table className={rowSelection.active ? "with-row-selection" : undefined}
          style={sqliteGeometry ? { tableLayout: "fixed", width: sqliteGeometry.total } : undefined}>
          {sqliteGeometry && <colgroup><col style={{ width: rowNumberWidth }} />
            {sqliteGeometry.widths.map((width, index) => <col key={index} style={{ width }} />)}
            {(canEditRows || relationTable) && <col style={{ width: actionWidth }} />}</colgroup>}
          <thead><tr><th scope="col" className="row-number">{rowSelection.active && <GridSelectPage selection={rowSelection} disabled={querying} />}#</th>
            {displayColumns.map((column, position) => <th scope="col" key={column.index} title={column.name}
              className={column.pinned ? "grid-sticky-column" : undefined} style={{ insetInlineStart: sqliteGeometry?.pins[position] }}>{column.name}</th>)}
            {(canEditRows || relationTable) && <th scope="col">작업</th>}</tr></thead>
          <tbody>{result.rows.map((row, rowIndex) => {
            const keys = keysForRow(row);
            const rowNumber = result.page * 100 + rowIndex + 1;
            return <tr key={rowIndex} data-grid-selected={rowSelection.rows.has(rowIndex) || undefined}><td className="row-number">
              {rowSelection.active && <GridSelectRow selection={rowSelection} index={rowIndex} rowNumber={rowNumber} disabled={querying} />}{rowNumber}</td>
              {displayColumns.map((column, position) => {
                const cell = row[column.index];
                const masked = maskedColumns.has(column.index);
                const display = masked ? cell.display : gridDisplay(cell.display, cell.truncated, column.format);
                const type = tableLayoutTarget && sqliteGrid.layout.typeColors
                  ? sqliteGridValueType(cell.kind, declaredTypes.get(column.name) ?? "", cell.display) : undefined;
                const classes = [cell.kind === "null" && "null-cell", column.pinned && "grid-sticky-column"].filter(Boolean).join(" ");
                return <td key={column.index} className={classes} style={{ insetInlineStart: sqliteGeometry?.pins[position] }}
                  data-grid-value-type={masked ? undefined : type} title={masked ? "마스킹된 값" : cell.truncated ? "표시 길이를 초과하여 일부만 표시됩니다."
                    : display !== cell.display ? `원본 ${cell.display}` : type ? gridTypeLabels[type] : undefined}>{display}{cell.truncated ? "…" : ""}</td>;
              })}
              {(canEditRows || relationTable) && <td><span className="sqlite-row-actions">
                {relationTable && <RelationButton number={rowNumber} disabled={querying} read={() => ({
                  source: { engine: "sqlite", id: relationTable.profile, table: relationTable.object, schema: "main", object: null },
                  columns: result.columns, cells: row,
                })} />}
                {canEditRows && (keys && profile && selectedObject ? <>
                <button className="row-edit" disabled={querying}
                  aria-label={`${rowNumber}행 편집`} onClick={() => {
                    setEditReport(null);
                    setEditRequest({ profileId: profile.id, profileName: profile.name, table: selectedObject.name,
                      location: displayPath(profile.path), environment: profile.environment, keys });
                  }}>편집</button>
                {rowChangeTable &&
                  <button type="button" className="icon-button" disabled={querying} aria-label={`${rowNumber}행 삭제`} title="행 삭제"
                    onClick={event => openRowChange({ kind: "delete", keys }, event.currentTarget)}><Trash2 size={14} aria-hidden /></button>}
                </>
                : <span className="subtle" title="편집할 행을 식별하려면 원본 기본 키가 필요합니다.">지원 안 됨</span>)}
              </span></td>}
            </tr>;
          })}</tbody></table>{result.rows.length === 0 && <p className="result-empty">조회된 행이 없습니다.</p>}</SearchableGrid>
          {!pinned && <div className="pagination"><span>페이지 {result.page + 1}{result.has_more ? " · 다음 페이지 있음" : " · 마지막 페이지"}</span><div><button className="icon-button" disabled={!result.page || querying} onClick={() => { if (executedQuery) void executeQuery(executedQuery, result.page - 1); }} aria-label="이전 페이지"><ArrowLeft size={16} /></button><button className="icon-button" disabled={!result.has_more || querying} onClick={() => { if (executedQuery) void executeQuery(executedQuery, result.page + 1); }} aria-label="다음 페이지"><ArrowRight size={16} /></button></div></div>}</> : <div className="result-placeholder"><Table2 size={24} /><strong>아직 조회 결과가 없습니다</strong><span>테이블을 선택하거나 SQL을 실행해 보세요.</span></div>}
      </section>
      {sqliteLayoutDialog && sqliteLayoutDialog === tableLayoutKey && tableLayoutTarget && result &&
        <GridColumnLayoutDialog title={tableLayoutTarget.object} columns={result.columns} layout={sqliteGrid.layout}
          onProfiles={profiles => sqliteGrid.apply({ ...sqliteGrid.layout, profiles })}
          onClose={closeSqliteLayout} onApply={next => { sqliteGrid.apply(next); closeSqliteLayout(); }} />}
    </div>}
    {!profile && error && <div className="error-banner" role="alert">{error}</div>}
  </div>;

  const toolPanes: Record<WorkspacePage, React.ReactNode> = {
    workspace: databasePane,
    models: desktop && startupLoaded && loadedPages.has("models") && <React.Suspense fallback={<p className="form-note" role="status">모델 작업 공간을 불러오는 중…</p>}>
      <ModelWorkspace project={project} postgresConnections={modelPostgresConnections} mysqlConnections={modelMysqlConnections}
        sqlServerConnections={modelSqlServerConnections} oracleConnections={modelOracleConnections}
        snowflakeConnections={modelSnowflakeConnections} request={modelRequest}
        onRequestHandled={consumeModelRequest} onExitGuard={setModelExitGuard}
        onSchemaBusy={busy => { localFileBusy.current = busy; }} onSchemaApplied={id => { if (id === profileId) void refreshObjects(); }} />
    </React.Suspense>,
    terminal: startupLoaded && loadedPages.has("terminal") && <div id="workspace-pane-terminal" className="tool-body terminal-body">
      <React.Suspense fallback={<p className="terminal-loading" role="status">터미널을 불러오는 중…</p>}>
        <TerminalWorkspace visible={toolVisible("terminal")} colorScheme={colorScheme} onCountChange={updateTerminalCount} request={terminalRequest} sshProfiles={sshProfiles} projectId={projectId}
          onSessions={setTerminalSessions} selectSession={selectTerminal}
          onLink={fromTab => setLinks({ fromTab })}
          popupFocus={popup.layout ? popup.focusRequest : 0} onQuickOpen={() => void popup.request("open")}
          appearance={terminalAppearance} inputSettings={terminalInput} onOpenAppearance={() => setAppearanceSection("terminal")}
          projectName={project?.name ?? ""} snippetsOpen={snippetsOpen} onSnippetsOpen={setSnippetsOpen}
          initialResume={terminalResume} onResumeChange={updateTerminalResume}
          onRequestHandled={consumeTerminalRequest} onDirectoryChange={setTerminalDirectory} onFilesChange={updateTerminalFileTabs} isFilePaused={isFilePaused}
          onReturnToFiles={() => {
            if (!toolVisible("files")) changePaneTool("terminal", "files");
          }}
          filesVisible={toolVisible("files")} onShowFiles={showTerminalFiles} directoryInputRef={directoryInputRef} />
      </React.Suspense>
    </div>,
    network: loadedPages.has("network") && <div id="workspace-pane-network" className="tool-body network-body">
      <NetworkWorkspace projectId={projectId} profiles={sshProfiles} visible={toolVisible("network")}
        tunnelViewRequest={tunnelViewRequest} onTunnelCountChange={updateTunnelCount} />
    </div>,
    rdp: startupLoaded && loadedPages.has("rdp") && <div id="workspace-pane-rdp" className="tool-body network-body">
      <RdpWorkspace desktop={desktop} onCountChange={updateRdpCount} onBusyChange={updateRdpBusy} target={rdpTarget} onTargetHandled={consumeRdpTarget}
        resume={rdpResume} onResumeChange={setRdpResume} />
    </div>,
    files: startupLoaded && loadedPages.has("files") && <div id="workspace-pane-files" className="tool-body network-body">
      <SftpWorkspace projectName={project?.name ?? ""} profiles={sshProfiles} onExitGuard={setSftpExitGuard}
        onSessions={setFileSessions} selectSession={selectFiles} selectTerminal={selectTerminal}
        onOpenLocalTerminal={localDirectory => {
          setTerminalRequest({ localDirectory, sequence: ++terminalRequestSequence.current });
          if (!toolVisible("terminal")) changePaneTool("files", "terminal");
        }}
        onDirectoryInput={toolVisible("terminal") && toolVisible("files")
          ? (id, path) => directoryInputRef.current?.(id, path) ?? false : undefined}
        onRequestExit={requestAppClose} terminalDirectory={terminalDirectory} terminalFiles={terminalFiles} liveTerminalIds={terminalFileTabs.liveIds}
        isFilePaused={isFilePaused} setFilePaused={setFilePaused}
        quickTarget={sftpTarget} onQuickTargetHandled={consumeSftpTarget} quickFtp={ftpTarget} onQuickFtpHandled={consumeFtpTarget}
        recoveryOpen={sftpRecoveryOpen} onRecoveryOpen={setSftpRecoveryOpen}
        resume={sftpResume} onResumeChange={setSftpResume} resumeProjectName={projects.find(item => item.id === sftpResume?.project_id)?.name ?? ""}
        terminalProjectName={projects.find(item => item.id === terminalFiles?.profile?.project_id)?.name ?? ""} />
    </div>,
  };

  return <WorkspaceFavoriteContext value={{ projectId, scope: favoriteScope, favorites }}><WorkspaceGroups projectId={desktop ? projectId : ""}><SchemaModelImportContext
    value={desktop && project ? { project, onCreated: target => { setModelRequest(target); showTool("models"); } } : null}><QueryPresetRequestContext
    value={queryPresetRequest?.ready ? { shortcut: queryPresetRequest.shortcut, handled: () => setQueryPresetRequest(null) } : null}>
    <ColorSchemeContext value={colorScheme}>
    <BiProjectContext value={desktop && project ? project : null}>
    <OperationsContext value={desktop ? inspectOperation : null}>
    <div className="app-shell" data-density={density} data-quick-terminal={popup.layout ? "true" : undefined}>
    <div className="workspace">
      <QuickTerminalBar popup={popup} />
      <header className="topbar" hidden={!!popup.layout}>
        <div className="workspace-heading">
          <ProfileMark value={workspaceProfile.value} />
          <span className="workspace-context" title={project?.name}><FolderOpen size={14} aria-hidden /><span>{project?.name ?? "프로젝트 없음"}</span></span>
        </div>
        <div className="top-right">
          {desktop && <button className="history-button quick-connect-trigger" type="button" aria-haspopup="dialog" aria-keyshortcuts={shortcutAria(shortcuts.quickConnect)}
            title={shortcutTitle("빠른 연결", shortcuts.quickConnect)} onClick={() => setQuickConnectOpen(true)}><Plug size={15} aria-hidden /> 빠른 연결</button>}
          <button className="history-button palette-trigger" type="button" aria-haspopup="dialog" aria-keyshortcuts={shortcutAria(shortcuts.palette)}
            title={shortcutTitle("명령 팔레트", shortcuts.palette)} onClick={() => setPaletteOpen(true)}><Search size={15} aria-hidden /> 명령 팔레트 {shortcuts.palette && <kbd aria-hidden>{shortcuts.palette}</kbd>}</button>
          <button className="history-button" disabled={!desktop} onClick={() => { if (toolVisible("workspace") && historyOpen) setHistoryOpen(false); else showHistory(); }} aria-pressed={toolVisible("workspace") && historyOpen}><History size={15} /> 작업 기록</button>
          <button ref={focusToggle} className="history-button" type="button" aria-pressed={focusMode}
            aria-keyshortcuts={shortcutAria(shortcuts.focus)} title={shortcutTitle("집중 모드", shortcuts.focus)}
            aria-controls="workspace-toolbar workspace-explorer workspace-status" onClick={toggleFocusMode}>
            <Focus size={15} aria-hidden /> 집중 모드
          </button>
          <button className="history-button" type="button" aria-haspopup="dialog" aria-keyshortcuts={shortcutAria(shortcuts.settings)}
            title={shortcutTitle("화면 설정", shortcuts.settings)} onClick={() => setAppearanceSection("general")}><Settings size={15} aria-hidden /> 화면 설정</button>
          {desktop && <WindowFullscreen onError={setError} />}
        </div>
      </header>
      <div className="workspace-toolbar" id="workspace-toolbar" hidden={focusMode || !!popup.layout}>
        <button className="icon-button explorer-toggle" type="button" aria-controls="workspace-explorer" aria-expanded={explorerOpen}
          aria-keyshortcuts={shortcutAria(shortcuts.explorer)} title={shortcutTitle(explorerOpen ? "탐색기 접기" : "탐색기 펼치기", shortcuts.explorer)}
          aria-label={explorerOpen ? "탐색기 접기" : "탐색기 펼치기"}
          onClick={() => setExplorerOpen(open => !open)}>{explorerOpen ? <PanelLeftClose size={17} /> : <PanelLeftOpen size={17} />}</button>
        <WorkspaceNavigation page={page} desktop={desktop} historyOpen={page === "workspace" && historyOpen}
          preferences={tools} onCustomize={() => setAppearanceSection("tools")}
          terminalCount={terminalTabCount} rdpCount={rdpClientCount} onSelect={openPage} />
        {desktop && <WorkspaceSplitControls layout={layout} tools={toolsInLayout} onToggle={toggleSplit} onSelect={changePaneTool}
          onDirectionChange={direction => setLayout(current => current.kind === "split" ? { ...current, direction } : current)}
          onAdd={addPane} onRemove={closePane} onGrid={openGrid} />}
      </div>
      {!popup.layout && !focusMode && <StartupMessage profile={workspaceProfile} />}
      {(resumeReadError || resumeNotice) && <div className="workspace-resume-notice" role="status">
        <span>{resumeReadError ? "작업 공간 배치를 읽을 수 없습니다." : resumeNotice?.message}</span>
        {resumeNotice?.retry && <button type="button" className="secondary small" onClick={retryResume}>이 창의 배치 저장</button>}
      </div>}
      {(sqlRecovery.pending.length > 0 || sqlRecovery.error) && <div className="workspace-resume-notice" role="status">
        <span>{sqlRecovery.error || `복구할 SQL 초안 ${sqlRecovery.pending.length}개가 있습니다.`}</span>
        <button type="button" className="secondary small" onClick={() => setSqlRecoveryOpen(true)}>SQL 초안 복구 열기</button>
      </div>}
      <div className="body-layout">
        <WorkspaceExplorer desktop={desktop} hidden={focusMode || !!popup.layout || !explorerOpen} projectId={projectId} projects={projects} favorites={favorites}
          favoriteScope={favoriteScope} onFavoriteScope={setFavoriteScope} onOpenNetworkObject={openNetworkObject}
          onOpenTaskFavorite={openTaskFavorite} onOpenQueryPreset={openQueryPreset} onOpenSqlScript={openSqlScript}
          projectCatalog={projectCatalog} onOpenProjectItem={openProjectItem}
          sessions={sessions} onSelectSession={goToSession} terminalVisible={toolVisible("terminal")} filesVisible={toolVisible("files")}
          onOpenDashboards={() => setDashboardProject({ id: projectId })}
          commandPalette={paletteOpen ? { commands: workspaceCommands(), recent: recentCommands, projectCatalog, queryPresetCatalog,
            catalogSearch: availableCatalog,
            auditSearch: desktop ? { projectId: projectId || null, open: showHistory } : undefined,
            onClose: () => setPaletteOpen(false), onRun: runWorkspaceCommand } : undefined}
          onRevealExplorer={() => { setFocusMode(false); setExplorerOpen(true); }}
          onProjectSelect={setProjectId} onProjectAction={runExplorerProjectAction} onAddDatabase={() => setDatabasePicker(true)}
          onDatabaseExchange={setDatabaseExchange} onSshExport={selection => setSshExchange({ mode: "export", selection })} onSshGroupOpen={openSshGroup}
          onDatabaseGroupOpen={openDatabaseGroup}
          onBackupBatch={connections => showHistory(undefined, { kind: "selection", projectId, connections })}
          localSqlImpact={id => ({ tabs: sqlTabSets[id]?.tabs.length ?? 0, history: sqlHistory.filter(entry => entry.profileId === id).length })}
          onDeletedConnections={applyDeletedConnections}
          checkRenameBusy={checkRenameBusy} onRenamedConnections={applyRenamedConnections}
          sqlite={{ profiles, loadedId: profileId, active: sqliteWorkspace, objects, selected: sqliteWorkspace ? selectedObject?.name : undefined,
            loading, displayPath, open: selectSqliteProfile, openObject, openPinnedObject, refresh: refreshObjects, duplicate: duplicateSqliteProfile,
            restore: () => { setRestoreOpen(true); showTool("workspace"); } }}
          postgres={{ profiles: postgresProfiles, activeId: postgresId, connection: postgresConnection,
            open: selectPostgresProfile, openObject: openPostgresObject, action: setPostgresAction }}
          redis={{ profiles: redisProfiles, activeId: redisId, open: selectRedisProfile, action: setRedisAction }}
          mysql={{ profiles: mysqlProfiles, activeId: mysqlId, open: selectMysqlProfile, action: setMysqlAction }}
          mongo={{ profiles: mongoProfiles, activeId: mongoId, open: selectMongoProfile, action: setMongoAction }}
          sqlServer={{ profiles: sqlServerProfiles, activeId: sqlServerId, open: selectSqlServerProfile, action: setSqlServerAction }}
          oracle={{ profiles: oracleProfiles, activeId: oracleId, open: selectOracleProfile, action: setOracleAction }}
          snowflake={{ profiles: snowflakeProfiles, activeId: snowflakeId, open: selectSnowflakeProfile, action: setSnowflakeAction }}
          ssh={{ profiles: sshProfiles, open: openSavedSsh, action: runExplorerSshAction }} />
        <WorkspacePanes layout={popup.layout ?? layout} panels={toolPanes}
          onResize={popup.layout ? popup.resize : (id, size) => setLayout(current => resizePane(current, id, size))} />
      </div>
      <WorkspaceStatus desktop={desktop} hidden={focusMode || !!popup.layout} version={runtime?.version}
        storage={desktop ? runtime?.data_mode === "portable" ? "휴대형 작업 공간" : runtime?.data_mode === "custom" ? "지정 작업 공간" : "로컬 작업 공간" : "브라우저 · 게이트웨이 미연결"}
        dataPath={runtime ? displayPath(runtime.data_directory) : undefined}
        terminalTabs={terminalTabCount} rdpWindows={rdpClientCount} tunnels={sshTunnelCount}
        tabs={monitoredTabs} postgresConnected={postgresConnection !== null}
        backup={backupNotice} openOperations={() => setOperations("workspace")}
        openTerminal={() => showTool("terminal")} openRdp={() => showTool("rdp")} openTunnels={openTunnels} openPostgres={() => showTool("workspace")} />
    </div>
    {quickConnectOpen && <QuickConnectDialog project={project?.name} findSaved={quickConnectMatches} onProceed={openQuickTarget}
      onWorkspaceLink={startup => { setQuickConnectOpen(false); setLinks({ startup }); }}
      onCreateProject={() => openModal("project")} onClose={() => setQuickConnectOpen(false)} />}
    {desktop && operations && <OperationsOverview nested={operations === "nested"} onClose={() => setOperations(null)}
      terminalTabs={terminalTabCount} terminalLive={terminalLiveCount} files={fileSessions} rdpWindows={rdpClientCount}
      tunnels={tunnels} sessions={sessions} tabs={monitoredTabs} projectName={project?.name}
      onSession={goToSession} onDatabase={activateDatabaseTab} onBackupHistory={showBackupHistory}
      onTool={tool => tool === "tunnels" ? openTunnels() : showTool(tool)} />}
    {desktop && diagnosticsOpen && <DiagnosticJournal onClose={() => setDiagnosticsOpen(false)} />}
    {shortcutsOpen && <KeyboardShortcutsDialog desktop={desktop} bindings={shortcuts} onClose={() => setShortcutsOpen(false)}
      onSave={value => {
        if (!saveShortcuts(value)) return false;
        onShortcuts(value);
        setShortcutsOpen(false);
        return true;
      }} />}
    {appearanceSection && <AppearanceDialog initialSection={appearanceSection} theme={theme} density={density}
      profile={workspaceProfile} preset={preset ?? noPreset} tools={tools} onTools={value => {
        const next = { ...value, hidden: preset?.hidden ? personalTools.hidden : value.hidden,
          startup: preset?.startup ? personalTools.startup : value.startup };
        setTools(next);
        return saveToolPreferences(next);
      }}
      onShortcuts={() => setShortcutsOpen(true)}
      colorScheme={colorScheme} terminal={terminalAppearance} onClose={() => setAppearanceSection(null)}
      inputSettings={terminalInput} onInputSettings={value => { setTerminalInput(value); return saveTerminalInput(value); }}
      onTheme={value => { setTheme(value); return saveThemePreference(value); }}
      onDensity={value => { setDensity(value); return saveDensityPreference(value); }}
      onTerminal={desktop ? value => { setTerminalAppearance(value); return saveTerminalAppearance(value); } : undefined} />}
    {databasePicker && project && <DatabasePicker choices={newDatabaseChoices()}
      onQuickConnect={desktop ? () => setQuickConnectOpen(true) : undefined} onClose={() => setDatabasePicker(false)} />}
    {modal && <Dialog title={{ project: "새 프로젝트", profile: "SQLite 연결 추가", duplicateProfile: "SQLite 연결 복제", rename: "프로젝트 이름 변경", duplicateProject: "프로젝트 복제", archiveProject: "프로젝트 보관", deleteProject: "프로젝트 삭제", deleteProfile: "연결 삭제", backup: "SQLite 백업" }[modal]}
      className={sqliteProfileForm ? "database-profile-dialog" : ""} initialFocus={sqliteProfileForm ? sqliteNameInput : undefined}
      onClose={() => setModal(null)} busy={saving}><form onSubmit={submitForm} aria-busy={saving}>
      {(modal === "project" || modal === "rename" || modal === "duplicateProject") && <label className="field">이름<input autoFocus required value={name} onChange={e => setName(e.target.value)} placeholder="프로젝트 이름" /></label>}
      {modal === "duplicateProject" && <p className="form-note"><strong>{project?.name}</strong>의 연결 설정, SQL 템플릿, 매개변수 세트와 MongoDB 파이프라인을 복제합니다. 복제한 연결은 같은 데이터베이스와 SSH 대상에 접속합니다.</p>}
      {modal === "archiveProject" && <p className="confirm-copy"><strong>{project?.name}</strong>을 활성 목록에서 숨깁니다. 연결 정의와 파일은 보존되며 보관된 프로젝트 목록에서 다시 활성화할 수 있습니다.</p>}
      {sqliteProfileForm && <DatabaseProfileFields disabled={saving}>
        <div className="database-profile-row">
          <label className="field">이름<input ref={sqliteNameInput} required value={name} onChange={e => setName(e.target.value)} placeholder="예: 로컬 데이터베이스" /></label>
          <label className="field">환경<select value={environment} onChange={e => setEnvironment(e.target.value as Profile["environment"])}><option>DEV</option><option>STAGING</option><option>PROD</option></select></label>
        </div>
        <div className="field"><label htmlFor="sqlite-profile-path">SQLite 파일 경로</label>
          <span className="file-input"><input id="sqlite-profile-path" required spellCheck={false} value={path} onChange={e => setPath(e.target.value)} placeholder="기존 데이터베이스 파일 선택" />
            <button type="button" className="secondary" onClick={async () => { try { const chosen = await call<string | null>("choose_sqlite_file"); if (chosen) setPath(chosen); } catch (e) { setFormError(errorText(e)); } }}><FolderOpen size={15} aria-hidden />찾아보기</button>
          </span>
        </div>
        <p className="form-note">{modal === "duplicateProfile"
          ? "복제한 연결은 이 경로의 SQLite 파일을 사용합니다. 다른 파일을 연결하려면 경로를 바꾸세요."
          : "기존 파일만 열 수 있습니다. SQL은 읽기 전용이며 지원되는 셀은 별도 미리보기와 승인 후 수정할 수 있습니다."}</p>
      </DatabaseProfileFields>}
      {modal === "backup" && <><p className="confirm-copy">원본: <strong>{profile?.name}</strong><br />{profile && displayPath(profile.path)}</p><label className="field">새 백업 파일 경로<span className="file-input"><input required disabled={saving} value={path} onChange={e => setPath(e.target.value)} placeholder="절대 경로를 입력하세요" /><button type="button" className="secondary" disabled={saving} onClick={async () => { try { const folder = await call<string | null>("choose_backup_directory"); if (folder) setPath(`${folder}${folder.endsWith("\\") || folder.endsWith("/") ? "" : folder.includes("\\") ? "\\" : "/"}stackport-backup.sqlite`); } catch (e) { setFormError(errorText(e)); } }}>폴더 선택</button></span></label><p className="form-note">전체 데이터베이스를 백업하고 무결성을 검사합니다. 기존 파일은 덮어쓰지 않습니다. 백업은 암호화되지 않으므로 저장 폴더의 접근 권한을 확인하세요.</p></>}
      {modal === "deleteProject" && <p className="confirm-copy"><strong>{project?.name}</strong> 프로젝트와 SQLite 연결 {profiles.length}개, SSH 연결 {sshProfiles.length}개, SQL 초안과 템플릿, 모델과 모델 이력을 삭제합니다. 원본 데이터베이스 파일과 SSH 호스트 키 신뢰 기록, 열린 SSH 세션은 유지됩니다.</p>}
      {modal === "deleteProfile" && <p className="confirm-copy"><strong>{profile?.name}</strong> 연결 정의와 SQL 초안을 삭제합니다. 원본 데이터베이스 파일은 삭제되지 않습니다.</p>}
      {modal === "backup" && <button type="button" className="secondary small" disabled={saving}
        onClick={() => { setModal(null); setBackupPlanOpen(true); }}>백업 계획</button>}
      {formError && <p className="form-error" role="alert">{formError}</p>}
      <div className="dialog-actions">
        {sqliteProfileForm && <DatabaseProfileTest target={{ engine: "sqlite", path, environment }} disabled={saving} />}
        <button type="button" className="secondary" disabled={saving} onClick={() => setModal(null)}>취소</button>
        <button type="submit" disabled={saving} className={modal.startsWith("delete") ? "danger" : "primary"}>{saving ? "처리 중…" : modal.startsWith("delete") ? "삭제" : modal === "backup" ? "백업 만들기" : modal === "duplicateProject" ? "프로젝트 복제" : modal === "duplicateProfile" ? "복제" : modal === "archiveProject" ? "프로젝트 보관" : "저장"}</button></div>
    </form></Dialog>}
    {archivedProjectsOpen && <ArchivedProjectsDialog onClose={() => setArchivedProjectsOpen(false)} onRestored={id => {
      setArchivedProjectsOpen(false);
      void reloadProjects(id).catch(error => setError(errorText(error)));
    }} />}
    {workspaceCopyOpen && <WorkspaceCopyDialog displayPath={displayPath} onClose={() => setWorkspaceCopyOpen(false)} />}
    {sqlRecoveryOpen && <SqlRecoveryDialog pending={sqlRecovery.pending} supported={sqlRecovery.supported} enabled={sqlRecovery.enabled}
      error={sqlRecovery.error} onEnable={sqlRecovery.setEnabled} onReload={sqlRecovery.reload} onRecover={recoverSqlDraft}
      onSave={draft => setSqlFileAction({ mode: "save_recovery", draft })} onDiscard={sqlRecovery.remove} onClose={() => setSqlRecoveryOpen(false)} />}
    {exitPrompt && <WorkspaceExitDialog drafts={Object.values(sqlTabSets).flatMap(group => group.tabs).filter(isSqlDraftDirty).map(draft => ({
      ...draft, projectName: projects.find(item => item.id === draft.projectId)?.name ?? draft.projectName,
    }))} terminals={terminalLiveCount} terminalLogs={terminalLogCount} rdpClients={rdpClientCount} sshTunnels={sshTunnelCount}
      busy={exitClosing} error={exitError} onClose={() => setExitPrompt(false)}
      onSave={draft => setSqlFileAction({ mode: "save", draft })} onExit={() => finishAppClose()}
      onKeep={sqlRecovery.enabled ? () => finishAppClose(true) : undefined} />}
    {closingSqlTab && <CloseSqlTabDialog draft={closingSqlTab} onCancel={() => setClosingSqlTab(null)}
      onDiscard={() => removeSqlTab(closingSqlTab)}
      onSave={() => setSqlFileAction({ mode: "save", draft: closingSqlTab, closeAfter: true })} />}
    {sqlFileAction && fileTarget && <SqlFileDialog mode={sqlFileAction.mode === "open" ? "open" : "save"}
      target={`${fileTarget.projectName} · ${fileTarget.profileName}${sqlFileAction.mode === "save" ? ` · ${sqlTabTitle(sqlFileAction.draft)}`
        : sqlFileAction.mode === "save_recovery" ? ` · ${sqlFileAction.draft.title}` : ""}`}
      document={sqlFileAction.mode === "open" ? emptySqlDocument : sqlFileAction.draft.document}
      reopen={sqlFileAction.mode === "open" && sqlFileAction.reopen ? { path: sqlFileAction.reopen.savedPath, encoding: sqlFileAction.reopen.document.encoding } : undefined}
      onClose={() => setSqlFileAction(null)} onBusy={busy => { localFileBusy.current = busy; }}
      onDone={(document, path) => finishSqlFile(sqlFileAction, document, path)} />}
    {sqliteFileRun && <SqlFileExecutionDialog target={{ engine: "sqlite", profile: sqliteFileRun }} onSqliteActivity={setNetworkActivity}
      unavailable={sqliteWorkspace && profileId === sqliteFileRun.id ? "" : "SQLite 대상을 다시 선택하세요."}
      onBusy={busy => { localFileBusy.current = busy; }} onClose={() => setSQLiteFileRun(null)}
      onApplied={() => {
        if (profileId === sqliteFileRun.id) { setTableQueryResult(null); void refreshObjects(); }
      }} />}
    {definition && definition.profileId === profile?.id && definition.tabId === sqlDraft?.id && <SqlDefinitionDialog
      source={definition.source} result={definition.result} onClose={() => setDefinition(null)} onReveal={range => {
        const editor = sqlEditor.current;
        if (editor?.value === definition.source) revealEditorRange(editor, range.start, range.end);
      }} />}
    {formatSelection && formatSelection.profileId === profile?.id && formatSelection.tabId === sqlDraft?.id && <SqlFormatDialog
      source={formatSelection.source} start={formatSelection.start} end={formatSelection.end}
      onClose={() => setFormatSelection(null)} onApply={text => replaceSqlDraftRange(formatSelection, formatSelection, text,
        formatSelection.start > 0 || formatSelection.end < formatSelection.source.length
          ? { start: formatSelection.start, end: formatSelection.start + text.length } : undefined)} />}
    {aliasRename && aliasRename.profileId === profile?.id && aliasRename.tabId === sqlDraft?.id && <SqlAliasRenameDialog
      source={aliasRename.source} target={aliasRename.target} onClose={() => setAliasRename(null)}
      onValidate={(range, text) => call<void>("validate_sql_alias_rename", {
        profileId: aliasRename.profileId, original: aliasRename.source.slice(range.start, range.end), changed: text,
      })}
      onApply={(range, update) => replaceSqlDraftRange(aliasRename, range, update.text,
        { start: update.first, end: update.first + update.spelling.length })} />}
    {editRequest && <SqliteEditDialog request={editRequest} onClose={() => setEditRequest(null)} onExitGuard={setGridEditExitGuard}
      onBusy={busy => { localFileBusy.current = busy; }} onApplied={report => {
        setEditRequest(null); setEditReport(report); if (result && executedQuery) void executeQuery(executedQuery, result.page);
      }} />}
    {rowChange && <RowChangeDialog request={rowChange} onClose={() => closeRowChange()} onExitGuard={setGridEditExitGuard}
      onBusy={busy => { localFileBusy.current = busy; }} onApplied={report => {
      setRowReport({ profile: rowChange.profileId, table: rowChange.table, result: report });
      closeRowChange(true);
      if (result && executedQuery) {
        const previous = rowChange.change.kind === "delete" && result.rows.length === 1 && result.page > 0;
        void executeQuery(executedQuery, previous ? result.page - 1 : result.page);
      }
    }} />}
    {pasteRequest && <GridPasteDialog request={pasteRequest} onClose={closeRowPaste} onExitGuard={setGridEditExitGuard}
      onBusy={busy => { localFileBusy.current = busy; }} onApplied={report => {
        setPasteReport({ profile: pasteRequest.profileId, table: pasteRequest.table, result: report });
        closeRowPaste();
        if (result && executedQuery) void executeQuery(executedQuery, result.page);
      }} />}
    {restoreOpen && project && <SqliteRestoreDialog project={project} displayPath={displayPath} onClose={() => setRestoreOpen(false)} onRestored={report => { setRestoreReport(report); setRestoreOpen(false); }} />}
    {backupPlanOpen && profile && <BackupPlanDialog key={profile.id} profile={profile} displayPath={displayPath} onClose={() => setBackupPlanOpen(false)} />}
    {favoritePlan?.projectId === projectId && <BackupPlanDialog key={favoritePlan.profile.id} {...favoritePlan}
      favoriteProjectId={projectId} displayPath={displayPath} onClose={() => setFavoritePlan(null)}
      onFileBusy={busy => { localFileBusy.current = busy; }} onOpenTunnels={openTunnels} />}
    {sessionNotice && <Dialog title="열린 세션" busy={false} onClose={() => setSessionNotice("")}>
      <p className="dialog-error form-error" role="alert">{sessionNotice}</p>
    </Dialog>}
    {sqlScriptError && <Dialog title="SQL 파일 즐겨찾기" busy={false} onClose={() => setSqlScriptError("")}>
      <p className="dialog-error form-error" role="alert">{sqlScriptError}</p>
    </Dialog>}
    {queryPresetError && <Dialog title="저장된 조회 조건" busy={false} onClose={() => setQueryPresetError("")}>
      <p className="dialog-error form-error" role="alert">{queryPresetError}</p>
    </Dialog>}
    {favoriteTaskError?.projectId === projectId && <Dialog title={favoriteTaskError.title ?? "백업 즐겨찾기"} busy={false} onClose={() => setFavoriteTaskError(null)}>
      <p className="dialog-error form-error" role="alert">{favoriteTaskError.message}</p>
    </Dialog>}
    {sqlServerBackupPlan && <BackupPlanDialog key={sqlServerBackupPlan.id} sqlServer={sqlServerBackupPlan} displayPath={displayPath}
      profile={{ id: sqlServerBackupPlan.id, name: sqlServerBackupPlan.settings.name, environment: sqlServerBackupPlan.settings.environment,
        path: networkAddressText(sqlServerBackupPlan.settings) + " / " + sqlServerBackupPlan.settings.database }}
      onFileBusy={busy => { localFileBusy.current = busy; }} onClose={() => setSqlServerBackupPlan(null)} />}
    {oracleBackupPlan && <BackupPlanDialog key={oracleBackupPlan.id} oracle={oracleBackupPlan} displayPath={displayPath}
      profile={{ id: oracleBackupPlan.id, name: oracleBackupPlan.settings.name, environment: oracleBackupPlan.settings.environment,
        path: networkAddressText(oracleBackupPlan.settings) + " / " + oracleBackupPlan.settings.service }}
      onFileBusy={busy => { localFileBusy.current = busy; }} onClose={() => setOracleBackupPlan(null)} />}
    {exportRequest && <ResultExportDialog profile={exportRequest.profile} query={exportRequest.query} onClose={() => setExportRequest(null)} onExported={report => { setExportReport(report); setExportRequest(null); }} />}
    {resultComparison && resultComparison.tabId === sqlDraft?.id && <React.Suspense fallback={null}>
      <SqlResultComparison sources={resultComparison.sources} initial={resultComparison.initial} onClose={() => setResultComparison(null)} />
    </React.Suspense>}
    {links && <React.Suspense fallback={null}>
      <WorkspaceLinkDialog projectId={links.fromTab?.projectId ?? projectId} {...links}
        mode={runtime?.data_mode}
        close={() => setLinks(null)} open={approveLink} />
    </React.Suspense>}
    {project && dashboardProject?.id === project.id && <React.Suspense fallback={null}>
      <BiProjectLibrary key={project.id} project={project} initialId={dashboardProject.initialId} close={() => setDashboardProject(null)} />
    </React.Suspense>}
    {templateLibrary && project && templateLibrary.projectId === project.id && <React.Suspense fallback={null}>
      <SqlTemplateLibrary key={project.id} projectId={project.id} projectName={project.name}
        source={templateLibrary.source} selection={templateLibrary.selection} dialect={templateLibrary.dialect}
        initialTemplateId={templateLibrary.initialTemplateId}
        workspaceFavorites={favorites} onChanged={() => { refreshTemplateCatalog(); void favorites.refresh(); }}
        openTarget={templateTarget?.profileName ?? null} onOpen={openSqlTemplate} onClose={() => setTemplateLibrary(null)} />
    </React.Suspense>}
    {historyTarget && sqlHistoryProfile === historyTarget.profileId && <React.Suspense fallback={null}>
      <SqlHistoryDialog key={historyTarget.profileId} connection={`${historyTarget.profileName} · ${historyEnvironment}`}
        entries={sqlHistory.filter(entry => entry.profileId === historyTarget.profileId)}
        policy={historySession.policy(historyTarget.profileId)}
        onPolicy={policy => historySession.configure(historyTarget.profileId, policy)}
        onClear={() => historySession.clear(new Set([historyTarget.profileId]))}
        onRemove={id => historySession.remove(historyTarget.profileId, id)}
        onOpen={text => {
          setSqlHistoryProfile(null);
          openSqlDraft(text);
        }}
        onClose={() => setSqlHistoryProfile(null)} />
    </React.Suspense>}
    {profile && sqlBuilderProfile === profile.id && <React.Suspense fallback={null}>
      <SqlQueryBuilderDialog key={profile.id} profileId={profile.id} objects={objects}
        connection={`${profile.name} · ${profile.environment}`}
        defaultView={selectedObject?.kind === "view" ? selectedObject.name : undefined}
        onViewBusy={busy => { localFileBusy.current = busy; }} onViewSaved={refreshObjects}
        onOpen={text => { setSqlBuilderProfile(null); openSqlDraft(text); }}
        onClose={() => setSqlBuilderProfile(null)} />
    </React.Suspense>}
    {profile && diagramProfile === profile.id && <React.Suspense fallback={null}>
      <SqlSchemaDiagramDialog key={profile.id} profileId={profile.id} connection={`${profile.name} · ${profile.environment}`}
        initialTable={selectedObject?.kind === "table" ? selectedObject.name : null}
        onOpen={name => {
          setDiagramProfile(null);
          openObject({ name, kind: "table", ddl: null }, true);
        }} onExport={object => setSchemaDocumentRequest({ profileId: profile.id, object })}
        onCompare={() => setSchemaComparisonSource(profile.id)}
        onClose={() => setDiagramProfile(null)} />
    </React.Suspense>}
    {profile && schemaComparisonSource === profile.id && <React.Suspense fallback={null}>
      <SchemaComparisonDialog initial={schemaComparisonSource} onClose={() => setSchemaComparisonSource(null)}
        onBusy={busy => { localFileBusy.current = busy; }}
        onApplied={id => { if (id === profileId) void refreshObjects(); }} />
    </React.Suspense>}
    {profile && dataComparisonSource === profile.id && <React.Suspense fallback={null}>
      <SqliteDataComparisonDialog initial={dataComparisonSource} initialTable={selectedObject?.kind === "table" ? selectedObject.name : undefined}
        onClose={() => setDataComparisonSource(null)} onBusy={busy => { localFileBusy.current = busy; }}
        onApplied={(id, table) => {
          const target = tableQueryResult?.target;
          if (id === profileId && tableQueryResult?.profileId === id && target?.kind === "table" && target.request.object === table) {
            void executeQuery(target);
          }
        }} />
    </React.Suspense>}
    {profile && schemaDocumentRequest?.profileId === profile.id && <React.Suspense fallback={null}>
      <SchemaDocumentDialog profile={profile} object={schemaDocumentRequest.object}
        onClose={() => setSchemaDocumentRequest(null)} onBusy={busy => { localFileBusy.current = busy; }} />
    </React.Suspense>}
    {parameterRequest && <Dialog title="SQL 매개변수" busy={false} onClose={() => setParameterRequest(null)}>
      <SqlParameterFields parameters={parameterRequest.parameters}
        setScope={desktop && project && parameterRequest.parameterScope
          ? { project_id: project.id, engine: "sqlite", key: parameterRequest.parameterScope } : undefined}
        dismiss={() => setParameterRequest(null)} submit={parameters => {
        setParameterRequest(null);
        void executeQuery({ ...parameterRequest.target, parameters }, 0, parameterRequest.scope);
      }} />
    </Dialog>}
    {sshProfileDialog && project && <SshProfileDialog mode={sshProfileDialog.mode} profile={sshProfileDialog.profile} initial={sshProfileDialog.initial}
      projectId={project.id} onClose={() => setSshProfileDialog(null)} onChanged={() => { setSshProfileDialog(null); void reloadSshProfiles(project.id).catch(e => setError(errorText(e))); }} />}
    {postgresAction && project && <PostgresProfileDialog action={postgresAction} projectId={project.id} onClose={() => setPostgresAction(null)} onSaved={savePostgresProfile} />}
    {redisAction && project && <RedisProfileDialog action={redisAction} projectId={project.id} onClose={() => setRedisAction(null)} onSaved={saveRedisProfile} />}
    {mysqlAction && project && <MysqlProfileDialog action={mysqlAction} projectId={project.id} onClose={() => setMysqlAction(null)} onSaved={saveMysqlProfile} />}
    {mongoAction && project && <MongoProfileDialog action={mongoAction} projectId={project.id} onClose={() => setMongoAction(null)} onSaved={saveMongoProfile} />}
    {sqlServerAction && project && <SqlServerProfileDialog action={sqlServerAction} projectId={project.id} onClose={() => setSqlServerAction(null)} onSaved={saveSqlServerProfile} />}
    {oracleAction && project && <OracleProfileDialog action={oracleAction} projectId={project.id} onClose={() => setOracleAction(null)} onSaved={saveOracleProfile} />}
    {snowflakeAction && project && <SnowflakeProfileDialog action={snowflakeAction} projectId={project.id} onClose={() => setSnowflakeAction(null)} onSaved={saveSnowflakeProfile} />}
    {sshExchange && project && <SshProfileExchange mode={sshExchange.mode} projectId={project.id} profiles={sshProfiles}
      selection={sshExchange.mode === "export" ? sshExchange.selection : undefined} onClose={() => setSshExchange(null)}
      onImported={() => { void reloadSshProfiles(project.id).catch(e => setError(errorText(e))); }} />}
    {databaseExchange && project && <DatabaseProfileExchange mode={databaseExchange.mode} projectId={project.id}
      selection={databaseExchange.mode === "export" ? databaseExchange.selection : undefined}
      onClose={() => setDatabaseExchange(null)}
      onImported={() => reloadDatabaseProfiles(project.id, () => selectedProject.current === project.id)} />}
  </div></OperationsContext></BiProjectContext></ColorSchemeContext></QueryPresetRequestContext></SchemaModelImportContext></WorkspaceGroups></WorkspaceFavoriteContext>;
}

function SshProfileDialog({ mode, profile, initial, projectId, onClose, onChanged }: {
  mode: SshProfileMode; profile?: SshProfile; initial?: SshProfileDraft; projectId: string; onClose: () => void; onChanged: () => void;
}) {
  const [name, setName] = useState(profile?.name ?? initial?.name ?? initial?.host.slice(0, 80) ?? "");
  const [host, setHost] = useState(profile?.host ?? initial?.host ?? "");
  const [port, setPort] = useState(String(profile?.port ?? initial?.port ?? 22));
  const [username, setUsername] = useState(profile?.username ?? initial?.username ?? "");
  const [environment, setEnvironment] = useState<SshProfile["environment"]>(profile?.environment ?? initial?.environment ?? "DEV");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      const input = { name, host, port: Number(port), username, environment };
      if (mode === "create" || mode === "duplicate") await call("create_ssh_profile", { projectId, input });
      else if (mode === "edit" && profile) await call("update_ssh_profile", { id: profile.id, revision: profile.revision, input });
      else if (mode === "delete" && profile) {
        await call("delete_ssh_profile", { id: profile.id, revision: profile.revision });
        saveSshTerminalOverrides({ projectId: profile.project_id, profileId: profile.id }, {});
      }
      else throw new Error("변경할 SSH 연결을 찾을 수 없습니다.");
      onChanged();
    } catch (e) { setError(errorText(e)); }
    finally { pending.current = false; setBusy(false); }
  }

  const title = "SSH 연결 " + profileActionVerb[mode];
  return <Dialog title={title} onClose={onClose} busy={busy}><form onSubmit={submit} aria-busy={busy}>
    {mode === "delete" ? <p className="confirm-copy"><strong>{profile?.name}</strong> 연결 정의를 삭제합니다. 열린 SSH 세션과 저장된 호스트 키 신뢰 기록은 유지됩니다.</p> : <>
      <label className="field">연결 이름<input autoFocus required disabled={busy} value={name} onChange={event => setName(event.target.value)} placeholder="예: 운영 서버" /></label>
      <label className="field">호스트 또는 IP<input required disabled={busy} value={host} onChange={event => setHost(event.target.value)} placeholder="예: server.example.com" /></label>
      <label className="field">포트<input required type="number" min="1" max="65535" step="1" disabled={busy} value={port} onChange={event => setPort(event.target.value)} /></label>
      <label className="field">사용자 이름<input required pattern="[A-Za-z0-9_.][A-Za-z0-9._-]*" disabled={busy} value={username} onChange={event => setUsername(event.target.value)} /></label>
      <label className="field">환경<select disabled={busy} value={environment} onChange={event => setEnvironment(event.target.value as SshProfile["environment"])}><option>DEV</option><option>STAGING</option><option>PROD</option></select></label>
      <p className="form-note">연결 정보만 저장합니다. 암호나 개인 키는 입력하지 않습니다. 운영 환경 연결은 열기 전 추가 확인합니다.</p>
    </>}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="dialog-actions"><button type="button" className="secondary" disabled={busy} onClick={onClose}>취소</button><button type="submit" className={mode === "delete" ? "danger" : "primary"} disabled={busy}>{busy ? "처리 중…" : profileSubmitVerb[mode]}</button></div>
  </form></Dialog>;
}

function AuditPanel({ location, onBack, backup, batchStart, batchRef, edits, profileNames, backupRequest }: {
  location?: AuditLocation; onBack: () => void; backup: BackupHistoryViewProps;
  edits?: boolean; profileNames: Map<string, string>; backupRequest?: number;
  batchStart?: BackupBatchStart; batchRef: React.Ref<BackupBatchHandle>;
}) {
  const [view, setView] = useState<"audit" | "backup" | "batch" | "edits">(backupRequest ? "backup" : batchStart ? "batch" : edits ? "edits" : "audit");
  useEffect(() => { if (backupRequest) setView("backup"); }, [backupRequest]);
  const [cursors, setCursors] = useState<(number | null)[]>(() => location ? [null, location.sequence + 1] : [null]);
  const [page, setPage] = useState<AuditPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [sshOpen, setSshOpen] = useState(false);
  const selectedSummary = useRef<HTMLElement>(null);
  const focused = useRef(false);
  const cursor = cursors[cursors.length - 1];
  const selectedId = location && cursor === location.sequence + 1 ? location.id : null;
  useEffect(() => {
    if (view !== "audit") return;
    let live = true;
    setLoading(true); setError("");
    call<AuditPage>("list_audit_events", { before: cursor })
      .then(result => { if (live) setPage(result); })
      .catch(e => { if (live) setError(errorText(e)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [cursor, refresh, view]);

  useEffect(() => {
    if (loading || view !== "audit" || focused.current || !selectedSummary.current) return;
    selectedSummary.current.focus();
    focused.current = true;
  }, [loading, page, view]);

  return <section className="audit-panel" aria-labelledby="audit-title">
    <header className="audit-header">
      <div className="audit-title">
        <button type="button" className="icon-button" aria-label="작업 공간으로" title="작업 공간으로" onClick={onBack}><ArrowLeft size={16} aria-hidden /></button>
        <h1 id="audit-title">작업 기록</h1>
      </div>
      <div className="audit-view-picker" role="group" aria-label="작업 기록 유형">
        <button type="button" aria-pressed={view === "audit"} onClick={() => setView("audit")}>감사 기록</button>
        <button type="button" aria-pressed={view === "edits"} onClick={() => setView("edits")}>행 편집 기록</button>
        <button type="button" aria-pressed={view === "backup"} onClick={() => setView("backup")}>백업 실행</button>
        <button type="button" aria-pressed={view === "batch"} onClick={() => setView("batch")}>백업 배치</button>
      </div>
      {view === "audit" && <button className="secondary small" disabled={loading} onClick={() => setRefresh(value => value + 1)}><RefreshCw size={14} aria-hidden /> 새로고침</button>}
    </header>
    {view === "edits" && <EditHistoryView names={profileNames} />}
    <BackupHistoryView {...backup} active={view === "backup"} />
    <BackupBatchView ref={batchRef} active={view === "batch"} start={batchStart}
      onFileBusy={backup.onFileBusy} onShow={() => setView("batch")} />
    {view === "audit" && <>
    <p className="audit-note">SQL, 행 데이터, 암호와 파일 경로는 기록하지 않습니다. 실행자는 로컬 사용자로만 표시되며 개인 계정 식별과 변조 방지는 아직 제공되지 않습니다.</p>
    {error && <div className="error-banner" role="alert">기록을 불러오지 못했습니다: {error}</div>}
    {!loading && page && selectedId && !page.events.some(event => event.id === selectedId) &&
      <div className="error-banner" role="alert">검색에서 선택한 기록을 찾을 수 없습니다.</div>}
    <div className="audit-card" aria-busy={loading}>
      {loading ? <p className="audit-empty">기록을 불러오는 중…</p> : page?.events.length ? <ul className="audit-list">{page.events.map(event => {
        const outcome = event.display_outcome;
        const selected = event.id === selectedId;
        return <li key={event.id} className={selected ? "audit-selected" : undefined}>
          <div className="audit-row"><div><strong>{auditOperationNames[event.operation] ?? event.operation}</strong> <span className={`audit-outcome ${outcome === "timed_out" ? "failed" : outcome}`}>{auditOutcomeNames[outcome] ?? outcome}</span><p>{new Date(event.occurred_at).toLocaleString("ko-KR")} · 로컬 사용자{event.environment ? ` · ${event.environment}` : ""}{event.affected_count !== null ? ` · ${event.affected_count}개 항목` : ""}</p></div><details open={selected || undefined}><summary ref={selected ? selectedSummary : undefined}>상세</summary><dl><dt>이벤트 ID</dt><dd>{event.id}</dd><dt>작업 ID</dt><dd>{event.correlation_id}</dd>{event.project_id && <><dt>프로젝트 ID</dt><dd>{event.project_id}</dd></>}{event.profile_id && <><dt>연결 ID</dt><dd>{event.profile_id}</dd></>}{event.object_name && <><dt>객체</dt><dd>{event.object_name}</dd></>}<dt>정책</dt><dd>{event.policy}</dd></dl></details></div>
        </li>;
      })}</ul> : <p className="audit-empty">아직 기록된 작업이 없습니다.</p>}
      <div className="pagination"><span>최대 100개씩 표시</span><div><button className="secondary" disabled={loading || cursors.length === 1} onClick={() => setCursors(items => items.slice(0, -1))}>이전</button><button className="secondary" disabled={loading || !page?.next_cursor} onClick={() => { if (page?.next_cursor) setCursors(items => [...items, page.next_cursor]); }}>이전 기록 더 보기</button></div></div>
    </div>
    <details className="ssh-history" onToggle={event => setSshOpen(event.currentTarget.open)}><summary>SSH 호스트 키 신뢰 기록</summary>{sshOpen && <SshTrustHistory />}</details>
    </>}
  </section>;
}

function SshTrustHistory() {
  const [cursors, setCursors] = useState<(number | null)[]>([null]);
  const [page, setPage] = useState<SshTrustPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const cursor = cursors[cursors.length - 1];
  useEffect(() => {
    let live = true;
    setLoading(true); setError("");
    call<SshTrustPage>("list_ssh_trust_events", { before: cursor }).then(result => { if (live) setPage(result); })
      .catch(e => { if (live) setError(errorText(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [cursor, refresh]);
  return <div className="ssh-history-content" aria-busy={loading}>
    <div className="ssh-history-heading"><p>호스트 이름·포트와 확인한 공개 키 지문을 이 장치에 기록합니다.</p><button className="secondary small" disabled={loading} onClick={() => setRefresh(value => value + 1)}>새로고침</button></div>
    {error && <p className="form-error" role="alert">신뢰 기록을 불러오지 못했습니다: {error}</p>}
    {loading ? <p className="audit-empty">기록을 불러오는 중…</p> : page?.events.length ? <ul className="audit-list">{page.events.map(event => <li key={event.id}>
      <div className="audit-row"><div><strong>{event.action === "replaced" ? "호스트 키 교체" : "호스트 키 신뢰"}</strong><p>{event.host.includes(":") ? `[${event.host}]` : event.host}:{event.port} · {new Date(event.occurred_at).toLocaleString("ko-KR")} · 로컬 사용자</p></div><details><summary>지문과 이벤트 ID</summary><dl>{event.previous_fingerprint && <><dt>이전 지문</dt><dd>{event.previous_fingerprint}</dd></>}<dt>확인한 지문</dt><dd>{event.fingerprint}</dd><dt>이벤트 ID</dt><dd>{event.id}</dd></dl></details></div>
    </li>)}</ul> : <p className="audit-empty">아직 신뢰한 호스트 키가 없습니다.</p>}
    <div className="pagination"><span>최대 100개씩 표시</span><div><button className="secondary" disabled={loading || cursors.length === 1} onClick={() => setCursors(items => items.slice(0, -1))}>이전</button><button className="secondary" disabled={loading || !page?.next_cursor} onClick={() => { if (page?.next_cursor) setCursors(items => [...items, page.next_cursor]); }}>이전 기록 더 보기</button></div></div>
  </div>;
}

function EmptyState({ title, text, action, onAction }: { title: string; text: string; action?: string; onAction?: () => void }) {
  return <div className="empty-state"><div className="empty-icon" aria-hidden><Layers3 size={27} /></div><h1>{title}</h1><p>{text}</p>{action && <button className="primary" onClick={onAction}><Plus size={16} /> {action}</button>}</div>;
}

const root = createRoot(document.getElementById("root")!);
const token = desktop && windowToken(location.hash);
if (token && getCurrentWindow().label === "terminal-" + token) {
  // Detached windows must never mount workspace restoration or another PTY reader.
  void import("./DetachedTerminal").then(({ DetachedTerminal }) => root.render(<DetachedTerminal token={token} />));
} else if (!desktop || getCurrentWindow().label === "main") {
  root.render(<React.StrictMode><WorkspaceRoot /></React.StrictMode>);
}

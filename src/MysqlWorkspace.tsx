import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Activity, Archive, ArchiveRestore, Code2, Database, Download, Plug, RefreshCw, Search as SearchIcon, ShieldCheck, Table2 } from "lucide-react";
import { BackupPlanDialog } from "./BackupPlanDialog";
import { useCatalogSource, type CatalogObjectRequest, type CatalogSource, type PublishCatalogSource } from "./catalogPalette";
import { Dialog } from "./Dialog";
import { DatabasePasswordField, useDatabaseCredentials, useInitialDatabaseLogin } from "./DatabasePasswordField";
import type { ReportDatabaseConnection } from "./DatabaseConnectionTabs";
import { DatabasePreviewGrid, DatabaseStatistics, type DatabasePreviewValue as MysqlValue } from "./DatabasePreviewGrid";
import { useGridFind, type GridFindRef } from "./GridFindBar";
import { DatabaseValueSearch } from "./DatabaseValueSearch";
import type { RelationSource } from "./relationNavigation";
import { RecordFormButton } from "./RecordForm";
import { previewRecords } from "./recordData";
import { LiveSchemaDictionaryDialog, type LiveSchemaDictionaryTarget } from "./LiveSchemaDictionaryDialog";
import { MysqlBackupDialog, type MysqlBackupTarget } from "./MysqlBackupDialog";
import { MysqlRestoreDialog } from "./MysqlRestoreDialog";
import { MysqlGridEditDialog, type MysqlEditOutcome, type MysqlEditTarget, type MysqlRowStamp } from "./MysqlGridEditDialog";
import { MysqlObjectStructure, mysqlStructureLabels, type MysqlObjectInfo, type MysqlStructure, type MysqlStructureSection } from "./MysqlObjectStructure";
import type { MysqlProfile } from "./MysqlProfileDialog";
import { MysqlPlanSupport, type MysqlPlanCapabilities } from "./MysqlPlanSupport";
import { MysqlResultExport, type MysqlExportTarget } from "./MysqlResultExport";
import { MysqlServerMonitor } from "./MysqlServerMonitor";
import { MysqlSqlWorkspace } from "./MysqlSqlWorkspace";
import { ObjectFavoriteButton } from "./ObjectFavoriteButton";
import { RelationalObjectSearchDialog } from "./RelationalObjectSearchDialog";
import { networkAddressText } from "./quickConnect";
import { ResultFileReport, type ExportReport } from "./ResultExportDialog";
import { SqlFileExecutionDialog } from "./SqlFileExecutionDialog";
import { OfflineSqlWorkspace, sqlDocumentEditorId, SqlWorkspaceTabs, useSqlScriptReveal, type SqlEditorState } from "./SqlTabs";
import { emptyTableQueryClauses, TableQueryControls } from "./TableQueryControls";
import { useNativeRead } from "./usePostgresRead";
import { useOpenNetworkFavorite, type FavoriteScope, type NetworkObjectFavorite, type WorkspaceFavorites } from "./workspaceFavorites";
import "./mysqlWorkspace.css";

const MysqlSchemaDiagramDialog = lazy(() => import("./MysqlSchemaDiagramDialog").then(module => ({ default: module.MysqlSchemaDiagramDialog })));

type Route = { id: string; name: string; port: number };
type Session = { id: string; version: string; engine: "MySQL" | "MariaDB"; database: string | null; tunnel: Route | null;
  grid_edit: boolean; credential_warning: string | null; capabilities: MysqlPlanCapabilities };
type Page<T> = { items: T[]; has_next: boolean };
type SearchHit = { schema: string; name: string; kind: "table" | "view"; table_type: string; engine: string | null };
type ObjectView = "columns" | "rows" | MysqlStructureSection;
const objectViewLabels: Record<ObjectView, string> = {
  columns: "열 구조", ...mysqlStructureLabels, rows: "데이터 미리보기",
};
const tableViews: ObjectView[] = ["columns", "indexes", "constraints", "references", "definition", "rows"];
const viewViews: ObjectView[] = ["columns", "definition", "rows"];
type Column = { name: string; data_type: string; column_type: string; nullable: boolean; key: string };
type Sample = {
  columns: Column[];
  rows: (MysqlValue | null)[][];
  more_columns: boolean;
  more_rows: boolean;
  stable_order: boolean;
  filter_columns?: string[];
  query_sql?: string;
  edit?: { rows: (MysqlRowStamp | null)[]; keys: string[]; columns: string[] };
};

export function MysqlWorkspace({ profile, editor, visible, initialLogin = false, onOpenTunnels, displayPath, onFileBusy, catalogObjectRequest, publishCatalogSource, onStatusChange,
  favoriteRequest, onFavoriteHandled, favoriteScope, favorites }: {
  profile: MysqlProfile; editor: SqlEditorState; visible: boolean; onOpenTunnels: () => void;
  initialLogin?: boolean;
  onStatusChange: ReportDatabaseConnection;
  displayPath: (value: string) => string; onFileBusy: (busy: boolean) => void;
  catalogObjectRequest: CatalogObjectRequest | null; publishCatalogSource: PublishCatalogSource;
  favoriteRequest: NetworkObjectFavorite | null; onFavoriteHandled: (target: NetworkObjectFavorite, opened?: boolean) => void;
  favoriteScope: FavoriteScope; favorites: WorkspaceFavorites;
}) {
  const settings = profile.settings;
  const [session, setSession] = useState<Session | null>(null);
  const [login, setLogin] = useState(false);
  const credentials = useDatabaseCredentials("mysql", login ? profile : null);
  const [confirmation, setConfirmation] = useState("");
  const [gridEdit, setGridEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [route, setRoute] = useState<Route | null>(null);
  const [routeRevision, setRouteRevision] = useState(0);
  const [database, setDatabase] = useState<string | null>(null);
  const [object, setObject] = useState<MysqlObjectInfo | null>(null);
  const [diagram, setDiagram] = useState<{ database: string; initialObject: string | null } | null>(null);
  const [dictionary, setDictionary] = useState<LiveSchemaDictionaryTarget | null>(null);
  const [view, setView] = useState<ObjectView>("columns");
  const [structurePage, setStructurePage] = useState(0);
  const [mode, setMode] = useState<"objects" | "sql" | "monitor">("objects");
  const [schemaSearch, setSchemaSearch] = useState("");
  const [objectSearch, setObjectSearch] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [schemaPage, setSchemaPage] = useState(0);
  const [objectPage, setObjectPage] = useState(0);
  const [rowPage, setRowPage] = useState(0);
  const [tableQuery, setTableQuery] = useState(emptyTableQueryClauses);
  const [objectVersion, setObjectVersion] = useState(0);
  const [backupTarget, setBackupTarget] = useState<MysqlBackupTarget | null>(null);
  const [backupPlanOpen, setBackupPlanOpen] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [fileRun, setFileRun] = useState<{ id: string; product: Session["engine"]; database: string | null } | null>(null);
  const [exportTarget, setExportTarget] = useState<MysqlExportTarget | null>(null);
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);
  const [editTarget, setEditTarget] = useState<MysqlEditTarget | null>(null);
  const [editReport, setEditReport] = useState<MysqlEditOutcome | null>(null);
  const [revision, setRevision] = useState(0);
  const gridFind = useGridFind();
  const objectHeading = useRef<HTMLHeadingElement>(null);
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const pendingObjectFocus = useRef<MysqlObjectInfo | null>(null);
  const active = useRef<string | null>(null);
  const preferredRoute = useRef<Route | null>(null);
  const mounted = useRef(false);
  const connecting = useRef(false);
  const production = settings.environment === "PROD";
  const sqlOpen = mode === "sql";
  useSqlScriptReveal(editor.revealRequest, sqlDocumentEditorId(editor.tabs.activeId), () => setMode("sql"));
  const monitorOpen = mode === "monitor";
  const nativeToolsUnavailable = session?.tunnel ? "백업과 복원은 직접 연결에서 사용할 수 있습니다." : undefined;
  const source = useMemo<CatalogSource | null>(() => session && database ? {
    id: session.id, engine: "mysql", product: session.engine, profileId: profile.id, revision: profile.revision, database,
  } : null, [session, database, profile.id, profile.revision]);
  useCatalogSource(source, publishCatalogSource);
  const catalogObject = session && catalogObjectRequest?.sessionId === session.id && catalogObjectRequest.object.engine === "mysql"
    ? catalogObjectRequest.object : null;

  const routeArgs = useMemo(() => login ? { profileId: profile.id, revision: profile.revision } : null,
    [login, profile.id, profile.revision]);
  const routes = useNativeRead<Route[]>("mysql_tunnel_options", routeArgs, routeRevision);
  const routeUnavailable = route !== null && !routes.data?.some(item => item.id === route.id);

  const schemaArgs = useMemo(() => session ? { id: session.id, search: schemaSearch, page: schemaPage } : null, [session, schemaSearch, schemaPage]);
  const objectArgs = useMemo(() => session && database ? { id: session.id, database, search: objectSearch, page: objectPage } : null,
    [session, database, objectSearch, objectPage]);
  const structureArgs = useMemo(() => session && database && object ? { id: session.id, database, table: object.name, includeRows: false } : null,
    [session, database, object]);
  const rowArgs = useMemo(() => structureArgs && view === "rows" ? {
    ...structureArgs, includeRows: true, grid: { page: rowPage, clauses: tableQuery },
  } : null, [structureArgs, view, rowPage, tableQuery]);
  const inspectionArgs = useMemo(() => session && database && object && view !== "columns" && view !== "rows" ? {
    id: session.id, database, table: object.name, section: view, page: structurePage,
  } : null, [session, database, object, view, structurePage]);
  const schemas = useNativeRead<Page<string>>("mysql_databases", schemaArgs, revision);
  const objects = useNativeRead<Page<MysqlObjectInfo>>("mysql_objects", objectArgs, revision);
  const structure = useNativeRead<Sample>("mysql_table", structureArgs, revision, true);
  const inspection = useNativeRead<MysqlStructure>("mysql_structure", inspectionArgs, revision);
  const rows = useNativeRead<Sample>("mysql_table", rowArgs, revision);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (active.current) void invoke("close_mysql", { id: active.current }).catch(() => {});
    };
  }, []);

  const loseConnection = useCallback((id: string, message: string) => {
    if (active.current !== id) return;
    active.current = null; setSession(null); setBackupTarget(null); setRestoring(false); setExportTarget(null); setDiagram(null); setDictionary(null); setSearchOpen(false); setError(message);
    onStatusChange("error");
    void invoke("close_mysql", { id }).catch(() => {});
  }, [onStatusChange]);

  useEffect(() => {
    if (!session?.tunnel) return;
    const { id, tunnel } = session;
    let live = true;
    void invoke<boolean>("wait_mysql_tunnel_end", { id }).then(stopped => {
      if (live && stopped) loseConnection(id, `SSH 터널 ‘${tunnel.name}’이 중단되어 MySQL 연결이 닫혔습니다. 터널을 시작한 뒤 다시 연결하세요.`);
    }).catch(cause => { if (live) loseConnection(id, String(cause)); });
    return () => { live = false; };
  }, [session, loseConnection]);

  useEffect(() => {
    const lost = [schemas.error, objects.error, structure.error, inspection.error, rows.error].find(message => message.includes("MySQL 연결이 닫혔습니다"));
    if (lost && session) loseConnection(session.id, lost);
  }, [session, schemas.error, objects.error, structure.error, inspection.error, rows.error, loseConnection]);

  function chooseDatabase(name: string | null) {
    setDatabase(name);
    chooseObject(null);
    setObjectSearch("");
    setObjectPage(0);
  }

  function chooseObject(next: MysqlObjectInfo | null) {
    setObjectVersion(version => version + 1);
    setObject(next);
    showView("columns");
    setTableQuery(emptyTableQueryClauses);
    setRowPage(0);
  }

  function showView(next: ObjectView) {
    if (next !== view) {
      setView(next);
      setStructurePage(0);
    }
  }

  function followRelation(targetDatabase: string, target: MysqlObjectInfo) {
    if (targetDatabase !== database) chooseDatabase(targetDatabase);
    chooseObject(target);
  }

  function openSelectedObject(targetDatabase: string, item: MysqlObjectInfo, nextView: ObjectView = "columns") {
    pendingObjectFocus.current = item;
    followRelation(targetDatabase, item);
    setView(nextView);
    setStructurePage(0);
    setMode("objects");
    setError("");
  }
  const openCatalogObject = useEffectEvent(openSelectedObject);
  useEffect(() => {
    if (!catalogObject) return;
    openCatalogObject(catalogObject.schema, catalogObject.item);
  }, [catalogObject]);
  useEffect(() => {
    if (!object || pendingObjectFocus.current !== object || mode !== "objects") return;
    pendingObjectFocus.current = null;
    objectHeading.current?.focus();
  }, [object, mode]);
  const openFavoriteLogin = useEffectEvent(openLogin);
  useInitialDatabaseLogin(initialLogin, Boolean(session), openLogin);
  useEffect(() => { if (favoriteRequest && !session) openFavoriteLogin(); }, [favoriteRequest, session]);
  useOpenNetworkFavorite<MysqlObjectInfo>({ target: favoriteRequest, sessionId: session?.id, onOpen: openSelectedObject,
    onError: setError, onHandled: onFavoriteHandled });

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (connecting.current || routeUnavailable || credentials.clearing) return;
    connecting.current = true; setBusy(true); setError("");
    onStatusChange("connecting");
    try {
      const next = await invoke<Session>("open_mysql", {
        ...credentials.take(), profileId: profile.id, revision: profile.revision, confirmation, tunnelId: route?.id ?? null, gridEdit,
      });
      if (!mounted.current) { await invoke("close_mysql", { id: next.id }); return; }
      active.current = next.id; chooseDatabase(next.database); setSchemaSearch(""); setSchemaPage(0);
      preferredRoute.current = next.tunnel;
      setSession(next); setLogin(false); setExportReport(null); setEditReport(null);
      onStatusChange("connected");
    } catch (cause) {
      if (mounted.current) {
        setError(String(cause));
        onStatusChange("error");
        if (route) setRouteRevision(value => value + 1);
      }
    }
    finally { connecting.current = false; if (mounted.current) setBusy(false); }
  }

  async function disconnect() {
    const id = active.current;
    if (!id) return;
    active.current = null; setSession(null); setBackupTarget(null); setRestoring(false); setExportTarget(null); setDiagram(null); setDictionary(null); setSearchOpen(false); chooseDatabase(null); setError("");
    setMode("objects");
    onStatusChange(null);
    try { await invoke("close_mysql", { id }); }
    catch (cause) { if (mounted.current) setError(String(cause)); }
  }

  function beginExport(target: MysqlExportTarget) {
    setExportReport(null);
    setExportTarget(target);
  }

  function beginEdit(data: Sample, row: number) {
    const stamp = data.edit?.rows[row];
    if (!session || !database || !object || !data.edit || !stamp) return;
    const allowed = new Set(data.edit.columns);
    const fields = data.columns.flatMap((column, index) => allowed.has(column.name) ? [{ ...column, cell: data.rows[row][index] ?? null }] : []);
    setEditReport(null);
    setEditTarget({ id: session.id, database, table: object.name, keys: data.edit.keys, stamp, fields });
  }

  function finishEdit(outcome: MysqlEditOutcome) {
    setEditTarget(null);
    setEditReport(outcome);
    setRevision(value => value + 1);
  }

  function openLogin() {
    setError(""); setConfirmation(""); setGridEdit(false); setRoute(preferredRoute.current); setLogin(true);
  }

  function closeLogin() {
    setLogin(false); setError("");
    if (favoriteRequest) onFavoriteHandled(favoriteRequest);
  }

  return <section className="mysql-workspace" aria-label="MySQL 작업 공간">
    <div className="content-header">
      <div className="database-target">
        <h1><Database size={21} aria-hidden /><span>{settings.name}</span><span className={`environment ${settings.environment.toLowerCase()}`}>{settings.environment}</span></h1>
        <div className="mysql-server-line">
          <p className="path">{session ? `${session.engine} · ${session.version}` : "MySQL · MariaDB"} · {networkAddressText(settings)}
            {session?.tunnel && ` · SSH 터널 ${session.tunnel.name}`}</p>
          {session && <MysqlPlanSupport key={session.id} engine={session.engine} version={session.version} capabilities={session.capabilities} />}
        </div>
      </div>
      <div className="header-actions">
        <button type="button" className="secondary" onClick={() => setBackupPlanOpen(true)}><Archive size={15} aria-hidden /> 백업 계획</button>
        <span className="readonly"><ShieldCheck size={14} aria-hidden /> {session?.grid_edit ? "그리드 편집 허용" : "읽기 전용"}</span>
        <button type="button" className="secondary" aria-pressed={sqlOpen} onClick={() => setMode(sqlOpen ? "objects" : "sql")}><Code2 size={15} aria-hidden /> SQL 편집기</button>
        {session ? <>
          <button type="button" className="secondary" aria-pressed={monitorOpen} onClick={() => setMode(monitorOpen ? "objects" : "monitor")}><Activity size={15} aria-hidden /> 서버 모니터</button>
          <button type="button" className="secondary" disabled={Boolean(nativeToolsUnavailable)} title={nativeToolsUnavailable}
            onClick={() => setRestoring(true)}><ArchiveRestore size={15} aria-hidden /> DB 복원</button>
          {!monitorOpen && <button type="button" className="secondary" onClick={() => setRevision(value => value + 1)}><RefreshCw size={14} aria-hidden /> 새로 고침</button>}
          <button type="button" className="secondary" onClick={() => void disconnect()}>MySQL 연결 끊기</button></> :
          <button type="button" className="primary" onClick={openLogin}><Plug size={15} aria-hidden /> MySQL 연결</button>}
      </div>
    </div>
    {error && !login && <p className="error-banner" role="alert">{error}</p>}
    {session && favoriteRequest && <p className="form-note" role="status">즐겨찾기 객체를 확인하는 중…</p>}
    {session?.credential_warning && <p className="form-note" role="status">{session.credential_warning}</p>}
    {editReport && <div className="mysql-export-report" role={editReport.status === "unknown" ? "alert" : "status"}>
      <div>{editReport.status === "unknown" ? "서버의 커밋 결과를 확인할 수 없습니다. 다시 적용하기 전에 현재 행을 확인하세요."
        : editReport.affected_rows ? "행 변경을 적용했습니다." : "이미 같은 값입니다."}
        {editReport.status === "applied" && editReport.audit_warning && <span>변경을 적용했지만 작업 기록을 저장하지 못했습니다.</span>}
      </div>
      <button type="button" className="secondary small" onClick={() => setEditReport(null)}>확인</button>
    </div>}
    {exportReport && <ResultFileReport report={exportReport} onDismiss={() => setExportReport(null)} />}
    {!session && sqlOpen && <OfflineSqlWorkspace editor={editor} language="mysql" />}
    {session && <div hidden={monitorOpen}><div className="mysql-layout">
      <div className="mysql-catalog">
        <section className="results-card" aria-label="MySQL 데이터베이스 목록">
          <div className="catalog-search-actions">
            <button type="button" ref={searchTrigger} className="secondary small" aria-haspopup="dialog" onClick={() => setSearchOpen(true)}>
              <SearchIcon size={14} aria-hidden /> 객체 검색
            </button>
            <DatabaseValueSearch key={session.id} id={session.id} engine="mysql" current={database ?? undefined}
              connection={`${session.engine} · ${settings.name}`} onOpen={(hit, clauses) => {
                openSelectedObject(hit.schema, { name: hit.table, kind: hit.kind, engine: hit.engine }, "rows");
                setTableQuery(clauses);
              }} />
          </div>
          <div className="panel-heading"><h2>데이터베이스</h2></div>
          <Search label="데이터베이스 검색" onSearch={value => { setSchemaSearch(value); setSchemaPage(0); }} />
          <ReadNotice loading={schemas.loading} error={schemas.error} empty={schemas.data?.items.length === 0} />
          <ul className="mysql-catalog-items">{schemas.data?.items.map(name => <li key={name}>
            <button type="button" aria-current={name === database || undefined} onClick={() => chooseDatabase(name)}><Database size={14} aria-hidden /><span>{name}</span></button>
          </li>)}</ul>
          <Pager page={schemaPage} loading={schemas.loading} hasNext={schemas.data?.has_next === true} onPage={setSchemaPage} />
        </section>
        {database && <section className="results-card" aria-label="MySQL 테이블과 뷰">
          <div className="panel-heading mysql-catalog-heading"><h2 title={database}>{database}</h2>
            <div>
              <button type="button" className="secondary small" aria-haspopup="dialog"
                onClick={() => setDiagram({ database, initialObject: object?.kind.endsWith("VIEW") ? null : object?.name ?? null })}>관계도</button>
              <button type="button" className="secondary small" aria-haspopup="dialog" onClick={() => setDictionary({
                engine: "mysql", product: session.engine, id: session.id, profileId: profile.id, database, object: object?.name ?? null,
                connection: settings.name, environment: settings.environment,
              })}>데이터 사전</button>
              <button type="button" className="secondary small" title={nativeToolsUnavailable} disabled={Boolean(nativeToolsUnavailable)}
                onClick={() => setBackupTarget({ database, table: null })}><Archive size={14} aria-hidden /> DB 백업</button>
            </div>
          </div>
          <Search key={database} label="테이블 및 뷰 검색" onSearch={value => { setObjectSearch(value); setObjectPage(0); }} />
          <ReadNotice loading={objects.loading} error={objects.error} empty={objects.data?.items.length === 0} />
          <ul className="mysql-catalog-items">{objects.data?.items.map(item => <li key={item.name}>
            <button type="button" aria-current={object?.name === item.name || undefined} onClick={() => {
              if (object?.name !== item.name) chooseObject(item);
              else showView("columns");
              setMode("objects");
            }}>
              <Table2 size={14} aria-hidden /><span>{item.name}</span><small>{item.kind.endsWith("VIEW") ? "뷰" : "테이블"}</small>
            </button>
          </li>)}</ul>
          <Pager page={objectPage} loading={objects.loading} hasNext={objects.data?.has_next === true} onPage={setObjectPage} />
        </section>}
      </div>
      <div className="mysql-detail">
      <section className="results-card" aria-label="MySQL 객체 상세" hidden={sqlOpen}>
        <div className="panel-heading"><h2 ref={objectHeading} tabIndex={-1}>{object?.name ?? "객체 상세"}</h2>{object?.engine && <span>{object.engine}</span>}
          {database && object && structure.data && <ObjectFavoriteButton target={{ kind: "mysql_object", profile_id: profile.id,
            schema_name: database, object_name: object.name }} sessionId={session.id} scope={favoriteScope} favorites={favorites} />}
        </div>
        {!object && <p className="result-empty">데이터베이스에서 테이블이나 뷰를 선택하세요.</p>}
        {object && <>
          <div className="mysql-views" aria-label="객체 보기" role="group">
            {(object.kind.endsWith("VIEW") ? viewViews : tableViews).map(item =>
              <button key={item} type="button" className="secondary small" aria-pressed={view === item}
                onClick={() => showView(item)}>{objectViewLabels[item]}</button>)}
            {view === "rows" && database && !!rows.data?.rows.length && <RecordFormButton snapshot={rows.data}
              disabled={rows.loading} source={previewRecords({
                engine: "mysql", profile: profile.id, revision: profile.revision, schema: database, table: object.name, clauses: tableQuery,
              }, rows.data, session.id, rowPage)} />}
            {view === "rows" && rows.data && <DatabaseStatistics find={gridFind} engine="mysql" data={rows.data} offset={rowPage * 50} disabled={rows.loading} />}
            {view === "rows" && database && <button type="button" className="secondary small" disabled={!rows.data}
              onClick={() => beginExport({ kind: "table", database, table: object.name, clauses: tableQuery })}>
              <Download size={14} aria-hidden /> 결과 내보내기</button>}
            {object.kind === "BASE TABLE" && database && <button type="button" className="secondary small"
              disabled={Boolean(nativeToolsUnavailable)} title={nativeToolsUnavailable} onClick={() => setBackupTarget({ database, table: object.name })}>
              <Archive size={14} aria-hidden /> 테이블 백업</button>}
          </div>
          {view === "columns" && <>
            <ReadNotice loading={structure.loading} error={structure.error} />
            {structure.data && <TableStructure data={structure.data} />}
          </>}
          {inspectionArgs && <section aria-label={objectViewLabels[view]} aria-busy={inspection.loading}>
            <ReadNotice loading={inspection.loading} error={inspection.error} />
            {inspection.data && <MysqlObjectStructure data={inspection.data} target={`${database}.${object.name}`} onFollow={followRelation} />}
            {view !== "definition" && <Pager page={structurePage} loading={inspection.loading}
              hasNext={inspection.data != null && inspection.data.section !== "definition" && inspection.data.has_next} onPage={setStructurePage} />}
          </section>}
          <div hidden={view !== "rows"}>
            {database && structure.data?.filter_columns && <TableQueryControls
              key={JSON.stringify([session.id, database, object.name, objectVersion])}
              columns={structure.data.filter_columns} busy={rows.loading} initialClauses={tableQuery}
              target={{ engine: "mysql", profile_id: profile.id, revision: profile.revision, schema: database, object: object.name }}
              apply={clauses => { setTableQuery(clauses); setRowPage(0); }} />}
            <ReadNotice loading={rows.loading} error={rows.error} />
            {rows.data && <RowPage gridFind={gridFind} data={rows.data} page={rowPage}
              source={database && object.kind === "BASE TABLE" && !rows.loading
                ? { id: session.id, engine: "mysql", schema: database, table: object.name, object: null } : undefined}
              onEdit={row => rows.data && beginEdit(rows.data, row)} />}
            <Pager page={rowPage} loading={rows.loading} hasNext={rows.data?.more_rows === true} onPage={setRowPage} rowNavigation />
          </div>
        </>}
      </section>
      <div hidden={!sqlOpen}>
        <SqlWorkspaceTabs key={session.id} editor={editor} render={tab =>
          <MysqlSqlWorkspace id={session.id} projectId={profile.project_id} database={database} capabilities={session.capabilities}
            connection={settings.name} environment={settings.environment} tab={tab} onExport={beginExport}
            onRunFile={() => setFileRun({ id: session.id, product: session.engine, database })} />} />
      </div>
      </div>
    </div></div>}
    {session && monitorOpen && <MysqlServerMonitor key={session.id} id={session.id} engine={session.engine} visible={visible}
      name={settings.name} environment={settings.environment} onBusy={onFileBusy} />}
    {session && searchOpen && <RelationalObjectSearchDialog<SearchHit> id={session.id}
      title={`${session.engine} 객체 검색`} command="mysql_search_objects" overallScope="접근 가능한 데이터베이스 전체"
      currentScope={database ? { name: database, label: `현재 데이터베이스 · ${database}` } : undefined}
      commentLabel="테이블·열 주석" definition={{ label: "뷰 SQL 정의", viewsOnly: true }}
      onOpen={(hit, field) => {
        setSearchOpen(false);
        openSelectedObject(hit.schema, { name: hit.name, kind: hit.table_type, engine: hit.engine },
          field === "definition" ? "definition" : field === "name" ? "rows" : "columns");
      }}
      onClose={() => { setSearchOpen(false); searchTrigger.current?.focus(); }} />}
    {session && diagram && <Suspense fallback={null}>
      <MysqlSchemaDiagramDialog id={session.id} engine={session.engine} database={diagram.database} connection={settings.name}
        initialObject={diagram.initialObject} onOpen={openSelectedObject} onClose={() => setDiagram(null)} />
    </Suspense>}
    {dictionary && session && <LiveSchemaDictionaryDialog target={dictionary} onBusy={onFileBusy} onClose={() => setDictionary(null)} />}
    {session && backupTarget && <MysqlBackupDialog id={session.id} engine={session.engine} target={backupTarget}
      connection={settings.name} environment={settings.environment} onClose={() => setBackupTarget(null)} />}
    {backupPlanOpen && <BackupPlanDialog mysql={profile} profile={{ id: profile.id, name: settings.name,
      environment: settings.environment, path: `${networkAddressText(settings)}${settings.database ? ` / ${settings.database}` : ""}` }}
      displayPath={displayPath} onFileBusy={onFileBusy} onClose={() => setBackupPlanOpen(false)} />}
    {session && restoring && <MysqlRestoreDialog id={session.id} engine={session.engine}
      server={`${settings.name} · ${networkAddressText(settings)}`} environment={settings.environment}
      onClose={() => setRestoring(false)} onResult={() => setRevision(value => value + 1)} />}
    {fileRun && <SqlFileExecutionDialog target={{ engine: "mysql", ...fileRun, name: settings.name,
      environment: settings.environment, server: networkAddressText(settings) }} onBusy={onFileBusy}
      unavailable={session?.id === fileRun.id ? "" : "파일 실행 대상 연결이 닫혔습니다."}
      onClose={() => setFileRun(null)} onApplied={() => setRevision(value => value + 1)} />}
    {session && exportTarget && <MysqlResultExport id={session.id} profile={settings} target={exportTarget}
      onClose={() => setExportTarget(null)} onExported={report => { setExportTarget(null); setExportReport(report); }} />}
    {editTarget && <MysqlGridEditDialog target={editTarget} environment={settings.environment}
      unavailable={session?.id !== editTarget.id} onApplied={finishEdit} onClose={() => setEditTarget(null)} />}
    {login && <Dialog title="MySQL 계열 연결" busy={busy || credentials.clearing} onClose={closeLogin}>
      <form aria-busy={busy} onSubmit={event => void connect(event)}>
        <p className="confirm-copy"><strong>{settings.name} · {settings.environment}</strong><br />{networkAddressText(settings)} · {settings.username}</p>
        {settings.client_certificate_path && <p className="form-note">TLS 클라이언트 인증서 사용</p>}
        <label className="field">연결 경로<select value={route?.id ?? ""} disabled={busy} onChange={event =>
          setRoute(routes.data?.find(item => item.id === event.target.value) ?? null)}>
          <option value="">직접 연결</option>
          {route && routeUnavailable && <option value={route.id} disabled>{route.name} · {routes.loading ? "확인 중" : "사용할 수 없음"}</option>}
          {routes.data?.map(item => <option value={item.id} key={item.id}>{item.name} · 127.0.0.1:{item.port}</option>)}
        </select></label>
        {routeUnavailable && !routes.loading && <p className="form-note">선택한 터널을 시작한 뒤 목록을 새로 고침하세요.</p>}
        {!routes.loading && (routeUnavailable || !routes.data?.length) && <div className="dialog-actions">
          <button type="button" className="secondary small" disabled={busy} onClick={() => setRouteRevision(value => value + 1)}>터널 목록 새로 고침</button>
          <button type="button" className="secondary small" disabled={busy || credentials.clearing} onClick={() => { closeLogin(); onOpenTunnels(); }}>SSH 터널 열기</button>
        </div>}
        {routes.error && <p className="form-error" role="alert">{routes.error}</p>}
        <DatabasePasswordField credentials={credentials} disabled={busy} allowRemember />
        {production && <label className="field">운영 환경 확인<input required placeholder="PROD" value={confirmation}
          autoComplete="off" disabled={busy} onChange={event => setConfirmation(event.target.value)} /></label>}
        <label className="postgres-edit-opt-in"><input type="checkbox" checked={gridEdit} disabled={busy}
          onChange={event => setGridEdit(event.target.checked)} /> 이 연결에서 데이터 그리드 편집 허용</label>
        {!settings.tls && <p className="form-note">{route ? "SSH 게이트웨이와 데이터베이스 사이에는 TLS가 적용되지 않습니다." : "일반 TCP 연결에는 TLS 전송 보호가 적용되지 않습니다."}</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions"><button type="submit" className="primary" disabled={busy || credentials.clearing || routeUnavailable || (production && confirmation !== "PROD")}>{busy ? "연결 중…" : "연결"}</button></div>
      </form>
    </Dialog>}
  </section>;
}

function Search({ label, onSearch }: { label: string; onSearch: (value: string) => void }) {
  const [text, setText] = useState("");
  return <form className="mysql-search" onSubmit={event => { event.preventDefault(); onSearch(text); }}>
    <input type="search" aria-label={label} placeholder={label} value={text} maxLength={256} onChange={event => setText(event.target.value)} />
    <button type="submit" className="secondary small">검색</button>
  </form>;
}

function ReadNotice({ loading, error, empty = false }: { loading: boolean; error: string; empty?: boolean }) {
  if (error) return <p className="error-banner" role="alert">{error}</p>;
  if (loading) return <p className="result-empty" role="status">조회 중…</p>;
  return empty ? <p className="result-empty">조회할 항목이 없습니다.</p> : null;
}

function Pager({ page, loading, hasNext, onPage, rowNavigation = false }: {
  page: number; loading: boolean; hasNext: boolean; onPage: (page: number) => void; rowNavigation?: boolean;
}) {
  if (!page && !hasNext) return null;
  return <div className="mysql-pager" role={rowNavigation ? "group" : undefined} aria-label={rowNavigation ? "데이터 페이지" : undefined}>
    {rowNavigation && <button type="button" className="secondary small" disabled={loading || !page} onClick={() => onPage(0)}>처음</button>}
    <button type="button" className="secondary small" disabled={loading || !page} onClick={() => onPage(page - 1)}>이전</button>
    <span>{page + 1} 페이지</span>
    <button type="button" className="secondary small" disabled={loading || !hasNext} onClick={() => onPage(page + 1)}>다음</button>
  </div>;
}

function TableStructure({ data }: { data: Sample }) {
  return <>
    {data.more_columns && <p className="form-note mysql-table-note">앞 128개 열을 표시합니다.</p>}
    <div className="mysql-table" tabIndex={0} role="region" aria-label="MySQL 열 구조 스크롤">
      <table aria-label="MySQL 열 구조"><thead><tr><th scope="col">열</th><th scope="col">타입</th><th scope="col">NULL 허용</th><th scope="col">키</th></tr></thead>
        <tbody>{data.columns.map(column => <tr key={column.name}><th scope="row">{column.name}</th><td><code>{column.column_type}</code></td>
          <td>{column.nullable ? "예" : "아니요"}</td><td>{column.key || "—"}</td></tr>)}</tbody>
      </table>
    </div>
  </>;
}

function RowPage({ gridFind, data, page, source, onEdit }: {
  gridFind: GridFindRef; data: Sample; page: number; source?: RelationSource; onEdit: (row: number) => void;
}) {
  const offset = page * 50;
  return <>
    <p className="form-note mysql-table-note" role="status">
      {data.rows.length ? `${offset + 1}–${offset + data.rows.length}행` : "조건에 맞는 행이 없습니다."}
      {data.more_columns && " · 앞 128개 열"}
    </p>
    {!data.stable_order && <p className="form-note mysql-table-note">기본 키가 없는 결과는 페이지를 이동할 때 행 순서가 달라질 수 있습니다.</p>}
    {data.rows.length > 0 && <DatabasePreviewGrid find={gridFind} offset={offset} columns={data.columns} rows={data.rows} label="MySQL 데이터 미리보기"
      source={source} rowAction={data.edit ? row => data.edit?.rows[row] && <button type="button" className="secondary small"
        aria-label={`${offset + row + 1}행 편집`} onClick={() => onEdit(row)}>편집</button> : undefined} />}
    {data.query_sql && <details className="table-query-sql">
      <summary>조회 SQL</summary>
      <p className="form-note">조건 값과 행 위치는 매개변수(?)로 전달합니다.</p>
      <pre><code>{data.query_sql}</code></pre>
    </details>}
  </>;
}

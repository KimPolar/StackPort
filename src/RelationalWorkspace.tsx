import { lazy, Suspense, useCallback, useEffect, useEffectEvent, useId, useMemo, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Archive, BookOpen, Database, Download, Network, Plug, RefreshCw, RotateCcw, Search, ShieldCheck } from "lucide-react";
import { DatabasePreviewGrid, DatabaseStatistics, type DatabasePreviewValue } from "./DatabasePreviewGrid";
import { DatabaseValueSearch } from "./DatabaseValueSearch";
import { useGridFind } from "./GridFindBar";
import { DatabasePasswordField, useDatabaseCredentials, useInitialDatabaseLogin } from "./DatabasePasswordField";
import type { ReportDatabaseConnection } from "./DatabaseConnectionTabs";
import { relationalObjectLabels as objectKind, useCatalogSource, type CatalogObjectRequest, type CatalogSource, type PublishCatalogSource,
  type RelationalCatalogObject as ServerObject, type RelationalEngine } from "./catalogPalette";
import { Dialog } from "./Dialog";
import { LiveSchemaDictionaryDialog, type LiveSchemaDictionaryTarget } from "./LiveSchemaDictionaryDialog";
import { ObjectDefinitionPanel } from "./ObjectDefinitionPanel";
import { ObjectFavoriteButton } from "./ObjectFavoriteButton";
import { OracleDataPumpDialog } from "./OracleDataPumpDialog";
import { RelationalObjectSearchDialog } from "./RelationalObjectSearchDialog";
import { RelationalScriptWorkspace } from "./RelationalScriptWorkspace";
import { PostgresPager } from "./PostgresPager";
import { RecordFormButton } from "./RecordForm";
import { previewRecords } from "./recordData";
import { ResultFileDialog, ResultFileReport, type ExportDriver, type ExportOutcome, type ExportReport } from "./ResultExportDialog";
import { SqlServerObjectStructure, type SqlServerRelatedTable } from "./SqlServerObjectStructure";
import { SqlServerBackupDialog } from "./SqlServerBackupDialog";
import { SqlServerRestoreDialog } from "./SqlServerRestoreDialog";
import { SqlServerSqlWorkspace } from "./SqlServerSqlWorkspace";
import { SqlFileExecutionDialog } from "./SqlFileExecutionDialog";
import { OfflineSqlWorkspace, sqlDocumentEditorId, SqlWorkspaceTabs, useSqlScriptReveal, type SqlEditorState } from "./SqlTabs";
import { emptyTableQueryClauses, TableQueryControls, type TableQueryClauses } from "./TableQueryControls";
import { networkAddressText } from "./quickConnect";
import { useNativeRead } from "./usePostgresRead";
import { useOpenNetworkFavorite, type FavoriteScope, type NetworkObjectFavorite, type WorkspaceFavorites } from "./workspaceFavorites";
import "./mysqlWorkspace.css";

const SqlServerSchemaDiagramDialog = lazy(async () => ({ default: (await import("./SqlServerSchemaDiagramDialog")).SqlServerSchemaDiagramDialog }));
const OracleSchemaDiagramDialog = lazy(async () => ({ default: (await import("./OracleSchemaDiagramDialog")).OracleSchemaDiagramDialog }));
const SnowflakeSchemaDiagramDialog = lazy(async () => ({ default: (await import("./SnowflakeSchemaDiagramDialog")).SnowflakeSchemaDiagramDialog }));

type Session = { id: string; database: string; version: string; context?: string; credential_warning?: string | null };
type CatalogPage<T> = { items: T[]; has_next: boolean };
type ObjectView = "data" | "columns" | "structure" | "definition";
type Column = { name: string; data_type: string; nullable: boolean; identity: boolean };
type DataPage = {
  columns: Column[]; rows: (DatabasePreviewValue | null)[][]; has_next: boolean;
  stable_order: boolean; more_columns: boolean;
  query_sql: string;
};

type Adapter = { engine: string; prefix: RelationalEngine };
type Profile = { id: string; project_id: string; revision: number; settings: { name: string; host: string; port?: number; environment: string } };
type Favorites = { favoriteRequest: NetworkObjectFavorite | null; onFavoriteHandled: (target: NetworkObjectFavorite, opened?: boolean) => void;
  favoriteScope: FavoriteScope; favorites: WorkspaceFavorites };

export function RelationalWorkspace({ profile, editor, initialLogin = false, engine, prefix, database, passwordless = false, passwordLimit = 128, transportNote, tokenLabel, onBackupPlan, onFileBusy,
  catalogObjectRequest, publishCatalogSource, onStatusChange, favoriteRequest, onFavoriteHandled, favoriteScope, favorites }: Adapter & Favorites & {
  profile: Profile; editor: SqlEditorState; database: string; passwordless?: boolean; passwordLimit?: number; transportNote?: string; tokenLabel?: string;
  initialLogin?: boolean;
  onBackupPlan?: () => void;
  onFileBusy?: (busy: boolean) => void;
  catalogObjectRequest: CatalogObjectRequest | null;
  publishCatalogSource: PublishCatalogSource;
  onStatusChange: ReportDatabaseConnection;
}) {
  const [session, setSession] = useState<Session | null>(null);
  const [login, setLogin] = useState(false);
  const [backupTool, setBackupTool] = useState<"backup" | "restore" | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const active = useRef<string | null>(null);
  const mounted = useRef(false);
  const pending = useRef(false);
  const confirmationHint = useId();
  const { settings } = profile;
  const credentials = useDatabaseCredentials(prefix, login ? profile : null);
  const usesToken = prefix === "snowflake";
  const production = settings.environment === "PROD";
  const endpoint = settings.port === undefined ? settings.host : networkAddressText({ host: settings.host, port: settings.port });
  const [offlineSql, setOfflineSql] = useState(false);
  useSqlScriptReveal(session ? undefined : editor.revealRequest, sqlDocumentEditorId(editor.tabs.activeId), () => setOfflineSql(true));
  const [catalogRevision, setCatalogRevision] = useState(0);
  const refreshCatalog = useCallback(() => setCatalogRevision(current => current + 1), []);
  const source = useMemo<CatalogSource | null>(() => session && ({
    id: session.id, engine: prefix, profileId: profile.id, revision: profile.revision, refreshCatalog,
  }), [session, prefix, profile.id, profile.revision, refreshCatalog]);
  useCatalogSource(source, publishCatalogSource);
  const catalogObject = session && catalogObjectRequest?.sessionId === session.id && catalogObjectRequest.object.engine === "relational"
    ? catalogObjectRequest.object.item : null;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (active.current) void invoke("close_" + prefix, { id: active.current }).catch(() => {});
    };
  }, [prefix]);

  function closeLogin() {
    setLogin(false); credentials.setPassword(""); setConfirmation(""); setError("");
  }

  function cancelLogin() {
    closeLogin();
    if (favoriteRequest) onFavoriteHandled(favoriteRequest);
  }

  function openLogin() {
    setError(""); setConfirmation(""); setLogin(true);
  }
  const openFavoriteLogin = useEffectEvent(openLogin);
  useInitialDatabaseLogin(initialLogin, Boolean(session), openLogin);
  useEffect(() => { if (favoriteRequest && !session) openFavoriteLogin(); }, [favoriteRequest, session]);

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (pending.current || credentials.clearing) return;
    pending.current = true; setBusy(true); setError("");
    onStatusChange("connecting");
    try {
      const input = credentials.take();
      const authentication = usesToken
        ? { token: input.password, useSavedToken: input.useSavedPassword, rememberToken: input.rememberPassword }
        : passwordless ? { password: "" } : input;
      const next = await invoke<Session>("open_" + prefix, {
        profileId: profile.id, revision: profile.revision, confirmation,
        ...authentication,
      });
      if (!mounted.current) { await invoke("close_" + prefix, { id: next.id }); return; }
      active.current = next.id; setSession(next); closeLogin();
      onStatusChange("connected");
    } catch (cause) {
      if (mounted.current) { setError(String(cause)); onStatusChange("error"); }
    }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  }

  function disconnect() {
    const id = active.current;
    if (!id) return;
    active.current = null; setSession(null); setBackupTool(null); setError("");
    onStatusChange(null);
    void invoke("close_" + prefix, { id }).catch(cause => { if (mounted.current) setError(String(cause)); });
  }

  return <section className="mysql-workspace" aria-label={engine + " 작업 공간"}>
    <header className="content-header">
      <div className="database-target">
        <h1><Database size={21} aria-hidden /><span>{settings.name}</span><span className={`environment ${settings.environment.toLowerCase()}`}>{settings.environment}</span></h1>
        <p className="path">{engine} · {endpoint} / {session?.database ?? database}{session && <> · {session.version}{session.context && <> · {session.context}</>}</>}</p>
      </div>
      <div className="header-actions">
        <span className="readonly"><ShieldCheck size={14} aria-hidden /> 계정 권한 적용</span>
        {!session && <button type="button" className="secondary" aria-pressed={offlineSql} onClick={() => setOfflineSql(value => !value)}>SQL 편집기</button>}
        {onBackupPlan && <button type="button" className="secondary" aria-haspopup="dialog" onClick={onBackupPlan}>백업 계획</button>}
        {session ? <>
          {prefix === "sql_server" && <>
            <button type="button" className="secondary" onClick={() => setBackupTool("backup")}><Archive size={15} aria-hidden /> DB 백업</button>
            <button type="button" className="secondary" onClick={() => setBackupTool("restore")}><RotateCcw size={15} aria-hidden /> DB 복원</button>
          </>}
          {prefix === "oracle" && <button type="button" className="secondary" onClick={() => setBackupTool("backup")}>
            <Archive size={15} aria-hidden /> Data Pump</button>}
          <button type="button" className="secondary" onClick={disconnect}>{engine} 연결 끊기</button></>
          : <button type="button" className="primary" onClick={openLogin}><Plug size={15} aria-hidden /> {engine} 연결</button>}
      </div>
    </header>
    {error && !login && <p className="error-banner" role="alert">{error}</p>}
    {session?.credential_warning && <p className="form-note" role="status">{session.credential_warning}</p>}
    {!session && offlineSql && <OfflineSqlWorkspace editor={editor} language={prefix === "sql_server" ? "tsql" : prefix} />}
    {session && <RelationalViews key={session.id} session={session} profile={profile} editor={editor} engine={engine} prefix={prefix}
      revision={catalogRevision} refresh={refreshCatalog}
      endpoint={endpoint} onFileBusy={onFileBusy} catalogObject={catalogObject} favoriteRequest={favoriteRequest} initialSqlVisible={offlineSql}
      onFavoriteHandled={onFavoriteHandled} favoriteScope={favoriteScope} favorites={favorites} />}
    {session && prefix === "sql_server" && backupTool === "backup" && <SqlServerBackupDialog id={session.id}
      server={`${settings.name} · ${endpoint}`} database={session.database} environment={settings.environment}
      onClose={() => setBackupTool(null)} />}
    {session && backupTool === "restore" && <SqlServerRestoreDialog id={session.id}
      server={`${settings.name} · ${endpoint}`} environment={settings.environment} onClose={() => setBackupTool(null)} />}
    {session && prefix === "oracle" && backupTool === "backup" && <OracleDataPumpDialog id={session.id}
      server={`${settings.name} · ${endpoint}`} database={session.database} environment={settings.environment}
      onClose={() => setBackupTool(null)} />}
    {login && <Dialog title={engine + " 연결"} busy={busy} onClose={cancelLogin}>
      <form onSubmit={event => void connect(event)} aria-busy={busy}>
        <p className="confirm-copy"><strong>{settings.name} · {settings.environment}</strong><br />{endpoint} / {database}</p>
        {passwordless && <p className="form-note">현재 Windows 계정으로 연결합니다.</p>}
        <DatabasePasswordField credentials={credentials} allowRemember acceptsPassword={!passwordless}
          autoFocus disabled={busy} passwordLabel={tokenLabel} maxLength={usesToken ? 16_384 : passwordLimit} required={usesToken} />
        {transportNote && <p className="form-note">{transportNote}</p>}
        {production && <label className="field">운영 환경 확인<input required placeholder="PROD" autoComplete="off"
          aria-describedby={confirmationHint} value={confirmation} disabled={busy} onChange={event => setConfirmation(event.target.value)} />
          <span id={confirmationHint}>연결하려면 PROD를 입력하세요.</span></label>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={cancelLogin}>취소</button>
          <button type="submit" className="primary" disabled={busy || credentials.clearing || (production && confirmation !== "PROD")}>{busy ? "연결 중…" : "연결"}</button>
        </div>
      </form>
    </Dialog>}
  </section>;
}

function RelationalViews(props: {
  session: Session; profile: Profile; editor: SqlEditorState; endpoint: string; onFileBusy?: (busy: boolean) => void;
  revision: number; refresh: () => void;
  catalogObject: ServerObject | null;
  initialSqlVisible: boolean;
} & Adapter & Favorites) {
  const [sqlVisible, setSqlVisible] = useState(props.initialSqlVisible);
  const [sqlOpened, setSqlOpened] = useState(props.initialSqlVisible);
  useSqlScriptReveal(props.editor.revealRequest, sqlDocumentEditorId(props.editor.tabs.activeId), () => {
    setSqlOpened(true); setSqlVisible(true);
  });
  const [fileRun, setFileRun] = useState(false);
  const { name, environment } = props.profile.settings;
  useEffect(() => { if (props.catalogObject || props.favoriteRequest) setSqlVisible(false); }, [props.catalogObject, props.favoriteRequest]);
  return <>
    <div className="mysql-sql-actions relational-workspace-views" role="group" aria-label={props.engine + " 작업 보기"}>
      <button type="button" className="secondary small" aria-pressed={!sqlVisible} onClick={() => setSqlVisible(false)}>객체 탐색</button>
      <button type="button" className="secondary small" aria-pressed={sqlVisible} onClick={() => { setSqlOpened(true); setSqlVisible(true); }}>SQL 편집기</button>
    </div>
    <div hidden={sqlVisible}><Browse {...props} visible={!sqlVisible} /></div>
    {sqlOpened && <div hidden={!sqlVisible}>
      <SqlWorkspaceTabs editor={props.editor} render={tab => props.prefix === "sql_server"
        ? <SqlServerSqlWorkspace id={props.session.id} projectId={props.profile.project_id} database={props.session.database}
          connection={name} environment={environment} tab={tab} onRunFile={() => setFileRun(true)} />
        : <RelationalScriptWorkspace id={props.session.id} projectId={props.profile.project_id} database={props.session.database}
          connection={props.profile.settings.name} environment={props.profile.settings.environment} engine={props.prefix} tab={tab} />} />
    </div>}
    {fileRun && props.prefix === "sql_server" && <SqlFileExecutionDialog target={{ engine: "sql_server", id: props.session.id,
      server: props.endpoint, database: props.session.database, name, environment }}
      unavailable="" onBusy={props.onFileBusy} onApplied={props.refresh} onClose={() => setFileRun(false)} />}
  </>;
}

function Browse({ session, profile, engine, prefix, revision, refresh, catalogObject, visible, onFileBusy, favoriteRequest, onFavoriteHandled, favoriteScope, favorites }: {
  session: Session; profile: Profile; revision: number; refresh: () => void; catalogObject: ServerObject | null; visible: boolean;
  onFileBusy?: (busy: boolean) => void;
} & Adapter & Favorites) {
  const [schema, setSchema] = useState("");
  const [selection, setSelection] = useState<{
    object: ServerObject; initialClauses: TableQueryClauses; version: number;
  } | null>(null);
  const object = selection?.object;
  const [view, setView] = useState<ObjectView>("data");
  const [searchOpen, setSearchOpen] = useState(false);
  const [dictionary, setDictionary] = useState<LiveSchemaDictionaryTarget | null>(null);
  const [diagramOpen, setDiagramOpen] = useState(false);
  const [favoriteError, setFavoriteError] = useState("");
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const detailHeading = useRef<HTMLHeadingElement>(null);
  const pendingFocus = useRef<"trigger" | "object" | null>(null);
  const schemaArgs = useMemo(() => ({ id: session.id }), [session.id]);
  const objectArgs = useMemo(() => ({ id: session.id, schema }), [session.id, schema]);

  useEffect(() => {
    if (!visible || searchOpen || pendingFocus.current === null) return;
    const destination = pendingFocus.current === "object" ? detailHeading : searchTrigger;
    destination.current?.focus();
    pendingFocus.current = null;
  }, [visible, searchOpen, selection, view]);

  function openObject(hit: ServerObject, nextView: ObjectView, initialClauses = emptyTableQueryClauses) {
    setFavoriteError("");
    setSchema(hit.schema);
    // Searching twice in one table must reset paging and replace the previous key filters.
    setSelection(current => ({ object: hit, initialClauses, version: (current?.version ?? 0) + 1 }));
    setView(nextView);
    pendingFocus.current = "object";
    setSearchOpen(false);
  }
  const openCatalogObject = useEffectEvent((hit: ServerObject) => openObject(hit, "data"));
  useEffect(() => { if (catalogObject) openCatalogObject(catalogObject); }, [catalogObject]);
  useOpenNetworkFavorite<ServerObject>({ target: favoriteRequest, sessionId: session.id, onOpen: (_, hit) => openObject(hit, "data"),
    onError: setFavoriteError, onHandled: onFavoriteHandled });
  const Diagram = prefix === "sql_server" ? SqlServerSchemaDiagramDialog : prefix === "oracle" ? OracleSchemaDiagramDialog : null;
  const diagramProps = {
    id: session.id, schema, connection: `${profile.settings.name} · ${session.database}`,
    onOpen: (table: { id: ServerObject["id"]; schema: string; name: string }) => {
      setDiagramOpen(false);
      openObject({ ...table, kind: "table" }, "columns");
    },
    onClose: () => setDiagramOpen(false),
  };

  return <div className="mysql-layout">
    {dictionary && <LiveSchemaDictionaryDialog target={dictionary} onBusy={onFileBusy} onClose={() => setDictionary(null)} />}
    {diagramOpen && <Suspense>
      {Diagram && <Diagram {...diagramProps}
        initialObject={object?.kind === "table" && typeof object.id === "number" ? object.id : null} />}
      {prefix === "snowflake" && <SnowflakeSchemaDiagramDialog {...diagramProps}
        initialObject={object?.kind === "table" && typeof object.id === "string" ? object.id : null} />}
    </Suspense>}
    {searchOpen && <RelationalObjectSearchDialog<ServerObject> id={session.id} title={engine + " 객체 검색"} command={prefix + "_search_objects"}
      overallScope={`데이터베이스 전체 · ${session.database}`}
      currentScope={schema ? { name: schema, label: `현재 스키마 · ${schema}` } : undefined} materializedViews={prefix !== "sql_server"}
      onOpen={(hit, field) => openObject(hit, field === "column" ? "columns" : "data")} onClose={() => {
        pendingFocus.current = "trigger";
        setSearchOpen(false);
      }} />}
    <div className="mysql-catalog">
      {favoriteRequest && <p className="form-note" role="status">즐겨찾기 객체를 확인하는 중…</p>}
      {favoriteError && !favoriteRequest && <p className="error-banner" role="alert">{favoriteError}</p>}
      <Catalog<string> title="스키마" engine={engine} command={prefix + "_schemas"} args={schemaArgs} revision={revision} id={name => name}
        name={name => name} selected={schema} onSelect={name => { setFavoriteError(""); setSchema(name); setSelection(null); }}
        tools={<div className="catalog-search-actions">
          <button ref={searchTrigger} type="button" className="secondary small" aria-haspopup="dialog" onClick={() => setSearchOpen(true)}>
            <Search size={14} aria-hidden /> 객체 검색
          </button>
          <DatabaseValueSearch id={session.id} engine={prefix} current={schema || undefined}
            connection={`${engine} · ${profile.settings.name} / ${session.database}`}
            onOpen={(hit, clauses) => {
              const id = prefix === "snowflake" ? hit.catalog_id : hit.object_id;
              if (id == null) {
                setFavoriteError("검색 결과의 테이블 식별자를 확인할 수 없습니다. 다시 검색하세요.");
                return;
              }
              openObject({ id, schema: hit.schema, name: hit.table, kind: "table" }, "data", clauses);
            }} />
        </div>} />
      {schema && <Catalog<ServerObject> key={schema} title="테이블과 뷰" engine={engine} command={prefix + "_objects"} args={objectArgs}
        revision={revision} id={item => String(item.id)} name={item => item.name} selected={object ? String(object.id) : ""}
        actions={<>
          {(Diagram || prefix === "snowflake") && <button type="button" className="secondary small" aria-haspopup="dialog" onClick={() => setDiagramOpen(true)}>
            <Network size={14} aria-hidden /> 관계도
          </button>}
          <button type="button" className="secondary small" onClick={() => setDictionary({ engine: prefix,
            id: session.id, profileId: profile.id, schema, object: object ?? null, connection: profile.settings.name, environment: profile.settings.environment, product: engine })}>
            <BookOpen size={14} aria-hidden /> 데이터 사전
          </button>
        </>}
        detail={item => objectKind[item.kind]} onSelect={next => {
          setFavoriteError("");
          if (next.id !== object?.id) {
            setView("data");
            setSelection({ object: next, initialClauses: emptyTableQueryClauses, version: 0 });
          }
        }} />}
    </div>
    {selection && object ? <ObjectDetail key={JSON.stringify([object.id, selection.version])}
      id={session.id} profile={profile} object={object} revision={revision} refresh={refresh} initialClauses={selection.initialClauses}
      headingRef={detailHeading} view={view} setView={setView} engine={engine} prefix={prefix}
      favoriteAction={<ObjectFavoriteButton target={{ kind: "native_relational_object", engine: prefix, profile_id: profile.id,
        schema_name: object.schema, object_name: object.name }} sessionId={session.id} scope={favoriteScope} favorites={favorites} />}
      onFollow={table => openObject({ ...table, kind: "table" }, "columns")} /> :
      <section className="results-card"><div className="panel-heading"><h2>객체 조회</h2>
        <button type="button" className="secondary small" onClick={refresh}><RefreshCw size={14} aria-hidden /> 새로 고침</button>
      </div><p className="result-empty">스키마에서 테이블 또는 뷰를 선택하세요.</p></section>}
  </div>;
}

function Catalog<T>({ title, command, args, revision, id, name, selected, detail, onSelect, engine, actions, tools }: {
  title: string; command: string; args: Record<string, unknown>; revision: number; engine: string;
  id: (item: T) => string; name: (item: T) => string; selected: string; detail?: (item: T) => string; onSelect: (item: T) => void;
  actions?: ReactNode; tools?: ReactNode;
}) {
  const [draft, setDraft] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const input = useMemo(() => ({ ...args, search, page }), [args, search, page]);
  const result = useNativeRead<CatalogPage<T>>(command, input, revision);

  return <section className="results-card" aria-label={`${engine} ${title} 목록`} aria-busy={result.loading}>
    {tools}
    <div className="panel-heading"><h2>{title}</h2>{actions}</div>
    <form className="mysql-search" onSubmit={event => { event.preventDefault(); setSearch(draft); setPage(0); }}>
      <input type="search" aria-label={`${title} 검색`} value={draft} onChange={event => setDraft(event.target.value)} maxLength={128} />
      <button type="submit" className="secondary small">검색</button>
    </form>
    <ReadStatus {...result} empty={result.data?.items.length === 0} />
    <ul className="mysql-catalog-items">{result.data?.items.map(item => <li key={id(item)}>
      <button type="button" aria-current={id(item) === selected ? "true" : undefined} onClick={() => onSelect(item)}>
        <span>{name(item)}</span>{detail && <small>{detail(item)}</small>}
      </button>
    </li>)}</ul>
    <PostgresPager label={title} page={page} next={result.data?.has_next === true} change={setPage} />
  </section>;
}

function ObjectDetail({ id, profile, object, revision, refresh, headingRef, view, setView, engine, prefix, onFollow, favoriteAction, initialClauses }: {
  id: string; profile: Profile; object: ServerObject; revision: number; refresh: () => void; initialClauses: TableQueryClauses;
  headingRef: RefObject<HTMLHeadingElement | null>; view: ObjectView; setView: (view: ObjectView) => void;
  onFollow: (table: SqlServerRelatedTable) => void; favoriteAction: ReactNode;
} & Adapter) {
  const [page, setPage] = useState(0);
  const [clauses, setClauses] = useState(initialClauses);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportReport, setExportReport] = useState<ExportReport | null>(null);
  const gridFind = useGridFind();
  const dataErrorId = useId();
  const target = useMemo(() => ({ id, object: object.id }), [id, object.id]);
  const presetTarget = useMemo(() => ({
    engine: prefix, profile_id: profile.id, revision: profile.revision, schema: object.schema, object: object.name,
  }), [prefix, profile.id, profile.revision, object.schema, object.name]);
  const pageArgs = useMemo(() => view === "data" ? { ...target, page, clauses } : null, [target, page, view, clauses]);
  const data = useNativeRead<DataPage>(prefix + "_data", pageArgs, revision);
  const columns = useNativeRead<CatalogPage<Column>>(prefix + "_columns", target, revision);
  const definitionTitle = prefix === "sql_server" && object.kind === "table" ? "생성 SQL" : "정의 SQL";
  const definition = useNativeRead<string>(prefix + "_definition", view === "definition" ? target : null, revision);
  const exportDriver: ExportDriver = {
    prepare: async () => crypto.randomUUID(),
    run: (requestId, options) => invoke<ExportOutcome>(`export_${prefix}`, {
      ...target, requestId, clauses, options: { ...options, format: options.format.toLowerCase() },
    }),
    progress: requestId => invoke<number | null>(`${prefix}_export_progress`, { id, requestId }),
    cancel: requestId => invoke<boolean>(`cancel_${prefix}_export`, { id, requestId }),
  };
  return <section className="results-card mysql-detail" aria-label={engine + " 객체 상세"}
    aria-busy={data.loading || columns.loading || definition.loading}>
    <div className="panel-heading"><h2 ref={headingRef} tabIndex={-1}>{object.name}</h2><span>{object.schema} · {objectKind[object.kind]}</span>{favoriteAction}
      <button type="button" className="secondary small" onClick={refresh}><RefreshCw size={14} aria-hidden /> 새로 고침</button>
    </div>
    <div className="mysql-views" role="group" aria-label="객체 보기">
      <button type="button" className="secondary small" aria-pressed={view === "data"} onClick={() => setView("data")}>데이터</button>
      <button type="button" className="secondary small" aria-pressed={view === "columns"} onClick={() => setView("columns")}>열 구조</button>
      {prefix === "sql_server" && <button type="button" className="secondary small" aria-pressed={view === "structure"}
        onClick={() => setView("structure")}>키와 인덱스</button>}
      <button type="button" className="secondary small" aria-pressed={view === "definition"}
        onClick={() => setView("definition")}>{definitionTitle}</button>
      {view === "data" && !!data.data?.rows.length && <RecordFormButton snapshot={data.data} disabled={data.loading}
        source={previewRecords({ engine: prefix, profile: profile.id, revision: profile.revision,
          schema: object.schema, table: object.name, clauses }, data.data, id, page, object.id)} />}
      {view === "data" && data.data && <DatabaseStatistics find={gridFind} engine={prefix} data={data.data} offset={page * 50} disabled={data.loading} />}
      {view === "data" && <button type="button" className="secondary small"
        disabled={!data.data} onClick={() => { setExportReport(null); setExportOpen(true); }}>
        <Download size={14} aria-hidden /> 결과 내보내기
      </button>}
    </div>
    {exportReport && <ResultFileReport report={exportReport} onDismiss={() => setExportReport(null)} />}
    <div hidden={view !== "data"}>
      <TableQueryControls columns={columns.data?.items.map(column => column.name) ?? []} initialClauses={initialClauses}
        busy={data.loading || columns.loading} target={presetTarget} errorId={data.error ? dataErrorId : undefined}
        apply={settings => { setPage(0); setClauses(settings); }} />
    </div>
    {view === "data" && <>
      <ReadStatus {...data} errorId={dataErrorId} empty={data.data?.rows.length === 0} />
      {data.data && <>
        {prefix === "snowflake" && data.data.stable_order && <p className="form-note mysql-table-note">
          선언된 기본 키로 정렬합니다. 키가 중복되거나 데이터가 바뀌면 행 순서가 달라질 수 있습니다.</p>}
        {!data.data.stable_order && <p className="form-note mysql-table-note">{prefix === "snowflake"
          ? "미리보기는 최대 50행을 표시합니다." : "기본 키가 없어 최대 50행을 한 번에 표시합니다."}</p>}
        {data.data.more_columns && <p className="form-note mysql-table-note">앞 64개 열을 표시합니다.</p>}
        {data.data.query_sql && <details className="table-query-sql">
          <summary>조회 SQL</summary>
          <p className="form-note">필터 값은 별도 매개변수로 전달됩니다.</p>
          <pre><code>{data.data.query_sql}</code></pre>
        </details>}
        {data.data.rows.length > 0 && <DatabasePreviewGrid find={gridFind} offset={page * 50}
          columns={data.data.columns} rows={data.data.rows} label={engine + " 데이터 미리보기"}
          source={object.kind === "table" && !data.loading ? { engine: prefix, id, schema: object.schema, table: object.name,
            object: typeof object.id === "number" ? object.id : null } : undefined} />}
      </>}
      <PostgresPager label="데이터" page={page} next={data.data?.has_next === true} change={setPage} />
    </>}
    {view === "columns" && <>
      <ReadStatus {...columns} empty={columns.data?.items.length === 0} />
      {columns.data?.has_next && <p className="form-note mysql-table-note">앞 64개 열을 표시합니다.</p>}
      {!!columns.data?.items.length && <div className="mysql-table" tabIndex={0} role="region" aria-label={engine + " 열 구조 스크롤"}>
        <table aria-label={engine + " 열 구조"}><thead><tr>
          <th scope="col">이름</th><th scope="col">타입</th><th scope="col">NULL 허용</th><th scope="col">IDENTITY</th>
        </tr></thead><tbody>{columns.data.items.map(column => <tr key={column.name}>
          <th scope="row">{column.name}</th><td>{column.data_type}</td><td>{column.nullable ? "예" : "아니요"}</td>
          <td>{column.identity ? "예" : "—"}</td>
        </tr>)}</tbody></table>
      </div>}
    </>}
    {view === "structure" && typeof object.id === "number" && <SqlServerObjectStructure id={id} object={object.id}
      table={object.kind === "table"} revision={revision} onFollow={onFollow} />}
    {view === "definition" && <>
      <ReadStatus {...definition} empty={false} />
      {definition.data && <ObjectDefinitionPanel text={definition.data} target={object.schema + "." + object.name}
        engine={engine} title={definitionTitle} />}
    </>}
    {exportOpen && <ResultFileDialog profile={profile.settings} source={`${object.schema}.${object.name}의 적용된 필터와 정렬`}
      driver={exportDriver} onClose={() => setExportOpen(false)}
      onExported={report => { setExportOpen(false); setExportReport(report); }} />}
  </section>;
}

function ReadStatus({ error, loading, empty, errorId }: { error: string; loading: boolean; empty: boolean; errorId?: string }) {
  if (loading) return <p className="result-empty" role="status">조회 중…</p>;
  if (error) return <p className="form-error mysql-table-note" role="alert" id={errorId}>{error}</p>;
  return empty ? <p className="result-empty">조회 결과가 없습니다.</p> : null;
}

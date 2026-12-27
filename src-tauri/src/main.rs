#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod backup_schedule;
mod dictionary_schedule;
mod database_folders;
mod connection_delete;
mod connection_rename;
mod ftp_commands;
mod pdf_export;
mod quick_shortcut;
mod quick_terminal;
mod ssh_interactive;
mod terminal_link;
mod terminal_window;
mod tool_packages;
mod workspace_link;
mod workspace_presentation;
mod workspace_protocol;
mod workspace_shortcut;
use stackport::data_location::{DataLocation, DataMode, RuntimeInfo};

use stackport_core::{database_exchange, oracle, snowflake, sql_server, RelationalObjectSearch};
use stackport_core::{DiagnosticJournal, DiagnosticLevel, DiagnosticPreview, DiagnosticResponse, DiagnosticSnapshot};
use stackport_core::{PostgresAuthentication, PostgresCredentialStatus};
use stackport_core::{TerminalSnippet, TerminalSnippetWrite};
use stackport_core::{TerminalMacro, TerminalMacroWrite};
use stackport_core::{SftpBatchDeletePreview, SftpBatchDeleteReport, SftpFolderInspection, SftpQueueHealth, SftpArchiveInput, SftpArchivePreview};
use stackport_core::{render_model_dictionary, save_model_dictionary, ModelDefinition, ModelDictionary, ModelDictionaryFormat};
use stackport_core::{MysqlManager, SchemaDictionary, SchemaDictionaryPreview};
use stackport_core::{preview_model_archive, ModelArchivePreview, ModelArchiveReport};
use stackport_core::{render_diagram, save_diagram, save_diagram_png, DiagramArtwork, DiagramExportData, DiagramExportFormat};
use stackport_core::{SqlParameterPlan, SqlParameterSet, SqlParameterSetScope, SqlParameterSetSummary, SqlParameterSetWrite};
use stackport_core::{
    SqliteDataComparison, SqliteDataComparisonInput, SqliteDataDifferencePage, SqliteDataDifferencePageInput,
    SqliteDataSyncPlanInput, SqliteDataSyncPreview, SqliteDataSyncReport, SqliteDataSyncSelection, SqliteDataTable, SqliteSyncSides,
};
use stackport_core::{
    ArchivedProject, AuditPage, BackupReport, CsvOptions, Dashboard, DashboardInput, DashboardSummary,
    DatabaseObject, DiagramTable, EditInput, EditKey, EditPreview, EditResult, ExportQuery,
    EditCellChange, EditRowPreview, EditRowResult,
    EditGridChange, EditGridPreview, EditGridResult, EditGridSession,
    parse_json_import, parse_json_paste, JsonImportTable,
    list_local_directory, list_local_tree, local_ports, preview_local_file, save_merged_text, BrowseDirectory, ComparedFile, EditSession, FileContentComparison, FilePreview, FolderTree, NetworkDiagnostics, NetworkManager,
    ObjectDetails, PortSnapshot, Profile, Project, QueryOutcome, RemotePath, SchemaComparison, SchemaComparisonConnection, SchemaDocumentFormat, SchemaDocumentReport, SchemaSyncPreview, SchemaSyncReport,
    RdpAvailability, RdpManager, RdpRequest, RdpSession,
    RestorePreview, RestoreReport, RouteDiagnostic, RouteFamily, RouteTool, SqlCompletionCatalog, SqlDiagnostics, SqlParameterValue, SshAuthentication,
    RowChange, RowChangePreview, RowChangeResult, RowChangeSession, RowInsertField, RowPastePreview, RowPasteResult,
    SshCredentialReview, SshCredentialStatus, SshHostInfo, SshManager, SshPasswordChoice, SshPasswordSave, SshProfile, SshProfileExportReport, SshProfileImportPreview,
    save_terminal_output, save_terminal_recording, save_text_draft, SftpAuthentication, SftpCollisionPolicy, SftpDeletePreview, SftpEditDocument, SftpEditSave, SftpEntrySource, SftpMutationReport, SftpTransferReport, SftpTransferProgress, SftpManager,
    open_sql_file_with_encoding, save_sql_definition, save_sql_file, sqlite_statement_at, SftpOverwriteInput, SftpOverwritePreview, SftpPermissionChange, SqlDocument, SqlFileEncoding, SqlTemplate, SqlTemplateSummary, SqlTemplateWrite,
    SftpOpened, SshCredentials, SshProfileInput, SshRouteHop, SshRouteResult, SshTrustPage, Store, TableQuery, TableQueryClauses, TableQueryPreset, TableQueryPresetWrite, TableQueryTarget, TerminalInfo, MAX_SSH_HOPS,
    SavedSshTunnel, SshTunnelInput, SshTunnelManager, SshTunnelStatus,
    LocalTunnelEndpoint, PostgresExportOptions, PostgresManager, PostgresObjectPage, PostgresPage, PostgresPassword, PostgresProfile, PostgresProfileInput, PostgresSchemaPage, PostgresSessionInfo, PostgresSqlBindings, PostgresSqlInput, PostgresSqlMode, PostgresSqlOutcome, PostgresSqlScope, PostgresStructure, PostgresStructureSection,
    PostgresCellChange, PostgresDisconnect, PostgresEditField, PostgresEditInput, PostgresEditOutcome, PostgresEditPreview, PostgresEditSession, PostgresRowEditPreview, PostgresRowStamp,
    PostgresGridEditChange, PostgresGridEditOutcome, PostgresGridEditPreview, PostgresGridEditSession,
    PostgresRowChange, PostgresRowChangeOutcome,
    PostgresActivityInput, PostgresActivitySnapshot, PostgresSearchInput, PostgresSearchPage, PostgresStatementStats, PostgresStatementStatsInput,
    PostgresValuePage, PostgresValueRepresentation, PostgresValueSave, PostgresValueTarget,
    PostgresGridLayout,
    SavedSyncProfile, SyncPlan, SyncProfileInput, SyncProgress, SyncReport,
    SyncDeleteInput, SyncDeletePreview,
    TerminalManager, TerminalOutputFormat, TerminalRead, TextLineEnding,
    WebDiagnostic, WebMethod, WorkspaceCopyPreview, WorkspaceCopyReport, WorkspaceResume,
    WorkspaceResumeRecord, WorkspaceResumeWrite,
    FavoriteScope, FavoriteTarget, NativeRelationalEngine, WorkspaceFavorite, PostgresCatalogObject,
};
use std::sync::Arc;
use tauri::{ipc::Channel, Manager, RunEvent, State};

async fn worker<T, F>(operation: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("작업을 완료할 수 없습니다: {error}"))?
}

#[tauri::command]
async fn list_projects(store: State<'_, Store>) -> Result<Vec<Project>, String> {
    let store = store.inner().clone();
    worker(move || store.list_projects()).await
}

#[tauri::command]
fn get_runtime_info(location: State<'_, DataLocation>) -> RuntimeInfo {
    location.info()
}

#[tauri::command]
async fn backup_activity(
    store: State<'_, Store>,
) -> Result<stackport_core::backup_schedule::BackupActivity, String> {
    let store = store.inner().clone();
    worker(move || store.backup_activity()).await
}

struct StartupLink(std::sync::Mutex<Result<Option<workspace_link::WorkspaceLink>, String>>);

#[tauri::command]
fn take_startup_link(request: State<'_, StartupLink>) -> Result<Option<workspace_link::WorkspaceLink>, String> {
    let mut link = request.0.lock().map_err(|_| "시작 링크를 읽을 수 없습니다.")?;
    std::mem::replace(&mut *link, Ok(None))
}

#[tauri::command]
fn parse_workspace_link(input: String) -> Result<workspace_link::WorkspaceLink, String> {
    workspace_link::parse_link(&input)
}

#[tauri::command]
async fn get_workspace_resume(store: State<'_, Store>) -> Result<WorkspaceResumeRecord, String> {
    let store = store.inner().clone();
    worker(move || store.workspace_resume()).await
}

#[tauri::command]
async fn list_workspace_favorites(store: State<'_, Store>, project_id: String) -> Result<Vec<WorkspaceFavorite>, String> {
    let store = store.inner().clone();
    worker(move || store.list_workspace_favorites(&project_id)).await
}

#[tauri::command]
async fn resolve_workspace_task_favorite(store: State<'_, Store>, project_id: String, scope: FavoriteScope, target: FavoriteTarget)
    -> Result<stackport_core::TaskFavoriteDetails, String> {
    let store = store.inner().clone();
    worker(move || store.resolve_workspace_task_favorite(&project_id, scope, &target)).await
}

async fn verify_workspace_object(app: &tauri::AppHandle, target: &FavoriteTarget, session_id: Option<&str>) -> Result<(), String> {
    match target {
        FavoriteTarget::PostgresObject { profile_id, schema_name, object_name } => {
            let session = session_id.ok_or("PostgreSQL에 연결한 뒤 객체를 고정하세요.")?;
            app.state::<PostgresManager>().resolve_catalog_object(session, profile_id, schema_name, object_name).await?;
        }
        FavoriteTarget::MysqlObject { profile_id, schema_name, object_name } => {
            let session = session_id.ok_or("MySQL 또는 MariaDB에 연결한 뒤 객체를 고정하세요.")?;
            app.state::<stackport_core::MysqlManager>().resolve_catalog_object(session, profile_id, schema_name, object_name).await?;
        }
        FavoriteTarget::MongodbObject { profile_id, schema_name, object_name } => {
            let session = session_id.ok_or("MongoDB에 연결한 뒤 컬렉션을 고정하세요.")?;
            app.state::<stackport_core::MongoManager>().resolve_catalog_collection(session, profile_id, schema_name, object_name).await?;
        }
        FavoriteTarget::NativeRelationalObject { engine, profile_id, schema_name, object_name } => {
            let session = session_id.ok_or("데이터베이스에 연결한 뒤 객체를 고정하세요.")?;
            match engine {
                NativeRelationalEngine::SqlServer => { app.state::<sql_server::Manager>().resolve_catalog_object(session, profile_id, schema_name, object_name).await?; }
                NativeRelationalEngine::Oracle => { app.state::<oracle::Manager>().resolve_catalog_object(session, profile_id, schema_name, object_name).await?; }
                NativeRelationalEngine::Snowflake => { app.state::<snowflake::Manager>().resolve_catalog_object(session, profile_id, schema_name, object_name).await?; }
            }
        }
        _ => {}
    }
    Ok(())
}

#[tauri::command]
async fn set_workspace_favorite(
    app: tauri::AppHandle, store: State<'_, Store>, project_id: String,
    scope: FavoriteScope, target: FavoriteTarget, present: bool, session_id: Option<String>,
) -> Result<(), String> {
    if present {
        verify_workspace_object(&app, &target, session_id.as_deref()).await?;
    }
    let store = store.inner().clone();
    worker(move || store.set_workspace_favorite(&project_id, scope, &target, present)).await
}

#[tauri::command]
async fn list_workspace_groups(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::WorkspaceGroup>, String> {
    let store = store.inner().clone();
    worker(move || store.list_workspace_groups(&project_id)).await
}

#[tauri::command]
async fn write_workspace_group(store: State<'_, Store>, project_id: String, write: stackport_core::WorkspaceGroupWrite) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.write_workspace_group(&project_id, write)).await
}

#[tauri::command]
async fn change_workspace_group_memberships(app: tauri::AppHandle, store: State<'_, Store>, project_id: String,
    target: FavoriteTarget, add_to: Vec<String>, remove_from: Vec<String>, session_id: Option<String>,
) -> Result<(), String> {
    let store = store.inner().clone();
    let remote_object = matches!(target, FavoriteTarget::PostgresObject { .. } | FavoriteTarget::MysqlObject { .. }
        | FavoriteTarget::MongodbObject { .. } | FavoriteTarget::NativeRelationalObject { .. });
    let known_object = if !add_to.is_empty() && remote_object && session_id.is_none() {
        let store = store.clone();
        let project = project_id.clone();
        let target = target.clone();
        worker(move || Ok(store.list_workspace_groups(&project)?.iter().any(|group| group.members.contains(&target)))).await?
    } else {
        false
    };
    if !add_to.is_empty() && !known_object {
        verify_workspace_object(&app, &target, session_id.as_deref()).await?;
    }
    worker(move || store.change_workspace_group_memberships(&project_id, &target, &add_to, &remove_from)).await
}

#[tauri::command]
async fn get_sql_recovery(store: State<'_, Store>) -> Result<stackport_core::SqlRecoveryRecord, String> {
    let store = store.inner().clone();
    worker(move || store.sql_recovery()).await
}

#[tauri::command]
async fn save_sql_recovery(
    store: State<'_, Store>, expected_revision: i64, enabled: bool, drafts: Vec<stackport_core::SqlRecoveryDraft>,
) -> Result<stackport_core::SqlRecoveryWrite, String> {
    let store = store.inner().clone();
    worker(move || store.save_sql_recovery(expected_revision, enabled, drafts)).await
}

#[tauri::command]
async fn sql_recovery_target(store: State<'_, Store>, project_id: String, profile_id: String)
    -> Result<Option<stackport_core::SqlRecoveryTarget>, String> {
    let store = store.inner().clone();
    worker(move || store.sql_recovery_target(&project_id, &profile_id)).await
}

#[tauri::command]
async fn save_workspace_resume(
    store: State<'_, Store>,
    expected_revision: i64,
    state: WorkspaceResume,
) -> Result<WorkspaceResumeWrite, String> {
    let store = store.inner().clone();
    worker(move || store.save_workspace_resume(expected_revision, state)).await
}

#[tauri::command]
async fn preview_workspace_copy(
    store: State<'_, Store>,
    destination: String,
    include_trust: bool,
) -> Result<WorkspaceCopyPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_workspace_copy(&destination, include_trust)).await
}

#[tauri::command]
async fn copy_workspace(
    store: State<'_, Store>,
    destination: String,
    include_trust: bool,
    reviewed_trust: bool,
) -> Result<WorkspaceCopyReport, String> {
    let store = store.inner().clone();
    worker(move || store.copy_workspace(&destination, include_trust, reviewed_trust)).await
}

#[tauri::command]
async fn list_local_ports() -> Result<PortSnapshot, String> {
    worker(local_ports).await
}

#[tauri::command]
async fn rdp_availability(rdp: State<'_, Arc<RdpManager>>) -> Result<RdpAvailability, String> {
    let rdp = Arc::clone(rdp.inner());
    worker(move || Ok(rdp.availability())).await
}

#[tauri::command]
async fn open_rdp(
    rdp: State<'_, Arc<RdpManager>>,
    request: RdpRequest,
    resume_id: Option<uuid::Uuid>,
) -> Result<RdpSession, String> {
    let rdp = Arc::clone(rdp.inner());
    worker(move || rdp.open_with_resume(&request, resume_id)).await
}

#[tauri::command]
async fn list_rdp_clients(rdp: State<'_, Arc<RdpManager>>) -> Result<Vec<RdpSession>, String> {
    let rdp = Arc::clone(rdp.inner());
    worker(move || rdp.list()).await
}

#[tauri::command]
async fn disconnect_rdp(rdp: State<'_, Arc<RdpManager>>, id: String) -> Result<(), String> {
    let rdp = Arc::clone(rdp.inner());
    worker(move || rdp.disconnect(&id)).await
}

#[tauri::command]
fn diagnostic_journal(journal: State<'_, Arc<DiagnosticJournal>>) -> Result<DiagnosticSnapshot, String> {
    journal.snapshot()
}

#[tauri::command]
fn set_diagnostic_level(journal: State<'_, Arc<DiagnosticJournal>>, level: DiagnosticLevel) -> Result<DiagnosticSnapshot, String> {
    journal.set_level(level)
}

#[tauri::command]
fn clear_diagnostic_journal(journal: State<'_, Arc<DiagnosticJournal>>) -> Result<DiagnosticSnapshot, String> {
    journal.clear()
}

#[tauri::command]
fn preview_diagnostic_report(journal: State<'_, Arc<DiagnosticJournal>>, ids: Vec<uuid::Uuid>) -> Result<DiagnosticPreview, String> {
    journal.preview(ids)
}

#[tauri::command]
async fn save_diagnostic_report(
    journal: State<'_, Arc<DiagnosticJournal>>,
    token: uuid::Uuid,
    destination: String,
) -> Result<(), String> {
    let journal = Arc::clone(journal.inner());
    worker(move || journal.save(token, &destination)).await
}

#[tauri::command]
async fn run_route_diagnostic(
    journal: State<'_, Arc<DiagnosticJournal>>,
    network: State<'_, Arc<NetworkManager>>,
    target: String,
    tool: RouteTool,
    family: RouteFamily,
) -> Result<DiagnosticResponse<RouteDiagnostic>, String> {
    let probe = journal.start();
    let network = Arc::clone(network.inner());
    let result = worker(move || network.probe_route(&target, tool, family)).await?;
    Ok(probe.finish(result, |route| route.diagnostic_sample(tool)))
}

#[tauri::command]
async fn run_web_diagnostic(
    journal: State<'_, Arc<DiagnosticJournal>>,
    network: State<'_, Arc<NetworkManager>>,
    address: String,
    method: WebMethod,
    samples: u8,
) -> Result<DiagnosticResponse<WebDiagnostic>, String> {
    let probe = journal.start();
    let network = Arc::clone(network.inner());
    let result = worker(move || network.probe_web(&address, method, samples)).await?;
    Ok(probe.finish(result, WebDiagnostic::diagnostic_sample))
}

#[tauri::command]
async fn export_terminal_output(
    destination: String,
    format: TerminalOutputFormat,
    text: String,
) -> Result<usize, String> {
    worker(move || save_terminal_output(&destination, format, &text)).await
}

#[tauri::command]
async fn export_terminal_recording(
    destination: String,
    output: String,
    input: String,
) -> Result<usize, String> {
    worker(move || save_terminal_recording(&destination, &output, &input)).await
}

#[tauri::command]
async fn list_archived_projects(store: State<'_, Store>) -> Result<Vec<ArchivedProject>, String> {
    let store = store.inner().clone();
    worker(move || store.list_archived_projects()).await
}

#[tauri::command]
async fn archive_project(store: State<'_, Store>, id: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.archive_project(&id)).await
}

#[tauri::command]
async fn unarchive_project(store: State<'_, Store>, id: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.unarchive_project(&id)).await
}

#[tauri::command]
fn list_edit_history(store: State<'_, Store>) -> Vec<stackport_core::EditHistoryEntry> {
    store.list_edit_history()
}

#[tauri::command]
fn clear_edit_history(store: State<'_, Store>, ids: Vec<String>) -> Vec<stackport_core::EditHistoryEntry> {
    store.clear_edit_history(&ids)
}

#[tauri::command]
async fn list_audit_events(
    store: State<'_, Store>,
    before: Option<i64>,
) -> Result<AuditPage, String> {
    let store = store.inner().clone();
    worker(move || store.list_audit_events(before)).await
}

#[tauri::command]
async fn search_audit_events(store: State<'_, Store>, project_id: Option<String>, terms: Vec<stackport_core::AuditSearchTerm>)
    -> Result<Vec<stackport_core::AuditSearchHit>, String>
{
    let store = store.inner().clone();
    worker(move || store.search_audit_events(project_id.as_deref(), &terms)).await
}

#[tauri::command]
async fn create_project(store: State<'_, Store>, name: String) -> Result<Project, String> {
    let store = store.inner().clone();
    worker(move || store.create_project(&name)).await
}

#[tauri::command]
async fn duplicate_project(store: State<'_, Store>, source: String, name: String) -> Result<Project, String> {
    let store = store.inner().clone();
    worker(move || store.duplicate_project(&source, &name)).await
}

#[tauri::command]
async fn rename_project(store: State<'_, Store>, id: String, name: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.rename_project(&id, &name)).await
}

#[tauri::command]
async fn delete_project(store: State<'_, Store>, id: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_project(&id)).await
}

#[tauri::command]
async fn list_profiles(
    store: State<'_, Store>,
    project_id: String,
) -> Result<Vec<Profile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_profiles(&project_id)).await
}

#[tauri::command]
async fn list_ssh_profiles(
    store: State<'_, Store>,
    project_id: String,
) -> Result<Vec<SshProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_ssh_profiles(&project_id)).await
}

#[tauri::command]
async fn create_ssh_profile(
    store: State<'_, Store>,
    project_id: String,
    input: SshProfileInput,
) -> Result<SshProfile, String> {
    let store = store.inner().clone();
    worker(move || store.create_ssh_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_ssh_profile(
    store: State<'_, Store>,
    id: String,
    revision: i64,
    input: SshProfileInput,
) -> Result<SshProfile, String> {
    let store = store.inner().clone();
    worker(move || store.update_ssh_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_ssh_profile(
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_ssh_profile(&id, revision)).await
}

#[tauri::command]
async fn preview_ssh_profile_import(
    store: State<'_, Store>,
    path: String,
) -> Result<SshProfileImportPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_ssh_profile_import(&path)).await
}

#[tauri::command]
async fn import_ssh_profiles(
    store: State<'_, Store>,
    project_id: String,
    path: String,
    digest: String,
    selected: Vec<usize>,
) -> Result<Vec<SshProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.import_ssh_profiles(&project_id, &path, &digest, selected)).await
}

#[tauri::command]
async fn export_ssh_profiles(
    store: State<'_, Store>,
    project_id: String,
    expected: Vec<SshProfile>,
    destination: String,
) -> Result<SshProfileExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.export_ssh_profiles(&project_id, expected, &destination)).await
}

#[tauri::command]
async fn create_sqlite_profile(
    store: State<'_, Store>,
    project_id: String,
    name: String,
    path: String,
    environment: String,
) -> Result<Profile, String> {
    let store = store.inner().clone();
    worker(move || store.create_sqlite_profile(&project_id, &name, &path, &environment)).await
}

#[tauri::command]
async fn delete_profile(store: State<'_, Store>, id: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_profile(&id)).await
}

#[tauri::command]
async fn list_objects(
    store: State<'_, Store>,
    profile_id: String,
) -> Result<Vec<DatabaseObject>, String> {
    let store = store.inner().clone();
    worker(move || store.objects(&profile_id)).await
}

#[tauri::command]
async fn sqlite_search_objects(store: State<'_, Store>, id: String, input: stackport_core::SqliteObjectSearch)
    -> Result<stackport_core::SqliteObjectSearchPage, String> {
    let store = store.inner().clone();
    worker(move || store.search_sqlite_objects(&id, input)).await
}

#[tauri::command]
async fn describe_object(
    store: State<'_, Store>,
    profile_id: String,
    name: String,
) -> Result<ObjectDetails, String> {
    let store = store.inner().clone();
    worker(move || store.describe_object(&profile_id, &name)).await
}

#[tauri::command]
async fn sqlite_schema_diagram(store: State<'_, Store>, profile_id: String) -> Result<Vec<DiagramTable>, String> {
    let store = store.inner().clone();
    worker(move || store.schema_diagram(&profile_id)).await
}

#[tauri::command]
async fn check_sqlite_table_foreign_keys(store: State<'_, Store>, profile_id: String, table: String) -> Result<stackport_core::SqliteForeignKeyCheck, String> {
    let store = store.inner().clone();
    worker(move || store.check_table_foreign_keys(&profile_id, &table)).await
}

#[tauri::command]
async fn list_schema_models(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::ModelListEntry>, String> {
    let store = store.inner().clone();
    worker(move || store.list_schema_models(&project_id)).await
}

#[tauri::command]
async fn read_schema_model_ddl(
    source: String, engine: stackport_core::ModelEngine, encoding: Option<SqlFileEncoding>,
) -> Result<stackport_core::DdlModelSnapshot, String> {
    worker(move || stackport_core::read_schema_model_ddl(&source, engine, encoding)).await
}

#[tauri::command]
async fn preview_schema_model_ddl(
    document: stackport_core::ModelDefinition, engine: stackport_core::ModelEngine,
) -> Result<stackport_core::ModelDdlPreview, String> {
    worker(move || stackport_core::preview_schema_model_ddl(&document, engine)).await
}

#[tauri::command]
async fn preview_schema_model_conversion(
    document: stackport_core::ModelDefinition, engine: stackport_core::ModelEngine,
    overrides: Vec<stackport_core::ModelConversionOverride>,
) -> Result<stackport_core::ModelConversion, String> {
    worker(move || stackport_core::preview_schema_model_conversion(document, engine, overrides)).await
}

#[tauri::command]
async fn model_naming_rules(store: State<'_, Store>, project_id: String) -> Result<stackport_core::ModelNamingPolicy, String> {
    let store = store.inner().clone();
    worker(move || store.model_naming_rules(&project_id)).await
}

#[tauri::command]
async fn save_model_naming_rules(store: State<'_, Store>, project_id: String, expected: i64,
    rules: stackport_core::ModelNamingRules) -> Result<i64, String> {
    let store = store.inner().clone();
    worker(move || store.save_model_naming_rules(&project_id, expected, rules)).await
}

#[tauri::command]
async fn check_model_names(store: State<'_, Store>, project_id: String, document: stackport_core::ModelDefinition,
    engine: stackport_core::ModelEngine) -> Result<Vec<stackport_core::ModelNameIssue>, String> {
    let store = store.inner().clone();
    worker(move || store.check_model_names(&project_id, &document, engine)).await
}

#[tauri::command]
async fn propose_model_column_names(store: State<'_, Store>, project_id: String, names: Vec<String>) -> Result<Vec<String>, String> {
    let store = store.inner().clone();
    worker(move || store.propose_model_column_names(&project_id, names)).await
}

#[tauri::command]
async fn preview_model_bulk_edit(store: State<'_, Store>, project_id: String, document: stackport_core::ModelDefinition,
    edits: Vec<stackport_core::ModelBulkColumnEdit>) -> Result<stackport_core::ModelBulkPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_model_bulk_edit(&project_id, document, edits)).await
}

#[tauri::command]
async fn model_dictionary_preview(document: ModelDefinition, revision: Option<i64>, scope: Option<uuid::Uuid>) -> Result<ModelDictionary, String> {
    worker(move || render_model_dictionary(&document, revision, scope, ModelDictionaryFormat::Html)).await
}

#[tauri::command]
async fn choose_model_dictionary_path(format: ModelDictionaryFormat) -> Result<Option<String>, String> {
    worker(move || Ok(rfd::FileDialog::new()
        .set_title("모델 데이터 사전을 새 파일로 저장")
        .set_file_name(format!("StackPort-dictionary.{}", format.extension()))
        .add_filter(format.label(), &[format.extension()])
        .save_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn export_model_dictionary(app: tauri::AppHandle, document: ModelDefinition, revision: Option<i64>, scope: Option<uuid::Uuid>,
    format: ModelDictionaryFormat, destination: String) -> Result<usize, String> {
    let report = worker(move || render_model_dictionary(&document, revision, scope, format)).await?;
    let bytes = if matches!(format, ModelDictionaryFormat::Pdf) {
        pdf_export::render_pdf(app, report.text, pdf_export::PdfPaper::Default).await?
    } else {
        report.text.into_bytes()
    };
    worker(move || save_model_dictionary(&destination, format, &bytes)).await
}

#[derive(serde::Deserialize)]
#[serde(tag = "engine", rename_all = "snake_case")]
enum SchemaDictionaryRequest {
    Sqlite { profile_id: String, object: Option<String> },
    Postgres { id: String, schema: i64, object: Option<i64> },
    Mysql { id: String, database: String, object: Option<String> },
    SqlServer { id: String, schema: String, object: Option<i32> },
    Oracle { id: String, schema: String, object: Option<i64> },
    Snowflake { id: String, schema: String, object: Option<String> },
}

async fn read_schema_dictionary(scope: SchemaDictionaryRequest, app: &tauri::AppHandle, store: &Store)
    -> Result<SchemaDictionary, String> {
    match scope {
        SchemaDictionaryRequest::Sqlite { profile_id, object } => {
            let store = store.clone();
            worker(move || store.sqlite_schema_dictionary(&profile_id, object.as_deref())).await
        }
        SchemaDictionaryRequest::Postgres { id, schema, object } => app.state::<PostgresManager>().schema_dictionary(&id, schema, object).await,
        SchemaDictionaryRequest::Mysql { id, database, object } => app.state::<MysqlManager>().schema_dictionary(&id, database, object).await,
        SchemaDictionaryRequest::SqlServer { id, schema, object } => app.state::<sql_server::Manager>().schema_dictionary(&id, schema, object).await,
        SchemaDictionaryRequest::Oracle { id, schema, object } => app.state::<oracle::Manager>().schema_dictionary(&id, schema, object).await,
        SchemaDictionaryRequest::Snowflake { id, schema, object } => app.state::<snowflake::Manager>().schema_dictionary(&id, schema, object).await,
    }
}

#[tauri::command]
async fn preview_schema_dictionary(app: tauri::AppHandle, store: State<'_, Store>,
    scope: SchemaDictionaryRequest) -> Result<SchemaDictionaryPreview, String> {
    let document = read_schema_dictionary(scope, &app, &store).await?;
    worker(move || document.preview()).await
}

#[tauri::command]
async fn choose_schema_dictionary_path(format: ModelDictionaryFormat) -> Result<Option<String>, String> {
    worker(move || Ok(rfd::FileDialog::new()
        .set_title("데이터 사전을 새 파일로 저장")
        .set_file_name(format!("StackPort-schema.{}", format.extension()))
        .add_filter(format.label(), &[format.extension()])
        .save_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn export_schema_dictionary(app: tauri::AppHandle, store: State<'_, Store>,
    scope: SchemaDictionaryRequest, fingerprint: Option<String>, format: ModelDictionaryFormat, destination: String) -> Result<SchemaDocumentReport, String> {
    let document = read_schema_dictionary(scope, &app, &store).await?;
    let (document, text) = worker(move || {
        let text = document.render(format, fingerprint.as_deref())?;
        Ok((document, text))
    }).await?;
    let bytes = if matches!(format, ModelDictionaryFormat::Pdf) {
        pdf_export::render_pdf(app, text, pdf_export::PdfPaper::LandscapeA4).await?
    } else { text.into_bytes() };
    let store = store.inner().clone();
    worker(move || document.save(&store, &destination, format, &bytes)).await
}

#[tauri::command]
async fn preview_diagram_export(data: DiagramExportData, scope: Option<String>) -> Result<DiagramArtwork, String> {
    worker(move || render_diagram(data, scope.as_deref())).await
}

#[tauri::command]
async fn choose_diagram_export_path(format: DiagramExportFormat) -> Result<Option<String>, String> {
    worker(move || {
        let extension = format.extension();
        Ok(rfd::FileDialog::new().set_title("관계도를 새 파일로 저장")
            .set_file_name(format!("StackPort-ERD.{extension}"))
            .add_filter(extension.to_ascii_uppercase(), &[extension])
            .save_file().map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn export_diagram(app: tauri::AppHandle, data: DiagramExportData, scope: Option<String>, format: DiagramExportFormat,
    destination: String) -> Result<usize, String> {
    if matches!(format, DiagramExportFormat::Png) {
        return Err("PNG는 관계도 미리보기에서 이미지로 저장하세요.".into());
    }
    let artwork = worker(move || render_diagram(data, scope.as_deref())).await?;
    let bytes = if matches!(format, DiagramExportFormat::Pdf) {
        pdf_export::render_pdf(app, artwork.print_html, pdf_export::PdfPaper::LandscapeA4).await?
    } else {
        artwork.svg.into_bytes()
    };
    worker(move || save_diagram(&destination, format, &bytes)).await
}

#[tauri::command]
async fn export_diagram_png(destination: String, png: String) -> Result<usize, String> {
    worker(move || save_diagram_png(&destination, &png)).await
}

#[tauri::command]
async fn list_model_glossary(store: State<'_, Store>, project_id: Option<String>, search: String, page: u32) -> Result<stackport_core::ModelGlossaryPage, String> {
    let store = store.inner().clone();
    worker(move || store.list_model_glossary(project_id.as_deref(), &search, page)).await
}

#[tauri::command]
async fn save_model_glossary_term(store: State<'_, Store>, project_id: Option<String>, previous: Option<stackport_core::ModelGlossaryVersion>,
    details: stackport_core::ModelGlossaryInput) -> Result<stackport_core::ModelGlossaryTerm, String> {
    let store = store.inner().clone();
    worker(move || store.save_model_glossary_term(project_id.as_deref(), previous, details)).await
}

#[tauri::command]
async fn delete_model_glossary_term(store: State<'_, Store>, project_id: Option<String>,
    version: stackport_core::ModelGlossaryVersion) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_model_glossary_term(project_id.as_deref(), version)).await
}

#[tauri::command]
async fn sqlite_model_baseline(store: State<'_, Store>, project_id: String, profile_id: String) -> Result<stackport_core::SqliteModelBaseline, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_model_baseline(&project_id, &profile_id)).await
}

#[tauri::command]
async fn preview_schema_model_changes(document: stackport_core::ModelDefinition, engine: stackport_core::ModelEngine,
    changes: Vec<stackport_core::ModelDdlChange>) -> Result<String, String> {
    worker(move || stackport_core::preview_schema_model_changes(&document, engine, &changes)).await
}

#[tauri::command]
async fn preview_sqlite_model_sync(store: State<'_, Store>, baseline: String,
    document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>) -> Result<SchemaSyncPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_sqlite_model_sync(&baseline, &document, &changes)).await
}

#[tauri::command]
async fn validate_schema_model_merge(document: stackport_core::ModelDefinition) -> Result<(), String> {
    worker(move || document.validate_for_save()).await
}

#[tauri::command]
async fn create_schema_model(store: State<'_, Store>, project_id: String, document: stackport_core::ModelDefinition) -> Result<String, String> {
    let store = store.inner().clone();
    worker(move || store.create_schema_model(&project_id, document)).await
}

#[tauri::command]
async fn open_schema_model(store: State<'_, Store>, project_id: String, id: String) -> Result<stackport_core::OpenSchemaModel, String> {
    let store = store.inner().clone();
    worker(move || store.open_schema_model(&project_id, &id)).await
}

#[tauri::command]
async fn list_schema_model_versions(store: State<'_, Store>, project_id: String, id: String) -> Result<Vec<stackport_core::ModelVersion>, String> {
    let store = store.inner().clone();
    worker(move || store.list_schema_model_versions(&project_id, &id)).await
}

#[tauri::command]
async fn read_schema_model_version(store: State<'_, Store>, project_id: String, id: String, revision: i64) -> Result<stackport_core::ModelDefinition, String> {
    let store = store.inner().clone();
    worker(move || store.read_schema_model_version(&project_id, &id, revision)).await
}

#[tauri::command]
async fn choose_model_archive_path(saving: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = rfd::FileDialog::new().add_filter("StackPort 모델 JSON", &["json"]);
        let selected = if saving {
            dialog.set_title("모델을 새 파일로 저장").set_file_name("StackPort-model.spmodel.json").save_file()
        } else {
            dialog.set_title("StackPort 모델 파일 열기").pick_file()
        };
        Ok(selected.map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn preview_schema_model_archive(path: String) -> Result<ModelArchivePreview, String> {
    worker(move || preview_model_archive(&path)).await
}

#[tauri::command]
async fn export_schema_model_archive(store: State<'_, Store>, project_id: String, id: String, expected: i64,
    selected: Option<i64>, draft: Option<ModelDefinition>, destination: String) -> Result<ModelArchiveReport, String> {
    let store = store.inner().clone();
    worker(move || store.export_model_archive(&project_id, &id, expected, selected, draft, &destination)).await
}

#[tauri::command]
async fn import_schema_model_archive(store: State<'_, Store>, project_id: String, path: String, fingerprint: String,
    include_draft: bool) -> Result<String, String> {
    let store = store.inner().clone();
    worker(move || store.import_model_archive(&project_id, &path, &fingerprint, include_draft)).await
}

#[tauri::command]
async fn save_schema_model_draft(
    store: State<'_, Store>, project_id: String, id: String, expected: i64, stamp: Option<String>, document: Option<stackport_core::ModelDefinition>,
) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    worker(move || store.save_schema_model_draft(&project_id, &id, expected, stamp.as_deref(), document)).await
}

#[tauri::command]
async fn save_schema_model(
    store: State<'_, Store>, project_id: String, id: String, expected: i64, stamp: Option<String>, document: stackport_core::ModelDefinition,
) -> Result<i64, String> {
    let store = store.inner().clone();
    worker(move || store.save_schema_model(&project_id, &id, expected, stamp.as_deref(), document)).await
}

#[tauri::command]
async fn delete_schema_model(
    store: State<'_, Store>, project_id: String, id: String, expected: i64, stamp: Option<String>,
) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_schema_model(&project_id, &id, expected, stamp.as_deref())).await
}

#[tauri::command]
async fn compare_sqlite_schema(store: State<'_, Store>, source_id: String, target_id: String) -> Result<SchemaComparison, String> {
    let store = store.inner().clone();
    worker(move || store.compare_sqlite_schema(&source_id, &target_id)).await
}

#[tauri::command]
async fn schema_comparison_connections(store: State<'_, Store>) -> Result<Vec<SchemaComparisonConnection>, String> {
    let store = store.inner().clone();
    worker(move || store.schema_comparison_connections()).await
}

#[tauri::command]
async fn preview_schema_sync(store: State<'_, Store>, source_id: String, target_id: String, objects: Vec<String>) -> Result<SchemaSyncPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_schema_sync(&source_id, &target_id, &objects)).await
}

#[tauri::command]
async fn preview_sqlite_view(store: State<'_, Store>, profile_id: String, draft: stackport_core::SqliteViewDraft) -> Result<SchemaSyncPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_sqlite_view(&profile_id, draft)).await
}

#[tauri::command]
async fn cancel_schema_sync(store: State<'_, Store>, token: String) -> Result<(), String> {
    store.cancel_schema_sync(&token)
}

#[tauri::command]
async fn apply_schema_sync(
    store: State<'_, Store>, token: String, destination: String, confirmed: bool, production: String,
) -> Result<SchemaSyncReport, String> {
    let store = store.inner().clone();
    worker(move || store.apply_schema_sync(&token, &destination, confirmed, &production)).await
}

#[tauri::command]
async fn sqlite_data_tables(store: State<'_, Store>, profile_id: String) -> Result<Vec<String>, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_data_tables(&profile_id)).await
}

#[tauri::command]
async fn sqlite_data_table(store: State<'_, Store>, profile_id: String, table: String) -> Result<SqliteDataTable, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_data_table(&profile_id, &table)).await
}

#[tauri::command]
async fn compare_sqlite_data(store: State<'_, Store>, input: SqliteDataComparisonInput) -> Result<SqliteDataComparison, String> {
    let store = store.inner().clone();
    worker(move || store.compare_sqlite_data(input)).await
}

#[tauri::command]
fn discard_sqlite_data_comparison(store: State<'_, Store>, token: String) -> Result<(), String> {
    store.discard_sqlite_data_comparison(&token)
}

#[tauri::command]
async fn apply_sqlite_data_sync(
    store: State<'_, Store>, token: String, selection: SqliteDataSyncSelection, backup: String, confirmed: bool, production: String,
) -> Result<SqliteDataSyncReport, String> {
    let store = store.inner().clone();
    worker(move || store.apply_sqlite_data_sync(&token, selection, &backup, confirmed, &production)).await
}

#[tauri::command]
async fn sqlite_data_differences(
    store: State<'_, Store>, token: String, request: SqliteDataDifferencePageInput,
) -> Result<SqliteDataDifferencePage, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_data_differences(&token, request)).await
}

#[tauri::command]
async fn preview_sqlite_data_sync(
    store: State<'_, Store>, token: String, input: SqliteDataSyncPlanInput,
) -> Result<SqliteDataSyncPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_sqlite_data_sync(&token, input)).await
}

#[tauri::command]
async fn apply_reviewed_sqlite_data_sync(
    store: State<'_, Store>, token: String, approval: String, backups: SqliteSyncSides<Option<String>>, confirmed: bool, production: String,
) -> Result<SqliteSyncSides<Option<SqliteDataSyncReport>>, String> {
    let store = store.inner().clone();
    worker(move || store.apply_reviewed_sqlite_data_sync(&token, &approval, backups, confirmed, &production)).await
}

#[tauri::command]
async fn choose_sqlite_schema_document_path(format: SchemaDocumentFormat) -> Result<Option<String>, String> {
    worker(move || {
        let extension = format.extension();
        let label = match format { SchemaDocumentFormat::Markdown => "Markdown", SchemaDocumentFormat::Html => "HTML" };
        Ok(rfd::FileDialog::new()
            .set_title("SQLite 데이터 사전을 새 파일로 저장")
            .set_file_name(format!("StackPort-schema.{extension}"))
            .add_filter(label, &[extension])
            .save_file()
            .map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn export_sqlite_schema_document(
    store: State<'_, Store>, profile_id: String, object: Option<String>, format: SchemaDocumentFormat, destination: String,
) -> Result<SchemaDocumentReport, String> {
    let store = store.inner().clone();
    worker(move || store.export_schema_document(&profile_id, object.as_deref(), format, &destination)).await
}

#[tauri::command]
async fn sql_completion_catalog(
    store: State<'_, Store>, profile_id: String, prefix: String, sources: Vec<String>,
) -> Result<SqlCompletionCatalog, String> {
    let store = store.inner().clone();
    worker(move || store.sql_completion_catalog(&profile_id, &prefix, sources)).await
}

#[tauri::command]
async fn diagnose_sql(store: State<'_, Store>, profile_id: String, sql: String) -> Result<SqlDiagnostics, String> {
    let store = store.inner().clone();
    worker(move || store.diagnose_sql(&profile_id, &sql)).await
}

#[tauri::command]
async fn validate_sql_alias_rename(
    store: State<'_, Store>, profile_id: String, original: String, changed: String,
) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.validate_sql_alias_rename(&profile_id, &original, &changed)).await
}

#[tauri::command]
async fn sqlite_relations(
    store: State<'_, Store>,
    id: String,
    table: String,
) -> Result<Vec<stackport_core::Relation>, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_relations(&id, &table)).await
}

#[tauri::command]
async fn sqlite_related_page(
    store: State<'_, Store>,
    id: String,
    table: String,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_related_page(&id, &table, &request, input)).await
}

#[tauri::command]
async fn postgres_relations(
    postgres: State<'_, PostgresManager>,
    id: String,
    object: i64,
) -> Result<Vec<stackport_core::Relation>, String> {
    postgres.relations(&id, object).await
}

#[tauri::command]
async fn postgres_related_page(
    postgres: State<'_, PostgresManager>,
    id: String,
    object: i64,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    postgres.related_page(&id, object, &request, input).await
}

#[tauri::command]
async fn mysql_relations(
    mysql: State<'_, stackport_core::MysqlManager>,
    id: String,
    database: String, table: String,
) -> Result<Vec<stackport_core::Relation>, String> {
    mysql.relations(&id, &database, &table).await
}

#[tauri::command]
async fn mysql_related_page(
    mysql: State<'_, stackport_core::MysqlManager>,
    id: String,
    database: String, table: String,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    mysql.related_page(&id, &database, &table, &request, input).await
}

#[tauri::command]
async fn sql_server_relations(
    manager: State<'_, sql_server::Manager>,
    id: String,
    object: i32,
) -> Result<Vec<stackport_core::Relation>, String> {
    manager.relations(&id, object).await
}

#[tauri::command]
async fn sql_server_related_page(
    manager: State<'_, sql_server::Manager>,
    id: String,
    object: i32,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    manager.related_page(&id, object, &request, input).await
}

#[tauri::command]
async fn oracle_relations(
    manager: State<'_, oracle::Manager>,
    id: String,
    object: i64,
) -> Result<Vec<stackport_core::Relation>, String> {
    manager.relations(&id, object).await
}

#[tauri::command]
async fn oracle_related_page(
    manager: State<'_, oracle::Manager>,
    id: String,
    object: i64,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    manager.related_page(&id, object, &request, input).await
}

#[tauri::command]
async fn snowflake_relations(
    manager: State<'_, snowflake::Manager>,
    id: String,
    schema: String,
    table: String,
) -> Result<Vec<stackport_core::Relation>, String> {
    manager.relations(&id, &schema, &table).await
}

#[tauri::command]
async fn snowflake_related_page(
    manager: State<'_, snowflake::Manager>,
    id: String,
    schema: String,
    table: String,
    request: String,
    input: stackport_core::RelationInput,
) -> Result<stackport_core::RelatedPage, String> {
    manager.related_page(&id, &schema, &table, &request, input).await
}

#[tauri::command]
async fn sqlite_foreign_keys(store: State<'_, Store>, id: String, table: String)
    -> Result<Vec<stackport_core::ForeignKeyReference>, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_foreign_keys(&id, &table)).await
}

#[tauri::command]
async fn sqlite_foreign_key_page(store: State<'_, Store>, id: String, table: String, request: String,
    input: stackport_core::ForeignKeyInput) -> Result<stackport_core::ForeignKeyPage, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_foreign_key_page(&id, &table, &request, input)).await
}

#[tauri::command]
async fn postgres_foreign_keys(postgres: State<'_, PostgresManager>, id: String, object: i64)
    -> Result<Vec<stackport_core::ForeignKeyReference>, String> {
    postgres.foreign_keys(&id, object).await
}

#[tauri::command]
async fn postgres_foreign_key_page(postgres: State<'_, PostgresManager>, id: String, object: i64, request: String,
    input: stackport_core::ForeignKeyInput) -> Result<stackport_core::ForeignKeyPage, String> {
    postgres.foreign_key_page(&id, object, &request, input).await
}

#[tauri::command]
async fn mysql_foreign_keys(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, table: String)
    -> Result<Vec<stackport_core::ForeignKeyReference>, String> {
    mysql.foreign_keys(&id, &database, &table).await
}

#[tauri::command]
async fn mysql_foreign_key_page(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String,
    table: String, request: String, input: stackport_core::ForeignKeyInput) -> Result<stackport_core::ForeignKeyPage, String> {
    mysql.foreign_key_page(&id, &database, &table, &request, input).await
}

#[tauri::command]
async fn search_sqlite_values(
    store: State<'_, Store>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    let store = store.inner().clone();
    worker(move || store.search_sqlite_values(&id, &request, input)).await
}

#[tauri::command]
async fn search_postgres_values(
    postgres: State<'_, PostgresManager>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    postgres.search_values(&id, &request, input).await
}

#[tauri::command]
async fn search_mysql_values(
    mysql: State<'_, stackport_core::MysqlManager>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    mysql.search_values(&id, &request, input).await
}

#[tauri::command]
async fn search_sql_server_values(
    manager: State<'_, sql_server::Manager>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    manager.search_values(&id, &request, input).await
}

#[tauri::command]
async fn search_oracle_values(
    manager: State<'_, oracle::Manager>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    manager.search_values(&id, &request, input).await
}

#[tauri::command]
async fn search_snowflake_values(
    manager: State<'_, snowflake::Manager>, id: String, request: String, input: stackport_core::DataSearchInput,
) -> Result<stackport_core::DataSearchReport, String> {
    manager.search_values(&id, &request, input).await
}

#[tauri::command]
fn prepare_query(store: State<'_, Store>) -> Result<String, String> {
    store.prepare_query()
}

#[tauri::command]
async fn current_sql_statement(sql: String, caret: usize) -> Result<Option<String>, String> {
    worker(move || sqlite_statement_at(&sql, caret).map(|statement| statement.map(str::to_owned))).await
}

#[tauri::command]
async fn cancel_query(store: State<'_, Store>, token: String) -> Result<bool, String> {
    let store = store.inner().clone();
    worker(move || store.cancel_query(&token)).await
}

#[tauri::command]
async fn execute_sqlite_sql_file(
    store: State<'_, Store>, token: String, input: stackport_core::SqliteSqlFileInput,
    progress: Channel<stackport_core::SqliteSqlFileProgress>,
) -> Result<stackport_core::SqliteSqlFileReport, String> {
    let store = store.inner().clone();
    worker(move || store.execute_sqlite_sql_file(&token, input, |update| { let _ = progress.send(update); })).await
}

#[tauri::command]
async fn run_query(
    store: State<'_, Store>,
    token: String,
    profile_id: String,
    sql: String,
    page: u32,
    parameters: Option<Vec<SqlParameterValue>>,
    explain: Option<bool>,
    document: Option<bool>,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || {
        let parameters = parameters.as_deref();
        if explain.unwrap_or(false) {
            store.explain_prepared(&token, &profile_id, &sql, parameters)
        } else if document.unwrap_or(false) {
            store.query_document_prepared(&token, &profile_id, &sql, parameters)
        } else {
            store.query_prepared_with_parameters(&token, &profile_id, &sql, page, parameters)
        }
    })
    .await
}

#[tauri::command]
async fn run_object_query(
    store: State<'_, Store>,
    token: String,
    profile_id: String,
    request: TableQuery,
    page: u32,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || store.query_object_prepared(&token, &profile_id, &request, page)).await
}

#[tauri::command]
async fn read_sqlite_dataset(
    store: State<'_, Store>, token: String, profile_id: String, query: ExportQuery,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_dataset_prepared(&token, &profile_id, &query)).await
}

#[tauri::command]
async fn choose_chart_export_path(format: String, dashboard: Option<bool>) -> Result<Option<String>, String> {
    let (title, stem) = match (dashboard.unwrap_or(false), format.as_str()) {
        (true, "png" | "pdf") => ("대시보드를 새 파일로 저장", "dashboard"),
        (false, "png" | "svg" | "csv" | "xlsx") => ("차트를 새 파일로 저장", "chart"),
        _ => return Err("차트 파일 형식을 확인하세요.".into()),
    };
    worker(move || {
        Ok(rfd::FileDialog::new().set_title(title)
            .set_file_name(format!("StackPort-{stem}.{format}"))
            .add_filter(format.to_ascii_uppercase(), &[format.as_str()])
            .save_file().map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn export_bi_artwork(
    app: tauri::AppHandle, destination: String, format: DiagramExportFormat, artwork: stackport_core::DashboardArtwork,
) -> Result<usize, String> {
    let bytes = match format {
        DiagramExportFormat::Svg => worker(move || artwork.chart_svg()).await?.into_bytes(),
        DiagramExportFormat::Pdf => {
            let html = worker(move || artwork.print_html()).await?;
            pdf_export::render_pdf(app, html, pdf_export::PdfPaper::LandscapeA4).await?
        }
        DiagramExportFormat::Png => return Err("PNG는 차트 미리보기에서 이미지로 저장하세요.".into()),
    };
    worker(move || save_diagram(&destination, format, &bytes)).await
}

#[tauri::command]
async fn save_chart_csv(
    store: State<'_, Store>, destination: String, dimension: Option<String>, measure: Option<String>,
    rollup: String, rows: Vec<(String, String, u32, bool)>,
) -> Result<stackport_core::ExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.save_chart_csv(&destination, dimension.as_deref(), measure.as_deref(), &rollup, &rows)).await
}

#[tauri::command]
async fn save_analysis_csv(
    store: State<'_, Store>, destination: String, input: serde_json::Value,
) -> Result<stackport_core::ExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.save_analysis_csv(&destination, input)).await
}

#[tauri::command]
async fn save_chart_xlsx(
    store: State<'_, Store>, destination: String, dimension: Option<String>, measure: Option<String>,
    rollup: String, rows: Vec<(String, String, u32, bool)>,
) -> Result<stackport_core::ExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.save_chart_xlsx(&destination, dimension.as_deref(), measure.as_deref(), &rollup, &rows)).await
}

#[tauri::command]
async fn save_analysis_xlsx(
    store: State<'_, Store>, destination: String, input: serde_json::Value,
) -> Result<stackport_core::ExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.save_analysis_xlsx(&destination, input)).await
}

#[tauri::command]
async fn sqlite_record_count(
    store: State<'_, Store>, token: String, profile_id: String, request: TableQuery,
) -> Result<String, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_record_count(&token, &profile_id, &request)).await
}

#[tauri::command]
async fn postgres_record_count(
    postgres: State<'_, PostgresManager>, id: String, object: i64, request: String, clauses: TableQueryClauses,
) -> Result<String, String> {
    postgres.record_count(&id, object, &request, clauses).await
}

#[tauri::command]
async fn mysql_record_count(
    mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, table: String,
    request: String, clauses: TableQueryClauses,
) -> Result<String, String> {
    mysql.record_count(&id, &database, &table, &request, clauses).await
}

#[tauri::command]
async fn sql_server_record_count(
    manager: State<'_, sql_server::Manager>, id: String, object: i32, request: String, clauses: TableQueryClauses,
) -> Result<String, String> {
    manager.record_count(&id, object, &request, clauses).await
}

#[tauri::command]
async fn oracle_record_count(
    manager: State<'_, oracle::Manager>, id: String, object: i64, request: String, clauses: TableQueryClauses,
) -> Result<String, String> {
    manager.record_count(&id, object, &request, clauses).await
}

#[tauri::command]
async fn snowflake_record_count(
    manager: State<'_, snowflake::Manager>, id: String, object: String, request: String, clauses: TableQueryClauses,
) -> Result<String, String> {
    manager.record_count(&id, object, &request, clauses).await
}

#[tauri::command]
async fn column_mask_settings(store: State<'_, Store>) -> Result<stackport_core::ColumnMaskSettings, String> {
    let store = store.inner().clone();
    worker(move || store.column_mask_settings()).await
}

#[tauri::command]
async fn save_column_mask_settings(store: State<'_, Store>, revision: i64, columns: Vec<String>)
    -> Result<stackport_core::ColumnMaskSettings, String> {
    let store = store.inner().clone();
    worker(move || store.save_column_mask_settings(revision, columns)).await
}

#[tauri::command]
async fn sqlite_column_statistics(
    store: State<'_, Store>,
    token: String,
    profile_id: String,
    request: TableQuery,
    column: String,
) -> Result<stackport_core::SqliteColumnStatistics, String> {
    let store = store.inner().clone();
    worker(move || store.sqlite_column_statistics(&token, &profile_id, &request, &column)).await
}

#[tauri::command]
async fn export_sqlite_csv(
    store: State<'_, Store>,
    token: String,
    profile_id: String,
    query: ExportQuery,
    options: CsvOptions,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || store.export_csv_prepared(&token, &profile_id, &query, &options)).await
}

#[tauri::command]
async fn export_sqlite_json(
    store: State<'_, Store>,
    token: String,
    profile_id: String,
    query: ExportQuery,
    destination: String,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || store.export_json_prepared(&token, &profile_id, &query, &destination)).await
}

#[tauri::command]
fn result_export_progress(store: State<'_, Store>, token: String) -> Result<Option<u64>, String> {
    store.result_export_progress(&token)
}

#[tauri::command]
async fn begin_cell_edit(
    store: State<'_, Store>,
    profile_id: String,
    table: String,
    keys: Vec<EditKey>,
) -> Result<EditSession, String> {
    let store = store.inner().clone();
    worker(move || store.begin_cell_edit(&profile_id, &table, keys)).await
}

#[tauri::command]
async fn preview_cell_edit(
    store: State<'_, Store>,
    token: String,
    column: String,
    input: EditInput,
) -> Result<EditPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_cell_edit(&token, &column, input)).await
}

#[tauri::command]
async fn apply_cell_edit(
    store: State<'_, Store>,
    token: String,
    production_confirmation: String,
) -> Result<EditResult, String> {
    let store = store.inner().clone();
    worker(move || store.apply_cell_edit(&token, &production_confirmation)).await
}

#[tauri::command]
async fn cancel_cell_edit(store: State<'_, Store>, token: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.cancel_cell_edit(&token)).await
}

#[tauri::command]
async fn preview_sqlite_row_edit(store: State<'_, Store>, token: String, changes: Vec<EditCellChange>) -> Result<EditRowPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_row_edit(&token, changes)).await
}

#[tauri::command]
async fn apply_sqlite_row_edit(store: State<'_, Store>, token: String, approval: String, production_confirmation: String) -> Result<EditRowResult, String> {
    let store = store.inner().clone();
    worker(move || store.apply_row_edit(&token, &approval, &production_confirmation)).await
}

#[tauri::command]
async fn begin_sqlite_grid_edit(
    store: State<'_, Store>,
    profile_id: String,
    table: String,
    rows: Vec<Vec<EditKey>>,
) -> Result<EditGridSession, String> {
    let store = store.inner().clone();
    worker(move || store.begin_grid_edit(&profile_id, &table, rows)).await
}

#[tauri::command]
async fn preview_sqlite_grid_edit(
    store: State<'_, Store>,
    token: String,
    changes: Vec<EditGridChange>,
) -> Result<EditGridPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_grid_edit(&token, changes)).await
}

#[tauri::command]
async fn apply_sqlite_grid_edit(
    store: State<'_, Store>,
    token: String,
    approval: String,
    production_confirmation: String,
) -> Result<EditGridResult, String> {
    let store = store.inner().clone();
    worker(move || store.apply_grid_edit(&token, &approval, &production_confirmation)).await
}

#[tauri::command]
async fn begin_row_change(store: State<'_, Store>, profile_id: String, table: String, change: RowChange) -> Result<RowChangeSession, String> {
    let store = store.inner().clone();
    worker(move || store.begin_row_change(&profile_id, &table, change)).await
}

#[tauri::command]
async fn inspect_json_import(source: String) -> Result<JsonImportTable, String> {
    worker(move || parse_json_import(&source)).await
}

#[tauri::command]
async fn inspect_json_paste(source: String) -> Result<JsonImportTable, String> {
    worker(move || parse_json_paste(&source)).await
}

#[tauri::command]
async fn preview_sqlite_json_paste(
    store: State<'_, Store>,
    token: String,
    columns: Vec<String>,
    rows: Vec<Vec<RowInsertField>>,
) -> Result<RowPastePreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_json_paste(&token, columns, rows)).await
}

#[tauri::command]
async fn preview_sqlite_json_import(
    store: State<'_, Store>,
    token: String,
    columns: Vec<String>,
    rows: Vec<Vec<RowInsertField>>,
) -> Result<RowPastePreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_json_import(&token, columns, rows)).await
}

#[tauri::command]
async fn preview_row_insert(store: State<'_, Store>, token: String, fields: Vec<RowInsertField>) -> Result<RowChangePreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_row_insert(&token, fields)).await
}

#[tauri::command]
async fn apply_row_change(store: State<'_, Store>, token: String, approval: String, confirmation: String) -> Result<RowChangeResult, String> {
    let store = store.inner().clone();
    worker(move || store.apply_row_change(&token, &approval, &confirmation)).await
}

#[tauri::command]
async fn preview_row_paste(store: State<'_, Store>, token: String, columns: Vec<String>, rows: Vec<Vec<RowInsertField>>) -> Result<RowPastePreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_row_paste(&token, columns, rows)).await
}

#[tauri::command]
async fn apply_row_paste(store: State<'_, Store>, token: String, approval: String, confirmation: String) -> Result<RowPasteResult, String> {
    let store = store.inner().clone();
    worker(move || store.apply_row_paste(&token, &approval, &confirmation)).await
}

#[tauri::command]
async fn cancel_row_change(store: State<'_, Store>, token: String) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.cancel_row_change(&token)).await
}

#[tauri::command]
async fn local_terminal_catalog() -> Result<stackport_core::LocalTerminalCatalog, String> {
    worker(|| Ok(stackport_core::local_terminal_catalog())).await
}

#[derive(Default)]
struct LocalShellSelection(std::sync::Mutex<Option<String>>);

#[tauri::command]
async fn choose_local_terminal_executable(
    selection: State<'_, LocalShellSelection>,
) -> Result<Option<String>, String> {
    let file = worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("로컬 셸 실행 파일 선택")
            .add_filter("Windows 실행 파일", &["exe"])
            .pick_file()
            .and_then(|path| path.to_str().map(str::to_owned)))
    })
    .await?;
    *selection.0.lock().map_err(|_| "실행 파일 선택을 확인할 수 없습니다.")? = file.clone();
    Ok(file)
}

#[tauri::command]
async fn open_local_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    selection: State<'_, LocalShellSelection>,
    location: State<'_, DataLocation>,
    tools: Option<stackport_core::tool_packages::Selection>,
    options: stackport_core::LocalTerminalOptions,
    rows: u16,
    cols: u16,
) -> Result<TerminalInfo, String> {
    if options.shell == "custom" {
        let mut selected = selection.0.lock().map_err(|_| "실행 파일을 다시 선택하세요.")?;
        if selected.is_none() || selected.as_ref() != options.executable.as_ref() {
            return Err("파일 선택 창에서 실행할 셸을 다시 선택하세요.".into());
        }
        selected.take();
    }
    let terminals = Arc::clone(terminals.inner());
    let data = location.directory.clone();
    worker(move || {
        if options.shell == "git-bash" && options.executable.is_some()
            && options.executable != stackport_core::local_terminal_catalog().git_bash
        {
            return Err("Git Bash 설치 경로가 변경되었습니다. 창을 다시 열어 확인하세요.".into());
        }
        if let Some(selected) = tools {
            stackport_core::tool_packages::with_verified_paths(&data, &selected, |paths| {
                terminals.open_local_with_tools(options, rows, cols, paths)
            })
        } else {
            terminals.open_local(options, rows, cols)
        }
    })
    .await
}

#[tauri::command]
async fn open_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    shell: String,
    rows: u16,
    cols: u16,
) -> Result<TerminalInfo, String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.open(&shell, rows, cols)).await
}

#[tauri::command]
async fn open_startup_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    shell: String,
    command: String,
    rows: u16,
    cols: u16,
) -> Result<TerminalInfo, String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.open_startup(&shell, &command, rows, cols)).await
}

#[tauri::command]
async fn close_finished_startup(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
) -> Result<bool, String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.close_finished_startup(&id)).await
}

#[tauri::command]
async fn read_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
) -> Result<TerminalRead, String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.read(&id)).await
}

#[tauri::command]
async fn write_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
    data: Vec<u8>,
) -> Result<(), String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.write(&id, &data)).await
}

#[tauri::command]
async fn run_ssh_batch(
    terminals: State<'_, Arc<TerminalManager>>,
    request: stackport_core::SshBatchRequest,
    progress: Channel<usize>,
) -> Result<Vec<stackport_core::SshBatchResult>, String> {
    terminals
        .run_ssh_batch(request, |count| progress.send(count).is_ok())
        .await
}

#[tauri::command]
fn cancel_ssh_batch(terminals: State<'_, Arc<TerminalManager>>, run_id: String) -> Result<(), String> {
    terminals.cancel_ssh_batch(&run_id)
}

#[tauri::command]
fn can_encode_terminal_input(text: String, encoding: String) -> bool {
    text.len() <= 4096 && TerminalManager::can_encode_input(&text, &encoding)
}

#[tauri::command]
async fn write_encoded_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
    text: String,
    encoding: String,
) -> Result<(), String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.write_encoded(&id, &text, &encoding)).await
}

#[tauri::command]
async fn resize_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.resize(&id, rows, cols)).await
}

#[tauri::command]
async fn close_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    id: String,
) -> Result<(), String> {
    let terminals = Arc::clone(terminals.inner());
    worker(move || terminals.close(&id)).await
}

#[tauri::command]
async fn list_ssh_agent_keys() -> Result<Vec<stackport_core::SshAgentKey>, String> {
    stackport_core::list_ssh_agent_keys().await
}

#[tauri::command]
async fn inspect_ssh_host(
    ssh: State<'_, Arc<SshManager>>,
    host: String,
    port: u16,
) -> Result<SshHostInfo, String> {
    let ssh = Arc::clone(ssh.inner());
    worker(move || ssh.inspect(&host, port)).await
}

#[tauri::command]
async fn diagnose_ssh_network(
    journal: State<'_, Arc<DiagnosticJournal>>,
    network: State<'_, Arc<NetworkManager>>,
    host: String,
    port: u16,
) -> Result<DiagnosticResponse<NetworkDiagnostics>, String> {
    let probe = journal.start();
    let network = Arc::clone(network.inner());
    let result = worker(move || network.diagnose(&host, port)).await?;
    Ok(probe.finish(result, NetworkDiagnostics::diagnostic_sample))
}

#[tauri::command]
async fn test_database_connection(
    journal: State<'_, Arc<DiagnosticJournal>>,
    network: State<'_, Arc<NetworkManager>>,
    target: stackport_core::DatabaseTestTarget,
    confirmation: String,
) -> Result<DiagnosticResponse<stackport_core::DatabaseDiagnostic>, String> {
    let probe = journal.start();
    let result = stackport_core::test_database_connection(Arc::clone(network.inner()), target, &confirmation).await?;
    Ok(probe.finish(result, stackport_core::DatabaseDiagnostic::diagnostic_sample))
}

#[tauri::command]
async fn trust_ssh_host(
    ssh: State<'_, Arc<SshManager>>,
    token: String,
    fingerprint: String,
    confirmation: String,
) -> Result<SshHostInfo, String> {
    let ssh = Arc::clone(ssh.inner());
    worker(move || ssh.trust(&token, &fingerprint, &confirmation)).await
}

#[tauri::command]
async fn reinspect_ssh_host(
    ssh: State<'_, Arc<SshManager>>,
    host: String,
    port: u16,
) -> Result<SshHostInfo, String> {
    let ssh = Arc::clone(ssh.inner());
    worker(move || ssh.reinspect(&host, port)).await
}

#[tauri::command]
async fn list_ssh_trust_events(
    ssh: State<'_, Arc<SshManager>>,
    before: Option<i64>,
) -> Result<SshTrustPage, String> {
    let ssh = Arc::clone(ssh.inner());
    worker(move || ssh.history(before)).await
}

fn select_ssh_authentication(
    authentication: Option<SshAuthentication>,
    identity_path: Option<String>,
) -> Result<SshAuthentication, String> {
    match (authentication, identity_path) {
        (Some(_), Some(_)) => Err("SSH 인증 방식을 하나만 선택하세요.".into()),
        (Some(authentication), None) => Ok(authentication),
        (None, Some(path)) => Ok(SshAuthentication::KeyFile { path }),
        (None, None) => Ok(SshAuthentication::Automatic),
    }
}

#[tauri::command]
async fn open_ssh_terminal(
    ssh: State<'_, Arc<SshManager>>,
    terminals: State<'_, Arc<TerminalManager>>,
    host: String,
    port: u16,
    username: String,
    rows: u16,
    cols: u16,
    identity_path: Option<String>,
    authentication: Option<SshAuthentication>,
) -> Result<TerminalInfo, String> {
    let ssh = Arc::clone(ssh.inner());
    let terminals = Arc::clone(terminals.inner());
    worker(move || {
        let authentication = select_ssh_authentication(authentication, identity_path)?;
        ssh.open_with_authentication(&terminals, &host, port, &username, rows, cols, authentication)
    })
    .await
}

#[tauri::command]
async fn open_saved_ssh_terminal(
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    terminals: State<'_, Arc<TerminalManager>>,
    profile: SshProfile,
    confirmation: String,
    rows: u16,
    cols: u16,
    identity_path: Option<String>,
    authentication: Option<SshAuthentication>,
) -> Result<TerminalInfo, String> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let terminals = Arc::clone(terminals.inner());
    worker(move || {
        let current = confirmed_ssh_profile(&store, &profile, &confirmation)?;
        let authentication = select_ssh_authentication(authentication, identity_path)?;
        let mut terminal = ssh.open_with_authentication(
            &terminals,
            &current.host,
            current.port,
            &current.username,
            rows,
            cols,
            authentication,
        )?;
        terminal.environment = Some(current.environment);
        Ok(terminal)
    })
    .await
}

#[tauri::command]
async fn ssh_credential_status(
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    profile_id: String,
    revision: i64,
    fingerprint: String,
) -> Result<SshCredentialStatus, String> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    worker(move || store.ssh_credential_status(&ssh, &profile_id, revision, &fingerprint)).await
}

#[tauri::command]
async fn ssh_credential_review(
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    profile_id: String,
    revision: i64,
) -> Result<Option<SshCredentialReview>, String> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    worker(move || store.ssh_credential_review(&ssh, &profile_id, revision)).await
}

#[tauri::command]
async fn forget_ssh_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_ssh_password(&profile_id, revision)).await
}

#[derive(serde::Serialize)]
struct SshConnectionResult<T> {
    #[serde(flatten)]
    session: T,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_warning: Option<String>,
}

async fn prepare_saved_ssh(
    store: Store,
    ssh: Arc<SshManager>,
    profile: SshProfile,
    confirmation: String,
    login: ssh_interactive::Login,
    password_choice: Option<SshPasswordChoice>,
) -> Result<(SshRouteHop, Option<SshPasswordSave>), String> {
    worker(move || {
        let profile = confirmed_ssh_profile(&store, &profile, &confirmation)?;
        let (authentication, save) = login.saved(&store, &ssh, &profile, password_choice)?;
        Ok((SshRouteHop { profile, authentication }, save))
    }).await
}

async fn finish_saved_ssh<T>(
    store: Store,
    ssh: Arc<SshManager>,
    session: T,
    save: Option<SshPasswordSave>,
) -> SshConnectionResult<T> {
    let credential_warning = if let Some(save) = save {
        worker(move || save.store(&store, &ssh)).await.err()
    } else {
        None
    };
    SshConnectionResult { session, credential_warning }
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum SshDiagnosticTarget {
    Direct { host: String, port: u16, username: String },
    Saved { profile: SshProfile, confirmation: String },
}

#[tauri::command]
async fn test_ssh_connection(
    window: tauri::WebviewWindow,
    journal: State<'_, Arc<DiagnosticJournal>>,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    network: State<'_, Arc<NetworkManager>>,
    target: SshDiagnosticTarget,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    access: stackport_core::SshDiagnosticAccess,
) -> Result<DiagnosticResponse<stackport_core::SshDiagnostic>, String> {
    let probe = journal.start();
    let login = prompts.prepare(&window, interactive, authentication);
    let manager = Arc::clone(ssh.inner());
    let (host, port, username, credentials) = match target {
        SshDiagnosticTarget::Direct { host, port, username } => {
            (host, port, username, login.direct()?)
        }
        SshDiagnosticTarget::Saved { profile, confirmation } => {
            let (destination, _) = prepare_saved_ssh(
                store.inner().clone(), Arc::clone(&manager), profile, confirmation, login, password_choice,
            ).await?;
            let profile = destination.profile;
            (profile.host, profile.port, profile.username, destination.authentication)
        }
    };
    let result = stackport_core::test_ssh_connection(Arc::clone(network.inner()), manager, host, port, username, credentials, access).await?;
    Ok(probe.finish(result, stackport_core::SshDiagnostic::diagnostic_sample))
}

#[tauri::command]
async fn open_saved_native_ssh_terminal(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    terminals: State<'_, Arc<TerminalManager>>,
    profile: SshProfile,
    confirmation: String,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    rows: u16,
    cols: u16,
    with_files: Option<bool>,
    reconnect_attempts: Option<u8>,
) -> Result<SshConnectionResult<TerminalInfo>, String> {
    let login = prompts.prepare(&window, interactive, authentication);
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let (destination, save) = prepare_saved_ssh(store.clone(), Arc::clone(&ssh), profile, confirmation, login, password_choice).await?;
    let session = terminals.open_native_ssh_with_recovery(
        Arc::clone(&ssh), destination, rows, cols, with_files.unwrap_or_default(), reconnect_attempts,
    ).await?;
    Ok(finish_saved_ssh(store, ssh, session, save).await)
}

#[tauri::command]
async fn open_direct_native_ssh_terminal(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    ssh: State<'_, Arc<SshManager>>,
    terminals: State<'_, Arc<TerminalManager>>,
    host: String,
    port: u16,
    username: String,
    authentication: Option<SshCredentials>,
    rows: u16,
    cols: u16,
    with_files: Option<bool>,
    reconnect_attempts: Option<u8>,
) -> Result<TerminalInfo, String> {
    let authentication = prompts.prepare(&window, interactive, authentication).direct()?;
    terminals.open_direct_native_ssh_with_recovery(
        Arc::clone(ssh.inner()), &host, port, &username, authentication, rows, cols, with_files.unwrap_or_default(),
        reconnect_attempts,
    ).await
}

#[tauri::command]
async fn recover_ssh_terminal(
    terminals: State<'_, Arc<TerminalManager>>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    id: String,
    with_files: bool,
    progress: Channel<stackport_core::SshRecoveryProgress>,
) -> Result<TerminalInfo, String> {
    terminals.recover_ssh_terminal(store.inner().clone(), Arc::clone(ssh.inner()), &id, with_files,
        move |update| progress.send(update).is_ok()).await
}

#[tauri::command]
fn stop_ssh_recovery(terminals: State<'_, Arc<TerminalManager>>, id: String) -> Result<(), String> {
    terminals.stop_ssh_recovery(&id)
}

#[tauri::command]
async fn open_terminal_sftp(
    terminals: State<'_, Arc<TerminalManager>>,
    sftp: State<'_, SftpManager>,
    journal: State<'_, Arc<DiagnosticJournal>>,
    terminal_id: String,
) -> Result<DiagnosticResponse<SftpOpened>, DiagnosticResponse<stackport_core::SftpOpenError>> {
    let probe = journal.start();
    match terminals.open_sftp(sftp.inner(), &terminal_id).await {
        Ok(opened) => Ok(probe.finish(opened, SftpOpened::linked_diagnostic)),
        Err(error) => Err(probe.finish(error, stackport_core::SftpOpenError::linked_diagnostic)),
    }
}

#[tauri::command]
async fn open_direct_sftp(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    ssh: State<'_, Arc<SshManager>>,
    sftp: State<'_, SftpManager>,
    host: String,
    port: u16,
    username: String,
    authentication: Option<SftpAuthentication>,
) -> Result<DiagnosticResponse<SftpOpened>, stackport_core::SftpConnectionError> {
    let authentication = prompts.prepare(&window, interactive, authentication).direct()?;
    sftp.open_direct(Arc::clone(ssh.inner()), &host, port, &username, authentication).await
}

fn confirmed_ssh_profile(
    store: &Store,
    profile: &SshProfile,
    confirmation: &str,
) -> Result<SshProfile, String> {
    let current = store.ssh_profile(&profile.id)?;
    if &current != profile {
        return Err("SSH 연결이 변경되었습니다. 새로고침하고 대상을 다시 확인하세요.".into());
    }
    if current.environment == "PROD" && confirmation != "PROD" {
        return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
    }
    Ok(current)
}

#[tauri::command]
async fn open_sftp(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    sftp: State<'_, SftpManager>,
    profile: SshProfile,
    confirmation: String,
    authentication: Option<SftpAuthentication>,
    password_choice: Option<SshPasswordChoice>,
) -> Result<SshConnectionResult<DiagnosticResponse<SftpOpened>>, stackport_core::SftpConnectionError> {
    let login = prompts.prepare(&window, interactive, authentication);
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let (destination, save) = prepare_saved_ssh(store.clone(), Arc::clone(&ssh), profile, confirmation, login, password_choice).await?;
    let session = sftp.open(Arc::clone(&ssh), destination.profile, destination.authentication).await?;
    Ok(finish_saved_ssh(store, ssh, session, save).await)
}

#[tauri::command]
async fn open_routed_sftp(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    sftp: State<'_, SftpManager>,
    profile: SshProfile,
    confirmation: String,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    hops: Vec<SshRouteInput>,
) -> Result<SshRouteResult<SshConnectionResult<DiagnosticResponse<SftpOpened>>>, stackport_core::SftpConnectionError> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let target = SshRouteInput { profile, authentication, password_choice, interactive };
    let route = prepare_ssh_route(&store, &ssh, &window, &prompts, target, hops, confirmation, false).await?;
    let opened = sftp.open_routed(Arc::clone(&ssh), route.destination, route.hops).await?;
    Ok(finish_ssh_route(store, ssh, opened, route.saves).await)
}

#[tauri::command]
async fn open_routed_ssh_terminal(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    ssh: State<'_, Arc<SshManager>>,
    terminals: State<'_, Arc<TerminalManager>>,
    profile: SshProfile,
    confirmation: String,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    hops: Vec<SshRouteInput>,
    rows: u16,
    cols: u16,
    with_files: Option<bool>,
) -> Result<SshRouteResult<SshConnectionResult<TerminalInfo>>, String> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let target = SshRouteInput { profile, authentication, password_choice, interactive };
    let route = prepare_ssh_route(&store, &ssh, &window, &prompts, target, hops, confirmation, false).await?;
    let opened = terminals.open_routed_ssh(
        Arc::clone(&ssh), route.destination, route.hops, rows, cols, with_files.unwrap_or_default(),
    ).await?;
    Ok(finish_ssh_route(store, ssh, opened, route.saves).await)
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SshRouteInput {
    profile: SshProfile,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
}

struct SshRouteLogin {
    profile: SshProfile,
    login: ssh_interactive::Login,
    password_choice: Option<SshPasswordChoice>,
}

struct PreparedSshRoute {
    destination: SshRouteHop,
    hops: Vec<SshRouteHop>,
    saves: Vec<(String, SshPasswordSave)>,
}

async fn prepare_ssh_route(
    store: &Store,
    ssh: &Arc<SshManager>,
    window: &tauri::WebviewWindow,
    prompts: &ssh_interactive::InteractiveRequests,
    target: SshRouteInput,
    hops: Vec<SshRouteInput>,
    confirmation: String,
    allow_direct: bool,
) -> Result<PreparedSshRoute, String> {
    let bind = |stage: SshRouteInput| SshRouteLogin {
        profile: stage.profile,
        login: prompts.prepare(window, stage.interactive, stage.authentication),
        password_choice: stage.password_choice,
    };
    let mut target = bind(target);
    let mut hops: Vec<_> = hops.into_iter().map(bind).collect();
    let store = store.clone();
    let ssh = Arc::clone(ssh);
    worker(move || {
        if hops.len() > MAX_SSH_HOPS || (!allow_direct && hops.is_empty()) {
            if allow_direct {
                return Err(format!("경유 서버는 최대 {MAX_SSH_HOPS}개입니다."));
            }
            return Err(format!("경유 서버를 1~{MAX_SSH_HOPS}개 선택하세요."));
        }
        let target_stage = format!("대상 · {}", target.profile.name);
        target.profile = confirmed_ssh_profile(&store, &target.profile, &confirmation)
            .map_err(|error| format!("{target_stage} — {error}"))?;
        let mut stages = Vec::with_capacity(hops.len());
        let mut addresses = std::collections::HashSet::from([(target.profile.host.clone(), target.profile.port)]);
        for (index, input) in hops.iter_mut().enumerate() {
            let stage = format!("경유 {} · {}", index + 1, input.profile.name);
            input.profile = confirmed_ssh_profile(&store, &input.profile, &confirmation)
                .map_err(|error| format!("{stage} — {error}"))?;
            if input.profile.project_id != target.profile.project_id
                || !addresses.insert((input.profile.host.clone(), input.profile.port))
            {
                return Err("대상과 다른 같은 프로젝트의 SSH 서버를 순서대로 한 번씩 선택하세요.".into());
            }
            stages.push(stage);
        }

        let mut saves = Vec::new();
        let mut prepare = |input: SshRouteLogin, stage: String| {
            let SshRouteLogin { profile, login, password_choice } = input;
            let (authentication, save) = login.saved(&store, &ssh, &profile, password_choice)
                .map_err(|error| format!("{stage} — {error}"))?;
            if let Some(save) = save {
                saves.push((stage, save));
            }
            Ok::<_, String>(SshRouteHop { profile, authentication })
        };
        let hops = hops.into_iter().zip(stages).map(|(input, stage)| prepare(input, stage)).collect::<Result<_, _>>()?;
        let destination = prepare(target, target_stage)?;
        Ok(PreparedSshRoute { destination, hops, saves })
    }).await
}

async fn finish_ssh_route<T>(
    store: Store,
    ssh: Arc<SshManager>,
    result: SshRouteResult<T>,
    saves: Vec<(String, SshPasswordSave)>,
) -> SshRouteResult<SshConnectionResult<T>> {
    match result {
        SshRouteResult::Open { session } => {
            let credential_warning = if saves.is_empty() {
                None
            } else {
                match worker(move || {
                    Ok(saves.into_iter().filter_map(|(stage, save)| {
                        save.store(&store, &ssh).err().map(|error| format!("{stage} — {error}"))
                    }).collect::<Vec<_>>().join(" · "))
                }).await {
                    Ok(message) if message.is_empty() => None,
                    Ok(message) | Err(message) => Some(message),
                }
            };
            SshRouteResult::Open { session: SshConnectionResult { session, credential_warning } }
        }
        SshRouteResult::TrustRequired { stage, host } => SshRouteResult::TrustRequired { stage, host },
    }
}

#[tauri::command]
async fn list_ssh_tunnels(store: State<'_, Store>, project_id: String) -> Result<Vec<SavedSshTunnel>, String> {
    let store = store.inner().clone();
    worker(move || store.list_ssh_tunnels(&project_id)).await
}

#[tauri::command]
async fn list_postgres_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<PostgresProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_postgres_profiles(&project_id)).await
}

#[tauri::command]
async fn list_redis_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::RedisProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_redis_profiles(&project_id)).await
}

#[tauri::command]
async fn list_mongo_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::MongoProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_mongo_profiles(&project_id)).await
}

#[tauri::command]
async fn create_mongo_profile(store: State<'_, Store>, project_id: String, input: stackport_core::MongoSettings) -> Result<stackport_core::MongoProfile, String> {
    let store = store.inner().clone();
    worker(move || store.create_mongo_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_mongo_profile(store: State<'_, Store>, id: String, revision: i64, input: stackport_core::MongoSettings) -> Result<stackport_core::MongoProfile, String> {
    let store = store.inner().clone();
    worker(move || store.update_mongo_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_mongo_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_mongo_profile(&id, revision)).await
}

#[tauri::command]
async fn mongo_credential_status(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<stackport_core::MongoCredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.mongo_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_mongo_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_mongo_password(&profile_id, revision)).await
}

#[tauri::command]
async fn open_mongo(mongo: State<'_, stackport_core::MongoManager>, profile_id: String, revision: i64,
    password: Option<stackport_core::MongoPassword>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String, allow_edits: Option<bool>, allow_indexes: Option<bool>,
    allow_namespaces: Option<bool>) -> Result<stackport_core::MongoSessionInfo, String> {
    let authentication = stackport_core::MongoAuthentication::requested(password, use_saved_password.unwrap_or(false), remember_password.unwrap_or(false))?;
    mongo.open(profile_id, revision, authentication, &confirmation, allow_edits.unwrap_or_default(), allow_indexes.unwrap_or_default(),
        allow_namespaces.unwrap_or_default()).await
}

#[tauri::command]
async fn close_mongo(mongo: State<'_, stackport_core::MongoManager>, id: String) -> Result<(), String> {
    mongo.close(&id).await
}

#[tauri::command]
async fn mongo_activity(mongo: State<'_, stackport_core::MongoManager>, id: String, database: Option<String>, all_users: bool)
    -> Result<stackport_core::MongoActivity, String> {
    mongo.activity(&id, database.as_deref(), all_users).await
}

#[tauri::command]
async fn discard_mongo_activity(mongo: State<'_, stackport_core::MongoManager>, id: String, snapshot_id: String) -> Result<(), String> {
    mongo.discard_activity(&id, &snapshot_id)
}

#[tauri::command]
async fn cancel_mongo_operation(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, approval: String, confirmation: String)
    -> Result<stackport_core::MongoCancellation, String> {
    mongo.cancel_operation(&id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn mongo_databases(mongo: State<'_, stackport_core::MongoManager>, id: String, search: String, page: u32)
    -> Result<stackport_core::MongoCatalogPage<String>, String> { mongo.databases(&id, &search, page).await }

#[tauri::command]
async fn mongo_collections(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, search: String, page: u32)
    -> Result<stackport_core::MongoCatalogPage<stackport_core::MongoCollection>, String> { mongo.collections(&id, &database, &search, page).await }

#[tauri::command]
async fn resolve_mongo_catalog_collection(mongo: State<'_, stackport_core::MongoManager>, id: String, profile_id: String, database: String, name: String)
    -> Result<stackport_core::MongoCollection, String> { mongo.resolve_catalog_collection(&id, &profile_id, &database, &name).await }

#[tauri::command]
async fn mongo_indexes(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String)
    -> Result<stackport_core::MongoCatalogPage<stackport_core::MongoIndex>, String> { mongo.indexes(&id, &database, &collection).await }

#[tauri::command]
async fn mongo_namespace_definition(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String)
    -> Result<String, String> { mongo.namespace_definition(&id, &database, &collection).await }

#[tauri::command]
async fn review_mongo_index_change(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, input: stackport_core::MongoIndexChange)
    -> Result<stackport_core::MongoIndexReview, String> { mongo.review_index_change(&id, database, collection, input).await }

#[tauri::command]
async fn discard_mongo_index_review(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String)
    -> Result<(), String> { mongo.discard_index_review(&id, &token).await }

#[tauri::command]
async fn apply_mongo_index_change(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, approval: String, confirmation: String)
    -> Result<stackport_core::MongoIndexReport, String> { mongo.apply_index_change(&id, &token, &approval, &confirmation).await }

#[tauri::command]
async fn review_mongo_namespace_create(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String,
    input: stackport_core::MongoNamespaceCreate) -> Result<stackport_core::MongoNamespaceReview, String> {
    mongo.review_namespace_create(&id, database, name, input).await
}

#[tauri::command]
async fn mongo_namespace_validation_settings(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String)
    -> Result<stackport_core::MongoValidationSettings, String> { mongo.namespace_validation_settings(&id, &database, &name).await }

#[tauri::command]
async fn review_mongo_namespace_validation(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String,
    input: stackport_core::MongoValidationChange) -> Result<stackport_core::MongoNamespaceReview, String> {
    mongo.review_namespace_validation(&id, database, name, input).await
}

#[tauri::command]
async fn apply_mongo_namespace_validation(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String)
    -> Result<stackport_core::MongoNamespaceReport, String> { mongo.apply_namespace_validation(&id, &token, &confirmation).await }

#[tauri::command]
async fn mongo_namespace_view_settings(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String)
    -> Result<stackport_core::MongoViewSettings, String> { mongo.namespace_view_settings(&id, &database, &name).await }

#[tauri::command]
async fn review_mongo_namespace_view(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String,
    input: stackport_core::MongoViewSettings) -> Result<stackport_core::MongoNamespaceReview, String> {
    mongo.review_namespace_view(&id, database, name, input).await
}

#[tauri::command]
async fn apply_mongo_namespace_view(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String)
    -> Result<stackport_core::MongoNamespaceReport, String> { mongo.apply_namespace_view(&id, &token, &confirmation).await }

#[tauri::command]
async fn review_mongo_collection_drop(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String)
    -> Result<stackport_core::MongoCollectionDropReview, String> { mongo.review_mongo_collection_drop(&id, database, name).await }

#[tauri::command]
async fn apply_mongo_collection_drop(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String, approval: String)
    -> Result<stackport_core::MongoNamespaceReport, String> { mongo.apply_mongo_collection_drop(&id, &token, &confirmation, &approval).await }

#[tauri::command]
async fn review_mongo_collection_rename(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, name: String, new_name: String)
    -> Result<stackport_core::MongoCollectionRenameReview, String> { mongo.review_mongo_collection_rename(&id, database, name, new_name).await }

#[tauri::command]
async fn apply_mongo_collection_rename(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String)
    -> Result<stackport_core::MongoNamespaceReport, String> { mongo.apply_mongo_collection_rename(&id, &token, &confirmation).await }

#[tauri::command]
async fn discard_mongo_namespace_review(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String)
    -> Result<(), String> { mongo.discard_namespace_review(&id, &token).await }

#[tauri::command]
async fn apply_mongo_namespace_create(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String)
    -> Result<stackport_core::MongoNamespaceReport, String> { mongo.apply_namespace_create(&id, &token, &confirmation).await }

#[tauri::command]
async fn mongo_documents(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, query: stackport_core::MongoQuery)
    -> Result<stackport_core::MongoDocumentPage, String> { mongo.documents(&id, &database, &collection, query).await }

#[tauri::command]
async fn count_mongo_documents(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, filter: String)
    -> Result<String, String> { mongo.count_documents(&id, &database, &collection, &filter).await }

#[tauri::command]
async fn export_mongo_documents(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, database: String, collection: String, input: stackport_core::MongoExportInput)
    -> Result<stackport_core::MongoExportOutcome, String> { mongo.export_documents(&id, token, &database, &collection, input).await }

#[tauri::command]
async fn create_mongo_backup(mongo: State<'_, stackport_core::MongoManager>, id: String, request: String, input: stackport_core::MongoBackupInput)
    -> Result<stackport_core::MongoBackupReport, String> { mongo.create_backup_archive(&id, request, input).await }

#[tauri::command]
async fn preview_mongo_restore(mongo: State<'_, stackport_core::MongoManager>, id: String, request: String, input: stackport_core::MongoRestoreInput)
    -> Result<stackport_core::MongoRestoreReview, String> { mongo.preview_restore_archive(&id, request, input).await }

#[tauri::command]
async fn apply_mongo_restore(mongo: State<'_, stackport_core::MongoManager>, id: String, request: String, token: String,
    source_database: String, source_collection: Option<String>, password: Option<stackport_core::MongoPassword>,
    use_saved_password: Option<bool>, confirmation: String)
    -> Result<stackport_core::MongoRestoreReport, String> {
    let authentication = stackport_core::MongoAuthentication::requested(password, use_saved_password.unwrap_or(false), false)?;
    mongo.apply_restore_archive(&id, request, &token, &source_database, source_collection.as_deref(), authentication, &confirmation).await
}

#[tauri::command]
async fn discard_mongo_restore(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String)
    -> Result<(), String> { mongo.discard_restore_archive(&id, &token).await }

#[tauri::command]
async fn choose_mongo_archive_path(restore: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = rfd::FileDialog::new().add_filter("MongoDB 아카이브", &["archive", "gz"]);
        let path = if restore { dialog.set_title("MongoDB 복원 아카이브 선택").pick_file() }
        else { dialog.set_title("MongoDB 백업 저장").set_file_name("stackport-mongo.archive.gz").save_file() };
        Ok(path.map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_mongo_tools_directory() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new().set_title("MongoDB Database Tools의 bin 폴더 선택")
        .pick_folder().map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn review_mongo_document_import(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, path: String, source: Option<stackport_core::MongoImportSource>)
    -> Result<stackport_core::MongoImportReview, String> { mongo.review_document_import(&id, database, collection, path, source.unwrap_or_default()).await }

#[tauri::command]
async fn inspect_mongo_import_csv(mongo: State<'_, stackport_core::MongoManager>, id: String, path: String, header: bool)
    -> Result<stackport_core::MongoCsvInspection, String> { mongo.inspect_document_import_csv(&id, path, header).await }

#[tauri::command]
async fn apply_mongo_document_import(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, confirmation: String, accept_partial: bool)
    -> Result<stackport_core::MongoImportReport, String> { mongo.apply_document_import(&id, &token, &confirmation, accept_partial).await }

#[tauri::command]
async fn discard_mongo_document_import(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String)
    -> Result<(), String> { mongo.discard_document_import(&id, &token).await }

#[tauri::command]
async fn choose_mongo_import_file() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new().set_title("MongoDB 문서 파일 선택")
        .add_filter("MongoDB 문서", &["json", "jsonl", "ndjson", "csv"]).add_filter("JSON", &["json", "jsonl", "ndjson"])
        .add_filter("CSV", &["csv"]).pick_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn build_mongo_find_filter(node: stackport_core::MongoFindNode, base: String) -> Result<String, String> {
    worker(move || stackport_core::build_mongo_find_filter(node, &base)).await
}

#[tauri::command]
async fn begin_mongo_document_edit(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, change: stackport_core::MongoDocumentChange)
    -> Result<stackport_core::MongoEditDraft, String> { mongo.begin_document_edit(&id, database, collection, change).await }

#[tauri::command]
async fn edit_mongo_document_draft(input: String, change: Option<stackport_core::MongoDraftChange>, keep_id: bool)
    -> Result<stackport_core::MongoDraftStructure, String> {
    worker(move || stackport_core::edit_mongo_document_draft(&input, change, keep_id)).await
}

#[tauri::command]
async fn review_mongo_document_edit(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, input: String)
    -> Result<stackport_core::MongoEditReview, String> { mongo.review_document_edit(&id, &token, &input).await }

#[tauri::command]
async fn apply_mongo_document_edit(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String, approval: String, confirmation: String)
    -> Result<stackport_core::MongoEditReport, String> { mongo.apply_document_edit(&id, &token, &approval, &confirmation).await }

#[tauri::command]
async fn discard_mongo_document_edit(mongo: State<'_, stackport_core::MongoManager>, id: String, token: String)
    -> Result<(), String> { mongo.discard_document_edit(&id, &token).await }

#[tauri::command]
async fn mongo_schema_sample(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, sample_size: u32)
    -> Result<stackport_core::MongoSchemaSample, String> { mongo.schema_sample(&id, &database, &collection, sample_size).await }

#[tauri::command]
async fn mongo_pipeline_preview(mongo: State<'_, stackport_core::MongoManager>, id: String, database: String, collection: String, request: stackport_core::MongoPipelinePreview)
    -> Result<stackport_core::MongoDocumentPage, String> { mongo.preview_pipeline(&id, &database, &collection, request).await }

#[tauri::command]
async fn list_mongo_pipelines(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::MongoPipelineSummary>, String> {
    let store = store.inner().clone();
    worker(move || store.list_mongo_pipelines(&project_id)).await
}

#[tauri::command]
async fn read_mongo_pipeline(store: State<'_, Store>, project_id: String, id: String) -> Result<stackport_core::SavedMongoPipeline, String> {
    let store = store.inner().clone();
    worker(move || store.read_mongo_pipeline(&project_id, &id)).await
}

#[tauri::command]
async fn save_mongo_pipeline(store: State<'_, Store>, project_id: String, write: stackport_core::MongoPipelineWrite) -> Result<stackport_core::SavedMongoPipeline, String> {
    let store = store.inner().clone();
    worker(move || store.save_mongo_pipeline(&project_id, write)).await
}

#[tauri::command]
async fn delete_mongo_pipeline(store: State<'_, Store>, project_id: String, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_mongo_pipeline(&project_id, &id, revision)).await
}

#[tauri::command]
async fn list_sql_server_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<sql_server::Profile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_sql_server_profiles(&project_id)).await
}

#[tauri::command]
async fn create_sql_server_profile(store: State<'_, Store>, project_id: String, input: sql_server::ProfileSettings) -> Result<sql_server::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.create_sql_server_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_sql_server_profile(store: State<'_, Store>, id: String, revision: i64, input: sql_server::ProfileSettings) -> Result<sql_server::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.update_sql_server_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_sql_server_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_sql_server_profile(&id, revision)).await
}

#[tauri::command]
async fn sql_server_credential_status(store: State<'_, Store>, profile_id: String, revision: i64)
    -> Result<sql_server::CredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.sql_server_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_sql_server_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_sql_server_password(&profile_id, revision)).await
}

#[tauri::command]
async fn open_sql_server(manager: State<'_, sql_server::Manager>, profile_id: String, revision: i64,
    password: Option<sql_server::Password>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String) -> Result<sql_server::SessionInfo, String> {
    let authentication = sql_server::PasswordAuthentication::requested(
        password, use_saved_password.unwrap_or(false), remember_password.unwrap_or(false), "SQL Server",
    )?;
    manager.open(profile_id, revision, authentication, &confirmation).await
}

#[tauri::command]
fn close_sql_server(manager: State<'_, sql_server::Manager>, id: String) -> Result<(), String> {
    manager.close(&id)
}

#[tauri::command]
async fn sql_server_schemas(manager: State<'_, sql_server::Manager>, id: String, search: String, page: u32)
    -> Result<sql_server::CatalogPage<String>, String> { manager.schemas(&id, &search, page).await }

#[tauri::command]
async fn sql_server_objects(manager: State<'_, sql_server::Manager>, id: String, schema: String, search: String, page: u32)
    -> Result<sql_server::CatalogPage<sql_server::Object>, String> { manager.objects(&id, &schema, &search, page).await }

#[tauri::command]
async fn sql_server_search_objects(manager: State<'_, sql_server::Manager>, id: String, input: RelationalObjectSearch)
    -> Result<sql_server::CatalogPage<sql_server::Object>, String> { manager.search_objects(&id, input).await }

#[tauri::command]
async fn sql_server_resolve_catalog_object(manager: State<'_, sql_server::Manager>, id: String, profile_id: String,
    schema: String, name: String) -> Result<sql_server::Object, String> {
    manager.resolve_catalog_object(&id, &profile_id, &schema, &name).await
}

#[tauri::command]
async fn sql_server_columns(manager: State<'_, sql_server::Manager>, id: String, object: i32)
    -> Result<sql_server::CatalogPage<sql_server::Column>, String> { manager.columns(&id, object).await }

#[tauri::command]
async fn sql_server_structure(manager: State<'_, sql_server::Manager>, id: String, object: i32,
    section: sql_server::StructureSection, page: u32) -> Result<sql_server::Structure, String> {
    manager.structure(&id, object, section, page).await
}

#[tauri::command]
async fn sql_server_schema_diagram(manager: State<'_, sql_server::Manager>, id: String, schema: String)
    -> Result<Vec<sql_server::SqlServerDiagramTable>, String> { manager.schema_diagram(&id, &schema).await }

#[tauri::command]
async fn sql_server_model_baseline(manager: State<'_, sql_server::Manager>, id: String, project_id: String, schema: Option<String>)
    -> Result<sql_server::SqlServerModelBaseline, String> { manager.model_baseline(&id, &project_id, schema).await }

#[tauri::command]
async fn preview_sql_server_model_changes(
    manager: State<'_, sql_server::Manager>, id: String, project_id: String, schema: Option<String>,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>,
) -> Result<String, String> {
    manager.preview_model_changes(&id, &project_id, schema, &fingerprint, document, changes).await
}

#[tauri::command]
async fn review_sql_server_model_changes(
    manager: State<'_, sql_server::Manager>, id: String, project_id: String, schema: Option<String>,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>,
) -> Result<sql_server::ModelSyncPreview, String> {
    manager.review_model_changes(&id, &project_id, schema, fingerprint, document, changes).await
}

#[tauri::command]
async fn apply_sql_server_model_sync(
    manager: State<'_, sql_server::Manager>, id: String, token: String, confirmed: bool, production: String,
) -> Result<sql_server::ModelSyncReport, String> {
    manager.apply_model_sync(&id, &token, confirmed, &production).await
}

#[tauri::command]
fn cancel_sql_server_model_sync(manager: State<'_, sql_server::Manager>, id: String, token: String) -> Result<(), String> {
    manager.cancel_model_sync(&id, &token)
}

#[tauri::command]
async fn sql_server_definition(manager: State<'_, sql_server::Manager>, id: String, object: i32) -> Result<String, String> {
    manager.definition(&id, object).await
}

#[tauri::command]
async fn sql_server_data(manager: State<'_, sql_server::Manager>, id: String, object: i32, page: u32, clauses: Option<TableQueryClauses>)
    -> Result<sql_server::DataPage, String> { manager.data(&id, object, page, clauses.unwrap_or_default()).await }

#[derive(serde::Serialize)]
#[serde(untagged)]
enum ParameterDiscovery<T> {
    Plain(T),
    Scoped(SqlParameterPlan<T>),
}

#[tauri::command]
fn sql_server_query_parameters(input: sql_server::QueryInput, with_scope: Option<bool>) -> Result<ParameterDiscovery<Vec<u16>>, String> {
    if with_scope.unwrap_or(false) {
        input.parameter_plan().map(ParameterDiscovery::Scoped)
    } else {
        input.parameter_indexes().map(ParameterDiscovery::Plain)
    }
}

#[tauri::command]
fn sql_server_query_review(input: sql_server::QueryInput) -> Result<stackport_core::SqlExecutionReview, String> {
    input.review()
}

#[tauri::command]
async fn run_sql_server_query(manager: State<'_, sql_server::Manager>, id: String, request_id: String,
    input: sql_server::QueryInput) -> Result<sql_server::QueryOutcome, String> {
    manager.run_query(&id, &request_id, input).await
}

#[tauri::command]
fn cancel_sql_server_query(manager: State<'_, sql_server::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_query(&id, &request_id)
}

#[tauri::command]
async fn execute_sql_server_file(
    manager: State<'_, sql_server::Manager>,
    id: String,
    request_id: String,
    input: sql_server::FileInput,
    progress: tauri::ipc::Channel<sql_server::FileProgress>,
) -> Result<sql_server::FileReport, String> {
    manager.execute_file(&id, &request_id, input, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
async fn export_sql_server(manager: State<'_, sql_server::Manager>, id: String, request_id: String,
    object: i32, clauses: TableQueryClauses, options: sql_server::ExportOptions) -> Result<sql_server::ExportOutcome, String> {
    manager.export(&id, request_id, object, clauses, options).await
}

#[tauri::command]
fn sql_server_export_progress(manager: State<'_, sql_server::Manager>, id: String, request_id: String) -> Result<Option<u64>, String> {
    manager.export_progress(&id, &request_id)
}

#[tauri::command]
fn cancel_sql_server_export(manager: State<'_, sql_server::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_export(&id, &request_id)
}

#[tauri::command]
async fn sql_server_backup_capabilities(manager: State<'_, sql_server::Manager>, id: String)
    -> Result<sql_server::BackupCapabilities, String> { manager.backup_capabilities(&id).await }

#[tauri::command]
async fn preview_sql_server_backup(manager: State<'_, sql_server::Manager>, id: String, options: sql_server::BackupOptions)
    -> Result<sql_server::BackupPreview, String> { manager.preview_backup(&id, options).await }

#[tauri::command]
fn discard_sql_server_backup(manager: State<'_, sql_server::Manager>, id: String, token: String) -> Result<(), String> {
    manager.discard_backup(&id, &token)
}

#[tauri::command]
async fn run_sql_server_backup(manager: State<'_, sql_server::Manager>, id: String, request_id: String, token: String,
    approved: bool, confirmation: String) -> Result<sql_server::BackupOutcome, String> {
    manager.run_backup(&id, &request_id, &token, approved, &confirmation).await
}

#[tauri::command]
async fn verify_sql_server_backup(manager: State<'_, sql_server::Manager>, id: String, request_id: String, input: sql_server::VerifyInput)
    -> Result<sql_server::BackupOutcome, String> { manager.verify_backup(&id, &request_id, input).await }

#[tauri::command]
async fn sql_server_backup_progress(manager: State<'_, sql_server::Manager>, id: String, request_id: String)
    -> Result<Option<sql_server::BackupProgress>, String> { manager.backup_progress(&id, &request_id).await }

#[tauri::command]
fn cancel_sql_server_backup(manager: State<'_, sql_server::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_backup(&id, &request_id)
}

#[tauri::command]
async fn preview_sql_server_restore(manager: State<'_, sql_server::Manager>, id: String, options: sql_server::RestoreOptions)
    -> Result<sql_server::RestorePreview, String> { manager.preview_restore(&id, options).await }

#[tauri::command]
fn discard_sql_server_restore(manager: State<'_, sql_server::Manager>, id: String, token: String) -> Result<(), String> {
    manager.discard_restore(&id, &token)
}

#[tauri::command]
async fn run_sql_server_restore(manager: State<'_, sql_server::Manager>, id: String, request_id: String, token: String,
    database: String, approved: bool, confirmation: String) -> Result<sql_server::BackupOutcome, String> {
    manager.run_restore(&id, &request_id, &token, &database, approved, &confirmation).await
}

#[tauri::command]
async fn list_oracle_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<oracle::Profile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_oracle_profiles(&project_id)).await
}

#[tauri::command]
async fn create_oracle_profile(store: State<'_, Store>, project_id: String, input: oracle::ProfileSettings) -> Result<oracle::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.create_oracle_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_oracle_profile(store: State<'_, Store>, id: String, revision: i64, input: oracle::ProfileSettings) -> Result<oracle::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.update_oracle_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_oracle_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_oracle_profile(&id, revision)).await
}

#[tauri::command]
async fn oracle_credential_status(store: State<'_, Store>, profile_id: String, revision: i64)
    -> Result<oracle::CredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.oracle_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_oracle_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_oracle_password(&profile_id, revision)).await
}

#[tauri::command]
async fn open_oracle(manager: State<'_, oracle::Manager>, profile_id: String, revision: i64,
    password: Option<oracle::Password>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String) -> Result<oracle::SessionInfo, String> {
    let authentication = oracle::PasswordAuthentication::requested(
        password, use_saved_password.unwrap_or(false), remember_password.unwrap_or(false), "Oracle",
    )?;
    manager.open(profile_id, revision, authentication, confirmation).await
}

#[tauri::command]
async fn close_oracle(manager: State<'_, oracle::Manager>, id: String) -> Result<(), String> {
    manager.close(&id)
}

#[tauri::command]
async fn oracle_schemas(manager: State<'_, oracle::Manager>, id: String, search: String, page: u32)
    -> Result<oracle::CatalogPage<String>, String> { manager.schemas(&id, search, page).await }

#[tauri::command]
async fn oracle_objects(manager: State<'_, oracle::Manager>, id: String, schema: String, search: String, page: u32)
    -> Result<oracle::CatalogPage<oracle::Object>, String> { manager.objects(&id, schema, search, page).await }

#[tauri::command]
async fn oracle_search_objects(manager: State<'_, oracle::Manager>, id: String, input: RelationalObjectSearch)
    -> Result<oracle::CatalogPage<oracle::Object>, String> { manager.search_objects(&id, input).await }

#[tauri::command]
async fn oracle_resolve_catalog_object(manager: State<'_, oracle::Manager>, id: String, profile_id: String,
    schema: String, name: String) -> Result<oracle::Object, String> {
    manager.resolve_catalog_object(&id, &profile_id, &schema, &name).await
}

#[tauri::command]
async fn oracle_columns(manager: State<'_, oracle::Manager>, id: String, object: i64)
    -> Result<oracle::CatalogPage<oracle::Column>, String> { manager.columns(&id, object).await }

#[tauri::command]
async fn oracle_schema_diagram(manager: State<'_, oracle::Manager>, id: String, schema: String, object: Option<i64>)
    -> Result<Vec<oracle::OracleDiagramTable>, String> { manager.schema_diagram(&id, schema, object).await }

#[tauri::command]
async fn oracle_model_baseline(manager: State<'_, oracle::Manager>, id: String, project_id: String, schema: String)
    -> Result<oracle::OracleModelBaseline, String> { manager.model_baseline(&id, &project_id, schema).await }

#[tauri::command]
async fn preview_oracle_model_changes(manager: State<'_, oracle::Manager>, id: String, project_id: String, schema: String,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>) -> Result<String, String> {
    manager.preview_model_changes(&id, &project_id, schema, &fingerprint, document, changes).await
}

#[tauri::command]
async fn review_oracle_model_changes(manager: State<'_, oracle::Manager>, id: String, project_id: String, schema: String,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>)
    -> Result<oracle::OracleModelSyncPreview, String> {
    manager.review_model_changes(&id, &project_id, schema, fingerprint, document, changes).await
}

#[tauri::command]
async fn apply_oracle_model_sync(manager: State<'_, oracle::Manager>, id: String, token: String, confirmed: bool, production: String)
    -> Result<oracle::OracleModelSyncReport, String> {
    manager.apply_model_sync(&id, &token, confirmed, &production).await
}

#[tauri::command]
fn cancel_oracle_model_sync(manager: State<'_, oracle::Manager>, id: String, token: String) -> Result<(), String> {
    manager.cancel_model_sync(&id, &token)
}

#[tauri::command]
async fn oracle_definition(manager: State<'_, oracle::Manager>, id: String, object: i64) -> Result<String, String> {
    manager.definition(&id, object).await
}

#[tauri::command]
async fn oracle_data(manager: State<'_, oracle::Manager>, id: String, object: i64, page: u32, clauses: Option<TableQueryClauses>)
    -> Result<oracle::DataPage, String> { manager.data(&id, object, page, clauses.unwrap_or_default()).await }

#[tauri::command]
fn oracle_query_review(input: oracle::QuerySource) -> Result<stackport_core::SqlExecutionReview, String> {
    input.review()
}

#[tauri::command]
async fn run_oracle_query(manager: State<'_, oracle::Manager>, id: String, request_id: String,
    input: oracle::QueryInput) -> Result<oracle::QueryOutcome, String> {
    manager.run_query(&id, &request_id, input).await
}

#[tauri::command]
async fn oracle_query_parameters(manager: State<'_, oracle::Manager>, id: String,
    input: oracle::QuerySource, with_scope: Option<bool>) -> Result<ParameterDiscovery<Vec<String>>, String> {
    if with_scope.unwrap_or(false) {
        manager.query_parameter_plan(&id, input).await.map(ParameterDiscovery::Scoped)
    } else {
        manager.query_parameters(&id, input).await.map(ParameterDiscovery::Plain)
    }
}

#[tauri::command]
fn cancel_oracle_query(manager: State<'_, oracle::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_query(&id, &request_id)
}

#[tauri::command]
async fn export_oracle(manager: State<'_, oracle::Manager>, id: String, request_id: String, object: i64,
    clauses: TableQueryClauses, options: oracle::ExportOptions) -> Result<oracle::ExportOutcome, String> {
    manager.export(&id, request_id, object, clauses, options).await
}

#[tauri::command]
fn oracle_export_progress(manager: State<'_, oracle::Manager>, id: String, request_id: String) -> Result<Option<u64>, String> {
    manager.export_progress(&id, &request_id)
}

#[tauri::command]
fn cancel_oracle_export(manager: State<'_, oracle::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_export(&id, &request_id)
}

#[tauri::command]
async fn oracle_pump_capabilities(manager: State<'_, oracle::Manager>, id: String) -> Result<oracle::PumpCapabilities, String> {
    manager.pump_capabilities(&id).await
}

#[tauri::command]
async fn preview_oracle_pump_export(manager: State<'_, oracle::Manager>, id: String, options: oracle::PumpExportOptions)
    -> Result<oracle::PumpPreview, String> { manager.preview_pump_export(&id, options).await }

#[tauri::command]
fn discard_oracle_pump_export(manager: State<'_, oracle::Manager>, id: String, token: String) -> Result<(), String> {
    manager.discard_pump_export(&id, &token)
}

#[tauri::command]
async fn run_oracle_pump_export(manager: State<'_, oracle::Manager>, id: String, request_id: String, token: String,
    approved: bool, confirmation: String) -> Result<oracle::PumpOutcome, String> {
    manager.export_pump(&id, &request_id, &token, approved, &confirmation).await
}

#[tauri::command]
fn oracle_pump_progress(manager: State<'_, oracle::Manager>, id: String, request_id: String) -> Result<Option<oracle::PumpProgress>, String> {
    manager.pump_progress(&id, &request_id)
}

#[tauri::command]
fn cancel_oracle_pump(manager: State<'_, oracle::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_pump(&id, &request_id)
}

#[tauri::command]
async fn inspect_oracle_pump_dump(manager: State<'_, oracle::Manager>, id: String, directory: String, filename: String, expected_job: Option<String>)
    -> Result<oracle::DumpHeader, String> { manager.inspect_pump_dump(&id, directory, filename, expected_job).await }

#[tauri::command]
async fn preview_oracle_pump_import(manager: State<'_, oracle::Manager>, id: String, options: oracle::PumpImportOptions)
    -> Result<oracle::PumpImportPreview, String> { manager.preview_pump_import(&id, options).await }

#[tauri::command]
fn discard_oracle_pump_import(manager: State<'_, oracle::Manager>, id: String, token: String) -> Result<(), String> {
    manager.discard_pump_import(&id, &token)
}

#[tauri::command]
async fn run_oracle_pump_import(manager: State<'_, oracle::Manager>, id: String, request_id: String, token: String,
    target: String, approved: bool, confirmation: String) -> Result<oracle::PumpImportOutcome, String> {
    manager.import_pump(&id, &request_id, &token, &target, approved, &confirmation).await
}

#[tauri::command]
async fn list_snowflake_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<snowflake::Profile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_snowflake_profiles(&project_id)).await
}

#[tauri::command]
async fn create_snowflake_profile(store: State<'_, Store>, project_id: String, input: snowflake::ProfileSettings) -> Result<snowflake::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.create_snowflake_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_snowflake_profile(store: State<'_, Store>, id: String, revision: i64, input: snowflake::ProfileSettings) -> Result<snowflake::Profile, String> {
    let store = store.inner().clone();
    worker(move || store.update_snowflake_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_snowflake_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_snowflake_profile(&id, revision)).await
}

#[tauri::command]
async fn snowflake_credential_status(store: State<'_, Store>, profile_id: String, revision: i64)
    -> Result<snowflake::CredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.snowflake_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_snowflake_token(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_snowflake_token(&profile_id, revision)).await
}

#[tauri::command]
async fn open_snowflake(manager: State<'_, snowflake::Manager>, profile_id: String, revision: i64,
    token: Option<snowflake::AccessToken>, use_saved_token: Option<bool>, remember_token: Option<bool>,
    confirmation: String) -> Result<snowflake::SessionInfo, String> {
    let authentication = snowflake::TokenAuthentication::requested(
        token, use_saved_token.unwrap_or(false), remember_token.unwrap_or(false), "Snowflake",
    )?;
    manager.open(profile_id, revision, authentication, confirmation).await
}

#[tauri::command]
async fn close_snowflake(manager: State<'_, snowflake::Manager>, id: String) -> Result<(), String> {
    manager.close(&id)
}

#[tauri::command]
async fn snowflake_schemas(manager: State<'_, snowflake::Manager>, id: String, search: String, page: u32)
    -> Result<snowflake::CatalogPage<String>, String> { manager.schemas(&id, search, page).await }

#[tauri::command]
async fn snowflake_objects(manager: State<'_, snowflake::Manager>, id: String, schema: String, search: String, page: u32)
    -> Result<snowflake::CatalogPage<snowflake::Object>, String> { manager.objects(&id, schema, search, page).await }

#[tauri::command]
async fn snowflake_search_objects(manager: State<'_, snowflake::Manager>, id: String, input: RelationalObjectSearch)
    -> Result<snowflake::CatalogPage<snowflake::Object>, String> { manager.search_objects(&id, input).await }

#[tauri::command]
async fn snowflake_resolve_catalog_object(manager: State<'_, snowflake::Manager>, id: String, profile_id: String,
    schema: String, name: String) -> Result<snowflake::Object, String> {
    manager.resolve_catalog_object(&id, &profile_id, &schema, &name).await
}

#[tauri::command]
async fn snowflake_columns(manager: State<'_, snowflake::Manager>, id: String, object: String)
    -> Result<snowflake::CatalogPage<snowflake::Column>, String> { manager.columns(&id, object).await }

#[tauri::command]
async fn snowflake_schema_diagram(manager: State<'_, snowflake::Manager>, id: String, schema: String, object: Option<String>)
    -> Result<Vec<snowflake::SnowflakeDiagramTable>, String> { manager.schema_diagram(&id, schema, object).await }

#[tauri::command]
async fn snowflake_model_baseline(manager: State<'_, snowflake::Manager>, id: String, project_id: String, schema: String)
    -> Result<snowflake::SnowflakeModelBaseline, String> { manager.model_baseline(&id, &project_id, schema).await }

#[tauri::command]
async fn preview_snowflake_model_changes(manager: State<'_, snowflake::Manager>, id: String, project_id: String, schema: String,
    fingerprint: String, document: ModelDefinition, changes: Vec<snowflake::SnowflakeModelChange>) -> Result<String, String> {
    manager.preview_model_changes(&id, &project_id, schema, &fingerprint, document, changes).await
}

#[tauri::command]
async fn review_snowflake_model_changes(manager: State<'_, snowflake::Manager>, id: String, project_id: String, schema: String,
    fingerprint: String, document: ModelDefinition, changes: Vec<snowflake::SnowflakeModelChange>)
    -> Result<snowflake::SnowflakeModelSyncPreview, String> {
    manager.review_model_changes(&id, &project_id, schema, fingerprint, document, changes).await
}

#[tauri::command]
async fn apply_snowflake_model_sync(manager: State<'_, snowflake::Manager>, id: String, token: String, confirmed: bool, production: String)
    -> Result<snowflake::SnowflakeModelSyncReport, String> {
    manager.apply_model_sync(&id, &token, confirmed, &production).await
}

#[tauri::command]
fn cancel_snowflake_model_sync(manager: State<'_, snowflake::Manager>, id: String, token: String) -> Result<(), String> {
    manager.cancel_model_sync(&id, &token)
}

#[tauri::command]
async fn snowflake_definition(manager: State<'_, snowflake::Manager>, id: String, object: String) -> Result<String, String> {
    manager.definition(&id, object).await
}

#[tauri::command]
async fn snowflake_data(manager: State<'_, snowflake::Manager>, id: String, object: String, page: u32, clauses: Option<TableQueryClauses>)
    -> Result<snowflake::DataPage, String> { manager.data(&id, object, page, clauses.unwrap_or_default()).await }

#[tauri::command]
fn snowflake_query_review(input: snowflake::QuerySource) -> Result<stackport_core::SqlExecutionReview, String> {
    input.review()
}

#[tauri::command]
async fn run_snowflake_query(manager: State<'_, snowflake::Manager>, id: String, request_id: String,
    input: snowflake::QueryInput) -> Result<snowflake::QueryOutcome, String> {
    manager.run_query(&id, &request_id, input).await
}

#[tauri::command]
fn snowflake_query_parameters(input: snowflake::QuerySource, with_scope: Option<bool>) -> Result<ParameterDiscovery<usize>, String> {
    if with_scope.unwrap_or(false) {
        input.parameter_plan().map(ParameterDiscovery::Scoped)
    } else {
        input.parameter_count().map(ParameterDiscovery::Plain)
    }
}

#[tauri::command]
fn cancel_snowflake_query(manager: State<'_, snowflake::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_query(&id, &request_id)
}

#[tauri::command]
async fn export_snowflake(manager: State<'_, snowflake::Manager>, id: String, request_id: String, object: String,
    clauses: TableQueryClauses, options: snowflake::ExportOptions) -> Result<snowflake::ExportOutcome, String> {
    manager.export(&id, request_id, object, clauses, options).await
}

#[tauri::command]
fn snowflake_export_progress(manager: State<'_, snowflake::Manager>, id: String, request_id: String) -> Result<Option<u64>, String> {
    manager.export_progress(&id, &request_id)
}

#[tauri::command]
fn cancel_snowflake_export(manager: State<'_, snowflake::Manager>, id: String, request_id: String) -> Result<bool, String> {
    manager.cancel_export(&id, &request_id)
}

#[tauri::command]
async fn list_mysql_profiles(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::MysqlProfile>, String> {
    let store = store.inner().clone();
    worker(move || store.list_mysql_profiles(&project_id)).await
}

#[tauri::command]
async fn create_mysql_profile(store: State<'_, Store>, project_id: String, input: stackport_core::MysqlSettings)
    -> Result<stackport_core::MysqlProfile, String> {
    let store = store.inner().clone();
    worker(move || store.create_mysql_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_mysql_profile(store: State<'_, Store>, id: String, revision: i64, input: stackport_core::MysqlSettings)
    -> Result<stackport_core::MysqlProfile, String> {
    let store = store.inner().clone();
    worker(move || store.update_mysql_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_mysql_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_mysql_profile(&id, revision)).await
}

#[tauri::command]
async fn mysql_credential_status(store: State<'_, Store>, profile_id: String, revision: i64)
    -> Result<stackport_core::MysqlCredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.mysql_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_mysql_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_mysql_password(&profile_id, revision)).await
}

#[tauri::command]
async fn mysql_tunnel_options(store: State<'_, Store>, tunnels: State<'_, SshTunnelManager>, profile_id: String,
    revision: i64) -> Result<Vec<LocalTunnelEndpoint>, String> {
    let store = store.inner().clone();
    let profile = worker(move || store.mysql_profile(&profile_id, revision)).await?;
    tunnels.local_database_routes(&profile.project_id, &profile.settings.host, profile.settings.port)
}

#[tauri::command]
async fn open_mysql(mysql: State<'_, stackport_core::MysqlManager>, tunnels: State<'_, SshTunnelManager>, profile_id: String,
    revision: i64, password: Option<stackport_core::MysqlPassword>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String, tunnel_id: Option<String>, grid_edit: Option<bool>,
) -> Result<stackport_core::MysqlSessionInfo, String> {
    use stackport_core::MysqlAuthentication;
    let authentication = match (password, use_saved_password.unwrap_or(false), remember_password.unwrap_or(false)) {
        (None, true, false) => MysqlAuthentication::Saved,
        (Some(password), false, remember) => MysqlAuthentication::Entered { password, remember },
        _ => return Err("MySQL 암호를 입력하거나 저장한 암호를 선택하세요.".into()),
    };
    let route = tunnel_id.as_deref().map(|id| (tunnels.inner(), id));
    mysql.open(profile_id, revision, authentication, &confirmation, route, grid_edit.unwrap_or_default()).await
}

#[tauri::command]
fn close_mysql(mysql: State<'_, stackport_core::MysqlManager>, id: String) -> Result<(), String> { mysql.close(&id) }

#[tauri::command]
async fn wait_mysql_tunnel_end(mysql: State<'_, stackport_core::MysqlManager>, id: String) -> Result<bool, String> {
    mysql.wait_tunnel_end(&id).await
}

#[tauri::command]
async fn mysql_databases(mysql: State<'_, stackport_core::MysqlManager>, id: String, search: String, page: u32)
    -> Result<stackport_core::MysqlCatalogPage<String>, String> { mysql.databases(&id, search, page).await }

#[tauri::command]
async fn mysql_objects(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, search: String, page: u32)
    -> Result<stackport_core::MysqlCatalogPage<stackport_core::MysqlObject>, String> { mysql.objects(&id, database, search, page).await }

#[tauri::command]
async fn mysql_search_objects(mysql: State<'_, stackport_core::MysqlManager>, id: String, input: stackport_core::MysqlObjectSearch)
    -> Result<stackport_core::MysqlCatalogPage<stackport_core::MysqlObjectSearchHit>, String> { mysql.search_objects(&id, input).await }

#[tauri::command]
async fn mysql_schema_diagram(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String)
    -> Result<Vec<stackport_core::MysqlDiagramTable>, String> { mysql.schema_diagram(&id, database).await }

#[tauri::command]
async fn mysql_model_baseline(mysql: State<'_, stackport_core::MysqlManager>, id: String, project_id: String, database: String)
    -> Result<stackport_core::MysqlModelBaseline, String> { mysql.model_baseline(&id, &project_id, database).await }

#[tauri::command]
async fn preview_mysql_model_changes(mysql: State<'_, stackport_core::MysqlManager>, id: String, project_id: String, database: String,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>) -> Result<String, String> {
    mysql.preview_model_changes(&id, &project_id, database, fingerprint, document, changes).await
}

#[tauri::command]
async fn preview_mysql_model_sync(mysql: State<'_, stackport_core::MysqlManager>, id: String, project_id: String, database: String,
    fingerprint: String, document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>)
    -> Result<stackport_core::MysqlModelSyncPreview, String> {
    mysql.preview_model_sync(&id, &project_id, database, fingerprint, document, changes).await
}

#[tauri::command]
async fn apply_mysql_model_sync(mysql: State<'_, stackport_core::MysqlManager>, id: String, token: String, confirmed: bool, production: String)
    -> Result<stackport_core::MysqlModelSyncReport, String> {
    mysql.apply_model_sync(&id, &token, confirmed, &production).await
}

#[tauri::command]
fn cancel_mysql_model_sync(mysql: State<'_, stackport_core::MysqlManager>, id: String, token: String) -> Result<(), String> {
    mysql.cancel_model_sync(&id, &token)
}

#[tauri::command]
async fn resolve_mysql_catalog_object(mysql: State<'_, stackport_core::MysqlManager>, id: String, profile_id: String, database: String, name: String)
    -> Result<stackport_core::MysqlObject, String> { mysql.resolve_catalog_object(&id, &profile_id, &database, &name).await }

#[tauri::command]
async fn mysql_table(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, table: String, include_rows: bool, grid: Option<stackport_core::MysqlGridQuery>)
    -> Result<stackport_core::MysqlTable, String> { mysql.table(&id, database, table, include_rows, grid).await }

#[tauri::command]
async fn preview_mysql_grid_edit(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, table: String,
    stamp: stackport_core::MysqlRowStamp, changes: Vec<stackport_core::MysqlEditChange>) -> Result<stackport_core::MysqlEditPreview, String> {
    mysql.preview_grid_edit(&id, database, table, stamp, changes).await
}

#[tauri::command]
async fn apply_mysql_grid_edit(mysql: State<'_, stackport_core::MysqlManager>, id: String, token: String, confirmation: String,
) -> Result<stackport_core::MysqlEditOutcome, String> {
    mysql.apply_grid_edit(&id, &token, &confirmation).await
}

#[tauri::command]
async fn discard_mysql_grid_edit(mysql: State<'_, stackport_core::MysqlManager>, id: String, token: String) -> Result<(), String> {
    mysql.discard_grid_edit(&id, &token).await
}

#[tauri::command]
async fn mysql_structure(mysql: State<'_, stackport_core::MysqlManager>, id: String, database: String, table: String,
    section: stackport_core::MysqlStructureSection, page: u32)
    -> Result<stackport_core::MysqlStructure, String> { mysql.structure(&id, database, table, section, page).await }

#[tauri::command]
async fn open_mysql_monitor(mysql: State<'_, stackport_core::MysqlManager>, id: String, allow_control: Option<bool>) -> Result<String, String> {
    mysql.open_server_monitor_with_control(&id, allow_control.unwrap_or(false)).await
}

#[tauri::command]
async fn mysql_monitor_action(mysql: State<'_, stackport_core::MysqlManager>, id: String, monitor_id: String, token: String,
    approval: String, confirmation: String) -> Result<stackport_core::MonitorActionReport, String> {
    mysql.monitor_action(&id, &monitor_id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn close_mysql_monitor(mysql: State<'_, stackport_core::MysqlManager>, id: String, monitor_id: String) -> Result<(), String> {
    mysql.close_server_monitor(&id, &monitor_id).await
}

#[tauri::command]
async fn mysql_server_activity(mysql: State<'_, stackport_core::MysqlManager>, id: String, monitor_id: String,
    input: stackport_core::MysqlActivityInput) -> Result<stackport_core::MysqlActivitySnapshot, String> {
    mysql.server_activity(&id, &monitor_id, input).await
}

#[tauri::command]
async fn export_mysql(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String,
    source: stackport_core::MysqlExportSource, options: stackport_core::MysqlExportOptions)
    -> Result<stackport_core::MysqlExportOutcome, String> { mysql.export(&id, request_id, source, options).await }

#[tauri::command]
fn mysql_export_progress(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String)
    -> Result<Option<u64>, String> { mysql.export_progress(&id, &request_id) }

#[tauri::command]
async fn create_mysql_backup(mysql: State<'_, stackport_core::MysqlManager>, id: String, request: String,
    input: stackport_core::MysqlBackupInput) -> Result<stackport_core::MysqlBackupReport, String> {
    mysql.backup(&id, request, input).await
}

#[tauri::command]
async fn preview_mysql_restore(mysql: State<'_, stackport_core::MysqlManager>, id: String, request: String,
    input: stackport_core::MysqlRestoreInput) -> Result<stackport_core::MysqlRestorePreview, String> {
    mysql.preview_restore(&id, &request, input).await
}

#[tauri::command]
async fn apply_mysql_restore(mysql: State<'_, stackport_core::MysqlManager>, id: String, request: String, token: String,
    database_confirmation: String, trusted: bool, password: stackport_core::MysqlPassword, confirmation: String)
    -> Result<stackport_core::MysqlRestoreReport, String> {
    mysql.apply_restore(&id, request, &token, &database_confirmation, trusted, password, &confirmation).await
}

#[tauri::command]
fn discard_mysql_restore(mysql: State<'_, stackport_core::MysqlManager>, id: String, token: String) -> Result<(), String> {
    mysql.discard_restore(&id, &token)
}

#[tauri::command]
fn mysql_sql_parameters(mysql: State<'_, stackport_core::MysqlManager>, id: String, sql: String, select_only: Option<bool>,
    with_scope: Option<bool>) -> Result<ParameterDiscovery<usize>, String> {
    let select_only = select_only.unwrap_or_default();
    if with_scope.unwrap_or(false) {
        mysql.sql_parameter_plan(&id, &sql, select_only).map(ParameterDiscovery::Scoped)
    } else {
        mysql.sql_parameters(&id, &sql, select_only).map(ParameterDiscovery::Plain)
    }
}

#[tauri::command]
fn mysql_script_parameters(mysql: State<'_, stackport_core::MysqlManager>, id: String, sql: String,
    scope: stackport_core::MysqlScriptScope, with_scope: Option<bool>) -> Result<ParameterDiscovery<usize>, String> {
    if with_scope.unwrap_or(false) {
        mysql.script_parameter_plan(&id, &sql, &scope).map(ParameterDiscovery::Scoped)
    } else {
        mysql.script_parameters(&id, &sql, &scope).map(ParameterDiscovery::Plain)
    }
}

#[tauri::command]
fn mysql_script_review(mysql: State<'_, stackport_core::MysqlManager>, id: String, sql: String,
    scope: stackport_core::MysqlScriptScope) -> Result<stackport_core::SqlExecutionReview, String> {
    mysql.script_review(&id, &sql, &scope)
}

#[tauri::command]
async fn run_mysql_script(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String,
    input: stackport_core::MysqlScriptInput) -> Result<stackport_core::MysqlScriptOutcome, String> {
    mysql.run_script(&id, &request_id, input).await
}

#[tauri::command]
async fn run_mysql_sql(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String,
    database: Option<String>, sql: String, parameters: Vec<stackport_core::MysqlSqlParameter>) -> Result<stackport_core::MysqlSqlResult, String> {
    mysql.run_sql(&id, request_id, database, sql, parameters).await
}

#[tauri::command]
async fn mysql_sql_plan(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String,
    database: Option<String>, sql: String, parameters: Vec<stackport_core::MysqlSqlParameter>, analyzed: bool,
) -> Result<stackport_core::MysqlPlan, String> {
    mysql.sql_plan(&id, request_id, database, sql, parameters, analyzed).await
}

#[tauri::command]
fn cancel_mysql_sql(mysql: State<'_, stackport_core::MysqlManager>, id: String, request_id: String) -> Result<bool, String> {
    mysql.cancel_sql(&id, &request_id)
}

#[tauri::command]
async fn execute_mysql_sql_file(
    mysql: State<'_, stackport_core::MysqlManager>,
    id: String,
    request_id: String,
    input: stackport_core::MysqlSqlFileInput,
    progress: tauri::ipc::Channel<stackport_core::MysqlSqlFileProgress>,
) -> Result<stackport_core::MysqlSqlFileReport, String> {
    mysql.execute_sql_file(&id, &request_id, input, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
async fn create_redis_profile(store: State<'_, Store>, project_id: String, input: stackport_core::RedisSettings)
    -> Result<stackport_core::RedisProfile, String> {
    let store = store.inner().clone();
    worker(move || store.create_redis_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_redis_profile(store: State<'_, Store>, id: String, revision: i64, input: stackport_core::RedisSettings)
    -> Result<stackport_core::RedisProfile, String> {
    let store = store.inner().clone();
    worker(move || store.update_redis_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_redis_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_redis_profile(&id, revision)).await
}

#[tauri::command]
async fn redis_credential_status(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<stackport_core::RedisCredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.redis_credential_status(&profile_id, revision)).await
}

#[tauri::command]
async fn forget_redis_password(store: State<'_, Store>, profile_id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_redis_password(&profile_id, revision)).await
}

fn redis_authentication(password: Option<stackport_core::RedisPassword>, use_saved: Option<bool>, remember: bool)
    -> Result<stackport_core::RedisAuthentication, String> {
    use stackport_core::RedisAuthentication;
    match (password, use_saved.unwrap_or(false), remember) {
        (None, true, false) => Ok(RedisAuthentication::Saved),
        (Some(password), false, remember) => Ok(RedisAuthentication::Entered { password, remember }),
        _ => Err("Redis 암호를 입력하거나 저장한 암호를 선택하세요.".into()),
    }
}

#[tauri::command]
async fn open_redis(redis: State<'_, stackport_core::RedisManager>, profile_id: String, revision: i64,
    password: Option<stackport_core::RedisPassword>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String, allow_edits: Option<bool>,
    allow_publish: Option<bool>, allow_persistence: Option<bool>,
) -> Result<stackport_core::RedisSessionInfo, String> {
    let authentication = redis_authentication(password, use_saved_password, remember_password.unwrap_or(false))?;
    redis.open(profile_id, revision, authentication, &confirmation, allow_edits.unwrap_or(false), allow_publish.unwrap_or(false),
        allow_persistence.unwrap_or(false)).await
}

#[tauri::command]
fn close_redis(redis: State<'_, stackport_core::RedisManager>, id: String) -> Result<(), String> { redis.close(&id) }

#[tauri::command]
async fn redis_keys(redis: State<'_, stackport_core::RedisManager>, id: String, input: stackport_core::RedisScanInput)
    -> Result<stackport_core::RedisKeyPage, String> { redis.keys(&id, input).await }

#[tauri::command]
async fn redis_value(redis: State<'_, stackport_core::RedisManager>, id: String, input: stackport_core::RedisValueInput)
    -> Result<stackport_core::RedisValuePage, String> { redis.value(&id, input).await }

#[tauri::command]
async fn redis_server_snapshot(
    redis: State<'_, stackport_core::RedisManager>,
    id: String,
) -> Result<stackport_core::RedisServerSnapshot, String> {
    redis.server_snapshot(&id).await
}

#[tauri::command]
async fn redis_persistence_info(redis: State<'_, stackport_core::RedisManager>, id: String)
    -> Result<stackport_core::RedisPersistenceInfo, String> { redis.persistence_info(&id).await }

#[tauri::command]
async fn redis_start_persistence(redis: State<'_, stackport_core::RedisManager>, id: String,
    kind: stackport_core::RedisPersistenceKind, confirmed: bool, confirmation: String)
    -> Result<stackport_core::RedisPersistenceReport, String> { redis.start_persistence(&id, kind, confirmed, &confirmation).await }

#[tauri::command]
async fn redis_persistence_report(redis: State<'_, stackport_core::RedisManager>, id: String)
    -> Result<stackport_core::RedisPersistenceReport, String> { redis.persistence_report(&id).await }

#[tauri::command]
async fn inspect_redis_backup_file(store: State<'_, Store>, request: String, format: stackport_core::RedisBackupFileFormat,
    source: String, directory: String) -> Result<stackport_core::RedisBackupFileReport, String> {
    store.inspect_redis_backup_file(&request, format, source, directory).await
}

#[tauri::command]
async fn verify_redis_rdb_restore(store: State<'_, Store>, request: String, source: String, directory: String, sha256: String)
    -> Result<stackport_core::RedisBackupFileReport, String> {
    store.verify_redis_rdb_restore(&request, source, directory, sha256).await
}

#[tauri::command]
async fn download_redis_rdb(
    store: State<'_, Store>, request: String, input: stackport_core::RedisRdbDownloadInput,
    password: Option<stackport_core::RedisPassword>, use_saved_password: Option<bool>,
) -> Result<stackport_core::RedisRdbDownloadReport, String> {
    let authentication = redis_authentication(password, use_saved_password, false)?;
    store.download_redis_rdb(&request, input, authentication).await
}

#[tauri::command]
async fn choose_redis_rdb_destination() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new()
        .set_title("Redis RDB 저장 위치")
        .add_filter("Redis RDB", &["rdb"])
        .set_file_name("redis-backup.rdb")
        .save_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn choose_redis_backup_input(tools: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = rfd::FileDialog::new();
        let path = if tools { dialog.set_title("Redis 검사 도구 폴더 선택").pick_folder() }
        else { dialog.set_title("검사할 Redis 백업 파일 선택").pick_file() };
        Ok(path.map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
fn redis_console_commands() -> Vec<stackport_core::RedisConsoleCommand> {
    stackport_core::redis_console_commands()
}

#[tauri::command]
async fn redis_run_console(
    redis: State<'_, stackport_core::RedisManager>, id: String, line: String,
) -> Result<stackport_core::RedisConsoleResult, String> {
    redis.run_console(&id, line).await
}

#[tauri::command]
async fn redis_start_subscription(
    redis: State<'_, stackport_core::RedisManager>,
    id: String, name: String, pattern: bool, password: Option<stackport_core::RedisPassword>, use_saved_password: Option<bool>, confirmation: String,
) -> Result<String, String> {
    let authentication = redis_authentication(password, use_saved_password, false)?;
    redis.start_subscription(&id, name, pattern, authentication, &confirmation).await
}

#[tauri::command]
async fn redis_subscription_snapshot(
    redis: State<'_, stackport_core::RedisManager>, id: String, subscription: String,
) -> Result<stackport_core::RedisSubscriptionSnapshot, String> {
    redis.subscription_snapshot(&id, &subscription).await
}

#[tauri::command]
async fn redis_clear_subscription_history(
    redis: State<'_, stackport_core::RedisManager>, id: String, subscription: String,
) -> Result<(), String> {
    redis.clear_subscription_history(&id, &subscription).await
}

#[tauri::command]
async fn redis_stop_subscription(
    redis: State<'_, stackport_core::RedisManager>, id: String, subscription: String,
) -> Result<(), String> {
    redis.stop_subscription(&id, &subscription).await
}

#[tauri::command]
async fn redis_publish_message(
    redis: State<'_, stackport_core::RedisManager>, id: String, channel: String, message: String, confirmed: bool, confirmation: String,
) -> Result<stackport_core::RedisPublishReport, String> {
    redis.publish_message(&id, channel, message, confirmed, &confirmation).await
}

#[tauri::command]
async fn preview_redis_edit(redis: State<'_, stackport_core::RedisManager>, id: String, key: String, input: stackport_core::RedisEditInput)
    -> Result<stackport_core::RedisEditPreview, String> { redis.preview_edit(&id, key, input).await }

#[tauri::command]
async fn discard_redis_edit(redis: State<'_, stackport_core::RedisManager>, id: String, token: String) -> Result<(), String> {
    redis.discard_edit(&id, &token).await
}

#[tauri::command]
async fn apply_redis_edit(redis: State<'_, stackport_core::RedisManager>, id: String, token: String, confirmation: String)
    -> Result<stackport_core::RedisEditReport, String> { redis.apply_edit(&id, &token, &confirmation).await }

#[tauri::command]
async fn preview_redis_key_delete(redis: State<'_, stackport_core::RedisManager>, id: String, keys: Vec<String>)
    -> Result<stackport_core::RedisKeyDeletePreview, String> { redis.preview_delete(&id, keys).await }

#[tauri::command]
async fn apply_redis_key_delete(redis: State<'_, stackport_core::RedisManager>, id: String, token: String, confirmation: String, approval: String)
    -> Result<stackport_core::RedisEditReport, String> { redis.apply_delete(&id, &token, &confirmation, &approval).await }

#[tauri::command]
async fn create_postgres_profile(store: State<'_, Store>, project_id: String, input: PostgresProfileInput) -> Result<PostgresProfile, String> {
    let store = store.inner().clone();
    worker(move || store.create_postgres_profile(&project_id, input)).await
}

#[tauri::command]
async fn update_postgres_profile(store: State<'_, Store>, id: String, revision: i64, input: PostgresProfileInput) -> Result<PostgresProfile, String> {
    let store = store.inner().clone();
    worker(move || store.update_postgres_profile(&id, revision, input)).await
}

#[tauri::command]
async fn delete_postgres_profile(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_postgres_profile(&id, revision)).await
}

#[tauri::command]
fn postgres_tunnel_options(tunnels: State<'_, SshTunnelManager>, profile: PostgresProfile) -> Result<Vec<LocalTunnelEndpoint>, String> {
    tunnels.local_database_routes(&profile.project_id, &profile.settings.host, profile.settings.port)
}

#[tauri::command]
async fn postgres_credential_status(store: State<'_, Store>, profile: PostgresProfile) -> Result<PostgresCredentialStatus, String> {
    let store = store.inner().clone();
    worker(move || store.postgres_credential_status(&profile)).await
}

#[tauri::command]
async fn forget_postgres_password(store: State<'_, Store>, profile: PostgresProfile) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.forget_postgres_password(&profile)).await
}

fn postgres_authentication(
    password: Option<PostgresPassword>, use_saved: Option<bool>, remember: bool,
) -> Result<PostgresAuthentication, String> {
    match (password, use_saved.unwrap_or(false), remember) {
        (None, true, false) => Ok(PostgresAuthentication::Saved),
        (Some(password), false, remember) => Ok(PostgresAuthentication::Entered { password, remember }),
        _ => Err("PostgreSQL 암호를 입력하거나 저장한 암호를 선택하세요.".into()),
    }
}

#[tauri::command]
async fn open_postgres(
    postgres: State<'_, PostgresManager>, tunnels: State<'_, SshTunnelManager>, profile: PostgresProfile,
    password: Option<PostgresPassword>, use_saved_password: Option<bool>, remember_password: Option<bool>,
    confirmation: String, tunnel_id: Option<String>, grid_edit: Option<bool>,
) -> Result<PostgresSessionInfo, String> {
    let authentication = postgres_authentication(password, use_saved_password, remember_password.unwrap_or(false))?;
    postgres.open(tunnels.inner(), profile, authentication, &confirmation, tunnel_id.as_deref(), grid_edit.unwrap_or(false)).await
}

#[tauri::command]
fn close_postgres(postgres: State<'_, PostgresManager>, id: String) -> Result<(), String> {
    postgres.close(&id)
}

#[tauri::command]
async fn wait_postgres_disconnect(postgres: State<'_, PostgresManager>, id: String) -> Result<PostgresDisconnect, String> {
    postgres.wait_disconnect(&id).await
}

#[tauri::command]
async fn open_postgres_monitor(postgres: State<'_, PostgresManager>, id: String, password: Option<PostgresPassword>, use_saved_password: Option<bool>, confirmation: String, allow_control: Option<bool>) -> Result<PostgresSessionInfo, String> {
    postgres.open_monitor_with_control(&id, postgres_authentication(password, use_saved_password, false)?, &confirmation, allow_control.unwrap_or(false)).await
}

#[tauri::command]
async fn postgres_monitor_action(postgres: State<'_, PostgresManager>, id: String, action: String, token: String,
    approval: String, confirmation: String) -> Result<stackport_core::MonitorActionReport, String> {
    postgres.monitor_action(&id, &action, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn postgres_server_activity(postgres: State<'_, PostgresManager>, id: String, input: PostgresActivityInput) -> Result<PostgresActivitySnapshot, String> {
    postgres.server_activity(&id, input).await
}

#[tauri::command]
async fn postgres_statement_stats(postgres: State<'_, PostgresManager>, id: String, input: PostgresStatementStatsInput) -> Result<PostgresStatementStats, String> {
    postgres.statement_stats(&id, input).await
}

#[tauri::command]
async fn postgres_schemas(postgres: State<'_, PostgresManager>, id: String, page: u32) -> Result<PostgresSchemaPage, String> {
    postgres.schemas(&id, page).await
}

#[tauri::command]
async fn postgres_objects(postgres: State<'_, PostgresManager>, id: String, schema: i64, search: String, page: u32) -> Result<PostgresObjectPage, String> {
    postgres.objects(&id, schema, &search, page).await
}

#[tauri::command]
async fn search_postgres_objects(postgres: State<'_, PostgresManager>, id: String, input: PostgresSearchInput) -> Result<PostgresSearchPage, String> {
    postgres.search_objects(&id, input).await
}

#[tauri::command]
async fn resolve_postgres_catalog_object(
    postgres: State<'_, PostgresManager>, id: String, profile_id: String, schema: String, name: String,
) -> Result<PostgresCatalogObject, String> {
    postgres.resolve_catalog_object(&id, &profile_id, &schema, &name).await
}

#[tauri::command]
async fn postgres_page(
    postgres: State<'_, PostgresManager>, id: String, object: i64, row_page: u32, column_page: u32,
    query: Option<TableQueryClauses>,
    layout: Option<PostgresGridLayout>,
) -> Result<PostgresPage, String> {
    postgres.page(&id, object, row_page, column_page, query, layout).await
}

#[tauri::command]
async fn postgres_value_page(postgres: State<'_, PostgresManager>, id: String, target: PostgresValueTarget, page: u32) -> Result<PostgresValuePage, String> {
    postgres.value_page(&id, target, page).await
}

#[tauri::command]
async fn postgres_value_representation(postgres: State<'_, PostgresManager>, id: String, target: PostgresValueTarget) -> Result<PostgresValueRepresentation, String> {
    postgres.value_representation(&id, target).await
}

#[tauri::command]
async fn save_postgres_value(postgres: State<'_, PostgresManager>, id: String, target: PostgresValueTarget, destination: String) -> Result<PostgresValueSave, String> {
    postgres.save_value(&id, target, destination).await
}

#[tauri::command]
async fn postgres_structure(
    postgres: State<'_, PostgresManager>, id: String, object: i64, section: PostgresStructureSection, page: u32,
) -> Result<PostgresStructure, String> {
    postgres.structure(&id, object, section, page).await
}

#[tauri::command]
async fn postgres_schema_diagram(
    postgres: State<'_, PostgresManager>, id: String, schema: i64,
) -> Result<stackport_core::PostgresSchemaDiagram, String> {
    postgres.schema_diagram(&id, schema).await
}

#[tauri::command]
async fn postgres_model_baseline(
    postgres: State<'_, PostgresManager>, id: String, project_id: String, schema: Option<i64>,
) -> Result<stackport_core::PostgresModelBaseline, String> {
    postgres.model_baseline(&id, &project_id, schema).await
}

#[tauri::command]
async fn preview_postgres_model_sync(postgres: State<'_, PostgresManager>, id: String, baseline: String,
    document: stackport_core::ModelDefinition, changes: Vec<stackport_core::ModelDdlChange>,
) -> Result<stackport_core::PostgresModelSyncPreview, String> {
    postgres.preview_model_sync(&id, &baseline, &document, &changes).await
}

#[tauri::command]
async fn apply_postgres_model_sync(postgres: State<'_, PostgresManager>, id: String, token: String, confirmed: bool,
    production: String,
) -> Result<stackport_core::PostgresModelSyncReport, String> {
    postgres.apply_model_sync(&id, &token, confirmed, &production).await
}

#[tauri::command]
fn cancel_postgres_model_sync(postgres: State<'_, PostgresManager>, id: String, token: String) -> Result<(), String> {
    postgres.cancel_model_sync(&id, &token)
}

#[tauri::command]
async fn create_postgres_backup(
    postgres: State<'_, PostgresManager>, id: String, request: String,
    target: stackport_core::PostgresBackupTarget, contents: stackport_core::PostgresBackupContents,
    password: Option<PostgresPassword>, use_saved_password: Option<bool>, confirmation: String, destination: String,
) -> Result<stackport_core::PostgresBackupReport, String> {
    let authentication = postgres_authentication(password, use_saved_password, false)?;
    postgres.create_backup(&id, &request, target, contents, authentication, &confirmation, destination).await
}

#[tauri::command]
fn cancel_postgres_backup(postgres: State<'_, PostgresManager>, id: String, request: String) -> Result<bool, String> {
    postgres.cancel_archive_job(&id, &request)
}

#[tauri::command]
async fn preview_postgres_restore(postgres: State<'_, PostgresManager>, id: String, request: String, source: String, database: String)
    -> Result<stackport_core::PostgresRestorePreview, String> {
    postgres.preview_restore(&id, &request, source, database).await
}

#[tauri::command]
fn discard_postgres_restore(postgres: State<'_, PostgresManager>, id: String, token: String) -> Result<(), String> {
    postgres.discard_restore(&id, &token)
}

#[tauri::command]
fn cancel_postgres_restore(postgres: State<'_, PostgresManager>, id: String, request: String) -> Result<bool, String> {
    postgres.cancel_archive_job(&id, &request)
}

#[tauri::command]
async fn apply_postgres_restore(postgres: State<'_, PostgresManager>, id: String, request: String, token: String,
    database_confirmation: String, trusted: bool, password: Option<PostgresPassword>, use_saved_password: Option<bool>, confirmation: String,
) -> Result<stackport_core::PostgresRestoreReport, String> {
    let authentication = postgres_authentication(password, use_saved_password, false)?;
    postgres.apply_restore(&id, &request, &token, &database_confirmation, trusted, authentication, &confirmation).await
}

#[tauri::command]
async fn choose_postgres_restore_archive() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new().set_title("PostgreSQL 백업 파일 선택")
        .add_filter("PostgreSQL 아카이브", &["backup", "dump"]).pick_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn choose_backup_sql_destination() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new().set_title("백업 SQL 파일 저장")
        .set_file_name("StackPort-backup.sql").add_filter("SQL", &["sql"]).save_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn convert_postgres_backup_sql(
    jobs: State<'_, Arc<stackport_core::BackupSqlJobs>>,
    store: State<'_, Store>,
    request: String,
    input: stackport_core::BackupSqlInput,
    progress: Channel<stackport_core::BackupSqlProgress>,
) -> Result<stackport_core::BackupSqlReport, String> {
    let jobs = Arc::clone(jobs.inner());
    let store = store.inner().clone();
    worker(move || jobs.convert(&store, &request, input, |update| {
        let _ = progress.send(update);
    })).await
}

#[tauri::command]
async fn convert_sqlite_backup_sql(
    jobs: State<'_, Arc<stackport_core::BackupSqlJobs>>, store: State<'_, Store>, request: String,
    input: stackport_core::BackupSqlInput, progress: Channel<stackport_core::BackupSqlProgress>,
) -> Result<stackport_core::BackupSqlReport, String> {
    let jobs = Arc::clone(jobs.inner());
    let store = store.inner().clone();
    worker(move || jobs.convert_sqlite(&store, &request, input, |update| { let _ = progress.send(update); })).await
}

#[tauri::command]
fn cancel_backup_sql(
    jobs: State<'_, Arc<stackport_core::BackupSqlJobs>>, request: String,
) -> Result<bool, String> {
    jobs.cancel(&request)
}

#[tauri::command]
async fn begin_postgres_edit(
    postgres: State<'_, PostgresManager>, id: String, object: i64, stamp: PostgresRowStamp, column: String,
) -> Result<PostgresEditSession, String> {
    postgres.begin_edit(&id, object, stamp, &column).await
}

#[tauri::command]
async fn preview_postgres_edit(
    postgres: State<'_, PostgresManager>, id: String, token: String, input: PostgresEditInput,
) -> Result<PostgresEditPreview, String> {
    postgres.preview_edit(&id, &token, input).await
}

#[tauri::command]
async fn open_postgres_edit_field(
    postgres: State<'_, PostgresManager>, id: String, token: String, column: String,
) -> Result<PostgresEditField, String> {
    postgres.open_edit_field(&id, &token, &column).await
}

#[tauri::command]
async fn preview_postgres_row_edit(
    postgres: State<'_, PostgresManager>, id: String, token: String, changes: Vec<PostgresCellChange>,
) -> Result<PostgresRowEditPreview, String> {
    postgres.preview_row_edit(&id, &token, changes).await
}

#[tauri::command]
async fn apply_postgres_edit(
    postgres: State<'_, PostgresManager>, id: String, token: String, approval: String, confirmation: String,
) -> Result<PostgresEditOutcome, String> {
    postgres.apply_edit(&id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn cancel_postgres_edit(postgres: State<'_, PostgresManager>, id: String, token: String) -> Result<(), String> {
    postgres.cancel_edit(&id, &token).await
}

#[tauri::command]
async fn begin_postgres_grid_edit(
    postgres: State<'_, PostgresManager>,
    id: String,
    object: i64,
    stamps: Vec<PostgresRowStamp>,
) -> Result<PostgresGridEditSession, String> {
    postgres.begin_grid_edit(&id, object, stamps).await
}

#[tauri::command]
async fn open_postgres_grid_edit_column(
    postgres: State<'_, PostgresManager>,
    id: String,
    token: String,
    column: String,
) -> Result<Vec<Option<PostgresEditField>>, String> {
    postgres.open_grid_edit_column(&id, &token, &column).await
}

#[tauri::command]
async fn preview_postgres_grid_edit(
    postgres: State<'_, PostgresManager>,
    id: String,
    token: String,
    changes: Vec<PostgresGridEditChange>,
) -> Result<PostgresGridEditPreview, String> {
    postgres.preview_grid_edit(&id, &token, changes).await
}

#[tauri::command]
async fn apply_postgres_grid_edit(
    postgres: State<'_, PostgresManager>,
    id: String,
    token: String,
    approval: String,
    confirmation: String,
) -> Result<PostgresGridEditOutcome, String> {
    postgres.apply_grid_edit(&id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn cancel_postgres_grid_edit(
    postgres: State<'_, PostgresManager>,
    id: String,
    token: String,
) -> Result<(), String> {
    postgres.cancel_grid_edit(&id, &token).await
}

#[tauri::command]
async fn begin_postgres_row_change(postgres: State<'_, PostgresManager>, id: String, object: i64, change: PostgresRowChange) -> Result<RowChangeSession, String> {
    postgres.begin_row_change(&id, object, change).await
}

#[tauri::command]
async fn preview_postgres_row_insert(postgres: State<'_, PostgresManager>, id: String, token: String, fields: Vec<PostgresCellChange>) -> Result<RowChangePreview, String> {
    postgres.preview_row_insert(&id, &token, fields).await
}

#[tauri::command]
async fn apply_postgres_row_change(postgres: State<'_, PostgresManager>, id: String, token: String, approval: String, confirmation: String) -> Result<PostgresRowChangeOutcome, String> {
    postgres.apply_row_change(&id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn cancel_postgres_row_change(postgres: State<'_, PostgresManager>, id: String, token: String) -> Result<(), String> {
    postgres.cancel_row_change(&id, &token).await
}

#[tauri::command]
async fn preview_postgres_row_paste(postgres: State<'_, PostgresManager>, id: String, token: String, columns: Vec<String>, rows: Vec<Vec<PostgresCellChange>>) -> Result<RowPastePreview, String> {
    postgres.preview_row_paste(&id, &token, columns, rows).await
}

#[tauri::command]
async fn preview_sqlite_postgres_transfer(
    postgres: State<'_, PostgresManager>, id: String, token: String, input: stackport_core::SqlitePostgresTransferInput,
) -> Result<stackport_core::SqlitePostgresTransferPreview, String> {
    postgres.preview_sqlite_transfer(&id, &token, input).await
}

#[tauri::command]
async fn preview_sqlite_postgres_create_transfer(
    postgres: State<'_, PostgresManager>, id: String, input: stackport_core::SqlitePostgresCreateInput,
) -> Result<stackport_core::SqlitePostgresCreatePreview, String> {
    postgres.preview_sqlite_create_transfer(&id, input).await
}

#[tauri::command]
async fn apply_postgres_row_paste(postgres: State<'_, PostgresManager>, id: String, token: String, approval: String, confirmation: String) -> Result<PostgresRowChangeOutcome, String> {
    postgres.apply_row_paste(&id, &token, &approval, &confirmation).await
}

#[tauri::command]
async fn execute_postgres_sql(
    postgres: State<'_, PostgresManager>, id: String, request: String, source: String, scope: PostgresSqlScope,
    bindings: Option<PostgresSqlBindings>,
    mode: Option<PostgresSqlMode>,
    export: Option<PostgresExportOptions>,
) -> Result<PostgresSqlOutcome, String> {
    postgres.execute_sql(&id, &request, PostgresSqlInput { source, scope, bindings, mode: mode.unwrap_or_default(), export }).await
}

#[tauri::command]
fn postgres_script_review(postgres: State<'_, PostgresManager>, id: String, source: String,
    scope: PostgresSqlScope) -> Result<stackport_core::SqlExecutionReview, String> {
    postgres.script_review(&id, &source, scope)
}

#[tauri::command]
async fn execute_postgres_script(
    postgres: State<'_, PostgresManager>, id: String, request: String,
    input: stackport_core::PostgresScriptInput,
) -> Result<stackport_core::PostgresScriptOutcome, String> {
    postgres.execute_script(&id, &request, input).await
}

#[tauri::command]
async fn execute_postgres_sql_file(
    postgres: State<'_, PostgresManager>, id: String, request: String,
    input: stackport_core::PostgresSqlFileInput, password: Option<PostgresPassword>, use_saved_password: Option<bool>,
    progress: Channel<stackport_core::PostgresSqlFileProgress>,
) -> Result<stackport_core::PostgresSqlFileReport, String> {
    let authentication = postgres_authentication(password, use_saved_password, false)?;
    postgres.execute_sql_file(&id, &request, input, authentication, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
fn postgres_export_progress(postgres: State<'_, PostgresManager>, id: String, request: String) -> Result<Option<u64>, String> {
    postgres.export_progress(&id, &request)
}

#[tauri::command]
fn cancel_postgres_sql(postgres: State<'_, PostgresManager>, id: String, request: String) -> Result<bool, String> {
    postgres.cancel_sql(&id, &request)
}

#[tauri::command]
async fn create_ssh_tunnel(store: State<'_, Store>, project_id: String, input: SshTunnelInput) -> Result<SavedSshTunnel, String> {
    let store = store.inner().clone();
    worker(move || store.create_ssh_tunnel(&project_id, input)).await
}

#[tauri::command]
async fn update_ssh_tunnel(store: State<'_, Store>, id: String, revision: i64, input: SshTunnelInput) -> Result<SavedSshTunnel, String> {
    let store = store.inner().clone();
    worker(move || store.update_ssh_tunnel(&id, revision, input)).await
}

#[tauri::command]
async fn delete_ssh_tunnel(store: State<'_, Store>, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_ssh_tunnel(&id, revision)).await
}

#[tauri::command]
fn ssh_tunnel_status(tunnels: State<'_, SshTunnelManager>) -> Result<Vec<SshTunnelStatus>, String> {
    tunnels.status()
}

#[tauri::command]
async fn start_ssh_tunnel(
    window: tauri::WebviewWindow,
    prompts: State<'_, ssh_interactive::InteractiveRequests>,
    interactive: Option<tauri::ipc::JavaScriptChannelId>,
    store: State<'_, Store>,
    tunnels: State<'_, SshTunnelManager>,
    ssh: State<'_, Arc<SshManager>>,
    tunnel: SavedSshTunnel,
    profile: SshProfile,
    authentication: Option<SshCredentials>,
    password_choice: Option<SshPasswordChoice>,
    hops: Vec<SshRouteInput>,
    confirmation: String,
    scope_confirmed: Option<bool>,
) -> Result<SshRouteResult<SshConnectionResult<SshTunnelStatus>>, String> {
    let store = store.inner().clone();
    let ssh = Arc::clone(ssh.inner());
    let scope_confirmed = scope_confirmed.unwrap_or_default();
    if tunnel.settings.kind != stackport_core::SshTunnelKind::Local && !scope_confirmed {
        return Err("터널 수신 범위를 확인하세요.".into());
    }
    let target = SshRouteInput { profile, authentication, password_choice, interactive };
    let route = prepare_ssh_route(&store, &ssh, &window, &prompts, target, hops, confirmation.clone(), true).await?;
    let opened = tunnels.start(Arc::clone(&ssh), tunnel, route.destination, route.hops, &confirmation, scope_confirmed).await?;
    Ok(finish_ssh_route(store, ssh, opened, route.saves).await)
}

#[tauri::command]
async fn stop_ssh_tunnel(tunnels: State<'_, SshTunnelManager>, id: String) -> Result<SshTunnelStatus, String> {
    tunnels.stop(&id).await
}

#[tauri::command]
async fn list_sftp_directory(
    sftp: State<'_, SftpManager>,
    id: String,
    path: RemotePath,
) -> Result<BrowseDirectory, String> {
    sftp.list(&id, path).await
}

#[tauri::command]
async fn list_sftp_branch(
    sftp: State<'_, SftpManager>,
    id: String,
    location: String,
) -> Result<BrowseDirectory, String> {
    sftp.list_branch(&id, location).await
}

#[tauri::command]
async fn sftp_entry_properties(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    location: String,
) -> Result<stackport_core::SftpEntryProperties, String> {
    sftp.entry_properties(&id, parent, location).await
}

#[tauri::command]
async fn sftp_queue_health(
    sftp: State<'_, SftpManager>,
    id: String,
    location: String,
) -> Result<SftpQueueHealth, String> {
    sftp.queue_health(&id, location).await
}

#[tauri::command]
async fn verify_sftp_queue_reconnection(
    sftp: State<'_, SftpManager>,
    id: String,
    identity: String,
    location: String,
) -> Result<(), String> {
    sftp.verify_queue_reconnection(&id, identity, location).await
}

#[tauri::command]
async fn preview_sftp_file(
    sftp: State<'_, SftpManager>,
    id: String,
    location: String,
) -> Result<FilePreview, String> {
    sftp.preview(&id, location).await
}

#[tauri::command]
async fn open_sftp_editor(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    source: SftpEntrySource,
) -> Result<SftpEditDocument, String> {
    sftp.open_editor(&id, parent, source).await
}

#[tauri::command]
async fn sftp_recovery_status(store: State<'_, Store>) -> Result<stackport_core::SftpRecoveryStatus, String> {
    let store = store.inner().clone();
    worker(move || store.sftp_recovery_status()).await
}

#[tauri::command]
async fn set_sftp_recovery(store: State<'_, Store>, enabled: bool) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.set_sftp_recovery(enabled)).await
}

#[tauri::command]
async fn list_sftp_recovery(store: State<'_, Store>) -> Result<Vec<stackport_core::SftpRecoveryEntry>, String> {
    let store = store.inner().clone();
    worker(move || store.list_sftp_recovery()).await
}

#[tauri::command]
async fn save_sftp_recovery(
    store: State<'_, Store>, id: String, content: stackport_core::SftpRecoveryContent,
) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    worker(move || store.save_sftp_recovery(&id, content)).await
}

#[tauri::command]
async fn read_sftp_recovery(
    store: State<'_, Store>, id: String, stamp: String,
) -> Result<stackport_core::SftpRecoveryContent, String> {
    let store = store.inner().clone();
    worker(move || store.read_sftp_recovery(&id, &stamp)).await
}

#[tauri::command]
async fn discard_sftp_recovery(store: State<'_, Store>, id: String, stamp: String) -> Result<bool, String> {
    let store = store.inner().clone();
    worker(move || store.discard_sftp_recovery(&id, &stamp)).await
}

#[tauri::command]
async fn recover_sftp_editor(
    store: State<'_, Store>, sftp: State<'_, SftpManager>, connection: String, id: String, stamp: String,
) -> Result<stackport_core::SftpRecoveredEdit, String> {
    let store = store.inner().clone();
    let draft = worker(move || store.read_sftp_recovery(&id, &stamp)).await?;
    sftp.recover_editor(&connection, draft).await
}

#[tauri::command]
fn discard_sftp_editor(sftp: State<'_, SftpManager>, id: String, token: String) {
    sftp.discard_editor(&id, &token);
}

#[tauri::command]
async fn start_sftp_external_editor(
    sftp: State<'_, SftpManager>, id: String, token: String, executable: String, text: String,
) -> Result<(), String> {
    sftp.start_external_editor(&id, token, executable, text).await
}

#[tauri::command]
async fn sftp_external_editor_changed(
    sftp: State<'_, SftpManager>, id: String, token: String,
) -> Result<bool, String> {
    sftp.external_editor_changed(&id, token).await
}

#[tauri::command]
async fn finish_sftp_external_editor(
    sftp: State<'_, SftpManager>, id: String, token: String, discard: bool,
) -> Result<Option<String>, String> {
    sftp.finish_external_editor(&id, token, discard).await
}

#[tauri::command]
async fn save_sftp_editor(
    sftp: State<'_, SftpManager>,
    id: String,
    input: SftpEditSave,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.save_editor(&id, input, |update| {
        let _ = progress.send(update);
    }).await
}

#[tauri::command]
async fn save_local_text_draft(
    destination: String,
    text: String,
    line_ending: TextLineEnding,
    bom: bool,
) -> Result<usize, String> {
    worker(move || save_text_draft(&destination, &text, line_ending, bom)).await
}

#[tauri::command]
async fn create_sftp_folder(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    name: String,
) -> Result<SftpMutationReport, String> {
    sftp.create_folder(&id, parent, name).await
}

#[tauri::command]
async fn rename_sftp_entry(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    source: SftpEntrySource,
    name: String,
) -> Result<SftpMutationReport, String> {
    sftp.rename(&id, parent, source, name).await
}

#[tauri::command]
async fn change_sftp_permissions(
    sftp: State<'_, SftpManager>,
    id: String,
    input: SftpPermissionChange,
) -> Result<SftpMutationReport, String> {
    sftp.change_permissions(&id, input).await
}

#[tauri::command]
async fn move_sftp_entry(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    source: SftpEntrySource,
    destination: String,
) -> Result<SftpMutationReport, String> {
    sftp.move_entry(&id, parent, source, destination).await
}

#[tauri::command]
async fn preview_sftp_delete(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    source: SftpEntrySource,
) -> Result<SftpDeletePreview, String> {
    sftp.preview_delete(&id, parent, source).await
}

#[tauri::command]
fn discard_sftp_delete(sftp: State<'_, SftpManager>, id: String, token: String) {
    sftp.discard_delete_preview(&id, &token);
}

#[tauri::command]
async fn delete_sftp_entry(
    sftp: State<'_, SftpManager>,
    id: String,
    token: String,
    confirmation: String,
) -> Result<SftpMutationReport, String> {
    sftp.delete_entry(&id, token, confirmation).await
}

#[tauri::command]
async fn preview_sftp_batch_delete(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    sources: Vec<SftpEntrySource>,
) -> Result<SftpBatchDeletePreview, String> {
    sftp.preview_batch_delete(&id, parent, sources).await
}

#[tauri::command]
async fn delete_sftp_batch(
    sftp: State<'_, SftpManager>,
    id: String,
    token: String,
    confirmation: String,
) -> Result<SftpBatchDeleteReport, String> {
    sftp.delete_batch(&id, token, confirmation).await
}

#[tauri::command]
async fn copy_sftp_file(
    sftp: State<'_, SftpManager>,
    id: String,
    parent: String,
    source: SftpEntrySource,
    directory: String,
    name: Option<String>,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.copy_file(&id, parent, source, directory, name, |update| {
        let _ = progress.send(update);
    }).await
}

#[tauri::command]
async fn copy_between_sftp_sessions(
    sftp: State<'_, SftpManager>,
    id: String,
    source_id: String,
    parent: String,
    source: SftpEntrySource,
    directory: String,
    name: Option<String>,
    confirmation: String,
    collision: Option<SftpCollisionPolicy>,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.copy_between_sessions(
        &source_id, &id, parent, source, directory, name, confirmation, collision.unwrap_or_default(),
        |update| { let _ = progress.send(update); },
    ).await
}

#[tauri::command]
async fn preview_local_browse_file(path: String) -> Result<FilePreview, String> {
    worker(move || preview_local_file(&path)).await
}

#[tauri::command]
fn begin_sftp_download_queue(sftp: State<'_, SftpManager>) -> Result<String, String> {
    sftp.begin_download_queue()
}

#[tauri::command]
fn close_sftp_download_queue(sftp: State<'_, SftpManager>, id: String) {
    sftp.close_download_queue(&id);
}

#[tauri::command]
async fn download_sftp_file(
    sftp: State<'_, SftpManager>,
    id: String,
    source: RemotePath,
    destination: String,
    collision: Option<SftpCollisionPolicy>,
    queue_id: Option<String>,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.download_with_queue(&id, source, destination, collision.unwrap_or_default(), queue_id, |update| {
            let _ = progress.send(update);
        })
        .await
}

#[tauri::command]
async fn upload_sftp_file(
    sftp: State<'_, SftpManager>,
    id: String,
    source: String,
    directory: RemotePath,
    filename: String,
    collision: Option<SftpCollisionPolicy>,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.upload_with_collision(&id, source, directory, filename, collision.unwrap_or_default(), |update| {
            let _ = progress.send(update);
        })
        .await
}

#[tauri::command]
async fn preview_sftp_overwrite(
    sftp: State<'_, SftpManager>,
    id: String,
    input: SftpOverwriteInput,
) -> Result<SftpOverwritePreview, String> {
    sftp.preview_overwrite(&id, input).await
}

#[tauri::command]
fn discard_sftp_overwrite(sftp: State<'_, SftpManager>, id: String, token: String) {
    sftp.discard_overwrite(&id, &token);
}

#[tauri::command]
async fn overwrite_sftp_file(
    sftp: State<'_, SftpManager>,
    id: String,
    token: String,
    confirmation: String,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.overwrite(&id, token, confirmation, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
fn cancel_sftp_transfer(sftp: State<'_, SftpManager>, id: String, transfer_id: String) -> bool {
    sftp.cancel_transfer(&id, &transfer_id)
}

#[tauri::command]
async fn close_sftp(sftp: State<'_, SftpManager>, id: String) -> Result<(), String> {
    sftp.close(&id).await
}

#[tauri::command]
async fn browse_local_directory(path: String) -> Result<BrowseDirectory, String> {
    worker(move || list_local_directory(&path)).await
}

#[tauri::command]
async fn list_local_branch(path: String) -> Result<BrowseDirectory, String> {
    worker(move || stackport_core::list_local_branch(&path)).await
}

#[tauri::command]
async fn inspect_local_file_drop(paths: Vec<String>) -> Result<stackport_core::DroppedLocalFiles, String> {
    worker(move || stackport_core::inspect_dropped_local_files(paths)).await
}

#[tauri::command]
async fn browse_local_folder_tree(path: String) -> Result<FolderTree, String> {
    worker(move || list_local_tree(&path)).await
}

#[tauri::command]
async fn browse_sftp_folder_tree(
    sftp: State<'_, SftpManager>,
    id: String,
    location: String,
) -> Result<FolderTree, String> {
    sftp.list_tree(&id, location).await
}

#[tauri::command]
async fn inspect_sftp_folder(
    sftp: State<'_, SftpManager>,
    id: String,
    location: String,
) -> Result<SftpFolderInspection, String> {
    sftp.inspect_folder(&id, location).await
}

#[tauri::command]
async fn preview_sftp_archive(sftp: State<'_, SftpManager>, id: String, input: SftpArchiveInput) -> Result<SftpArchivePreview, String> {
    sftp.preview_archive(&id, input).await
}

#[tauri::command]
fn discard_sftp_archive(sftp: State<'_, SftpManager>, id: String, token: String) {
    sftp.discard_archive(&id, &token);
}

#[tauri::command]
async fn apply_sftp_archive(
    sftp: State<'_, SftpManager>,
    id: String,
    token: String,
    name: String,
    confirmation: String,
    extract: bool,
    progress: Channel<SftpTransferProgress>,
) -> Result<SftpTransferReport, String> {
    sftp.apply_archive(&id, token, name, confirmation, extract, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
async fn list_sftp_sync_profiles(sftp: State<'_, SftpManager>, id: String) -> Result<Vec<SavedSyncProfile>, String> {
    sftp.saved_sync_profiles(&id).await
}

#[tauri::command]
async fn save_sftp_sync_profile(sftp: State<'_, SftpManager>, id: String, input: SyncProfileInput) -> Result<(), String> {
    sftp.save_sync_profile(&id, input).await
}

#[tauri::command]
async fn remove_sftp_sync_profile(sftp: State<'_, SftpManager>, id: String, profile_id: String) -> Result<(), String> {
    sftp.remove_sync_profile(&id, profile_id).await
}

#[tauri::command]
async fn apply_sftp_sync_plan(
    sftp: State<'_, SftpManager>,
    id: String,
    run_id: String,
    input: SyncPlan,
    progress: Channel<SyncProgress>,
) -> Result<SyncReport, String> {
    let run_id = run_id.parse().map_err(|_| "동기화 실행 ID를 확인하세요.")?;
    sftp.apply_sync_plan(&id, run_id, input, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
fn stop_sftp_sync(sftp: State<'_, SftpManager>, id: String, run_id: String) -> bool {
    run_id.parse().is_ok_and(|run_id| sftp.stop_sync(&id, run_id))
}

#[tauri::command]
async fn prepare_sftp_sync_deletions(
    sftp: State<'_, SftpManager>,
    id: String,
    input: SyncDeleteInput,
    progress: Channel<SyncProgress>,
) -> Result<SyncDeletePreview, String> {
    sftp.prepare_sync_deletions(&id, input, |update| { let _ = progress.send(update); }).await
}

#[tauri::command]
async fn compare_sftp_file_contents(
    sftp: State<'_, SftpManager>,
    id: String,
    local: ComparedFile,
    remote: ComparedFile,
) -> Result<FileContentComparison, String> {
    sftp.compare_contents(&id, local, remote).await
}

#[tauri::command]
async fn compare_between_sftp_sessions(
    sftp: State<'_, SftpManager>,
    left_id: String,
    right_id: String,
    left: ComparedFile,
    right: ComparedFile,
) -> Result<FileContentComparison, String> {
    sftp.compare_session_files(&left_id, &right_id, left, right).await
}

#[tauri::command]
async fn save_merged_file(destination: String, text: String) -> Result<usize, String> {
    worker(move || save_merged_text(&destination, &text)).await
}

#[tauri::command]
async fn choose_merged_file_path(name: String) -> Result<Option<String>, String> {
    worker(move || {
        Ok(rfd::FileDialog::new()
            .set_title("병합 결과를 새 파일로 저장")
            .set_file_name(&name)
            .save_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_local_browse_directory() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("탐색할 로컬 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_local_text_draft_path() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("로컬 초안 파일 저장")
            .set_file_name("StackPort-remote-draft.txt")
            .add_filter("텍스트", &["txt"])
            .save_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_sftp_external_editor() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("외부 편집기 실행 파일 선택")
            .add_filter("실행 파일", &["exe"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_sql_document_path(save: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = rfd::FileDialog::new().add_filter("SQL", &["sql"]);
        let path = if save {
            dialog.set_title("SQL 파일로 저장").set_file_name("StackPort-query.sql").save_file()
        } else {
            dialog.set_title("SQL 파일 열기").pick_file()
        };
        Ok(path.map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn read_sql_document(source: String, encoding: Option<SqlFileEncoding>) -> Result<SqlDocument, String> {
    worker(move || open_sql_file_with_encoding(&source, encoding)).await
}

#[tauri::command]
async fn pin_sql_script(store: State<'_, Store>, project_id: String, profile_id: String, path: String,
    encoding: SqlFileEncoding, scope: FavoriteScope) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.pin_sql_script(&project_id, &profile_id, &path, encoding, scope)).await
}

#[tauri::command]
async fn sql_script_favorite_id(store: State<'_, Store>, project_id: String, profile_id: String, path: String) -> Result<Option<String>, String> {
    let store = store.inner().clone();
    worker(move || store.sql_script_favorite_id(&project_id, &profile_id, &path)).await
}

#[tauri::command]
async fn open_sql_script_favorite(store: State<'_, Store>, project_id: String, script_id: String, scope: FavoriteScope) -> Result<stackport_core::OpenedSqlScript, String> {
    let store = store.inner().clone();
    worker(move || store.open_sql_script_favorite(&project_id, &script_id, scope)).await
}

#[tauri::command]
async fn write_sql_document(destination: String, document: SqlDocument) -> Result<usize, String> {
    worker(move || save_sql_file(&destination, &document)).await
}

#[tauri::command]
async fn write_sql_definition(destination: String, definition: String) -> Result<usize, String> {
    worker(move || save_sql_definition(&destination, &definition)).await
}

#[tauri::command]
async fn list_terminal_macros(store: State<'_, Store>) -> Result<Vec<TerminalMacro>, String> {
    let store = store.inner().clone();
    worker(move || store.list_terminal_macros()).await
}

#[tauri::command]
async fn terminal_macro_is_current(
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<bool, String> {
    let store = store.inner().clone();
    worker(move || store.terminal_macro_is_current(&id, revision)).await
}

#[tauri::command]
async fn save_terminal_macro(
    store: State<'_, Store>,
    write: TerminalMacroWrite,
) -> Result<TerminalMacro, String> {
    let store = store.inner().clone();
    worker(move || store.save_terminal_macro(write)).await
}

#[tauri::command]
async fn delete_terminal_macro(
    store: State<'_, Store>,
    id: String,
    revision: i64,
) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_terminal_macro(&id, revision)).await
}

#[tauri::command]
async fn list_terminal_snippets(
    store: State<'_, Store>,
    project_id: Option<String>,
) -> Result<Vec<TerminalSnippet>, String> {
    let store = store.inner().clone();
    worker(move || store.list_terminal_snippets(project_id.as_deref())).await
}

#[tauri::command]
async fn save_terminal_snippet(
    store: State<'_, Store>,
    project_id: Option<String>,
    write: TerminalSnippetWrite,
) -> Result<TerminalSnippet, String> {
    let store = store.inner().clone();
    worker(move || store.save_terminal_snippet(project_id.as_deref(), write)).await
}

#[tauri::command]
async fn delete_terminal_snippet(
    store: State<'_, Store>,
    project_id: Option<String>,
    id: String,
    revision: i64,
) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_terminal_snippet(project_id.as_deref(), &id, revision)).await
}

#[tauri::command]
async fn list_dashboards(store: State<'_, Store>, project_id: String) -> Result<Vec<DashboardSummary>, String> {
    let store = store.inner().clone();
    worker(move || store.list_dashboards(&project_id)).await
}

#[tauri::command]
async fn read_dashboard(store: State<'_, Store>, project_id: String, id: String, revision: Option<i64>) -> Result<Dashboard, String> {
    let store = store.inner().clone();
    worker(move || store.read_dashboard(&project_id, &id, revision)).await
}

#[tauri::command]
async fn save_dashboard(store: State<'_, Store>, project_id: String, input: DashboardInput) -> Result<Dashboard, String> {
    let store = store.inner().clone();
    worker(move || store.save_dashboard(&project_id, input)).await
}

#[tauri::command]
async fn delete_dashboard(store: State<'_, Store>, project_id: String, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_dashboard(&project_id, &id, revision)).await
}

#[tauri::command]
async fn dashboard_templates(store: State<'_, Store>, project_id: String, sql: String) -> Result<Vec<SqlTemplateSummary>, String> {
    let store = store.inner().clone();
    worker(move || store.dashboard_templates(&project_id, &sql)).await
}

#[tauri::command]
async fn read_dashboard_dataset(
    store: State<'_, Store>, token: String, project_id: String, id: String, revision: i64,
    profile: Profile, parameters: Option<Vec<SqlParameterValue>>,
) -> Result<QueryOutcome, String> {
    let store = store.inner().clone();
    worker(move || store.dashboard_dataset_prepared(&token, &project_id, &id, revision, &profile, parameters)).await
}

#[tauri::command]
async fn list_sql_templates(store: State<'_, Store>, project_id: String) -> Result<Vec<SqlTemplateSummary>, String> {
    let store = store.inner().clone();
    worker(move || store.list_sql_templates(&project_id)).await
}

#[tauri::command]
async fn read_sql_template(store: State<'_, Store>, project_id: String, id: String) -> Result<SqlTemplate, String> {
    let store = store.inner().clone();
    worker(move || store.read_sql_template(&project_id, &id)).await
}

#[tauri::command]
async fn save_sql_template(store: State<'_, Store>, project_id: String, write: SqlTemplateWrite) -> Result<SqlTemplate, String> {
    let store = store.inner().clone();
    worker(move || store.save_sql_template(&project_id, write)).await
}

#[tauri::command]
async fn delete_sql_template(store: State<'_, Store>, project_id: String, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_sql_template(&project_id, &id, revision)).await
}

#[tauri::command]
async fn list_sql_parameter_sets(store: State<'_, Store>, scope: SqlParameterSetScope) -> Result<Vec<SqlParameterSetSummary>, String> {
    let store = store.inner().clone();
    worker(move || store.list_sql_parameter_sets(&scope)).await
}

#[tauri::command]
async fn read_sql_parameter_set(store: State<'_, Store>, scope: SqlParameterSetScope, id: String, revision: i64) -> Result<SqlParameterSet, String> {
    let store = store.inner().clone();
    worker(move || store.read_sql_parameter_set(&scope, &id, revision)).await
}

#[tauri::command]
async fn save_sql_parameter_set(store: State<'_, Store>, scope: SqlParameterSetScope, write: SqlParameterSetWrite) -> Result<SqlParameterSetSummary, String> {
    let store = store.inner().clone();
    worker(move || store.save_sql_parameter_set(&scope, write)).await
}

#[tauri::command]
async fn delete_sql_parameter_set(store: State<'_, Store>, scope: SqlParameterSetScope, id: String, revision: i64) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.delete_sql_parameter_set(&scope, &id, revision)).await
}

#[tauri::command]
async fn list_sqlite_postgres_transfers(store: State<'_, Store>, scope: stackport_core::SqlitePostgresTransferScope)
    -> Result<Vec<stackport_core::SqlitePostgresSavedTransfer>, String>
{
    let store = store.inner().clone();
    worker(move || store.list_sqlite_postgres_transfers(&scope)).await
}

#[tauri::command]
async fn write_sqlite_postgres_transfer(store: State<'_, Store>, scope: stackport_core::SqlitePostgresTransferScope,
    write: stackport_core::SqlitePostgresTransferWrite) -> Result<Option<stackport_core::SqlitePostgresSavedTransfer>, String>
{
    let store = store.inner().clone();
    worker(move || store.write_sqlite_postgres_transfer(&scope, write)).await
}

#[tauri::command]
async fn list_table_query_presets(store: State<'_, Store>, target: TableQueryTarget) -> Result<Vec<TableQueryPreset>, String> {
    let store = store.inner().clone();
    worker(move || store.list_table_query_presets(&target)).await
}

#[tauri::command]
async fn list_query_preset_shortcuts(store: State<'_, Store>, project_id: String) -> Result<Vec<stackport_core::QueryPresetShortcut>, String> {
    let store = store.inner().clone();
    worker(move || store.list_query_preset_shortcuts(&project_id)).await
}

#[tauri::command]
async fn resolve_query_preset_shortcut(store: State<'_, Store>, project_id: String, id: String) -> Result<stackport_core::QueryPresetShortcut, String> {
    let store = store.inner().clone();
    worker(move || store.resolve_query_preset_shortcut(&project_id, &id)).await
}

#[tauri::command]
async fn read_table_query_preset(store: State<'_, Store>, target: TableQueryTarget, id: String, revision: i64) -> Result<TableQueryClauses, String> {
    let store = store.inner().clone();
    worker(move || store.read_table_query_preset(&target, &id, revision)).await
}

#[tauri::command]
async fn write_table_query_preset(store: State<'_, Store>, target: TableQueryTarget, write: TableQueryPresetWrite) -> Result<(), String> {
    let store = store.inner().clone();
    worker(move || store.write_table_query_preset(&target, write)).await
}

#[tauri::command]
async fn choose_sqlite_file() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("SQLite 데이터베이스 선택")
            .add_filter("SQLite", &["sqlite", "sqlite3", "db", "db3"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn list_database_exchange_candidates(store: State<'_, Store>, project_id: String)
    -> Result<Vec<database_exchange::Candidate>, String> {
    let store = store.inner().clone();
    worker(move || store.list_database_exchange_candidates(&project_id)).await
}

#[tauri::command]
async fn export_database_profiles(store: State<'_, Store>, project_id: String, selected: Vec<database_exchange::Source>, destination: String)
    -> Result<database_exchange::ProfileExportReport, String> {
    let store = store.inner().clone();
    worker(move || store.export_database_profiles(&project_id, selected, &destination)).await
}

#[tauri::command]
async fn preview_database_profile_import(store: State<'_, Store>, path: String)
    -> Result<database_exchange::ProfileImportPreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_database_profile_import(&path)).await
}

#[tauri::command]
async fn import_database_profiles(store: State<'_, Store>, project_id: String, path: String, digest: String,
    selected: Vec<database_exchange::ImportSelection>) -> Result<usize, String> {
    let store = store.inner().clone();
    worker(move || store.import_database_profiles(&project_id, &path, &digest, selected)).await
}

#[tauri::command]
async fn choose_database_profile_path(import: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = rfd::FileDialog::new().add_filter("JSON", &["json"]);
        let path = if import {
            dialog.set_title("데이터베이스 연결 파일 선택").pick_file()
        } else {
            dialog.set_title("데이터베이스 연결 파일 저장")
                .set_file_name("stackport-database-profiles.json").save_file()
        };
        Ok(path.map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_postgres_ca() -> Result<Option<String>, String> {
    worker(|| Ok(rfd::FileDialog::new().set_title("TLS CA 인증서 선택")
        .add_filter("PEM 인증서", &["pem", "crt", "cer"]).pick_file()
        .map(|path| path.to_string_lossy().into_owned()))).await
}

#[tauri::command]
async fn choose_mysql_client_tls_file(key: bool) -> Result<Option<String>, String> {
    worker(move || {
        let dialog = if key {
            rfd::FileDialog::new().set_title("MySQL 클라이언트 개인 키 선택").add_filter("PEM 개인 키", &["pem", "key"])
        } else {
            rfd::FileDialog::new().set_title("MySQL 클라이언트 인증서 선택").add_filter("PEM 인증서", &["pem", "crt", "cer"])
        };
        Ok(dialog.pick_file().map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_ssh_profile_import_file() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("SSH 연결 파일 선택")
            .add_filter("JSON", &["json"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_ssh_identity_file() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("SSH 키 파일 선택")
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_ssh_profile_export_directory() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("SSH 연결 파일을 저장할 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_backup_directory() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("백업을 저장할 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn choose_mysql_backup_tools() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("MySQL 계열 도구 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_mysql_restore_sql() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("복원할 SQL 백업 파일 선택")
            .add_filter("SQL 백업", &["sql"])
            .pick_file()
            .map(|path| path.to_string_lossy().into_owned()))
    }).await
}

#[tauri::command]
async fn choose_result_export_directory() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("결과 파일을 저장할 폴더 선택")
            .pick_folder()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

#[tauri::command]
async fn backup_sqlite(
    store: State<'_, Store>,
    profile_id: String,
    destination: String,
) -> Result<BackupReport, String> {
    let store = store.inner().clone();
    worker(move || store.backup_sqlite(&profile_id, &destination)).await
}

#[tauri::command]
async fn preview_sqlite_restore(
    store: State<'_, Store>,
    project_id: String,
    source: String,
    destination: String,
) -> Result<RestorePreview, String> {
    let store = store.inner().clone();
    worker(move || store.preview_sqlite_restore(&project_id, &source, &destination)).await
}

#[tauri::command]
async fn restore_sqlite(
    store: State<'_, Store>,
    token: String,
    confirmed: bool,
) -> Result<RestoreReport, String> {
    let store = store.inner().clone();
    worker(move || store.restore_sqlite(&token, confirmed)).await
}

#[tauri::command]
async fn choose_sqlite_restore_destination() -> Result<Option<String>, String> {
    worker(|| {
        Ok(rfd::FileDialog::new()
            .set_title("새 SQLite 복원 파일 선택")
            .set_file_name("stackport-restored.sqlite")
            .add_filter("SQLite", &["sqlite", "sqlite3", "db", "db3"])
            .save_file()
            .map(|path| path.to_string_lossy().into_owned()))
    })
    .await
}

fn main() {
    let run = tauri::Builder::default()
        .setup(|app| {
            let location = DataLocation::resolve(|| app.path().app_data_dir().map_err(std::io::Error::other))?;
            let config = app.config().app.windows.first()
                .ok_or_else(|| std::io::Error::other("StackPort 창 설정이 없습니다."))?;
            let mut window = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?;
            if location.mode == DataMode::Portable {
                let webview = location.directory.join("webview");
                std::fs::create_dir_all(&webview)?;
                window = window.data_directory(webview);
            }
            let path = location.directory.join("workspace.sqlite");
            let store = Store::open(path).map_err(std::io::Error::other)?;
            store.activate_column_mask().map_err(std::io::Error::other)?;
            let journal = Arc::new(DiagnosticJournal::new(env!("CARGO_PKG_VERSION")));
            app.manage(SftpManager::new(store.clone(), Arc::clone(&journal)));
            app.manage(ssh_interactive::InteractiveRequests::default());
            app.manage(stackport_core::ftp::FtpManager::default());
            app.manage(SshTunnelManager::new(store.clone()));
            app.manage(PostgresManager::new(store.clone()));
            app.manage(Arc::new(stackport_core::BackupSqlJobs::default()));
            app.manage(stackport_core::RedisManager::new(store.clone()));
            app.manage(stackport_core::MysqlManager::new(store.clone()));
            app.manage(stackport_core::MongoManager::new(store.clone()));
            app.manage(sql_server::Manager::new(store.clone()));
            app.manage(oracle::Manager::new(store.clone()));
            app.manage(snowflake::Manager::new(store.clone()));
            app.manage(backup_schedule::Scheduler::start(app.handle().clone(), store.clone())?);
            app.manage(store);
            app.manage(Arc::new(TerminalManager::default()));
            app.manage(LocalShellSelection::default());
            app.manage(tool_packages::ToolPicker::default());
            app.manage(Arc::new(SshManager::new(location.directory.clone())));
            app.manage(Arc::new(NetworkManager::default()));
            app.manage(journal);
            app.manage(Arc::new(RdpManager::new(location.directory.clone())));
            app.manage(location);
            app.manage(StartupLink(std::sync::Mutex::new(workspace_link::startup_link())));
            window.build()?;
            quick_terminal::setup(app);
            quick_shortcut::setup(app);
            Ok(())
        })
        .invoke_handler(terminal_window::restrict_commands(tauri::generate_handler![
            list_projects,
            get_runtime_info,
            backup_activity,
            workspace_presentation::get_workspace_presentation,
            take_startup_link,
            parse_workspace_link,
            workspace_protocol::workspace_protocol_status,
            workspace_protocol::set_workspace_protocol,
            workspace_shortcut::save_workspace_shortcut,
            get_workspace_resume,
            list_workspace_favorites,
            resolve_workspace_task_favorite,
            database_folders::list_database_folders,
            connection_delete::preview_connection_delete,
            connection_rename::list_connection_names,
            connection_rename::rename_connections,
            connection_delete::delete_reviewed_connections,
            database_folders::create_database_folder,
            database_folders::update_database_folder,
            database_folders::move_database_connection,
            database_folders::move_database_connections,
            database_folders::delete_database_folder,
            set_workspace_favorite,
            list_workspace_groups,
            write_workspace_group,
            change_workspace_group_memberships,
            save_workspace_resume,
            get_sql_recovery,
            save_sql_recovery,
            sql_recovery_target,
            preview_workspace_copy,
            copy_workspace,
            list_local_ports,
            rdp_availability,
            open_rdp,
            list_rdp_clients,
            disconnect_rdp,
            diagnostic_journal,
            set_diagnostic_level,
            clear_diagnostic_journal,
            preview_diagnostic_report,
            save_diagnostic_report,
            run_route_diagnostic,
            run_web_diagnostic,
            export_terminal_output,
            export_terminal_recording,
            list_archived_projects,
            archive_project,
            unarchive_project,
            list_audit_events,
            list_edit_history,
            clear_edit_history,
            search_audit_events,
            create_project,
            duplicate_project,
            rename_project,
            delete_project,
            list_profiles,
            list_ssh_profiles,
            create_ssh_profile,
            update_ssh_profile,
            delete_ssh_profile,
            ssh_credential_status,
            ssh_credential_review,
            forget_ssh_password,
            preview_ssh_profile_import,
            import_ssh_profiles,
            export_ssh_profiles,
            create_sqlite_profile,
            delete_profile,
            list_objects,
            sqlite_search_objects,
            describe_object,
            sqlite_schema_diagram,
            check_sqlite_table_foreign_keys,
            list_schema_models,
            read_schema_model_ddl,
            preview_schema_model_ddl,
            preview_schema_model_conversion,
            model_naming_rules,
            save_model_naming_rules,
            check_model_names,
            propose_model_column_names,
            preview_model_bulk_edit,
            model_dictionary_preview,
            choose_model_dictionary_path,
            export_model_dictionary,
            preview_schema_dictionary,
            dictionary_schedule::dictionary_plans,
            dictionary_schedule::save_dictionary_plan,
            dictionary_schedule::pause_dictionary_plan,
            dictionary_schedule::dictionary_runs,
            dictionary_schedule::cancel_dictionary_run,
            dictionary_schedule::run_dictionary_plan,
            dictionary_schedule::choose_dictionary_directory,
            choose_schema_dictionary_path,
            export_schema_dictionary,
            preview_diagram_export,
            choose_diagram_export_path,
            export_diagram,
            export_diagram_png,
            list_model_glossary,
            save_model_glossary_term,
            delete_model_glossary_term,
            sqlite_model_baseline,
            preview_schema_model_changes,
            preview_sqlite_model_sync,
            validate_schema_model_merge,
            create_schema_model,
            open_schema_model,
            list_schema_model_versions,
            read_schema_model_version,
            choose_model_archive_path,
            preview_schema_model_archive,
            export_schema_model_archive,
            import_schema_model_archive,
            save_schema_model_draft,
            save_schema_model,
            delete_schema_model,
            compare_sqlite_schema,
            schema_comparison_connections,
            preview_schema_sync,
            preview_sqlite_view,
            cancel_schema_sync,
            apply_schema_sync,
            sqlite_data_tables,
            sqlite_data_table,
            compare_sqlite_data,
            discard_sqlite_data_comparison,
            apply_sqlite_data_sync,
            sqlite_data_differences,
            preview_sqlite_data_sync,
            apply_reviewed_sqlite_data_sync,
            choose_sqlite_schema_document_path,
            export_sqlite_schema_document,
            sql_completion_catalog,
            diagnose_sql,
            validate_sql_alias_rename,
            prepare_query,
            sqlite_relations,
            sqlite_related_page,
            postgres_relations,
            postgres_related_page,
            mysql_relations,
            mysql_related_page,
            sql_server_relations,
            sql_server_related_page,
            oracle_relations,
            oracle_related_page,
            snowflake_relations,
            snowflake_related_page,
            sqlite_foreign_keys,
            sqlite_foreign_key_page,
            postgres_foreign_keys,
            postgres_foreign_key_page,
            mysql_foreign_keys,
            mysql_foreign_key_page,
            search_sqlite_values,
            search_postgres_values,
            search_mysql_values,
            search_sql_server_values,
            search_oracle_values,
            search_snowflake_values,
            execute_sqlite_sql_file,
            current_sql_statement,
            cancel_query,
            run_query,
            run_object_query,
            read_sqlite_dataset,
            choose_chart_export_path,
            export_bi_artwork,
            save_chart_csv,
            save_analysis_csv,
            save_chart_xlsx,
            save_analysis_xlsx,
            column_mask_settings,
            save_column_mask_settings,
            sqlite_column_statistics,
            sqlite_record_count,
            postgres_record_count,
            mysql_record_count,
            sql_server_record_count,
            oracle_record_count,
            snowflake_record_count,
            export_sqlite_csv,
            export_sqlite_json,
            result_export_progress,
            begin_cell_edit,
            preview_cell_edit,
            apply_cell_edit,
            cancel_cell_edit,
            preview_sqlite_row_edit,
            apply_sqlite_row_edit,
            begin_sqlite_grid_edit,
            preview_sqlite_grid_edit,
            apply_sqlite_grid_edit,
            begin_row_change,
            inspect_json_import,
            inspect_json_paste,
            preview_sqlite_json_paste,
            preview_sqlite_json_import,
            preview_row_insert,
            apply_row_change,
            preview_row_paste,
            apply_row_paste,
            cancel_row_change,
            open_terminal,
            quick_terminal::set_quick_terminal,
            quick_terminal::hide_quick_terminal,
            quick_shortcut::set_quick_shortcut,
            terminal_link::open_terminal_link,
            terminal_window::open_terminal_window,
            terminal_window::focus_terminal_window,
            terminal_window::close_terminal_window,
            terminal_window::toggle_terminal_fullscreen,
            local_terminal_catalog,
            tool_packages::list_terminal_tools,
            tool_packages::choose_terminal_tool,
            tool_packages::discard_terminal_tool,
            tool_packages::install_terminal_tool,
            tool_packages::change_terminal_tool,
            tool_packages::verify_terminal_tools,
            choose_local_terminal_executable,
            open_local_terminal,
            open_startup_terminal,
            close_finished_startup,
            read_terminal,
            write_terminal,
            run_ssh_batch,
            cancel_ssh_batch,
            can_encode_terminal_input,
            write_encoded_terminal,
            resize_terminal,
            close_terminal,
            inspect_ssh_host,
            list_ssh_agent_keys,
            diagnose_ssh_network,
            test_ssh_connection,
            ssh_interactive::answer_ssh_challenge,
            test_database_connection,
            trust_ssh_host,
            reinspect_ssh_host,
            list_ssh_trust_events,
            open_ssh_terminal,
            open_saved_ssh_terminal,
            open_saved_native_ssh_terminal,
            open_direct_native_ssh_terminal,
            recover_ssh_terminal,
            stop_ssh_recovery,
            open_terminal_sftp,
            open_routed_ssh_terminal,
            list_ssh_tunnels,
            list_postgres_profiles,
            list_redis_profiles,
            list_mysql_profiles,
            list_mongo_profiles,
            create_mongo_profile,
            update_mongo_profile,
            delete_mongo_profile,
            mongo_credential_status,
            forget_mongo_password,
            open_mongo,
            close_mongo,
            mongo_databases,
            mongo_activity,
            discard_mongo_activity,
            cancel_mongo_operation,
            mongo_collections,
            resolve_mongo_catalog_collection,
            mongo_indexes,
            mongo_namespace_definition,
            review_mongo_index_change,
            discard_mongo_index_review,
            apply_mongo_index_change,
            review_mongo_namespace_create,
            mongo_namespace_validation_settings,
            review_mongo_namespace_validation,
            apply_mongo_namespace_validation,
            mongo_namespace_view_settings,
            review_mongo_namespace_view,
            apply_mongo_namespace_view,
            review_mongo_collection_drop,
            apply_mongo_collection_drop,
            review_mongo_collection_rename,
            apply_mongo_collection_rename,
            discard_mongo_namespace_review,
            apply_mongo_namespace_create,
            mongo_documents,
            count_mongo_documents,
            export_mongo_documents,
            create_mongo_backup,
            preview_mongo_restore,
            apply_mongo_restore,
            discard_mongo_restore,
            choose_mongo_archive_path,
            choose_mongo_tools_directory,
            review_mongo_document_import,
            inspect_mongo_import_csv,
            apply_mongo_document_import,
            discard_mongo_document_import,
            choose_mongo_import_file,
            build_mongo_find_filter,
            begin_mongo_document_edit,
            edit_mongo_document_draft,
            review_mongo_document_edit,
            apply_mongo_document_edit,
            discard_mongo_document_edit,
            mongo_schema_sample,
            mongo_pipeline_preview,
            list_mongo_pipelines,
            read_mongo_pipeline,
            save_mongo_pipeline,
            delete_mongo_pipeline,
            list_sql_server_profiles,
            create_sql_server_profile,
            update_sql_server_profile,
            delete_sql_server_profile,
            sql_server_credential_status,
            forget_sql_server_password,
            open_sql_server,
            close_sql_server,
            sql_server_schemas,
            sql_server_schema_diagram,
            sql_server_model_baseline,
            preview_sql_server_model_changes,
            review_sql_server_model_changes,
            apply_sql_server_model_sync,
            cancel_sql_server_model_sync,
            sql_server_objects,
            sql_server_search_objects,
            sql_server_resolve_catalog_object,
            sql_server_columns,
            sql_server_structure,
            sql_server_definition,
            sql_server_data,
            sql_server_query_parameters,
            sql_server_query_review,
            run_sql_server_query,
            cancel_sql_server_query,
            execute_sql_server_file,
            export_sql_server,
            sql_server_export_progress,
            cancel_sql_server_export,
            sql_server_backup_capabilities,
            preview_sql_server_backup,
            discard_sql_server_backup,
            run_sql_server_backup,
            verify_sql_server_backup,
            sql_server_backup_progress,
            cancel_sql_server_backup,
            preview_sql_server_restore,
            discard_sql_server_restore,
            run_sql_server_restore,
            list_oracle_profiles,
            create_oracle_profile,
            update_oracle_profile,
            delete_oracle_profile,
            oracle_credential_status,
            forget_oracle_password,
            open_oracle,
            close_oracle,
            oracle_schemas,
            oracle_objects,
            oracle_search_objects,
            oracle_resolve_catalog_object,
            oracle_columns,
            oracle_schema_diagram,
            oracle_model_baseline,
            preview_oracle_model_changes,
            review_oracle_model_changes,
            apply_oracle_model_sync,
            cancel_oracle_model_sync,
            oracle_definition,
            oracle_data,
            oracle_query_review,
            run_oracle_query,
            oracle_query_parameters,
            cancel_oracle_query,
            export_oracle,
            oracle_export_progress,
            cancel_oracle_export,
            oracle_pump_capabilities,
            preview_oracle_pump_export,
            discard_oracle_pump_export,
            run_oracle_pump_export,
            oracle_pump_progress,
            cancel_oracle_pump,
            inspect_oracle_pump_dump,
            preview_oracle_pump_import,
            discard_oracle_pump_import,
            run_oracle_pump_import,
            list_snowflake_profiles,
            create_snowflake_profile,
            update_snowflake_profile,
            delete_snowflake_profile,
            snowflake_credential_status,
            forget_snowflake_token,
            open_snowflake,
            close_snowflake,
            snowflake_schemas,
            snowflake_objects,
            snowflake_search_objects,
            snowflake_resolve_catalog_object,
            snowflake_columns,
            snowflake_schema_diagram,
            snowflake_model_baseline,
            preview_snowflake_model_changes,
            review_snowflake_model_changes,
            apply_snowflake_model_sync,
            cancel_snowflake_model_sync,
            snowflake_definition,
            snowflake_data,
            snowflake_query_review,
            run_snowflake_query,
            snowflake_query_parameters,
            cancel_snowflake_query,
            export_snowflake,
            snowflake_export_progress,
            cancel_snowflake_export,
            create_mysql_profile,
            update_mysql_profile,
            delete_mysql_profile,
            mysql_credential_status,
            forget_mysql_password,
            mysql_tunnel_options,
            open_mysql,
            close_mysql,
            wait_mysql_tunnel_end,
            mysql_databases,
            mysql_objects,
            mysql_search_objects,
            mysql_schema_diagram,
            mysql_model_baseline,
            preview_mysql_model_changes,
            preview_mysql_model_sync,
            apply_mysql_model_sync,
            cancel_mysql_model_sync,
            resolve_mysql_catalog_object,
            mysql_table,
            preview_mysql_grid_edit,
            apply_mysql_grid_edit,
            discard_mysql_grid_edit,
            mysql_structure,
            open_mysql_monitor,
            mysql_monitor_action,
            close_mysql_monitor,
            mysql_server_activity,
            export_mysql,
            mysql_export_progress,
            create_mysql_backup,
            preview_mysql_restore,
            apply_mysql_restore,
            discard_mysql_restore,
            mysql_sql_parameters,
            mysql_script_parameters,
            mysql_script_review,
            run_mysql_script,
            run_mysql_sql,
            mysql_sql_plan,
            cancel_mysql_sql,
            execute_mysql_sql_file,
            create_redis_profile,
            update_redis_profile,
            delete_redis_profile,
            redis_credential_status,
            forget_redis_password,
            open_redis,
            close_redis,
            redis_keys,
            redis_value,
            redis_server_snapshot,
            redis_persistence_info,
            redis_start_persistence,
            redis_persistence_report,
            inspect_redis_backup_file,
            verify_redis_rdb_restore,
            download_redis_rdb,
            choose_redis_rdb_destination,
            choose_redis_backup_input,
            redis_console_commands,
            redis_run_console,
            redis_start_subscription,
            redis_subscription_snapshot,
            redis_clear_subscription_history,
            redis_stop_subscription,
            redis_publish_message,
            preview_redis_edit,
            discard_redis_edit,
            apply_redis_edit,
            preview_redis_key_delete,
            apply_redis_key_delete,
            create_postgres_profile,
            update_postgres_profile,
            delete_postgres_profile,
            postgres_tunnel_options,
            postgres_credential_status,
            forget_postgres_password,
            open_postgres,
            close_postgres,
            wait_postgres_disconnect,
            open_postgres_monitor,
            postgres_monitor_action,
            postgres_server_activity,
            postgres_statement_stats,
            postgres_schemas,
            postgres_objects,
            search_postgres_objects,
            resolve_postgres_catalog_object,
            postgres_page,
            postgres_value_page,
            postgres_value_representation,
            save_postgres_value,
            postgres_structure,
            postgres_schema_diagram,
            postgres_model_baseline,
            preview_postgres_model_sync,
            apply_postgres_model_sync,
            cancel_postgres_model_sync,
            create_postgres_backup,
            cancel_postgres_backup,
            preview_postgres_restore,
            discard_postgres_restore,
            cancel_postgres_restore,
            apply_postgres_restore,
            choose_postgres_restore_archive,
            choose_backup_sql_destination,
            convert_postgres_backup_sql,
            convert_sqlite_backup_sql,
            cancel_backup_sql,
            begin_postgres_edit,
            preview_postgres_edit,
            open_postgres_edit_field,
            preview_postgres_row_edit,
            apply_postgres_edit,
            cancel_postgres_edit,
            begin_postgres_grid_edit,
            open_postgres_grid_edit_column,
            preview_postgres_grid_edit,
            apply_postgres_grid_edit,
            cancel_postgres_grid_edit,
            begin_postgres_row_change,
            preview_postgres_row_insert,
            apply_postgres_row_change,
            cancel_postgres_row_change,
            preview_postgres_row_paste,
            preview_sqlite_postgres_transfer,
            list_sqlite_postgres_transfers,
            write_sqlite_postgres_transfer,
            preview_sqlite_postgres_create_transfer,
            apply_postgres_row_paste,
            execute_postgres_sql,
            postgres_script_review,
            execute_postgres_script,
            execute_postgres_sql_file,
            postgres_export_progress,
            cancel_postgres_sql,
            create_ssh_tunnel,
            update_ssh_tunnel,
            delete_ssh_tunnel,
            ssh_tunnel_status,
            start_ssh_tunnel,
            stop_ssh_tunnel,
            open_sftp,
            open_direct_sftp,
            open_routed_sftp,
            list_sftp_directory,
            list_sftp_branch,
            sftp_entry_properties,
            sftp_queue_health,
            verify_sftp_queue_reconnection,
            preview_sftp_file,
            open_sftp_editor,
            sftp_recovery_status,
            set_sftp_recovery,
            list_sftp_recovery,
            save_sftp_recovery,
            read_sftp_recovery,
            discard_sftp_recovery,
            recover_sftp_editor,
            discard_sftp_editor,
            choose_sftp_external_editor,
            start_sftp_external_editor,
            sftp_external_editor_changed,
            finish_sftp_external_editor,
            save_sftp_editor,
            save_local_text_draft,
            create_sftp_folder,
            rename_sftp_entry,
            change_sftp_permissions,
            move_sftp_entry,
            preview_sftp_delete,
            discard_sftp_delete,
            delete_sftp_entry,
            preview_sftp_batch_delete,
            delete_sftp_batch,
            copy_sftp_file,
            copy_between_sftp_sessions,
            preview_local_browse_file,
            download_sftp_file,
            begin_sftp_download_queue,
            close_sftp_download_queue,
            upload_sftp_file,
            preview_sftp_overwrite,
            discard_sftp_overwrite,
            overwrite_sftp_file,
            cancel_sftp_transfer,
            close_sftp,
            ftp_commands::open_ftp,
            ftp_commands::list_ftp_directory,
            ftp_commands::ftp_mutation_folder,
            ftp_commands::mutate_ftp_entry,
            ftp_commands::download_ftp_file,
            ftp_commands::upload_ftp_file,
            ftp_commands::cancel_ftp_transfer,
            ftp_commands::ftp_queue_connected,
            ftp_commands::begin_ftp_download_queue,
            ftp_commands::close_ftp_download_queue,
            ftp_commands::close_ftp,
            ftp_commands::choose_ftp_ca_file,
            browse_local_directory,
            list_local_branch,
            inspect_local_file_drop,
            browse_local_folder_tree,
            browse_sftp_folder_tree,
            inspect_sftp_folder,
            preview_sftp_archive,
            discard_sftp_archive,
            apply_sftp_archive,
            list_sftp_sync_profiles,
            save_sftp_sync_profile,
            remove_sftp_sync_profile,
            apply_sftp_sync_plan,
            stop_sftp_sync,
            prepare_sftp_sync_deletions,
            compare_sftp_file_contents,
            compare_between_sftp_sessions,
            save_merged_file,
            choose_merged_file_path,
            choose_local_browse_directory,
            choose_local_text_draft_path,
            choose_sql_document_path,
            read_sql_document,
            pin_sql_script,
            sql_script_favorite_id,
            open_sql_script_favorite,
            write_sql_document,
            write_sql_definition,
            list_terminal_macros,
            terminal_macro_is_current,
            save_terminal_macro,
            delete_terminal_macro,
            list_terminal_snippets,
            save_terminal_snippet,
            delete_terminal_snippet,
            list_sql_templates,
            list_dashboards,
            read_dashboard,
            save_dashboard,
            delete_dashboard,
            dashboard_templates,
            read_dashboard_dataset,
            list_table_query_presets,
            list_query_preset_shortcuts,
            resolve_query_preset_shortcut,
            read_table_query_preset,
            write_table_query_preset,
            read_sql_template,
            save_sql_template,
            delete_sql_template,
            list_sql_parameter_sets,
            read_sql_parameter_set,
            save_sql_parameter_set,
            delete_sql_parameter_set,
            choose_sqlite_file,
            list_database_exchange_candidates,
            export_database_profiles,
            preview_database_profile_import,
            import_database_profiles,
            choose_database_profile_path,
            choose_postgres_ca,
            choose_mysql_client_tls_file,
            choose_ssh_profile_import_file,
            choose_ssh_identity_file,
            choose_ssh_profile_export_directory,
            choose_backup_directory,
            choose_mysql_backup_tools,
            choose_mysql_restore_sql,
            choose_result_export_directory,
            backup_sqlite,
            backup_schedule::sqlite_backup_plan,
            backup_schedule::preview_backup_calendar,
            backup_schedule::preview_backup_file_name,
            backup_schedule::sqlite_backup_capacity,
            backup_schedule::save_sqlite_backup_plan,
            backup_schedule::run_sqlite_backup_plan,
            backup_schedule::cancel_backup_plan_run,
            backup_schedule::set_backup_concurrency,
            backup_schedule::list_backup_history,
            backup_schedule::list_project_backup_plans,
            backup_schedule::list_batch_backup_plans,
            backup_schedule::backup_webhook_settings,
            backup_schedule::save_backup_webhook_settings,
            backup_schedule::backup_email_settings,
            backup_schedule::save_backup_email_settings,
            backup_schedule::backup_workspace_variables,
            backup_schedule::save_backup_workspace_variables,
            backup_schedule::list_backup_batches,
            backup_schedule::backup_batch_status,
            backup_schedule::run_backup_batch,
            backup_schedule::preview_backup_batch,
            backup_schedule::resume_backup_batch,
            backup_schedule::cancel_backup_batch,
            backup_schedule::list_backup_batch_templates,
            backup_schedule::backup_batch_template_history,
            backup_schedule::read_backup_batch_template,
            backup_schedule::save_backup_batch_template,
            backup_schedule::duplicate_backup_batch_template,
            backup_schedule::import_backup_batch_template,
            backup_schedule::export_backup_batch_template,
            backup_schedule::validate_sqlite_backup_plan,
            backup_schedule::validate_postgres_backup_plan,
            backup_schedule::pause_sqlite_backup_plan,
            backup_schedule::postgres_backup_plan,
            backup_schedule::postgres_backup_tunnel_options,
            backup_schedule::postgres_backup_capacity,
            backup_schedule::save_postgres_backup_plan,
            backup_schedule::run_postgres_backup_plan,
            backup_schedule::pause_postgres_backup_plan,
            backup_schedule::mysql_backup_plan,
            backup_schedule::mysql_backup_capacity,
            backup_schedule::validate_mysql_backup_plan,
            backup_schedule::save_mysql_backup_plan,
            backup_schedule::run_mysql_backup_plan,
            backup_schedule::pause_mysql_backup_plan,
            backup_schedule::redis_backup_plan,
            backup_schedule::redis_backup_capacity,
            backup_schedule::validate_redis_backup_plan,
            backup_schedule::save_redis_backup_plan,
            backup_schedule::run_redis_backup_plan,
            backup_schedule::pause_redis_backup_plan,
            backup_schedule::mongo_backup_plan,
            backup_schedule::mongo_backup_capacity,
            backup_schedule::validate_mongo_backup_plan,
            backup_schedule::save_mongo_backup_plan,
            backup_schedule::run_mongo_backup_plan,
            backup_schedule::pause_mongo_backup_plan,
            backup_schedule::sql_server_backup_plan,
            backup_schedule::sql_server_backup_capacity,
            backup_schedule::validate_sql_server_backup_plan,
            backup_schedule::save_sql_server_backup_plan,
            backup_schedule::run_sql_server_backup_plan,
            backup_schedule::pause_sql_server_backup_plan,
            backup_schedule::oracle_backup_plan,
            backup_schedule::oracle_backup_source,
            backup_schedule::validate_oracle_backup_plan,
            backup_schedule::save_oracle_backup_plan,
            backup_schedule::run_oracle_backup_plan,
            backup_schedule::pause_oracle_backup_plan,
            backup_schedule::verify_sqlite_backup_file,
            backup_schedule::expired_sqlite_backups,
            backup_schedule::preview_sqlite_backup_removal,
            backup_schedule::remove_sqlite_backup_file,
            preview_sqlite_restore,
            choose_sqlite_restore_destination,
            restore_sqlite
        ]))
        .build(tauri::generate_context!());
    match run {
        Ok(app) => app.run(|handle, event| {
            if let RunEvent::WindowEvent { label, event: tauri::WindowEvent::Destroyed, .. } = &event {
                terminal_window::destroyed(handle, label);
            }
            if matches!(event, RunEvent::Exit) {
                quick_shortcut::shutdown(handle);
                handle.state::<backup_schedule::Scheduler>().stop();
                handle.state::<stackport_core::ftp::FtpManager>().close_download_queues();
                handle.state::<SftpManager>().close_download_queues();
                handle.state::<SshTunnelManager>().shutdown();
                handle.state::<Arc<RdpManager>>().shutdown();
            }
        }),
        Err(error) => {
            eprintln!("StackPort 실행 실패: {error}");
            let _ = rfd::MessageDialog::new().set_title("StackPort 실행 실패")
                .set_description(error.to_string())
                .set_level(rfd::MessageLevel::Error)
                .show();
            std::process::exit(1);
        }
    }
}

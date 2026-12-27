use rusqlite::Connection;
use stackport_core::backup_schedule::BackupScope;
use stackport_core::{
    ResumeLayout, ResumeLocalShell, ResumeSftpSelection, ResumeTerminalLaunch, ResumeTerminalSelection,
    ResumeTerminalTab, ResumeTool, SshProfileInput, Store, WorkspaceResume,
};
use std::path::{Path, PathBuf};

const CURRENT_WORKSPACE_VERSION: i64 = 81;

#[test]
fn v79_preserves_masks_and_backs_up_before_adding_dashboard_versions() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("이전 작업 공간").unwrap();
    let revision = store.column_mask_settings().unwrap().revision;
    store.save_column_mask_settings(revision, vec!["private".into()]).unwrap();
    Connection::open(&path).unwrap().execute_batch(
        "DROP TABLE dashboard_revisions; DROP TABLE dashboards; PRAGMA user_version=79;",
    ).unwrap();

    let migrated = Store::open_existing(&path).unwrap();
    assert!(migrated.list_dashboards(&project.id).unwrap().is_empty());
    assert_eq!(migrated.column_mask_settings().unwrap().columns, ["private"]);
    let db = Connection::open(&path).unwrap();
    assert_eq!(db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
    let backup = std::fs::read_dir(directory.path()).unwrap().flatten()
        .find(|entry| entry.file_name().to_string_lossy().starts_with("workspace.sqlite.v79-"))
        .unwrap();
    let previous = Connection::open(backup.path()).unwrap();
    assert_eq!(previous.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 79);
    assert_eq!(previous.query_row("SELECT count(*) FROM sqlite_schema WHERE name IN ('dashboards','dashboard_revisions')", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn v78_workspaces_get_an_empty_mask_and_reject_stale_settings() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let first = Store::open(&path).unwrap();
    let project = first.create_project("기존 작업 공간").unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE column_mask_settings; PRAGMA user_version=78;").unwrap();
    drop(db);
    let store = Store::open_existing(&path).unwrap();
    assert_eq!(store.list_projects().unwrap()[0].id, project.id);
    let empty = store.column_mask_settings().unwrap();
    assert!(empty.columns.is_empty());
    let saved = store.save_column_mask_settings(empty.revision, vec!["mail".into()]).unwrap();
    assert_eq!(saved.revision, empty.revision + 1);
    assert!(first.save_column_mask_settings(empty.revision, vec![]).is_err());
    assert_eq!(Store::open_existing(&path).unwrap().column_mask_settings().unwrap().columns, ["mail"]);
    assert_eq!(Connection::open(&path).unwrap().pragma_query_value(None, "user_version",
        |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
    assert!(std::fs::read_dir(directory.path()).unwrap().flatten().any(|entry|
        entry.file_name().to_string_lossy().starts_with("workspace.sqlite.v78-")));
}

#[test]
fn v52_workspaces_keep_projects_when_adding_saved_transfers() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존 전송 프로젝트").unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE postgres_sqlite_transfer_profiles; PRAGMA user_version=52;").unwrap();
    drop(db);

    let migrated = Store::open_existing(&path).unwrap();
    assert_eq!(migrated.list_projects().unwrap()[0].id, project.id);
    let db = Connection::open(&path).unwrap();
    assert_eq!(db.query_row("SELECT count(*) FROM postgres_sqlite_transfer_profiles", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    assert_eq!(db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
}

#[test]
fn v50_workspaces_keep_local_batches_private_when_adding_http_batches() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존 배치 프로젝트").unwrap();
    let token = store.issue_backup_token(&project.id, &[BackupScope::Read, BackupScope::Cancel], 3600).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE backup_api_batches; PRAGMA user_version=50;").unwrap();
    db.execute("INSERT INTO backup_batches(id, workspace_path, name, status, started_at, finished_at)
        VALUES ('local-batch', ?1, '기존 로컬 배치', 'succeeded', 1, 2)",
        [path.canonicalize().unwrap().to_string_lossy().into_owned()]).unwrap();
    drop(db);
    let migrated = Store::open_existing(&path).unwrap();
    assert!(migrated.backup_batch_status("local-batch").is_ok());
    let grant = migrated.authenticate_backup_token(token.credential()).unwrap().unwrap();
    assert!(migrated.approved_backup_batch_status(&grant, "local-batch").unwrap().is_none());
    assert!(migrated.cancel_approved_backup_batch(&grant, "local-batch").unwrap().is_none());
    let db = Connection::open(&path).unwrap();
    assert_eq!(db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
}

#[test]
fn v42_workspace_preserves_batch_checkpoints_when_adding_continuations() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE backup_batch_attempts;
        ALTER TABLE backup_batch_items DROP COLUMN retry_limit; ALTER TABLE backup_batch_items DROP COLUMN retry_delay_minutes;
        ALTER TABLE backup_batch_items DROP COLUMN retry_at; ALTER TABLE backup_batches DROP COLUMN retry_failed_steps;
        ALTER TABLE backup_batch_items DROP COLUMN depends_on; ALTER TABLE backup_batch_items DROP COLUMN on_failure_of;
        ALTER TABLE backup_batch_items DROP COLUMN branch_not_selected; ALTER TABLE backup_batches DROP COLUMN max_parallelism;
        ALTER TABLE backup_batch_items DROP COLUMN prefix_input; ALTER TABLE backup_batch_items DROP COLUMN effective_prefix;
        ALTER TABLE backup_batch_items DROP COLUMN output;
        ALTER TABLE backup_batches DROP COLUMN resolved_variables; DROP TABLE backup_variable_settings;
        DROP TABLE backup_webhook_deliveries; DROP TABLE backup_webhook_settings;
        DROP TABLE backup_api_batches;
        DROP TABLE backup_email_deliveries; DROP TABLE backup_email_settings;
        DROP TABLE backup_batch_continuations; PRAGMA user_version=42;").unwrap();
    db.execute("INSERT INTO backup_batches (id, workspace_path, name, status, started_at, finished_at)
        VALUES ('old-batch', ?1, '이전 배치', 'partial_success', 1, 3)", [path.canonicalize().unwrap().to_string_lossy().into_owned()]).unwrap();
    db.execute_batch("INSERT INTO backup_batch_items (batch_id, position, profile_id, plan_revision, project_name,
        profile_name, engine, environment, status, run_id, started_at, finished_at) VALUES
        ('old-batch', 0, 'done', 2, '프로젝트', '완료된 계획', 'SQLite', 'DEV', 'succeeded', 'run-id', 1, 2),
        ('old-batch', 1, 'skipped', 3, '프로젝트', '미실행 계획', 'SQLite', 'DEV', 'skipped', NULL, NULL, 3);").unwrap();
    drop(db);

    let store = Store::open_existing(&path).unwrap();
    let batch = serde_json::to_value(store.backup_batch_status("old-batch").unwrap()).unwrap();
    assert_eq!(batch["succeeded_count"], 1);
    assert_eq!(batch["max_parallelism"], 1);
    assert_eq!(batch["retry_failed_steps"], false);
    assert_eq!(batch["resolved_variables"], serde_json::json!({}));
    assert!(batch["webhook"].is_null());
    assert!(batch["email"].is_null());
    let variables = serde_json::to_value(store.backup_workspace_variables().unwrap()).unwrap();
    assert_eq!(variables, serde_json::json!({"revision": 1, "variables": {}}));
    assert_eq!(batch["items"][0]["run_id"], "run-id");
    assert_eq!(batch["items"][0]["attempts"], serde_json::json!([]));
    assert_eq!(batch["items"][0]["retry_limit"], 0);
    assert_eq!(batch["items"][0]["unstarted"], false);
    assert_eq!(batch["items"][1]["unstarted"], true);
    assert_eq!(batch["items"][1]["resumable"], true);
    assert_eq!(batch["items"][1]["depends_on"], serde_json::json!([]));
    assert_eq!(batch["items"][1]["on_failure_of"], serde_json::json!([]));
    assert_eq!(batch["items"][1]["branch_not_selected"], false);
    assert!(batch["items"][1]["prefix"].is_null());
    assert!(batch["items"][1]["output"].is_null());
    assert!(batch["resumed_batch_id"].is_null());
    let db = Connection::open(&path).unwrap();
    assert_eq!(db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
}

#[test]
fn v41_workspace_gains_batch_templates_and_retains_batch_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE backup_batch_continuations; DROP TABLE backup_batch_template_versions; DROP TABLE backup_batch_templates; PRAGMA user_version=41;").unwrap();
    db.execute("INSERT INTO backup_batches (id, workspace_path, name, status, started_at, finished_at)
        VALUES ('existing-batch', ?1, '기존 배치', 'failed', 1, 2)", [path.canonicalize().unwrap().to_string_lossy().into_owned()]).unwrap();
    drop(db);
    let migrated = Store::open_existing(&path).unwrap();
    assert!(migrated.list_backup_batch_templates().unwrap().is_empty());
    let previous = serde_json::to_value(migrated.backup_batch_status("existing-batch").unwrap()).unwrap();
    assert_eq!(previous["name"], "기존 배치");
    assert_eq!(previous["status"], "failed");
}

#[test]
fn v40_workspace_gains_batch_history_and_keeps_approved_tokens() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존 프로젝트").unwrap();
    let token = store.issue_backup_token(&project.id, &[BackupScope::Read], 3600).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE backup_batch_attempts; DROP TABLE backup_api_batches; DROP TABLE backup_email_deliveries; DROP TABLE backup_webhook_deliveries; DROP TABLE backup_batch_continuations; DROP TABLE backup_batch_items; DROP TABLE backup_batches; PRAGMA user_version=40;").unwrap();
    drop(db);

    let migrated = Store::open_existing(&path).unwrap();
    assert!(migrated.authenticate_backup_token(token.credential()).unwrap().is_some());
    let batch_page = serde_json::to_value(migrated.list_backup_batches(None).unwrap()).unwrap();
    assert!(batch_page["entries"].as_array().unwrap().is_empty());
    let migrated = Connection::open(&path).unwrap();
    assert_eq!(migrated.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
}

#[test]
fn v39_workspace_gains_project_tokens_bound_to_the_original_location() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let project = Store::open(&path).unwrap().create_project("토큰 승인 프로젝트").unwrap();
    let previous = Connection::open(&path).unwrap();
    previous.execute_batch("DROP TABLE backup_api_tokens; PRAGMA user_version=39;").unwrap();
    drop(previous);

    let store = Store::open_existing(&path).unwrap();
    let issued = store.issue_backup_token(&project.id, &[BackupScope::Read], 3600).unwrap();
    assert!(store.authenticate_backup_token(issued.credential()).unwrap().is_some());
    let backup = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path())
        .find(|file| file.file_name().unwrap().to_string_lossy().starts_with("workspace.sqlite.v39-")).unwrap();
    let backup = Connection::open(backup).unwrap();
    assert_eq!(backup.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 39);

    let copied = dir.path().join("copied.sqlite");
    Connection::open(&path).unwrap().backup(rusqlite::DatabaseName::Main, &copied, None).unwrap();
    let copied = Store::open_existing(copied).unwrap();
    assert!(copied.authenticate_backup_token(issued.credential()).unwrap().is_none());
    assert!(copied.list_backup_tokens().unwrap().is_empty());
    store.archive_project(&project.id).unwrap();
    assert!(store.authenticate_backup_token(issued.credential()).unwrap().is_none());
}

#[test]
fn v21_workspaces_gain_backup_plans_after_a_verified_snapshot() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존 프로젝트").unwrap();
    drop(store);
    let old = Connection::open(&path).unwrap();
    old.execute_batch("DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans; PRAGMA user_version=21;").unwrap();
    drop(old);

    let migrated = Store::open(&path).unwrap();
    assert_eq!(migrated.list_projects().unwrap(), [project]);
    let current = Connection::open(&path).unwrap();
    assert_eq!(current.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), CURRENT_WORKSPACE_VERSION);
    assert_eq!(current.query_row("SELECT count(*) FROM backup_plans", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
    let backup = std::fs::read_dir(dir.path()).unwrap().map(|entry| entry.unwrap().path())
        .find(|file| file.file_name().unwrap().to_string_lossy().starts_with("workspace.sqlite.v21-")).unwrap();
    let previous = Connection::open(backup).unwrap();
    assert_eq!(previous.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)).unwrap(), 21);
    assert_eq!(previous.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0)).unwrap(), "ok");
}

fn create_v1(path: &Path, conflict: bool) {
    let db = Connection::open(path).unwrap();
    db.execute_batch("CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL);
        CREATE TABLE profiles (id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            name TEXT NOT NULL, path TEXT NOT NULL, environment TEXT NOT NULL);
        INSERT INTO projects VALUES ('project-1', '보존할 프로젝트');
        INSERT INTO profiles VALUES ('profile-1', 'project-1', '연결', 'C:/example.sqlite', 'DEV');
        PRAGMA user_version=1;").unwrap();
    if conflict {
        db.execute_batch("CREATE VIEW audit_events AS SELECT 1 AS value;")
            .unwrap();
    }
}

fn backups(directory: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap().to_string_lossy().contains(".v1-"))
        .collect()
}

fn create_v2(path: &Path, conflict: bool) {
    create_v1(path, false);
    let db = Connection::open(path).unwrap();
    db.execute_batch("CREATE TABLE audit_events (id TEXT PRIMARY KEY, correlation_id TEXT NOT NULL, occurred_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), actor TEXT NOT NULL DEFAULT 'local', operation TEXT NOT NULL, project_id TEXT, profile_id TEXT, environment TEXT, object_name TEXT, outcome TEXT NOT NULL, policy TEXT NOT NULL DEFAULT 'local-workspace', affected_count INTEGER); INSERT INTO audit_events(id, correlation_id, operation, outcome) VALUES ('old-event', 'old-operation', 'project.create', 'succeeded'); PRAGMA user_version=2;").unwrap();
    if conflict {
        db.execute_batch("CREATE VIEW ssh_profiles AS SELECT 1 AS value;")
            .unwrap();
    }
}

fn v2_backups(directory: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap().to_string_lossy().contains(".v2-"))
        .collect()
}

fn create_v3(path: &Path, conflict: bool) {
    create_v2(path, false);
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "CREATE TABLE ssh_profiles (
            id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, username TEXT NOT NULL,
            environment TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
         INSERT INTO ssh_profiles VALUES ('ssh-1', 'project-1', 'saved SSH', 'server.example.com', 22, 'alice', 'PROD', 9);
         PRAGMA user_version=3;",
    ).unwrap();
    if conflict {
        db.execute_batch("CREATE VIEW project_archives AS SELECT 1 AS value;")
            .unwrap();
    }
}

fn v3_backup(directory: &Path) -> PathBuf {
    let mut backups = std::fs::read_dir(directory)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.file_name().unwrap().to_string_lossy().contains(".v3-"));
    let backup = backups.next().expect("a pre-migration v3 backup");
    assert!(backups.next().is_none());
    backup
}

#[test]
fn migration_keeps_a_verified_v1_backup_and_preserves_profiles() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v1(&path, false);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.list_projects().unwrap()[0].name, "보존할 프로젝트");
    assert_eq!(store.list_profiles("project-1").unwrap()[0].id, "profile-1");
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        CURRENT_WORKSPACE_VERSION
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM audit_events", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    let saved = backups(dir.path());
    assert_eq!(saved.len(), 1);
    let backup = Connection::open(&saved[0]).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        backup
            .query_row("SELECT name FROM projects", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "보존할 프로젝트"
    );
    assert_eq!(
        backup
            .query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    drop(db);
    Store::open(&path).unwrap();
    assert_eq!(
        backups(dir.path()).len(),
        1,
        "a current workspace must not make another migration backup"
    );
}

#[test]
fn version_two_migration_preserves_a_verified_backup_and_existing_history() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v2(&path, false);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.list_profiles("project-1").unwrap()[0].id, "profile-1");
    assert_eq!(
        store.list_audit_events(None).unwrap().events[0].id,
        "old-event"
    );
    assert!(store.list_ssh_profiles("project-1").unwrap().is_empty());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        CURRENT_WORKSPACE_VERSION
    );
    let saved = v2_backups(dir.path());
    assert_eq!(saved.len(), 1);
    let backup = Connection::open(&saved[0]).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        backup
            .query_row("SELECT id FROM audit_events", [], |row| row
                .get::<_, String>(0))
            .unwrap(),
        "old-event"
    );
    assert_eq!(
        backup
            .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        backup
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='ssh_profiles'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn version_three_migration_preserves_ssh_and_adds_project_archives() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    create_v3(&path, false);
    let store = Store::open(&path).unwrap();
    assert_eq!(store.list_projects().unwrap()[0].id, "project-1");
    let ssh = store.ssh_profile("ssh-1").unwrap();
    assert_eq!((ssh.revision, ssh.environment.as_str()), (9, "PROD"));
    assert_eq!(
        store.list_audit_events(None).unwrap().events[0].id,
        "old-event"
    );
    store.archive_project("project-1").unwrap();
    assert!(store.list_projects().unwrap().is_empty());
    assert_eq!(store.list_archived_projects().unwrap()[0].id, "project-1");
    let backup = Connection::open(v3_backup(directory.path())).unwrap();
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        3
    );
    assert_eq!(
        backup
            .query_row(
                "SELECT revision FROM ssh_profiles WHERE id='ssh-1'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        9
    );
    assert_eq!(
        backup
            .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
}

#[test]
fn failed_archive_migration_preserves_version_three_and_its_backup() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    create_v3(&path, true);
    assert!(Store::open(&path).is_err());
    for file in [path, v3_backup(directory.path())] {
        let db = Connection::open(file).unwrap();
        assert_eq!(
            db.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            3
        );
        assert_eq!(
            db.query_row(
                "SELECT revision FROM ssh_profiles WHERE id='ssh-1'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
            9
        );
        assert_eq!(
            db.query_row(
                "SELECT type FROM sqlite_schema WHERE name='project_archives'",
                [],
                |row| row.get::<_, String>(0)
            )
            .unwrap(),
            "view"
        );
    }
}

#[test]
fn version_four_migration_backs_up_the_previous_format_before_adding_resume() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    create_v3(&path, false);
    Connection::open(&path).unwrap().execute_batch(
        "CREATE TABLE project_archives (project_id TEXT PRIMARY KEY REFERENCES projects(id), archived_at TEXT NOT NULL);
         INSERT INTO project_archives VALUES ('project-1', '2026-11-20T00:00:00Z');
         PRAGMA user_version=4;",
    ).unwrap();
    let store = Store::open(&path).unwrap();
    assert_eq!(store.workspace_resume().unwrap().revision, 0);
    assert_eq!(store.list_archived_projects().unwrap()[0].id, "project-1");
    let backup_path = std::fs::read_dir(directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap().to_string_lossy().contains(".v4-"))
        .unwrap();
    let backup = Connection::open(backup_path).unwrap();
    assert_eq!(
        backup
            .query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        4
    );
    assert_eq!(
        backup
            .query_row("PRAGMA integrity_check", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "ok"
    );
    assert_eq!(
        backup
            .query_row(
                "SELECT count(*) FROM sqlite_schema WHERE name='workspace_resume'",
                [],
                |row| row.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}

#[test]
fn version_five_migration_preserves_workspace_resume_and_creates_sftp_profiles() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("existing").unwrap();
    store.save_workspace_resume(0, WorkspaceResume {
        project_id: Some(project.id.clone()), profile_id: None, explorer_open: true,
        database_selection: None, terminal_selection: None, sftp_selection: None, rdp_selection: None, sql_tabs: None,
        layout: ResumeLayout::Tool { tool: ResumeTool::Files },
    }).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE dictionary_runs; DROP TABLE dictionary_plans; DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans; DROP TABLE sql_parameter_sets; DROP TABLE table_query_presets; DROP TABLE workspace_favorites; DROP TABLE workspace_group_members; DROP TABLE workspace_sql_scripts; DROP TABLE native_db_profiles; DROP TABLE mysql_profiles; DROP TABLE redis_profiles; DROP TABLE postgres_sqlite_transfer_profiles; DROP TABLE postgres_profiles; DROP TABLE ssh_tunnels; DROP TABLE sql_templates; DROP TABLE sftp_sync_profiles; PRAGMA user_version=5;").unwrap();
    drop(db);

    let migrated = Store::open(&path).unwrap();
    let resume = migrated.workspace_resume().unwrap();
    assert_eq!(resume.revision, 1);
    assert_eq!(resume.state.unwrap().project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(migrated.list_projects().unwrap(), vec![project]);
    let db = Connection::open(&path).unwrap();
    assert_eq!(db.query_row("SELECT count(*) FROM sftp_sync_profiles", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
    let backup_path = std::fs::read_dir(directory.path()).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap().to_string_lossy().contains(".v5-")).unwrap();
    let backup = Connection::open(backup_path).unwrap();
    assert_eq!(backup.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 5);
}

#[test]
fn version_sixty_two_migration_preserves_the_previous_workspace_layout() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Migration").unwrap();
    let state = WorkspaceResume {
        project_id: Some(project.id), profile_id: None, explorer_open: false,
        layout: ResumeLayout::Tool { tool: ResumeTool::Files }, database_selection: None, terminal_selection: None, sftp_selection: None, rdp_selection: None, sql_tabs: None,
    };
    store.save_workspace_resume(0, state.clone()).unwrap();
    Connection::open(&path).unwrap().execute_batch(
        "ALTER TABLE workspace_resume DROP COLUMN database_selection;
         ALTER TABLE workspace_resume DROP COLUMN terminal_selection;
         ALTER TABLE workspace_resume DROP COLUMN sftp_selection;
         ALTER TABLE workspace_resume DROP COLUMN rdp_selection;
         ALTER TABLE workspace_resume DROP COLUMN sql_tabs; PRAGMA user_version=62;",
    ).unwrap();

    let migrated = Store::open(&path).unwrap().workspace_resume().unwrap();
    assert_eq!(migrated.revision, 1);
    assert_eq!(migrated.state, Some(state));
    let backup_path = std::fs::read_dir(directory.path()).unwrap().map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap().to_string_lossy().contains(".v62-")).unwrap();
    let backup = Connection::open(backup_path).unwrap();
    assert_eq!(backup.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 62);
    assert!(backup.prepare("SELECT database_selection FROM workspace_resume").is_err());
    assert!(backup.prepare("SELECT terminal_selection FROM workspace_resume").is_err());
}

#[test]
fn version_sixty_four_migration_retains_saved_terminal_tabs() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let state = WorkspaceResume {
        project_id: None, profile_id: None, explorer_open: true,
        layout: ResumeLayout::Tool { tool: ResumeTool::Terminal }, database_selection: None, sftp_selection: None, rdp_selection: None, sql_tabs: None,
        terminal_selection: Some(ResumeTerminalSelection { active_number: Some(1), grid: None, tabs: vec![ResumeTerminalTab {
            number: 1, pinned: true, launch: ResumeTerminalLaunch::Local { shell: ResumeLocalShell::Cmd },
        }] }),
    };
    store.save_workspace_resume(0, state.clone()).unwrap();
    Connection::open(&path).unwrap().execute_batch(
        "ALTER TABLE workspace_resume DROP COLUMN sftp_selection;
         ALTER TABLE workspace_resume DROP COLUMN rdp_selection;
         ALTER TABLE workspace_resume DROP COLUMN sql_tabs; PRAGMA user_version=64;",
    ).unwrap();
    assert_eq!(Store::open(&path).unwrap().workspace_resume().unwrap().state, Some(state));
}

#[test]
fn version_sixty_five_migration_retains_saved_sftp_connections() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("File project").unwrap();
    let profile = store.create_ssh_profile(&project.id, SshProfileInput {
        name: "File server".into(), host: "127.0.0.1".into(), port: 22, username: "operator".into(), environment: "DEV".into(),
    }).unwrap();
    let state = WorkspaceResume {
        project_id: Some(project.id.clone()), profile_id: None, explorer_open: true,
        layout: ResumeLayout::Tool { tool: ResumeTool::Files }, database_selection: None, terminal_selection: None, rdp_selection: None, sql_tabs: None,
        sftp_selection: Some(ResumeSftpSelection { project_id: project.id, profile_id: profile.id, name: profile.name, hop_ids: vec![] }),
    };
    store.save_workspace_resume(0, state.clone()).unwrap();
    Connection::open(&path).unwrap().execute_batch(
        "ALTER TABLE workspace_resume DROP COLUMN rdp_selection;
         ALTER TABLE workspace_resume DROP COLUMN sql_tabs; PRAGMA user_version=65;",
    ).unwrap();
    assert_eq!(Store::open(&path).unwrap().workspace_resume().unwrap().state, Some(state));
}

#[test]
fn version_six_migration_preserves_existing_tables_before_adding_templates() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존 프로젝트").unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE dictionary_runs; DROP TABLE dictionary_plans; DROP TABLE backup_artifacts; DROP TABLE backup_runs; DROP TABLE backup_plans; DROP TABLE sql_parameter_sets; DROP TABLE table_query_presets; DROP TABLE workspace_favorites; DROP TABLE workspace_group_members; DROP TABLE workspace_sql_scripts; DROP TABLE native_db_profiles; DROP TABLE mysql_profiles; DROP TABLE redis_profiles; DROP TABLE postgres_sqlite_transfer_profiles; DROP TABLE postgres_profiles; DROP TABLE ssh_tunnels; DROP TABLE sql_templates; PRAGMA user_version=6;").unwrap();
    drop(db);
    let migrated = Store::open(&path).unwrap();
    assert_eq!(migrated.list_projects().unwrap(), vec![project.clone()]);
    assert!(migrated.list_sql_templates(&project.id).unwrap().is_empty());
    let backup_path = std::fs::read_dir(directory.path()).unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap().to_string_lossy().contains(".v6-")).unwrap();
    let backup = Connection::open(backup_path).unwrap();
    assert_eq!(backup.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0)).unwrap(), 6);
    assert_eq!(backup.query_row("SELECT count(*) FROM sqlite_schema WHERE name = 'sftp_sync_profiles'", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    assert_eq!(backup.query_row("SELECT count(*) FROM sqlite_schema WHERE name = 'sql_templates'", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn failed_version_two_migration_leaves_original_and_backup_unchanged() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v2(&path, true);
    assert!(Store::open(&path).is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
    assert_eq!(
        db.query_row(
            "SELECT type FROM sqlite_schema WHERE name='ssh_profiles'",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "view"
    );
    assert_eq!(
        db.query_row("SELECT id FROM audit_events", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "old-event"
    );
    let saved = v2_backups(dir.path());
    assert_eq!(saved.len(), 1);
    let backup = Connection::open(&saved[0]).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
}

#[test]
fn failed_migration_preserves_original_and_verified_backup() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v1(&path, true);
    assert!(Store::open(&path).is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT name FROM projects", [], |r| r.get::<_, String>(0))
            .unwrap(),
        "보존할 프로젝트"
    );
    assert_eq!(
        db.query_row(
            "SELECT type FROM sqlite_schema WHERE name='audit_events'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "view"
    );
    let saved = backups(dir.path());
    assert_eq!(saved.len(), 1);
    let backup = Connection::open(&saved[0]).unwrap();
    assert_eq!(
        backup
            .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}

#[test]
fn nonempty_unversioned_database_is_not_initialized() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    Connection::open(&path)
        .unwrap()
        .execute_batch(
            "CREATE TABLE foreign_data (value TEXT); INSERT INTO foreign_data VALUES ('keep')",
        )
        .unwrap();
    assert!(Store::open(&path).is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT value FROM foreign_data", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "keep"
    );
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn concurrent_initialization_does_not_clobber_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                Store::open(path).map(|_| ())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    Store::open(path)
        .unwrap()
        .create_project("after race")
        .unwrap();
}

#[test]
fn concurrent_migrations_only_publish_version_one_backups() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v1(&path, false);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                Store::open(path).map(|_| ())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    let saved = backups(dir.path());
    assert!(!saved.is_empty());
    for path in saved {
        let backup = Connection::open(path).unwrap();
        assert_eq!(
            backup
                .pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
    }
    assert_eq!(
        Store::open(path).unwrap().list_projects().unwrap()[0].id,
        "project-1"
    );
}

#[test]
fn concurrent_version_two_migrations_keep_only_version_two_backups() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    create_v2(&path, false);
    let barrier = std::sync::Arc::new(std::sync::Barrier::new(2));
    let workers: Vec<_> = (0..2)
        .map(|_| {
            let path = path.clone();
            let barrier = barrier.clone();
            std::thread::spawn(move || {
                barrier.wait();
                Store::open(path).map(|_| ())
            })
        })
        .collect();
    for worker in workers {
        worker.join().unwrap().unwrap();
    }
    let saved = v2_backups(dir.path());
    assert!(!saved.is_empty());
    for path in saved {
        let backup = Connection::open(path).unwrap();
        assert_eq!(
            backup
                .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }
    assert_eq!(
        Store::open(path)
            .unwrap()
            .list_audit_events(None)
            .unwrap()
            .events[0]
            .id,
        "old-event"
    );
}

use rusqlite::{params, Connection};
use stackport_core::{
    backup_schedule::BackupCalendar,
    dictionary_schedule::{DictionaryCadence, DictionaryEngine, DictionaryPlanSettings},
    ModelDictionaryFormat, MysqlSettings, PostgresProfileInput, Store,
};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

struct Fixture {
    _root: tempfile::TempDir,
    directory: PathBuf,
    workspace: PathBuf,
    source: PathBuf,
    project: String,
    profile: String,
    store: Store,
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

impl Fixture {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("source.sqlite");
        Connection::open(&source).unwrap().execute_batch("CREATE TABLE orders(id INTEGER PRIMARY KEY, note TEXT NOT NULL);
            INSERT INTO orders VALUES(9, 'omitted data'); CREATE VIEW recent AS SELECT id FROM orders;").unwrap();
        let workspace = root.path().join("workspace.sqlite");
        let directory = root.path().join("documents");
        fs::create_dir(&directory).unwrap();
        let store = Store::open(&workspace).unwrap();
        let project = store.create_project("Scheduled dictionary").unwrap().id;
        let profile = store
            .create_sqlite_profile(&project, "Schema", &source.to_string_lossy(), "DEV")
            .unwrap()
            .id;
        Self {
            _root: root,
            directory,
            workspace,
            source,
            project,
            profile,
            store,
        }
    }

    fn settings(
        &self,
        format: ModelDictionaryFormat,
        cadence: DictionaryCadence,
    ) -> DictionaryPlanSettings {
        DictionaryPlanSettings {
            name: "Orders".into(),
            object: Some("orders".into()),
            directory: self.directory.to_str().unwrap().into(),
            format,
            cadence,
        }
    }

    fn set_due(&self, id: &str, due: i64) {
        Connection::open(&self.workspace)
            .unwrap()
            .execute(
                "UPDATE dictionary_plans SET next_at=?1 WHERE id=?2",
                params![due, id],
            )
            .unwrap();
    }
}

#[test]
fn schedules_survive_restart_coalesce_overdue_runs_and_read_current_schema() {
    let fixture = Fixture::new();
    let planned = fixture
        .store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Csv,
                DictionaryCadence::Interval {
                    start_at: now() + 120,
                    minutes: 1,
                },
            ),
        )
        .unwrap();
    Connection::open(&fixture.source)
        .unwrap()
        .execute_batch("ALTER TABLE orders ADD COLUMN created_at TEXT DEFAULT 'today';")
        .unwrap();
    let due = now() - 185;
    fixture.set_due(&planned.id, due);
    let store = Store::open_existing(&fixture.workspace).unwrap();
    let run = store
        .run_due_dictionary(|_| panic!("CSV must skip PDF rendering"))
        .unwrap()
        .unwrap();
    assert_eq!(run.status, "succeeded");
    assert_eq!(run.scheduled_at, Some(due));
    assert_eq!(run.objects, Some(1));
    let csv = fs::read_to_string(&run.path).unwrap();
    assert!(csv.contains("created_at") && csv.contains("today"));
    assert!(!csv.contains("recent") && !csv.contains("omitted data"));
    assert_eq!(store.dictionary_runs(&planned.id).unwrap()[0].id, run.id);
    assert!(
        store.sqlite_dictionary_plans(&fixture.profile).unwrap()[0]
            .next_at
            .unwrap()
            > now()
    );
    assert!(store
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .is_none());
    assert_eq!(fs::read_dir(&fixture.directory).unwrap().count(), 1);
}

#[test]
fn publication_respects_cancellation_active_worker_and_pause_revision() {
    let fixture = Fixture::new();
    let planned = fixture
        .store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Pdf,
                DictionaryCadence::Once {
                    start_at: now() + 120,
                },
            ),
        )
        .unwrap();
    fixture.set_due(&planned.id, now() - 1);
    for pause in [false, true] {
        let (started, executing) = mpsc::channel();
        let (resume, resumed) = mpsc::channel();
        let store = fixture.store.clone();
        let id = planned.id.clone();
        let job = std::thread::spawn(move || {
            store
                .run_sqlite_dictionary_plan(&id, planned.revision, |html| {
                    assert!(html.contains("orders"));
                    started.send(()).unwrap();
                    resumed.recv_timeout(Duration::from_secs(10)).unwrap();
                    Ok(b"%PDF-fixture".to_vec())
                })
                .unwrap()
        });
        executing.recv_timeout(Duration::from_secs(10)).unwrap();
        assert!(fixture
            .store
            .run_due_dictionary(|_| unreachable!())
            .unwrap()
            .is_none());
        let run = fixture
            .store
            .dictionary_runs(&planned.id)
            .unwrap()
            .remove(0);
        assert_eq!(run.status, "running");
        if pause {
            fixture
                .store
                .pause_dictionary_plan(&planned.id, planned.revision)
                .unwrap();
        } else {
            assert!(fixture.store.cancel_dictionary_run(&run.id).unwrap());
        }
        resume.send(()).unwrap();
        assert_eq!(job.join().unwrap().status, "cancelled");
        assert!(!Path::new(&run.path).exists());
        assert_eq!(fs::read_dir(&fixture.directory).unwrap().count(), 0);
    }
    assert!(fixture
        .store
        .run_sqlite_dictionary_plan(&planned.id, planned.revision, |_| unreachable!())
        .is_err());
}

#[test]
fn one_shot_failure_and_archived_or_copied_workspaces_do_not_publish() {
    let fixture = Fixture::new();
    let planned = fixture
        .store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Html,
                DictionaryCadence::Once {
                    start_at: now() + 120,
                },
            ),
        )
        .unwrap();
    fixture.set_due(&planned.id, now() - 1);
    let copy = fixture.workspace.with_file_name("copy.sqlite");
    Connection::open(&fixture.workspace)
        .unwrap()
        .execute("VACUUM INTO ?1", [copy.to_str().unwrap()])
        .unwrap();
    let copied = Store::open_existing(copy).unwrap();
    assert!(copied.sqlite_dictionary_plans(&fixture.profile).unwrap()[0].requires_review);
    assert!(copied
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .is_none());
    assert!(copied
        .run_sqlite_dictionary_plan(&planned.id, planned.revision, |_| unreachable!())
        .is_err());
    fixture.store.archive_project(&fixture.project).unwrap();
    assert!(fixture
        .store
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .is_none());
    assert!(fixture
        .store
        .dictionary_runs(&planned.id)
        .unwrap()
        .is_empty());
    fixture.store.unarchive_project(&fixture.project).unwrap();
    fs::remove_dir(&fixture.directory).unwrap();
    let run = fixture
        .store
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .unwrap();
    assert_eq!(run.status, "failed");
    assert!(run.message.unwrap().contains("폴더"));
    assert!(fixture
        .store
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .is_none());
}

#[test]
fn version_73_migration_preserves_profiles_and_the_worker_recovers_interrupted_runs() {
    let fixture = Fixture::new();
    let db = Connection::open(&fixture.workspace).unwrap();
    db.execute_batch(
        "DROP TABLE dictionary_runs; DROP TABLE dictionary_plans; PRAGMA user_version=73;",
    )
    .unwrap();
    drop(db);
    let store = Store::open_existing(&fixture.workspace).unwrap();
    assert!(store
        .sqlite_dictionary_plans(&fixture.profile)
        .unwrap()
        .is_empty());
    let plan = store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Markdown,
                DictionaryCadence::Once {
                    start_at: now() + 120,
                },
            ),
        )
        .unwrap();
    let db = Connection::open(&fixture.workspace).unwrap();
    db.execute("INSERT INTO dictionary_runs(id,plan_id,workspace_path,started_at,status,path)
        SELECT 'previous-worker',id,workspace_path,?1,'running','unconfirmed.md' FROM dictionary_plans WHERE id=?2",
        params![now() - 60, plan.id]).unwrap();
    assert!(store
        .run_due_dictionary(|_| unreachable!())
        .unwrap()
        .is_none());
    let run = store.dictionary_runs(&plan.id).unwrap().remove(0);
    assert_eq!(run.status, "interrupted");
    assert!(run.finished_at.is_some());
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        76
    );
}

#[test]
fn cron_exclusions_and_existing_output_paths_are_preserved() {
    let fixture = Fixture::new();
    let excluded_at = now();
    let today = cronexpr::jiff::Timestamp::from_second(excluded_at)
        .unwrap()
        .strftime("%Y-%m-%d")
        .to_string();
    let calendar: BackupCalendar = serde_json::from_value(serde_json::json!({
        "expression": "* * * * *", "time_zone": "UTC", "excluded_dates": [today],
    }))
    .unwrap();
    let planned = fixture
        .store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Pdf,
                DictionaryCadence::Calendar { calendar },
            ),
        )
        .unwrap();
    fixture.set_due(&planned.id, excluded_at);
    let run = fixture
        .store
        .run_due_dictionary(|_| panic!("an excluded occurrence cannot render"))
        .unwrap()
        .unwrap();
    assert_eq!(run.status, "skipped");
    assert!(run.path.is_empty());
    let next_at = fixture
        .store
        .sqlite_dictionary_plans(&fixture.profile)
        .unwrap()[0]
        .next_at;
    let run = fixture
        .store
        .run_sqlite_dictionary_plan(&planned.id, planned.revision, |_| {
            let running = fixture
                .store
                .dictionary_runs(&planned.id)
                .unwrap()
                .remove(0);
            fs::write(&running.path, b"preexisting document").unwrap();
            Ok(b"%PDF-fixture".to_vec())
        })
        .unwrap();
    assert_eq!(run.status, "failed");
    assert_eq!(fs::read(&run.path).unwrap(), b"preexisting document");
    assert_eq!(
        fixture
            .store
            .sqlite_dictionary_plans(&fixture.profile)
            .unwrap()[0]
            .next_at,
        next_at
    );
}

#[test]
fn version_74_migration_keeps_sqlite_reservations_and_existing_results() {
    let fixture = Fixture::new();
    let plan = fixture
        .store
        .save_sqlite_dictionary_plan(
            &fixture.profile,
            None,
            fixture.settings(
                ModelDictionaryFormat::Html,
                DictionaryCadence::Once {
                    start_at: now() + 120,
                },
            ),
        )
        .unwrap();
    let run = fixture
        .store
        .run_sqlite_dictionary_plan(&plan.id, plan.revision, |_| unreachable!())
        .unwrap();
    let db = Connection::open(&fixture.workspace).unwrap();
    db.execute_batch("CREATE TEMP TABLE saved_plans AS SELECT id,profile_id,revision,workspace_path,source_path,environment,settings,next_at FROM dictionary_plans;
        CREATE TEMP TABLE saved_runs AS SELECT * FROM dictionary_runs;
        DROP TABLE dictionary_runs; DROP TABLE dictionary_plans;
        CREATE TABLE dictionary_plans (id TEXT PRIMARY KEY NOT NULL, profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL, workspace_path TEXT NOT NULL, source_path TEXT NOT NULL, environment TEXT NOT NULL, settings TEXT NOT NULL, next_at INTEGER);
        CREATE INDEX dictionary_plans_next ON dictionary_plans(workspace_path,next_at) WHERE next_at IS NOT NULL;
        CREATE INDEX dictionary_plans_profile ON dictionary_plans(profile_id);
        CREATE TABLE dictionary_runs (id TEXT PRIMARY KEY NOT NULL, plan_id TEXT NOT NULL REFERENCES dictionary_plans(id) ON DELETE CASCADE,
            workspace_path TEXT NOT NULL, scheduled_at INTEGER, started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL,
            cancel_requested INTEGER NOT NULL DEFAULT 0, path TEXT NOT NULL, objects INTEGER, size_bytes INTEGER, message TEXT);
        CREATE INDEX dictionary_runs_plan ON dictionary_runs(plan_id,started_at DESC);
        CREATE UNIQUE INDEX dictionary_runs_in_progress ON dictionary_runs(workspace_path) WHERE status='running';
        INSERT INTO dictionary_plans SELECT * FROM saved_plans; INSERT INTO dictionary_runs SELECT * FROM saved_runs;
        PRAGMA user_version=74;").unwrap();
    drop(db);
    let store = Store::open_existing(&fixture.workspace).unwrap();
    let migrated = store
        .sqlite_dictionary_plans(&fixture.profile)
        .unwrap()
        .remove(0);
    assert_eq!(
        (migrated.id, migrated.revision, migrated.next_at),
        (plan.id.clone(), plan.revision, plan.next_at)
    );
    assert!(!migrated.requires_review);
    let history = store.dictionary_runs(&plan.id).unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(
        (&history[0].id, &history[0].path, history[0].status.as_str()),
        (&run.id, &run.path, "succeeded")
    );
    assert!(Path::new(&run.path).is_file());
}

#[test]
fn version_75_migration_preserves_network_scopes_and_run_history() {
    let fixture = Fixture::new();
    let postgres = fixture
        .store
        .create_postgres_profile(
            &fixture.project,
            PostgresProfileInput {
                name: "PostgreSQL".into(),
                host: "localhost".into(),
                port: 5432,
                database: "postgres".into(),
                username: "reader".into(),
                environment: "DEV".into(),
                ca_path: None,
            },
        )
        .unwrap();
    let mysql = fixture
        .store
        .create_mysql_profile(
            &fixture.project,
            MysqlSettings {
                name: "MySQL".into(),
                host: "localhost".into(),
                port: 3306,
                database: Some("orders".into()),
                username: "reader".into(),
                environment: "DEV".into(),
                tls: false,
                ca_path: None,
                client_certificate_path: None,
                client_key_path: None,
            },
        )
        .unwrap();
    let first = now() + 300;
    let settings = fixture.settings(
        ModelDictionaryFormat::Html,
        DictionaryCadence::Once { start_at: first },
    );
    let plan = fixture
        .store
        .save_sqlite_dictionary_plan(&fixture.profile, None, settings.clone())
        .unwrap();
    let run = fixture
        .store
        .run_sqlite_dictionary_plan(&plan.id, plan.revision, |_| unreachable!())
        .unwrap();
    let db = Connection::open(&fixture.workspace).unwrap();
    let run_schema: String = db
        .query_row(
            "SELECT sql FROM sqlite_schema WHERE name='dictionary_runs'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    db.execute_batch("CREATE TEMP TABLE saved_plans AS
            SELECT rowid AS original_order,id,profile_id,sqlite_profile_id,postgres_profile_id,mysql_profile_id,
                revision,workspace_path,source_path,source_revision,scope,environment,settings,next_at FROM dictionary_plans;
        CREATE TEMP TABLE saved_runs AS SELECT rowid AS original_order,* FROM dictionary_runs;
        DROP TABLE dictionary_runs; DROP TABLE dictionary_plans;
        CREATE TABLE dictionary_plans (
            id TEXT PRIMARY KEY NOT NULL, profile_id TEXT NOT NULL,
            sqlite_profile_id TEXT REFERENCES profiles(id) ON DELETE CASCADE,
            postgres_profile_id TEXT REFERENCES postgres_profiles(id) ON DELETE CASCADE,
            mysql_profile_id TEXT REFERENCES mysql_profiles(id) ON DELETE CASCADE,
            revision INTEGER NOT NULL, workspace_path TEXT NOT NULL, source_path TEXT NOT NULL,
            source_revision INTEGER, scope TEXT NOT NULL, environment TEXT NOT NULL, settings TEXT NOT NULL, next_at INTEGER);
        CREATE INDEX dictionary_plans_next ON dictionary_plans(workspace_path,next_at) WHERE next_at IS NOT NULL;
        CREATE INDEX dictionary_plans_profile ON dictionary_plans(profile_id);
        INSERT INTO dictionary_plans (rowid,id,profile_id,sqlite_profile_id,postgres_profile_id,mysql_profile_id,
            revision,workspace_path,source_path,source_revision,scope,environment,settings,next_at) SELECT * FROM saved_plans;
        PRAGMA user_version=75;").unwrap();
    db.execute_batch(&run_schema).unwrap();
    db.execute_batch("CREATE INDEX dictionary_runs_plan ON dictionary_runs(plan_id,started_at DESC);
        CREATE UNIQUE INDEX dictionary_runs_in_progress ON dictionary_runs(workspace_path) WHERE status='running';
        INSERT INTO dictionary_runs (rowid,id,plan_id,workspace_path,scheduled_at,started_at,finished_at,status,cancel_requested,path,objects,size_bytes,message)
            SELECT * FROM saved_runs;").unwrap();
    let workspace: String = db
        .query_row("SELECT workspace_path FROM dictionary_plans", [], |row| {
            row.get(0)
        })
        .unwrap();
    let settings = serde_json::to_string(&settings).unwrap();
    let cases = [
        (
            DictionaryEngine::Postgres,
            "pg-plan",
            &postgres.id,
            postgres.revision,
            "reporting",
            r#"{"engine":"postgres","schema":"reporting","tunnel":null}"#,
        ),
        (
            DictionaryEngine::Mysql,
            "mysql-plan",
            &mysql.id,
            mysql.revision,
            "orders",
            r#"{"engine":"mysql","database":"orders","tunnel":null}"#,
        ),
    ];
    for (engine, id, profile, revision, _, scope) in cases {
        db.execute("INSERT INTO dictionary_plans (id,profile_id,postgres_profile_id,mysql_profile_id,revision,
                workspace_path,source_path,source_revision,scope,environment,settings,next_at)
                VALUES (?1,?2,?3,?4,4,?5,'',?6,?7,'DEV',?8,?9)",
            params![id, profile, (engine == DictionaryEngine::Postgres).then_some(profile),
                (engine == DictionaryEngine::Mysql).then_some(profile), workspace, revision, scope, settings, first]).unwrap();
        db.execute("INSERT INTO dictionary_runs (id,plan_id,workspace_path,started_at,finished_at,status,path,message)
                VALUES (?1,?2,?3,?4,?4,'failed','', 'fixture error')",
            params![format!("{id}-run"), id, workspace, now()]).unwrap();
    }
    drop(db);
    let store = Store::open_existing(&fixture.workspace).unwrap();
    for (engine, id, profile, _, scope, _) in cases {
        let saved = store.dictionary_plans(engine, profile).unwrap().remove(0);
        assert_eq!(
            (saved.id.as_str(), saved.revision, saved.next_at),
            (id, 4, Some(first))
        );
        assert_eq!(saved.scope_name.as_deref(), Some(scope));
        assert!(!saved.requires_review);
        let history = store.dictionary_runs(id).unwrap().remove(0);
        assert_eq!(history.message.as_deref(), Some("fixture error"));
    }
    assert_eq!(store.dictionary_runs(&plan.id).unwrap()[0].id, run.id);
    assert!(Path::new(&run.path).is_file());
    let db = Connection::open(&fixture.workspace).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        0
    );
}

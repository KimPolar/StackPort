use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{backup_schedule::BackupPlanWrite, Store};
use std::{
    fs,
    path::Path,
    process::{Child, Command, Output, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

fn cli(directory: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_stackport-cli"));
    command.arg("--data-dir").arg(directory).args(args);
    command
}

fn result(output: Output, exit_code: i32) -> Value {
    assert_eq!(
        output.status.code(),
        Some(exit_code),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

struct Running(Option<Child>);

impl Running {
    fn finish(mut self) -> Output {
        let deadline = Instant::now() + Duration::from_secs(15);
        let child = self.0.as_mut().unwrap();
        while child.try_wait().unwrap().is_none() {
            assert!(
                Instant::now() < deadline,
                "the backup worker did not finish"
            );
            sleep(Duration::from_millis(50));
        }
        self.0.take().unwrap().wait_with_output().unwrap()
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[test]
fn missing_workspace_explains_how_to_select_existing_data_without_creating_anything() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("private-test-folder");
    let check = |directory: &Path, args: &[&str], code: &str| {
        let failed = cli(directory, args).output().unwrap();
        assert_eq!(failed.status.code(), Some(1));
        assert!(failed.stdout.is_empty());
        let message = String::from_utf8(failed.stderr).unwrap();
        assert!(message.contains(code), "{message}");
        assert!(message.contains("workspace.sqlite") && message.contains("--data-dir"));
        assert!(!message.contains("private-test-folder"));
    };
    check(&data, &["backup", "plans"], "WORKSPACE_NOT_FOUND");
    assert!(!data.exists());
    fs::create_dir(&data).unwrap();
    check(&data, &["backup", "history"], "WORKSPACE_NOT_FOUND");
    check(
        &data,
        &["backup", "batch", "preview", "--file", "absent.json"],
        "WORKSPACE_NOT_FOUND",
    );
    assert_eq!(fs::read_dir(&data).unwrap().count(), 0);
    let path = data.join("workspace.sqlite");
    fs::write(&path, []).unwrap();
    check(&data, &["backup", "plans"], "WORKSPACE_INVALID");
    check(&path, &["backup", "plans"], "WORKSPACE_NOT_DIRECTORY");
    assert_eq!(fs::metadata(&path).unwrap().len(), 0);
    fs::remove_file(&path).unwrap();
    fs::create_dir(&path).unwrap();
    check(&data, &["backup", "plans"], "WORKSPACE_INVALID");
    assert_eq!(fs::read_dir(path).unwrap().count(), 0);
}

#[test]
fn cli_and_desktop_store_share_runs_review_and_cancellation() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path().join("백업 작업 공간");
    let store = Store::open(data.join("workspace.sqlite")).unwrap();
    let project = store.create_project("CLI 프로젝트").unwrap();
    let source_path = root.path().join("source.sqlite");
    let source = Connection::open(&source_path).unwrap();
    source
        .execute_batch(
            "CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('verified copy');",
        )
        .unwrap();
    let destination = root.path().join("backups");
    fs::create_dir(&destination).unwrap();
    let profile = store
        .create_sqlite_profile(
            &project.id,
            "CLI 원본",
            source_path.to_str().unwrap(),
            "PROD",
        )
        .unwrap();
    let plan: BackupPlanWrite = serde_json::from_value(json!({
        "directory": destination, "prefix": "cli-fixture", "retention_days": 7, "timeout_seconds": 60
    })).unwrap();
    store.save_sqlite_backup_plan(&profile.id, plan).unwrap();

    let get = |args: &[&str], code| result(cli(&data, args).output().unwrap(), code);
    let plans = get(&["backup", "plans"], 0);
    assert_eq!(plans[0]["profile_id"], profile.id);
    assert_eq!(plans[0]["project_name"], "CLI 프로젝트");
    assert_eq!(plans[0]["environment"], "PROD");
    assert_eq!(plans[0]["revision"], 1);
    assert_eq!(plans[0]["requires_review"], false);
    for flags in [
        &["--revision", "1"][..],
        &["--revision", "2", "--confirm", "PROD"][..],
    ] {
        let mut args = vec!["backup", "run", profile.id.as_str()];
        args.extend(flags);
        let failure = cli(&data, &args).output().unwrap();
        assert_eq!(failure.status.code(), Some(1));
        assert!(failure.stdout.is_empty());
    }
    assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);

    let run_args = [
        "backup",
        "run",
        &profile.id,
        "--revision",
        "1",
        "--confirm",
        "PROD",
    ];
    let start = || {
        Running(Some(
            cli(&data, &run_args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        ))
    };
    let running_id = || {
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            let history = get(&["backup", "history", "--status", "running"], 0);
            if let Some(id) = history["entries"][0]["id"].as_str() {
                break id.to_owned();
            }
            assert!(Instant::now() < deadline, "the backup job did not start");
            sleep(Duration::from_millis(50));
        }
    };
    source
        .execute_batch("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;")
        .unwrap();
    let worker = start();
    let id = running_id();
    assert_eq!(get(&["backup", "status", &id], 0)["can_cancel"], true);
    assert_eq!(
        get(&["backup", "cancel", "other-profile", &id], 3)["requested"],
        false
    );
    assert_eq!(
        get(&["backup", "cancel", &profile.id, &id], 0)["requested"],
        true
    );
    let state = get(&["backup", "status", &id], 0);
    assert!(state["cancel_requested"] == true || state["status"] == "cancelled");
    assert!(!store.cancel_backup_plan_run(&profile.id, &id).unwrap());
    source.execute_batch("ROLLBACK").unwrap();
    let cancelled = result(worker.finish(), 1);
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(get(&["backup", "status", &id], 0)["status"], "cancelled");
    assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let interrupted = start();
    let interrupted_id = running_id();
    drop(interrupted);
    source.execute_batch("ROLLBACK").unwrap();
    assert_eq!(
        get(&["backup", "status", &interrupted_id], 0)["status"],
        "interrupted"
    );
    assert_eq!(
        get(&["backup", "cancel", &profile.id, &interrupted_id], 3)["requested"],
        false
    );

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let desktop_store = store.clone();
    let profile_id = profile.id.clone();
    let desktop = std::thread::spawn(move || {
        desktop_store
            .run_sqlite_backup_plan(&profile_id, 1)
            .unwrap()
    });
    let app_id = running_id();
    assert_eq!(
        get(&["backup", "cancel", &profile.id, &app_id], 0)["requested"],
        true
    );
    source.execute_batch("ROLLBACK").unwrap();
    assert_eq!(desktop.join().unwrap().status, "cancelled");
    assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);

    let completed = get(&run_args, 0);
    assert_eq!(completed["status"], "succeeded");
    assert!(completed["artifact"]["sha256"].as_str().is_some());
    let recovered = Connection::open(completed["path"].as_str().unwrap()).unwrap();
    let data: String = recovered
        .query_row("SELECT value FROM fixture", [], |row| row.get(0))
        .unwrap();
    assert_eq!(data, "verified copy");
}

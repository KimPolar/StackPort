use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{backup_schedule::BackupPlanWrite, Profile, Store};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Child, Command, Output, Stdio},
    thread::sleep,
    time::{Duration, Instant},
};

const WAIT: Duration = Duration::from_secs(15);

fn cli(root: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_stackport-cli"));
    command
        .arg("--data-dir")
        .arg(root)
        .args(["backup", "batch"])
        .args(args);
    command
}

fn result(output: Output, code: i32) -> Value {
    assert_eq!(
        output.status.code(),
        Some(code),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

struct Worker(Option<Child>);

impl Worker {
    fn spawn(root: &Path, args: &[&str]) -> Self {
        Self(Some(
            cli(root, args)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap(),
        ))
    }

    fn finish(mut self) -> Output {
        let deadline = Instant::now() + WAIT;
        let child = self.0.as_mut().unwrap();
        while child.try_wait().unwrap().is_none() {
            assert!(Instant::now() < deadline, "the batch worker did not finish");
            sleep(Duration::from_millis(50));
        }
        self.0.take().unwrap().wait_with_output().unwrap()
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        if let Some(child) = &mut self.0 {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn plan(root: &Path, store: &Store, name: &str, env: &str) -> (Profile, Connection, PathBuf) {
    let project = store.create_project(&format!("{name} 프로젝트")).unwrap();
    let path = root.join(format!("{name}.sqlite"));
    let connection = Connection::open(&path).unwrap();
    connection
        .execute_batch("CREATE TABLE data(value TEXT); INSERT INTO data VALUES ('batch fixture');")
        .unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, name, path.to_str().unwrap(), env)
        .unwrap();
    let output = root.join(format!("{name}-backup"));
    fs::create_dir(&output).unwrap();
    let request: BackupPlanWrite = serde_json::from_value(json!({
        "directory": output, "prefix": "batch-fixture", "retention_days": 7, "timeout_seconds": 60,
    }))
    .unwrap();
    store.save_sqlite_backup_plan(&profile.id, request).unwrap();
    (profile, connection, output)
}

#[test]
fn cli_batches_preserve_independent_results_and_stop_without_resuming() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (first, locked_source, first_output) = plan(root, &store, "첫 계획", "PROD");
    let (second, _, second_output) = plan(root, &store, "둘째 계획", "DEV");
    let manifest = root.join("승인된 배치.json");
    let input = |name: &str, second_id: &str, revision: i64| {
        let json = json!({ "name": name, "items": [
            { "profile_id": first.id, "revision": 1 }, { "profile_id": second_id, "revision": revision },
        ] });
        let mut bytes = vec![0xef, 0xbb, 0xbf];
        bytes.extend(serde_json::to_vec(&json).unwrap());
        fs::write(&manifest, bytes).unwrap();
    };
    let manifest = manifest.to_str().unwrap();
    let args = ["run", "--file", manifest, "--confirm", "PROD"];
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);

    input("검토할 배치", &second.id, 1);
    assert_eq!(
        cli(root, &args[..3]).output().unwrap().status.code(),
        Some(1)
    );
    input("중복 계획", &first.id, 1);
    assert_eq!(cli(root, &args).output().unwrap().status.code(), Some(1));
    input("오래된 계획", &second.id, 2);
    assert_eq!(cli(root, &args).output().unwrap().status.code(), Some(1));
    assert_eq!(
        execute(&["list"], 0)["entries"].as_array().unwrap().len(),
        0
    );
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 0);

    input("부분 성공", &second.id, 1);
    let missing = root.join("첫 계획 보관 폴더");
    fs::rename(&first_output, &missing).unwrap();
    let partial = execute(&args, 1);
    assert_eq!(partial["status"], "partial_success");
    assert_eq!(partial["succeeded_count"], 1);
    assert_eq!(partial["items"][0]["status"], "failed");
    assert_eq!(partial["items"][0]["profile_id"], first.id);
    assert_eq!(partial["items"][0]["plan_revision"], 1);
    assert_eq!(partial["items"][0]["project_name"], "첫 계획 프로젝트");
    assert_eq!(partial["items"][1]["status"], "succeeded");
    assert_eq!(partial["items"][1]["profile_id"], second.id);
    assert_ne!(partial["items"][0]["run_id"], partial["items"][1]["run_id"]);
    let copy = fs::read_dir(&second_output)
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let copy = Connection::open(copy).unwrap();
    assert_eq!(
        copy.query_row("SELECT value FROM data", [], |row| row.get::<_, String>(0))
            .unwrap(),
        "batch fixture"
    );
    drop(copy);
    fs::rename(missing, &first_output).unwrap();

    let running = || {
        let deadline = Instant::now() + WAIT;
        loop {
            let page = execute(&["list"], 0);
            if page["entries"][0]["status"] == "running" {
                let id = page["entries"][0]["id"].as_str().unwrap();
                let detail = execute(&["status", id], 0);
                if detail["items"][0]["status"] == "running" {
                    return detail;
                }
            }
            assert!(Instant::now() < deadline, "the first plan did not start");
            sleep(Duration::from_millis(50));
        }
    };
    input("중단할 배치", &second.id, 1);
    locked_source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &args);
    let active = running();
    assert_eq!(active["items"][1]["status"], "pending");
    let id = active["id"].as_str().unwrap();
    assert_eq!(execute(&["cancel", id], 0)["requested"], true);
    assert_eq!(execute(&["cancel", id], 3)["requested"], false);
    locked_source.execute_batch("ROLLBACK;").unwrap();
    let cancelled = result(worker.finish(), 1);
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["items"][0]["status"], "cancelled");
    assert_eq!(cancelled["items"][1]["status"], "skipped");
    assert!(cancelled["items"][1]["run_id"].is_null());

    input("프로세스 중지", &second.id, 1);
    locked_source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &args);
    let active = running();
    drop(worker);
    locked_source.execute_batch("ROLLBACK;").unwrap();
    let interrupted = execute(&["status", active["id"].as_str().unwrap()], 0);
    assert_eq!(interrupted["status"], "interrupted");
    assert_eq!(interrupted["items"][0]["status"], "interrupted");
    assert_eq!(interrupted["items"][1]["status"], "skipped");
    let child = store
        .automation_backup_status(active["items"][0]["run_id"].as_str().unwrap())
        .unwrap();
    assert_eq!(child.status, "interrupted");
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 1);
    assert!(!fs::read_dir(root).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .contains(".backup-batch-")));
}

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
    backup_command(root, "batch", args)
}

fn backup_command(root: &Path, group: &str, args: &[&str]) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_stackport-cli"));
    command
        .arg("--data-dir")
        .arg(root)
        .args(["backup", group])
        .args(args);
    command
}

#[test]
fn batch_templates_keep_version_history_and_require_local_review_after_import() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (first, _, first_output) = plan(root, &store, "운영 원본", "PROD");
    let (second, _, second_output) = plan(root, &store, "개발 원본", "DEV");
    let file = root.join("배치 입력.json");
    let write_input = |name: &str, heads: [(&Profile, i64); 2]| {
        let value = json!({ "name": name, "items": heads.map(|(profile, revision)| json!({ "profile_id": profile.id, "revision": revision })) });
        fs::write(&file, serde_json::to_vec(&value).unwrap()).unwrap();
    };
    let template = |args: &[&str]| backup_command(root, "template", args).output().unwrap();
    let run = |args: &[&str]| result(template(args), 0);
    let manifest = file.to_str().unwrap();
    write_input("업무 백업", [(&first, 1), (&second, 1)]);
    let v1 = run(&["save", "--file", manifest]);
    let id = v1["id"].as_str().unwrap();
    assert_eq!(v1["revision"], 1);
    assert_eq!(v1["reviewed"], true);
    assert_eq!(v1["definition"]["items"][0]["environment"], "PROD");
    write_input("다시 검토한 업무 백업", [(&second, 1), (&first, 1)]);
    let v2 = run(&["update", id, "--revision", "1", "--file", manifest]);
    assert_eq!(v2["revision"], 2);
    assert_eq!(
        template(&["update", id, "--revision", "1", "--file", manifest])
            .status
            .code(),
        Some(1)
    );
    let history = run(&["history", id]);
    assert_eq!(history[0]["revision"], 2);
    assert_eq!(history[1]["name"], "업무 백업");
    assert_eq!(
        run(&["show", id, "--revision", "1"])["definition"],
        v1["definition"]
    );
    let copy = run(&[
        "duplicate",
        id,
        "--revision",
        "1",
        "--name",
        "업무 백업 사본",
    ]);
    assert_ne!(copy["id"], v1["id"]);
    assert_eq!(copy["revision"], 1);
    assert_eq!(copy["definition"]["items"], v1["definition"]["items"]);

    let portable = root.join("템플릿 설정.json");
    let stdout = template(&["export", id, "--revision", "2"]);
    assert!(stdout.status.success());
    let exported: Value = serde_json::from_slice(&stdout.stdout).unwrap();
    assert_eq!(exported["format_version"], 1);
    assert_eq!(exported["items"][0]["profile_id"], second.id);
    run(&[
        "export",
        id,
        "--revision",
        "2",
        "--output",
        portable.to_str().unwrap(),
    ]);
    let disk = fs::read(&portable).unwrap();
    assert_eq!(serde_json::from_slice::<Value>(&disk).unwrap(), exported);
    assert!(store
        .export_backup_batch_template_file(id, 2, portable.to_str().unwrap())
        .is_err());
    assert_eq!(fs::read(&portable).unwrap(), disk);
    let imported = run(&["import", "--file", portable.to_str().unwrap()]);
    let imported_id = imported["id"].as_str().unwrap();
    assert_eq!(imported["reviewed"], false);
    assert_eq!(
        template(&["run", imported_id, "--revision", "1", "--confirm", "PROD"])
            .status
            .code(),
        Some(1)
    );
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 0);

    let changed: BackupPlanWrite = serde_json::from_value(json!({
        "revision": 1, "directory": first_output, "prefix": "reviewed-change", "retention_days": 7,
    }))
    .unwrap();
    store.save_sqlite_backup_plan(&first.id, changed).unwrap();
    assert_eq!(
        template(&["run", id, "--revision", "2", "--confirm", "PROD"])
            .status
            .code(),
        Some(1)
    );
    write_input("가져온 구성 검토", [(&second, 1), (&first, 2)]);
    let reviewed = run(&["update", imported_id, "--revision", "1", "--file", manifest]);
    assert_eq!(reviewed["reviewed"], true);
    assert_eq!(
        template(&["run", imported_id, "--revision", "2"])
            .status
            .code(),
        Some(1)
    );
    let batch = run(&["run", imported_id, "--revision", "2", "--confirm", "PROD"]);
    assert_eq!(batch["status"], "succeeded");
    assert_eq!(batch["items"][0]["profile_id"], second.id);
    assert_eq!(batch["items"][1]["plan_revision"], 2);
    assert_eq!(fs::read_dir(first_output).unwrap().count(), 1);
    assert_eq!(fs::read_dir(second_output).unwrap().count(), 1);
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

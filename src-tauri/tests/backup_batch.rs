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
        Self::start(cli(root, args))
    }

    fn start(mut command: Command) -> Self {
        Self(Some(
            command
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
fn batch_retries_confirmed_failures_before_releasing_dependencies() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let metadata = root.join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let (original, _, output) = plan(root, &store, "재시도 대상", "DEV");
    let (success, _, success_output) = plan(root, &store, "성공 분기", "DEV");
    let (failure, _, _) = plan(root, &store, "실패 분기", "DEV");
    let (independent, _, _) = plan(root, &store, "독립 단계", "DEV");
    store.save_sqlite_backup_plan(&original.id, serde_json::from_value(json!({
        "directory": output, "prefix": "retry-fixture", "retention_days": 7, "revision": 1,
        "retry_limit": 1, "retry_delay_minutes": 2,
    })).unwrap()).unwrap();
    let file = root.join("retry-batch.json");
    let input = file.to_str().unwrap();
    let manifest = json!({ "name": "재시도 확인", "retry_failed_steps": true, "max_parallelism": 2,
        "items": [
            { "profile_id": original.id, "revision": 2 },
            { "profile_id": success.id, "revision": 1, "depends_on": [original.id],
              "prefix": { "source": "previous_run", "profile_id": original.id } },
            { "profile_id": failure.id, "revision": 1, "on_failure_of": [original.id] },
            { "profile_id": independent.id, "revision": 1 },
        ] });
    let write = |value: &Value| fs::write(&file, serde_json::to_vec(value).unwrap()).unwrap();
    write(&manifest);
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    let preview = execute(&["preview", "--file", input], 0);
    assert_eq!(preview["steps"][0]["retry_limit"], 1);
    assert_eq!(preview["steps"][0]["retry_delay_minutes"], 2);
    let saved = result(backup_command(root, "template", &["save", "--file", input]).output().unwrap(), 0);
    assert_eq!(saved["definition"]["retry_failed_steps"], true);
    let unavailable = root.join("temporarily-away");
    let db = Connection::open(metadata).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let allow_next = |id: &str| {
        assert_eq!(db.execute("UPDATE backup_batch_items SET retry_at=1 WHERE batch_id=?1 AND position=0 AND retry_at IS NOT NULL", [id]).unwrap(), 1);
    };
    let awaiting = || {
        let expires = Instant::now() + WAIT;
        loop {
            let list = execute(&["list"], 0);
            if let Some(id) = list["entries"][0]["id"].as_str() {
                let current = execute(&["status", id], 0);
                let steps = current["items"].as_array().unwrap();
                if let Some(retry_at) = steps[0]["retry_at"].as_i64() {
                    if steps[3]["status"] == "succeeded" {
                        assert_eq!(current["status"], "running");
                        assert_eq!(steps[0]["status"], "pending");
                        assert_eq!(steps[0]["attempts"][0]["status"], "failed");
                        assert_eq!(retry_at - steps[0]["attempts"][0]["finished_at"].as_i64().unwrap(), 120);
                        assert_eq!(steps[1]["status"], "pending");
                        assert_eq!(steps[2]["status"], "pending");
                        return id.to_owned();
                    }
                }
            }
            assert!(Instant::now() < expires, "retry did not enter the recorded wait");
            sleep(Duration::from_millis(40));
        }
    };

    fs::rename(&output, &unavailable).unwrap();
    let worker = Worker::spawn(root, &["run", "--file", input]);
    let id = awaiting();
    fs::rename(&unavailable, &output).unwrap();
    allow_next(&id);
    let passed = result(worker.finish(), 0);
    let original_step = &passed["items"][0];
    assert_eq!(original_step["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(original_step["attempts"][1]["status"], "succeeded");
    assert_eq!(passed["items"][1]["effective_prefix"], original_step["attempts"][1]["run_id"]);
    assert_eq!(passed["items"][2]["branch_not_selected"], true);
    assert_eq!(fs::read_dir(&success_output).unwrap().count(), 1);

    fs::rename(&output, &unavailable).unwrap();
    let worker = Worker::spawn(root, &["run", "--file", input]);
    let id = awaiting();
    allow_next(&id);
    let failed = result(worker.finish(), 1);
    assert_eq!(failed["items"][0]["attempts"][1]["status"], "failed");
    assert!(failed["items"][0]["retry_at"].is_null());
    assert_eq!(failed["items"][1]["status"], "skipped");
    assert_eq!(failed["items"][2]["status"], "succeeded");

    let worker = Worker::spawn(root, &["run", "--file", input]);
    let id = awaiting();
    assert_eq!(execute(&["cancel", &id], 0)["requested"], true);
    let stopped = result(worker.finish(), 1);
    assert_eq!(stopped["items"][0]["attempts"].as_array().unwrap().len(), 1);
    assert!(stopped["items"][0]["retry_at"].is_null());
    assert_eq!(stopped["items"][0]["resumable"], false);
    assert_eq!(stopped["items"][2]["status"], "skipped");

    let worker = Worker::spawn(root, &["run", "--file", input]);
    let id = awaiting();
    drop(worker);
    let abandoned = execute(&["status", &id], 0);
    assert!(abandoned["items"][0]["retry_at"].is_null());
    assert_eq!(abandoned["items"][0]["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(abandoned["items"][0]["resumable"], false);

    let mut default_run = manifest;
    default_run.as_object_mut().unwrap().remove("retry_failed_steps");
    write(&default_run);
    let single_attempt = execute(&["run", "--file", input], 1);
    assert_eq!(single_attempt["items"][0]["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(single_attempt["items"][0]["retry_limit"], 0);
    assert_eq!(single_attempt["items"][2]["status"], "succeeded");
}

#[test]
fn batch_preview_uses_execution_order_and_never_writes_metadata_or_files() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let metadata = root.join("workspace.sqlite");
    let store = Store::open(&metadata).unwrap();
    let (first, _, first_output) = plan(root, &store, "원본", "PROD");
    let (second, _, second_output) = plan(root, &store, "후속", "DEV");
    let (third, _, third_output) = plan(root, &store, "실패 분기", "DEV");
    let file = root.join("preview.json");
    let input = file.to_str().unwrap();
    let definition = json!({ "name": "파일 이름 확인", "max_parallelism": 3,
        "variables": {"PREFIX": "preview-prefix", "UNUSED": "fixture-not-displayed"}, "items": [
            { "profile_id": second.id, "revision": 1, "depends_on": [first.id], "prefix": { "source": "previous_run", "profile_id": first.id } },
            { "profile_id": third.id, "revision": 1, "on_failure_of": [first.id] },
            { "profile_id": first.id, "revision": 1, "prefix": { "source": "variable", "name": "PREFIX" } },
        ] });
    let write = |value: &Value| fs::write(&file, serde_json::to_vec(value).unwrap()).unwrap();
    write(&definition);
    let before = fs::read(&metadata).unwrap();
    let preview = |args: &[&str]| cli(root, args).output().unwrap();
    let args = ["preview", "--file", input];
    let verified = result(preview(&args), 0);
    assert_eq!(verified["name"], "파일 이름 확인");
    assert_eq!(verified["requires_production_confirmation"], true);
    assert_eq!(verified["max_parallelism"], 3);
    assert_eq!(verified["workspace_limit"], 1);
    assert_eq!(verified["effective_parallelism"], 1);
    let steps = verified["steps"].as_array().unwrap();
    assert_eq!(steps.iter().map(|step| &step["profile_id"]).collect::<Vec<_>>(), [&json!(first.id), &json!(second.id), &json!(third.id)]);
    assert_eq!(steps[0]["timeout_seconds"], 60);
    assert_eq!(steps[0]["server_destination"], false);
    let first_example = Path::new(steps[0]["destination_example"].as_str().unwrap());
    assert_eq!(first_example.parent(), Some(first_output.canonicalize().unwrap().as_path()));
    assert!(first_example.file_name().unwrap().to_string_lossy().starts_with("preview-prefix-"));
    assert_eq!(steps[1]["prefix_from_run"], first.id);
    assert_eq!(steps[1]["depends_on"], json!([first.id]));
    assert!(Path::new(steps[1]["destination_example"].as_str().unwrap()).file_name().unwrap().to_string_lossy().starts_with("00000000-0000-0000-0000-000000000000-"));
    assert_eq!(steps[2]["on_failure_of"], json!([first.id]));
    assert!(!verified.to_string().contains("fixture-not-displayed"));

    let mut stale = definition.clone();
    stale["items"][0]["revision"] = json!(2);
    write(&stale);
    let rejected = preview(&args);
    assert_eq!(rejected.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("다시 검토"));
    let mut cycle = definition.clone();
    cycle["items"][2]["depends_on"] = json!([second.id]);
    write(&cycle);
    let rejected = preview(&args);
    assert_eq!(rejected.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("순환 의존성"));
    assert_eq!(fs::read(&metadata).unwrap(), before);
    for target in [first_output, second_output, third_output] {
        assert_eq!(fs::read_dir(target).unwrap().count(), 0);
    }

    // The CLI must not migrate a workspace or create a migration snapshot for a preview.
    let db = Connection::open(&metadata).unwrap();
    let version: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0)).unwrap();
    db.pragma_update(None, "user_version", version - 1).unwrap();
    drop(db);
    let older = fs::read(&metadata).unwrap();
    write(&definition);
    let rejected = preview(&args);
    assert_eq!(rejected.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("현재 버전"));
    assert_eq!(fs::read(&metadata).unwrap(), older);
    assert!(!fs::read_dir(root).unwrap().any(|entry| entry.unwrap().file_name().to_string_lossy().ends_with(".backup.sqlite")));
}

#[test]
fn batch_dependencies_order_execution_and_block_following_plans_on_prerequisite_failure() {
    let root = tempfile::tempdir().unwrap();
    let root = root.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (first, _, first_output) = plan(root, &store, "선행 계획", "DEV");
    let (second, _, second_output) = plan(root, &store, "후속 계획", "DEV");
    let (third, _, third_output) = plan(root, &store, "독립 계획", "DEV");
    let (last, _, last_output) = plan(root, &store, "연쇄 계획", "DEV");
    let file = root.join("pipeline.json");
    let manifest = file.to_str().unwrap();
    let run_args = ["run", "--file", manifest];
    let mut definition = json!({ "name": "선행 조건 확인", "max_parallelism": 3, "items": [
        { "profile_id": second.id, "revision": 1, "depends_on": [first.id] },
        { "profile_id": last.id, "revision": 1, "depends_on": [first.id, second.id] },
        { "profile_id": first.id, "revision": 1 },
        { "profile_id": third.id, "revision": 1 },
    ] });
    let write = |input: &Value| fs::write(&file, serde_json::to_vec(input).unwrap()).unwrap();
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    for (dependencies, expected) in [
        (json!([second.id]), "순환 의존성"),
        (json!([first.id]), "배치에 포함된 다른 계획"),
        (json!(["missing"]), "배치에 포함된 다른 계획"),
        (json!([third.id, third.id]), "중복 없이"),
    ] {
        definition["items"][2]["depends_on"] = dependencies;
        write(&definition);
        let rejected = cli(root, &run_args).output().unwrap();
        assert_eq!(rejected.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&rejected.stderr).contains(expected));
    }
    assert!(execute(&["list"], 0)["entries"]
        .as_array()
        .unwrap()
        .is_empty());
    definition["items"][2]
        .as_object_mut()
        .unwrap()
        .remove("depends_on");
    write(&definition);
    let template =
        |args: &[&str]| result(backup_command(root, "template", args).output().unwrap(), 0);
    let saved = template(&["save", "--file", manifest]);
    let template_id = saved["id"].as_str().unwrap();
    let exported = template(&["export", template_id, "--revision", "1"]);
    assert_eq!(exported["max_parallelism"], 3);
    assert_eq!(
        exported["items"][1]["depends_on"],
        json!([first.id, second.id])
    );
    write(&exported);
    let imported = template(&["import", "--file", manifest]);
    assert_eq!(imported["definition"], exported);
    assert_eq!(imported["reviewed"], false);

    let missing = root.join("unavailable-directory");
    fs::rename(&first_output, &missing).unwrap();
    write(&definition);
    let failed = execute(&run_args, 1);
    assert_eq!(failed["status"], "partial_success");
    assert_eq!(failed["items"][0]["profile_id"], first.id);
    assert_eq!(failed["items"][0]["status"], "failed");
    assert_eq!(failed["items"][1]["depends_on"], json!([first.id]));
    for position in [1, 2] {
        let item = &failed["items"][position];
        assert_eq!(item["status"], "skipped");
        assert_eq!(item["unstarted"], true);
        assert_eq!(item["resumable"], false);
        assert!(item["run_id"].is_null());
    }
    assert_eq!(failed["items"][3]["status"], "succeeded");
    let resume = cli(root, &["resume", failed["id"].as_str().unwrap()])
        .output()
        .unwrap();
    assert_eq!(resume.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&resume.stderr).contains("미실행 항목이 없습니다"));
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&third_output).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&last_output).unwrap().count(), 0);

    fs::rename(missing, first_output).unwrap();
    let success = template(&["run", template_id, "--revision", "1"]);
    assert_eq!(success["max_parallelism"], 3);
    let ids = success["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["profile_id"].clone())
        .collect::<Vec<_>>();
    assert_eq!(
        ids,
        [
            json!(first.id),
            json!(second.id),
            json!(last.id),
            json!(third.id)
        ]
    );
    assert_eq!(fs::read_dir(second_output).unwrap().count(), 1);
    assert_eq!(fs::read_dir(last_output).unwrap().count(), 1);
}

#[test]
fn delivery_config_changes_skip_queued_results_and_abandoned_sends_are_uncertain() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let path = root.join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let (first, first_db, _) = plan(root, &store, "전송 설정 검사", "DEV");
    let (second, _, _) = plan(root, &store, "다음 백업", "DEV");
    let save = |revision, endpoint: &str, enabled| {
        store.save_backup_webhook_settings(
            serde_json::from_value(
                json!({ "revision": revision, "endpoint": endpoint, "enabled": enabled }),
            )
            .unwrap(),
        )
    };
    let save_email = |revision, configuration, enabled| {
        store.save_backup_email_settings(serde_json::from_value(json!({ "revision": revision,
            "configuration": configuration, "enabled": enabled })).unwrap())
    };
    let email_configuration = json!({ "host": "localhost", "port": 465, "security": "tls",
        "from": "stackport@example.invalid", "to": "recipient@example.invalid", "username": "", "attach_result": true });
    assert!(save_email(1, Value::Null, true).is_err());
    save_email(1, email_configuration, true).unwrap();
    assert!(save_email(1, Value::Null, false).is_err());
    assert!(save(1, "http://192.0.2.1/receiver", true).is_err());
    assert!(save(1, "https://user:secret@example.invalid/receiver", true).is_err());
    assert!(save(1, "https://example.invalid/receiver?token=invalid", true).is_err());
    save(1, "http://127.0.0.1:1/receiver", true).unwrap();
    assert!(save(1, "http://127.0.0.1:1/receiver", false).is_err());
    let file = root.join("webhook-batch.json");
    fs::write(
        &file,
        serde_json::to_vec(&json!({ "name": "전송 설정 변경", "items": [
        { "profile_id": first.id, "revision": 1 }, { "profile_id": second.id, "revision": 1 },
    ] }))
        .unwrap(),
    )
    .unwrap();
    first_db.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &["run", "--file", file.to_str().unwrap()]);
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    let deadline = Instant::now() + WAIT;
    let id = loop {
        if let Some(id) = execute(&["list"], 0)["entries"][0]["id"].as_str() {
            let active = execute(&["status", id], 0);
            if active["items"][0]["status"] == "running" {
                assert_eq!(active["webhook"]["status"], "pending");
                assert_eq!(active["email"]["status"], "pending");
                break id.to_owned();
            }
        }
        assert!(Instant::now() < deadline, "the first backup did not start");
        sleep(Duration::from_millis(50));
    };
    save(2, "", false).unwrap();
    save_email(2, Value::Null, false).unwrap();
    first_db.execute_batch("ROLLBACK;").unwrap();
    let finished = result(worker.finish(), 0);
    assert_eq!(finished["status"], "succeeded");
    assert_eq!(finished["webhook"]["status"], "skipped");
    assert_eq!(finished["email"]["status"], "skipped");
    assert!(finished["webhook"]["http_status"].is_null());

    // Simulate the durable state left by termination after committing a claim.
    let db = Connection::open(path).unwrap();
    db.execute(
        "UPDATE backup_webhook_deliveries SET status='sending' WHERE batch_id=?1",
        [&id],
    )
    .unwrap();
    db.execute("UPDATE backup_email_deliveries SET status='sending' WHERE batch_id=?1", [&id]).unwrap();
    let recovered = execute(&["status", &id], 0);
    assert_eq!(recovered["status"], "succeeded");
    assert_eq!(recovered["webhook"]["status"], "unknown");
    assert_eq!(recovered["email"]["status"], "unknown");
    assert_eq!(
        execute(&["status", &id], 0)["webhook"],
        recovered["webhook"]
    );
    assert_eq!(execute(&["status", &id], 0)["email"], recovered["email"]);
}

#[test]
fn backup_variables_resolve_by_scope_and_keep_the_original_batch_values_on_resume() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (first, first_db, _) = plan(root, &store, "변수 기본 백업", "DEV");
    let (second, _, _) = plan(root, &store, "변수 후속 백업", "DEV");
    let file = root.join("variables.json");
    let input = root.join("variable-batch.json");
    let vars_file = file.to_str().unwrap();
    let manifest = input.to_str().unwrap();
    let workspace = |args: &[&str]| backup_command(root, "variables", args);
    let write =
        |path: &Path, value: &Value| fs::write(path, serde_json::to_vec(value).unwrap()).unwrap();
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    let process_defaults = |mut command: Command| {
        command
            .env("STACKPORT_BACKUP_VAR_RUN_LABEL", "user-label")
            .env("STACKPORT_BACKUP_VAR_OTHER_LABEL", "user-other");
        command
    };
    let initial = result(workspace(&["list"]).output().unwrap(), 0);
    assert_eq!(initial, json!({"revision": 1, "variables": {}}));
    write(&file, &json!({"RUN_LABEL": "workspace-label"}));
    let set = ["replace", "--revision", "1", "--file", vars_file];
    let saved = result(workspace(&set).output().unwrap(), 0);
    assert_eq!(saved["revision"], 2);
    assert_eq!(workspace(&set).output().unwrap().status.code(), Some(1));

    let run = ["run", "--file", manifest];
    let mut definition = json!({ "name": "변수 스코프", "items": [
        { "profile_id": first.id, "revision": 1, "prefix": { "source": "variable", "name": "RUN_LABEL" } },
        { "profile_id": second.id, "revision": 1, "prefix": { "source": "variable", "name": "OTHER_LABEL" } },
    ] });
    write(&input, &definition);
    let missing = cli(root, &run)
        .env_remove("STACKPORT_BACKUP_VAR_OTHER_LABEL")
        .output()
        .unwrap();
    assert_eq!(missing.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing.stderr).contains("일반 변수 OTHER_LABEL"));
    assert!(execute(&["list"], 0)["entries"]
        .as_array()
        .unwrap()
        .is_empty());

    let scoped = result(process_defaults(cli(root, &run)).output().unwrap(), 0);
    assert_eq!(
        scoped["resolved_variables"],
        json!({ "RUN_LABEL": "workspace-label", "OTHER_LABEL": "user-other" })
    );
    assert_eq!(scoped["items"][0]["effective_prefix"], "workspace-label");
    assert_eq!(scoped["items"][1]["effective_prefix"], "user-other");

    definition["variables"] = json!({"RUN_LABEL": "batch-label"});
    write(&input, &definition);
    let template = |args: &[&str]| {
        result(
            process_defaults(backup_command(root, "template", args))
                .output()
                .unwrap(),
            0,
        )
    };
    let template_id = template(&["save", "--file", manifest])["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let exported = template(&["export", &template_id, "--revision", "1"]);
    assert_eq!(exported["variables"], json!({"RUN_LABEL": "batch-label"}));
    assert!(!exported.to_string().contains("user-other"));
    let overridden = template(&["run", &template_id, "--revision", "1"]);
    assert_eq!(overridden["items"][0]["effective_prefix"], "batch-label");
    assert_eq!(
        overridden["resolved_variables"]["OTHER_LABEL"],
        "user-other"
    );

    definition["name"] = json!("변수 유지 확인");
    definition.as_object_mut().unwrap().remove("variables");
    definition["items"][1]["prefix"]["name"] = json!("RUN_LABEL");
    write(&input, &definition);
    first_db.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::start(process_defaults(cli(root, &run)));
    let deadline = Instant::now() + WAIT;
    let id = loop {
        let latest = &execute(&["list"], 0)["entries"][0];
        if latest["name"] == "변수 유지 확인" {
            let id = latest["id"].as_str().unwrap();
            if execute(&["status", id], 0)["items"][0]["status"] == "running" {
                break id.to_owned();
            }
        }
        assert!(Instant::now() < deadline, "the batch did not start");
        sleep(Duration::from_millis(50));
    };
    write(&file, &json!({"RUN_LABEL": "later-value"}));
    result(
        workspace(&["replace", "--revision", "2", "--file", vars_file])
            .output()
            .unwrap(),
        0,
    );
    assert_eq!(execute(&["cancel", &id], 0)["requested"], true);
    first_db.execute_batch("ROLLBACK;").unwrap();
    result(worker.finish(), 1);
    let resumed = execute(&["resume", &id], 0);
    assert_eq!(resumed["items"][0]["profile_id"], second.id);
    assert_eq!(resumed["items"][0]["effective_prefix"], "workspace-label");
    assert_eq!(
        resumed["resolved_variables"],
        json!({"RUN_LABEL": "workspace-label"})
    );
    assert_eq!(
        result(workspace(&["list"]).output().unwrap(), 0)["variables"]["RUN_LABEL"],
        "later-value"
    );
}

#[test]
fn batch_prefix_inputs_and_artifact_outputs_are_scoped_and_retained() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let workspace = root.join("workspace.sqlite");
    let store = Store::open(&workspace).unwrap();
    let (first, _, first_folder) = plan(root, &store, "기본 백업", "DEV");
    let (second, _, second_folder) = plan(root, &store, "연결 백업", "DEV");
    let file = root.join("inputs.json");
    let manifest = file.to_str().unwrap();
    let run = ["run", "--file", manifest];
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    let template =
        |args: &[&str]| result(backup_command(root, "template", args).output().unwrap(), 0);
    let write = |value: &Value| fs::write(&file, serde_json::to_vec(value).unwrap()).unwrap();
    let reject = |input: &Value, message: &str| {
        write(input);
        let error = cli(root, &run).output().unwrap();
        assert_eq!(error.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&error.stderr).contains(message));
    };
    let definition = json!({ "name": "백업 입력 출력", "max_parallelism": 2, "items": [
        { "profile_id": first.id, "revision": 1, "prefix": { "source": "literal", "value": "batch-2026" } },
        { "profile_id": second.id, "revision": 1, "depends_on": [first.id],
          "prefix": { "source": "previous_run", "profile_id": first.id } },
    ] });
    let mut unsafe_name = definition.clone();
    unsafe_name["items"][0]["prefix"]["value"] = json!("../unapproved");
    reject(&unsafe_name, "백업 이름 접두어");
    let mut missing_edge = definition.clone();
    missing_edge["items"][1]["depends_on"] = json!([]);
    reject(&missing_edge, "성공 후로 지정");
    assert!(execute(&["list"], 0)["entries"]
        .as_array()
        .unwrap()
        .is_empty());

    write(&definition);
    let saved = template(&["save", "--file", manifest]);
    let template_id = saved["id"].as_str().unwrap();
    let exported = template(&["export", template_id, "--revision", "1"]);
    assert_eq!(
        exported["items"][1]["prefix"],
        definition["items"][1]["prefix"]
    );
    write(&exported);
    assert_eq!(
        template(&["import", "--file", manifest])["definition"],
        exported
    );

    let completed = template(&["run", template_id, "--revision", "1"]);
    let batch_id = completed["id"].as_str().unwrap();
    let first_run = completed["items"][0]["run_id"].as_str().unwrap();
    assert_eq!(completed["items"][0]["effective_prefix"], "batch-2026");
    assert_eq!(completed["items"][1]["effective_prefix"], first_run);
    for (index, prefix) in [(0, "batch-2026"), (1, first_run)] {
        let output = &completed["items"][index]["output"];
        let file = Path::new(output["path"].as_str().unwrap());
        assert!(file
            .file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with(&format!("{prefix}-")));
        assert_eq!(
            output["size_bytes"],
            fs::metadata(file).unwrap().len().to_string()
        );
        assert_eq!(output["sha256"].as_str().unwrap().len(), 64);
        assert_eq!(output["server"], false);
    }

    // Older batch rows can still resolve output through their scoped run record.
    let db = Connection::open(&workspace).unwrap();
    db.execute(
        "UPDATE backup_batch_items SET output=NULL WHERE batch_id=?1 AND position=0",
        [batch_id],
    )
    .unwrap();
    assert_eq!(
        execute(&["status", batch_id], 0)["items"][0]["output"],
        completed["items"][0]["output"]
    );
    drop(db);

    let ordinary = result(
        backup_command(root, "run", &[&first.id, "--revision", "1"])
            .output()
            .unwrap(),
        0,
    );
    assert!(Path::new(ordinary["path"].as_str().unwrap())
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("batch-fixture-"));
    let changed: BackupPlanWrite = serde_json::from_value(json!({
        "revision": 1, "directory": second_folder, "prefix": "default", "file_name_template": "{engine}-{date}", "retention_days": 7,
    })).unwrap();
    store.save_sqlite_backup_plan(&second.id, changed).unwrap();
    let mut no_variable = definition;
    no_variable["items"][1]["revision"] = json!(2);
    reject(&no_variable, "파일 이름 규칙에 {prefix}");
    assert_eq!(fs::read_dir(first_folder).unwrap().count(), 2);

    store.delete_profile(&second.id).unwrap();
    let persisted = execute(&["status", batch_id], 0);
    assert_eq!(
        persisted["items"][1]["output"],
        completed["items"][1]["output"]
    );
    assert_eq!(persisted["items"][1]["effective_prefix"], first_run);
}

#[test]
fn batch_failure_branches_follow_confirmed_outcomes_and_survive_continuation() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (primary, _, primary_folder) = plan(root, &store, "기본 백업", "DEV");
    let (checkpoint, checkpoint_db, _) = plan(root, &store, "사전 백업", "DEV");
    let (fallback, _, fallback_folder) = plan(root, &store, "대체 백업", "DEV");
    let (followup, _, followup_folder) = plan(root, &store, "후속 백업", "DEV");
    let file = root.join("branches.json");
    let manifest = file.to_str().unwrap();
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    let template = |args: &[&str], code| {
        result(
            backup_command(root, "template", args).output().unwrap(),
            code,
        )
    };
    let write = |value: &Value| fs::write(&file, serde_json::to_vec(value).unwrap()).unwrap();
    let mut definition = json!({ "name": "백업 실패 분기", "items": [
        { "profile_id": primary.id, "revision": 1 },
        { "profile_id": checkpoint.id, "revision": 1 },
        { "profile_id": fallback.id, "revision": 1, "depends_on": [checkpoint.id], "on_failure_of": [primary.id] },
        { "profile_id": followup.id, "revision": 1, "depends_on": [fallback.id] },
    ] });
    let run = ["run", "--file", manifest];
    let bad = |input: &Value, message: &str| {
        write(input);
        let error = cli(root, &run).output().unwrap();
        assert_eq!(error.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&error.stderr).contains(message));
    };
    let mut cycle = definition.clone();
    cycle["items"][0]["depends_on"] = json!([fallback.id]);
    bad(&cycle, "순환 의존성");
    let mut conflict = definition.clone();
    conflict["items"][2]["depends_on"] = json!([primary.id]);
    bad(&conflict, "중복 없이");
    assert!(execute(&["list"], 0)["entries"]
        .as_array()
        .unwrap()
        .is_empty());

    write(&definition);
    let saved = template(&["save", "--file", manifest], 0);
    let template_id = saved["id"].as_str().unwrap();
    let exported = template(&["export", template_id, "--revision", "1"], 0);
    assert_eq!(exported["items"][2]["on_failure_of"], json!([primary.id]));
    write(&exported);
    assert_eq!(
        template(&["import", "--file", manifest], 0)["definition"],
        exported
    );

    let success = template(&["run", template_id, "--revision", "1"], 0);
    assert_eq!(success["status"], "succeeded");
    assert_eq!(success["succeeded_count"], 2);
    assert_eq!(success["not_selected_count"], 2);
    for position in [2, 3] {
        let item = &success["items"][position];
        assert_eq!(item["branch_not_selected"], true);
        assert_eq!(item["status"], "skipped");
        assert!(item["run_id"].is_null());
        assert_eq!(item["resumable"], false);
    }
    assert_eq!(fs::read_dir(&fallback_folder).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&followup_folder).unwrap().count(), 0);

    let unavailable = root.join("unavailable-primary");
    fs::rename(&primary_folder, &unavailable).unwrap();
    let partial = template(&["run", template_id, "--revision", "1"], 1);
    assert_eq!(partial["status"], "partial_success");
    assert_eq!(partial["not_selected_count"], 0);
    assert_eq!(partial["items"][0]["status"], "failed");
    assert!(partial["items"][0]["run_id"].is_string());
    assert_eq!(partial["items"][2]["status"], "succeeded");
    assert_eq!(partial["items"][3]["status"], "succeeded");
    assert_eq!(fs::read_dir(&fallback_folder).unwrap().count(), 1);

    definition["items"][2]
        .as_object_mut()
        .unwrap()
        .remove("depends_on");
    definition["name"] = json!("실패 분기 이어서 실행");
    write(&definition);
    checkpoint_db.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &run);
    let deadline = Instant::now() + WAIT;
    let interrupted_id = loop {
        let page = execute(&["list"], 0);
        let latest = &page["entries"][0];
        if latest["name"] == "실패 분기 이어서 실행" {
            let id = latest["id"].as_str().unwrap();
            let active = execute(&["status", id], 0);
            if active["items"][1]["status"] == "running" {
                assert_eq!(active["items"][0]["status"], "failed");
                assert_eq!(active["items"][2]["status"], "pending");
                break id.to_owned();
            }
        }
        assert!(
            Instant::now() < deadline,
            "the checkpoint worker did not start"
        );
        sleep(Duration::from_millis(50));
    };
    drop(worker);
    checkpoint_db.execute_batch("ROLLBACK;").unwrap();
    let original = execute(&["status", &interrupted_id], 0);
    assert_eq!(original["items"][1]["status"], "interrupted");
    assert_eq!(original["items"][1]["attempts"][0]["status"], "interrupted");
    assert_eq!(original["items"][2]["resumable"], true);
    assert_eq!(original["items"][3]["resumable"], true);
    let resumed = execute(&["resume", &interrupted_id], 0);
    assert_eq!(resumed["items"].as_array().unwrap().len(), 2);
    assert_eq!(resumed["items"][0]["profile_id"], fallback.id);
    assert_eq!(resumed["items"][0]["on_failure_of"], json!([]));
    assert_eq!(resumed["items"][1]["depends_on"], json!([fallback.id]));
    assert_eq!(fs::read_dir(fallback_folder).unwrap().count(), 2);
    assert_eq!(fs::read_dir(followup_folder).unwrap().count(), 2);
}

#[test]
fn batch_parallelism_obeys_shared_capacity_and_cancels_every_active_plan() {
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let store = Store::open(root.join("workspace.sqlite")).unwrap();
    let (first, first_db, _) = plan(root, &store, "첫 백업", "DEV");
    let (second, second_db, _) = plan(root, &store, "둘째 백업", "DEV");
    let (third, third_db, _) = plan(root, &store, "후속 백업", "DEV");
    let (fourth, _, _) = plan(root, &store, "대기 백업", "DEV");
    let first_state =
        || serde_json::to_value(store.sqlite_backup_plan(&first.id).unwrap()).unwrap();
    let revision = first_state()["execution_policy"]["revision"]
        .as_i64()
        .unwrap();
    store.set_backup_concurrency(revision, 2).unwrap();
    let file = root.join("parallel.json");
    let args = ["run", "--file", file.to_str().unwrap()];
    let write = |limit: u8, items: Value| {
        fs::write(
            &file,
            serde_json::to_vec(&json!({
                "name": "병렬 배치", "max_parallelism": limit, "items": items,
            }))
            .unwrap(),
        )
        .unwrap()
    };
    let items = json!([
        { "profile_id": first.id, "revision": 1 },
        { "profile_id": second.id, "revision": 1 },
        { "profile_id": third.id, "revision": 1, "depends_on": [first.id] },
        { "profile_id": fourth.id, "revision": 1 },
    ]);
    let execute = |args: &[&str], code| result(cli(root, args).output().unwrap(), code);
    write(5, items.clone());
    assert_eq!(cli(root, &args).output().unwrap().status.code(), Some(1));
    assert!(execute(&["list"], 0)["entries"]
        .as_array()
        .unwrap()
        .is_empty());
    write(4, items);
    for db in [&first_db, &second_db, &third_db] {
        db.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    }
    let worker = Worker::spawn(root, &args);
    let wait_for = |statuses: &[&str], other_than: Option<&str>| {
        let end = Instant::now() + WAIT;
        loop {
            let page = execute(&["list"], 0);
            if let Some(id) = page["entries"][0]["id"]
                .as_str()
                .filter(|id| Some(*id) != other_than)
            {
                let detail = execute(&["status", id], 0);
                let entries = detail["items"].as_array().unwrap();
                if entries.len() == statuses.len()
                    && entries
                        .iter()
                        .zip(statuses)
                        .all(|(item, status)| item["status"] == *status)
                {
                    return detail;
                }
            }
            assert!(
                Instant::now() < end,
                "parallel batch did not reach {statuses:?}"
            );
            sleep(Duration::from_millis(50));
        }
    };
    let active = wait_for(&["running", "running", "pending", "pending"], None);
    let id = active["id"].as_str().unwrap();
    assert_eq!(active["max_parallelism"], 4);
    first_db.execute_batch("ROLLBACK;").unwrap();
    wait_for(&["succeeded", "running", "running", "pending"], None);
    assert_eq!(execute(&["cancel", id], 0)["requested"], true);
    for db in [&second_db, &third_db] {
        db.execute_batch("ROLLBACK;").unwrap();
    }
    let cancelled = result(worker.finish(), 1);
    assert_eq!(cancelled["items"][1]["status"], "cancelled");
    assert_eq!(cancelled["items"][2]["status"], "cancelled");
    assert_eq!(cancelled["items"][3]["status"], "skipped");
    let resumed = execute(&["resume", id], 0);
    assert_eq!(resumed["max_parallelism"], 4);
    assert_eq!(resumed["items"].as_array().unwrap().len(), 1);
    assert_eq!(resumed["items"][0]["profile_id"], fourth.id);

    let revision = first_state()["execution_policy"]["revision"]
        .as_i64()
        .unwrap();
    store.set_backup_concurrency(revision, 1).unwrap();
    first_db.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let ambient = Worker::start(backup_command(root, "run", &[&first.id, "--revision", "1"]));
    let deadline = Instant::now() + WAIT;
    while !first_state()["runs"]
        .as_array()
        .unwrap()
        .iter()
        .any(|run| run["status"] == "running")
    {
        assert!(
            Instant::now() < deadline,
            "the independent worker did not start"
        );
        sleep(Duration::from_millis(50));
    }
    write(
        2,
        json!([
            { "profile_id": second.id, "revision": 1 },
            { "profile_id": third.id, "revision": 1 },
        ]),
    );
    let queued = Worker::spawn(root, &args);
    let waiting = wait_for(&["pending", "pending"], resumed["id"].as_str());
    sleep(Duration::from_millis(350));
    let current = execute(&["status", waiting["id"].as_str().unwrap()], 0);
    assert_eq!(current["status"], "running");
    assert_eq!(current["items"][0]["status"], "pending");
    assert_eq!(current["items"][1]["status"], "pending");
    first_db.execute_batch("ROLLBACK;").unwrap();
    result(ambient.finish(), 0);
    assert_eq!(result(queued.finish(), 0)["succeeded_count"], 2);
}

#[test]
fn cli_batches_preserve_results_and_resume_only_unstarted_plans() {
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
    let reject = |args: &[&str], expected: &str| {
        let output = cli(root, args).output().unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert_eq!(output.status.code(), Some(1), "{error}");
        assert!(error.contains(expected), "{error}");
    };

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
    reject(
        &["resume", partial["id"].as_str().unwrap()],
        "미실행 항목이 없습니다",
    );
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

    let running = |position: usize| {
        let deadline = Instant::now() + WAIT;
        loop {
            let page = execute(&["list"], 0);
            if page["entries"][0]["status"] == "running" {
                let id = page["entries"][0]["id"].as_str().unwrap();
                let detail = execute(&["status", id], 0);
                if detail["items"][position]["status"] == "running" {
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
    let active = running(0);
    assert_eq!(active["items"][1]["status"], "pending");
    let id = active["id"].as_str().unwrap();
    reject(&["resume", id], "배치의 실행이 끝난 뒤");
    assert_eq!(execute(&["cancel", id], 0)["requested"], true);
    assert_eq!(execute(&["cancel", id], 3)["requested"], false);
    locked_source.execute_batch("ROLLBACK;").unwrap();
    let cancelled = result(worker.finish(), 1);
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["items"][0]["status"], "cancelled");
    assert_eq!(cancelled["items"][1]["status"], "skipped");
    assert!(cancelled["items"][1]["run_id"].is_null());
    assert_eq!(cancelled["items"][1]["unstarted"], true);

    let first_resume = Worker::spawn(root, &["resume", id]);
    let competing_resume = Worker::spawn(root, &["resume", id]);
    let first_resume = first_resume.finish();
    let competing_resume = competing_resume.finish();
    let (accepted, refused) = if first_resume.status.success() {
        (first_resume, competing_resume)
    } else {
        (competing_resume, first_resume)
    };
    assert_eq!(refused.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&refused.stderr).contains("이미 이어서 실행한 배치"));
    let resumed = result(accepted, 0);
    assert_eq!(resumed["source_batch_id"], id);
    assert_eq!(resumed["items"].as_array().unwrap().len(), 1);
    assert_eq!(resumed["items"][0]["profile_id"], second.id);
    let original = execute(&["status", id], 0);
    assert_eq!(original["resumed_batch_id"], resumed["id"]);
    assert_eq!(original["items"], cancelled["items"]);
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 2);

    let (third, _, third_output) = plan(root, &store, "셋째 계획", "PROD");
    let (fallback, _, fallback_output) = plan(root, &store, "상태 확인 대기 분기", "DEV");
    let crash_input = json!({ "name": "프로세스 중지", "items": [
        { "profile_id": second.id, "revision": 1 },
        { "profile_id": first.id, "revision": 1 },
        { "profile_id": third.id, "revision": 1, "depends_on": [second.id],
          "prefix": { "source": "previous_run", "profile_id": second.id } },
        { "profile_id": fallback.id, "revision": 1, "on_failure_of": [first.id] },
    ] });
    fs::write(manifest, serde_json::to_vec(&crash_input).unwrap()).unwrap();
    locked_source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &args);
    let active = running(1);
    assert_eq!(active["items"][0]["status"], "succeeded");
    drop(worker);
    locked_source.execute_batch("ROLLBACK;").unwrap();
    let id = active["id"].as_str().unwrap();
    reject(&["resume", id], "PROD를 입력");
    let interrupted = execute(&["status", id], 0);
    assert_eq!(interrupted["status"], "partial_success");
    assert_eq!(
        interrupted["items"][0]["run_id"],
        active["items"][0]["run_id"]
    );
    assert_eq!(interrupted["items"][1]["status"], "interrupted");
    assert_eq!(interrupted["items"][2]["status"], "skipped");
    assert_eq!(interrupted["items"][2]["resumable"], true);
    assert_eq!(interrupted["items"][3]["status"], "skipped");
    assert_eq!(interrupted["items"][3]["resumable"], false);
    assert!(interrupted["resumed_batch_id"].is_null());
    let child = store
        .automation_backup_status(active["items"][1]["run_id"].as_str().unwrap())
        .unwrap();
    assert_eq!(child.status, "interrupted");
    let recovered = execute(&["resume", id, "--confirm", "PROD"], 0);
    assert_eq!(recovered["items"].as_array().unwrap().len(), 1);
    assert_eq!(recovered["items"][0]["profile_id"], third.id);
    assert_eq!(recovered["items"][0]["depends_on"], json!([]));
    assert_eq!(
        recovered["items"][0]["effective_prefix"],
        active["items"][0]["run_id"]
    );
    assert_eq!(execute(&["status", id], 0)["items"], interrupted["items"]);
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 0);
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 3);
    assert_eq!(fs::read_dir(&third_output).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&fallback_output).unwrap().count(), 0);

    input("계획을 변경할 배치", &second.id, 1);
    locked_source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let worker = Worker::spawn(root, &args);
    let active = running(0);
    let id = active["id"].as_str().unwrap();
    execute(&["cancel", id], 0);
    locked_source.execute_batch("ROLLBACK;").unwrap();
    result(worker.finish(), 1);
    let changed: BackupPlanWrite = serde_json::from_value(json!({
        "revision": 1, "directory": second_output, "prefix": "new-plan", "retention_days": 7,
    }))
    .unwrap();
    store.save_sqlite_backup_plan(&second.id, changed).unwrap();
    reject(&["resume", id], "백업 계획을 다시 검토");
    assert!(execute(&["status", id], 0)["resumed_batch_id"].is_null());
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 3);
    assert!(!fs::read_dir(root).unwrap().any(|entry| entry
        .unwrap()
        .file_name()
        .to_string_lossy()
        .contains(".backup-batch-")));
}

use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{backup_schedule::BackupPlanWrite, Profile, Store};
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{SocketAddr, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const WAIT: Duration = Duration::from_secs(15);
const PLANS: &str = "/v1/backup/plans";
const BATCHES: &str = "/v1/backup/batches";

struct Server(Child);

impl Server {
    fn start(data: &Path) -> (Self, SocketAddr) {
        let child = Command::new(env!("CARGO_BIN_EXE_stackport-cli"))
            .arg("--data-dir")
            .arg(data)
            .args(["backup", "serve", "--port", "0"])
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let mut server = Self(child);
        let stdout = server.0.stdout.take().unwrap();
        let (send, receive) = std::sync::mpsc::channel();
        thread::spawn(move || {
            let value = BufReader::new(stdout).lines().next();
            let _ = send.send(value);
        });
        let line = receive
            .recv_timeout(WAIT)
            .unwrap()
            .expect("API never announced a listening address")
            .unwrap();
        let value: Value = serde_json::from_str(&line).unwrap();
        let address: SocketAddr = value["address"]
            .as_str()
            .unwrap()
            .strip_prefix("http://")
            .unwrap()
            .parse()
            .unwrap();
        assert!(address.ip().is_loopback());
        (server, address)
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Reply {
    status: u16,
    head: String,
    body: Value,
}

fn request(
    address: SocketAddr,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: &str,
    origin: Option<&str>,
    host: Option<&str>,
) -> Reply {
    let mut stream = TcpStream::connect_timeout(&address, WAIT).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.set_write_timeout(Some(WAIT)).unwrap();
    let bound_host = address.to_string();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\n",
        host.unwrap_or(&bound_host)
    )
    .unwrap();
    if let Some(token) = token {
        write!(stream, "Authorization: Bearer {token}\r\n").unwrap();
    }
    if let Some(origin) = origin {
        write!(stream, "Origin: {origin}\r\n").unwrap();
    }
    if method == "POST" {
        write!(
            stream,
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        )
        .unwrap();
    }
    stream.write_all(b"\r\n").unwrap();
    stream.write_all(body.as_bytes()).unwrap();
    let mut bytes = Vec::new();
    stream.read_to_end(&mut bytes).unwrap();
    let message = String::from_utf8(bytes).unwrap();
    let (head, body) = message.split_once("\r\n\r\n").unwrap();
    Reply {
        status: head
            .split_ascii_whitespace()
            .nth(1)
            .unwrap()
            .parse()
            .unwrap(),
        head: head.to_owned(),
        body: serde_json::from_str(body).unwrap(),
    }
}

fn cli(data: &Path, args: &[&str]) -> Value {
    let output = Command::new(env!("CARGO_BIN_EXE_stackport-cli"))
        .arg("--data-dir")
        .arg(data)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

fn create_plan(
    store: &Store,
    data: &Path,
    project: &str,
    name: &str,
    env: &str,
) -> (Profile, Connection, PathBuf) {
    let source_path = data.join(format!("{name}.sqlite"));
    let source = Connection::open(&source_path).unwrap();
    source.execute_batch("CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('verified HTTP backup');").unwrap();
    let profile = store
        .create_sqlite_profile(project, name, source_path.to_str().unwrap(), env)
        .unwrap();
    let output = data.join(format!("{name}-backups"));
    fs::create_dir(&output).unwrap();
    let plan: BackupPlanWrite = serde_json::from_value(json!({
        "directory": output, "prefix": "http-fixture", "retention_days": 7, "timeout_seconds": 60
    }))
    .unwrap();
    store.save_sqlite_backup_plan(&profile.id, plan).unwrap();
    (profile, source, output)
}

#[test]
fn http_api_checks_tokens_and_controls_only_approved_project_backups() {
    let root = tempfile::tempdir().unwrap();
    let workspace = root.path().join("workspace.sqlite");
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("HTTP 승인").unwrap();
    let other = store.create_project("별도 프로젝트").unwrap();
    let (profile, source, output) =
        create_plan(&store, root.path(), &project.id, "approved", "PROD");
    let (other_profile, _, _) = create_plan(&store, root.path(), &other.id, "outside", "DEV");
    let issue = |project: &str, scopes: &str| {
        cli(
            root.path(),
            &[
                "backup",
                "token",
                "issue",
                project,
                "--scopes",
                scopes,
                "--expires-in",
                "3600",
            ],
        )
    };
    let read = issue(&project.id, "read");
    let start = issue(&project.id, "start");
    let cancel = issue(&project.id, "cancel");
    let outsider = issue(&other.id, "read,start,cancel");
    let expired = issue(&project.id, "read");
    let db = Connection::open(&workspace).unwrap();
    db.execute(
        "UPDATE backup_api_tokens SET issued_at=0, expires_at=1 WHERE id=?1",
        [expired["id"].as_str().unwrap()],
    )
    .unwrap();
    let token_metadata = cli(root.path(), &["backup", "token", "list"]);
    assert_eq!(token_metadata.as_array().unwrap().len(), 5);
    assert!(token_metadata
        .as_array()
        .unwrap()
        .iter()
        .all(|row| row.get("token").is_none()));
    let hashes: i64 = db.query_row("SELECT count(*) FROM backup_api_tokens WHERE typeof(secret_sha256)='blob' AND length(secret_sha256)=32", [], |row| row.get(0)).unwrap();
    assert_eq!(hashes, 5);
    let read_secret = read["token"].as_str().unwrap();
    let start_secret = start["token"].as_str().unwrap();
    let cancel_secret = cancel["token"].as_str().unwrap();
    let outsider_secret = outsider["token"].as_str().unwrap();
    let (_server, address) = Server::start(root.path());
    let get = |path: &str, token| request(address, "GET", path, token, "", None, None);
    let post = |path: &str, token, body: &str| {
        request(address, "POST", path, Some(token), body, None, None)
    };
    let plan_path = format!("{PLANS}/{}/runs", profile.id);
    let other_path = format!("{PLANS}/{}/runs", other_profile.id);
    let approve = r#"{"revision":1,"confirmation":"PROD"}"#;

    let absent = get(PLANS, None);
    assert_eq!(absent.status, 401);
    assert!(absent
        .head
        .to_ascii_lowercase()
        .contains("www-authenticate: bearer"));
    let forged = format!("{}.{}", read["id"].as_str().unwrap(), "A".repeat(43));
    assert_eq!(get(PLANS, Some(&forged)).status, 401);
    assert_eq!(get(PLANS, expired["token"].as_str()).status, 401);
    assert_eq!(
        request(
            address,
            "GET",
            PLANS,
            Some(read_secret),
            "",
            Some("https://elsewhere.invalid"),
            None
        )
        .status,
        403
    );
    assert_eq!(
        request(
            address,
            "GET",
            PLANS,
            Some(read_secret),
            "",
            None,
            Some("elsewhere.invalid")
        )
        .status,
        403
    );
    assert_eq!(get(PLANS, Some(start_secret)).status, 403);
    assert_eq!(post(&plan_path, read_secret, approve).status, 403);
    assert_eq!(
        post(&other_path, start_secret, r#"{"revision":1}"#).status,
        409
    );
    let allowed = get(PLANS, Some(read_secret));
    assert_eq!(allowed.status, 200);
    assert_eq!(allowed.body.as_array().unwrap().len(), 1);
    assert_eq!(allowed.body[0]["profile_id"], profile.id);
    assert_eq!(allowed.body[0]["revision"], 1);
    assert_eq!(
        post(&plan_path, start_secret, r#"{"revision":1}"#).status,
        409
    );
    assert_eq!(
        post(
            &plan_path,
            start_secret,
            r#"{"revision":2,"confirmation":"PROD"}"#
        )
        .status,
        409
    );
    assert_eq!(
        post(
            &plan_path,
            start_secret,
            r#"{"revision":1,"path":"override"}"#
        )
        .status,
        400
    );
    assert_eq!(
        post(&plan_path, start_secret, &" ".repeat(4097)).status,
        413
    );
    assert_eq!(fs::read_dir(&output).unwrap().count(), 0);

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let accepted = post(&plan_path, start_secret, approve);
    assert_eq!(accepted.status, 202);
    let run_id = accepted.body["run_id"].as_str().unwrap();
    let run_path = format!("/v1/backup/runs/{run_id}");
    assert!(accepted.head.contains(&format!("location: {run_path}")));
    let cancel_path = format!("{run_path}/cancel");
    assert_eq!(get(&run_path, Some(start_secret)).status, 403);
    assert_eq!(get(&run_path, Some(outsider_secret)).status, 404);
    assert_eq!(post(&cancel_path, outsider_secret, "").status, 404);
    assert_eq!(post(&cancel_path, read_secret, "").status, 403);
    assert_eq!(get(&run_path, Some(read_secret)).body["status"], "running");
    assert_eq!(post(&plan_path, start_secret, approve).status, 409);
    assert_eq!(post(&cancel_path, cancel_secret, "").status, 202);
    assert_eq!(post(&cancel_path, cancel_secret, "").status, 409);
    source.execute_batch("ROLLBACK;").unwrap();
    let wait_status = |path: &str, expected: &str| {
        let deadline = Instant::now() + WAIT;
        loop {
            let current = get(path, Some(read_secret));
            assert_eq!(current.status, 200);
            if current.body["status"] == expected {
                return current.body;
            }
            assert_eq!(current.body["status"], "running");
            assert!(Instant::now() < deadline, "backup did not finish");
            thread::sleep(Duration::from_millis(50));
        }
    };
    assert!(wait_status(&run_path, "cancelled").get("path").is_none());
    assert_eq!(fs::read_dir(&output).unwrap().count(), 0);

    let accepted = post(&plan_path, start_secret, approve);
    assert_eq!(accepted.status, 202);
    let success_id = accepted.body["run_id"].as_str().unwrap();
    let success = wait_status(&format!("/v1/backup/runs/{success_id}"), "succeeded");
    assert!(!success["can_cancel"].as_bool().unwrap());
    let local_run = cli(root.path(), &["backup", "status", success_id]);
    let file = Connection::open(local_run["path"].as_str().unwrap()).unwrap();
    let data: String = file
        .query_row("SELECT value FROM fixture", [], |row| row.get(0))
        .unwrap();
    assert_eq!(data, "verified HTTP backup");

    let captured_read_grant = store
        .authenticate_backup_token(read_secret)
        .unwrap()
        .unwrap();
    assert_eq!(
        cli(
            root.path(),
            &["backup", "token", "revoke", read["id"].as_str().unwrap()]
        )["revoked"],
        true
    );
    assert_eq!(get(PLANS, Some(read_secret)).status, 401);
    assert!(store
        .list_approved_backup_plans(&captured_read_grant)
        .is_err());
    let audited: i64 = db.query_row("SELECT count(*) FROM audit_events WHERE policy='project-scoped-backup-token' AND operation IN ('backup.api.run.start', 'backup.api.run.cancel')", [], |row| row.get(0)).unwrap();
    assert_eq!(audited, 3);
}

#[test]
fn http_batches_are_project_scoped_and_recheck_authorization_for_pending_steps() {
    use stackport_core::backup_schedule::BackupScope;
    let directory = tempfile::tempdir().unwrap();
    let root = directory.path();
    let workspace = root.join("workspace.sqlite");
    let store = Store::open(&workspace).unwrap();
    let project = store.create_project("배치 승인 범위").unwrap();
    let foreign = store.create_project("외부 프로젝트").unwrap();
    let (first, source, first_output) = create_plan(&store, root, &project.id, "first", "PROD");
    let (second, _, second_output) = create_plan(&store, root, &project.id, "second", "DEV");
    let (outside, _, outside_output) = create_plan(&store, root, &foreign.id, "outside", "DEV");
    let start = store
        .issue_backup_token(&project.id, &[BackupScope::Start], 3600)
        .unwrap();
    let read = store
        .issue_backup_token(&project.id, &[BackupScope::Read], 3600)
        .unwrap();
    let cancel = store
        .issue_backup_token(&project.id, &[BackupScope::Cancel], 3600)
        .unwrap();
    let outsider = store
        .issue_backup_token(
            &foreign.id,
            &[BackupScope::Read, BackupScope::Start, BackupScope::Cancel],
            3600,
        )
        .unwrap();
    let (server, address) = Server::start(root);
    let get = |path: &str, token: &str| request(address, "GET", path, Some(token), "", None, None);
    let post = |path: &str, token: &str, body: &str| {
        request(address, "POST", path, Some(token), body, None, None)
    };
    let definition = json!({ "name": "fixture-private-label", "variables": { "BACKUP_PREFIX": "fixture-local-prefix" }, "items": [
        { "profile_id": first.id, "revision": 1, "prefix": { "source": "variable", "name": "BACKUP_PREFIX" } },
        { "profile_id": second.id, "revision": 1, "depends_on": [first.id] },
    ] });
    let approve = json!({ "batch": definition, "confirmation": "PROD" });
    let mut mixed = approve.clone();
    mixed["batch"]["items"][1]["profile_id"] = json!(outside.id);
    assert_eq!(
        post(BATCHES, start.credential(), &mixed.to_string()).status,
        409
    );
    assert_eq!(
        post(BATCHES, outsider.credential(), &approve.to_string()).status,
        409
    );
    assert_eq!(
        post(
            BATCHES,
            start.credential(),
            &json!({ "batch": definition }).to_string()
        )
        .status,
        409
    );
    assert_eq!(
        post(BATCHES, read.credential(), &approve.to_string()).status,
        403
    );
    assert_eq!(
        post(BATCHES, start.credential(), &" ".repeat(64 * 1024 + 1)).status,
        413
    );
    assert_eq!(
        cli(root, &["backup", "batch", "list"])["entries"],
        json!([])
    );
    assert_eq!(fs::read_dir(&outside_output).unwrap().count(), 0);

    let wait_until = |path: &str, predicate: &dyn Fn(&Value) -> bool| {
        let expires = Instant::now() + WAIT;
        loop {
            let reply = get(path, read.credential());
            assert_eq!(reply.status, 200);
            if predicate(&reply.body) {
                return reply.body;
            }
            assert!(
                Instant::now() < expires,
                "batch did not reach the expected state: {}",
                reply.body
            );
            thread::sleep(Duration::from_millis(50));
        }
    };
    let start_batch = || {
        let accepted = post(BATCHES, start.credential(), &approve.to_string());
        assert_eq!(accepted.status, 202);
        let path = format!("{BATCHES}/{}", accepted.body["batch_id"].as_str().unwrap());
        assert!(accepted.head.contains(&format!("location: {path}")));
        path
    };

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let path = start_batch();
    let cancel_path = format!("{path}/cancel");
    assert_eq!(get(&path, outsider.credential()).status, 404);
    assert_eq!(get(&path, start.credential()).status, 403);
    assert_eq!(post(&cancel_path, outsider.credential(), "").status, 404);
    assert_eq!(post(&cancel_path, read.credential(), "").status, 403);
    let active = wait_until(&path, &|value| value["items"][0]["status"] == "running");
    assert_eq!(active["items"][1]["status"], "pending");
    assert_eq!(active["can_cancel"], true);
    assert_eq!(post(&cancel_path, cancel.credential(), "").status, 202);
    assert_eq!(post(&cancel_path, cancel.credential(), "").status, 409);
    source.execute_batch("ROLLBACK;").unwrap();
    let cancelled = wait_until(&path, &|value| value["status"] == "cancelled");
    assert_eq!(cancelled["items"][0]["status"], "cancelled");
    assert_eq!(cancelled["items"][1]["status"], "skipped");
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 0);

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let path = start_batch();
    let active = wait_until(&path, &|value| value["items"][0]["status"] == "running");
    assert_eq!(active["items"][1]["status"], "pending");
    assert!(store.revoke_backup_token(&start.metadata.id).unwrap());
    assert_eq!(
        post(BATCHES, start.credential(), &approve.to_string()).status,
        401
    );
    source.execute_batch("ROLLBACK;").unwrap();
    let finished = wait_until(&path, &|value| value["status"] == "partial_success");
    assert_eq!(finished["items"][0]["status"], "succeeded");
    assert_eq!(finished["items"][1]["status"], "rejected");
    assert_eq!(fs::read_dir(&first_output).unwrap().count(), 1);
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 0);
    assert!(finished.get("resolved_variables").is_none());
    for item in finished["items"].as_array().unwrap() {
        assert!(item.get("message").is_none() && item.get("output").is_none());
        for attempt in item["attempts"].as_array().unwrap() {
            assert!(attempt.get("message").is_none());
        }
    }
    assert!(!finished.to_string().contains("fixture-private-label"));
    assert!(!finished.to_string().contains("fixture-local-prefix"));

    let new_start = store
        .issue_backup_token(&project.id, &[BackupScope::Start], 3600)
        .unwrap();
    let accepted = post(BATCHES, new_start.credential(), &approve.to_string());
    assert_eq!(accepted.status, 202);
    let success_id = accepted.body["batch_id"].as_str().unwrap();
    let success_path = format!("{BATCHES}/{success_id}");
    let success = wait_until(&success_path, &|value| value["status"] == "succeeded");
    assert_eq!(success["succeeded_count"], 2);
    assert_eq!(fs::read_dir(&second_output).unwrap().count(), 1);

    let local = serde_json::to_value(
        store
            .run_backup_batch(
                serde_json::from_value(definition).unwrap(),
                "PROD",
                None,
                |_| {},
            )
            .unwrap(),
    )
    .unwrap();
    let local_id = local["id"].as_str().unwrap();
    assert_eq!(
        get(&format!("{BATCHES}/{local_id}"), read.credential()).status,
        404
    );
    let db = Connection::open(&workspace).unwrap();
    db.execute("INSERT INTO backup_email_deliveries(batch_id, settings_revision, status, finished_at, message)
        VALUES (?1, 1, 'failed', 42, 'fixture-internal-diagnostic')", [success_id]).unwrap();
    assert_eq!(
        get(&success_path, read.credential()).body["email"],
        json!({"status": "failed", "finished_at": 42})
    );
    let audit_count: i64 = db
        .query_row(
            "SELECT count(*) FROM audit_events WHERE policy='project-scoped-backup-token'
        AND project_id=?1 AND operation IN ('backup.api.batch.start', 'backup.api.batch.cancel')",
            [&project.id],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(audit_count, 4);

    source.execute_batch("BEGIN EXCLUSIVE;").unwrap();
    let accepted = post(BATCHES, new_start.credential(), &approve.to_string());
    assert_eq!(accepted.status, 202);
    let interrupted_path = format!("{BATCHES}/{}", accepted.body["batch_id"].as_str().unwrap());
    wait_until(&interrupted_path, &|value| {
        value["items"][0]["status"] == "running"
    });
    drop(server);
    source.execute_batch("ROLLBACK;").unwrap();
    let (_restarted, new_address) = Server::start(root);
    let interrupted = request(
        new_address,
        "GET",
        &interrupted_path,
        Some(read.credential()),
        "",
        None,
        None,
    );
    assert_eq!(interrupted.status, 200);
    assert_eq!(interrupted.body["status"], "interrupted");
    assert_eq!(interrupted.body["items"][0]["status"], "interrupted");
    assert_eq!(interrupted.body["items"][1]["status"], "skipped");
}

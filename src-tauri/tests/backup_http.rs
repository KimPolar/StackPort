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

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use stackport_core::{Store, TerminalMacro, TerminalMacroWrite, TerminalSnippetWrite};

fn command(text: &str, wait: &str, timeout: u64) -> Value {
    json!({"kind": "command", "text": text, "waitFor": wait, "timeoutSeconds": timeout})
}

fn key(key: &str, timeout: u64) -> Value {
    json!({"kind": "key", "key": key, "timeoutSeconds": timeout})
}

fn create(name: &str, shell: &str, steps: Vec<Value>) -> TerminalMacroWrite {
    serde_json::from_value(json!({
        "kind": "create", "input": {"name": name, "shell": shell, "steps": steps}
    }))
    .unwrap()
}

fn update(item: &TerminalMacro, text: &str) -> TerminalMacroWrite {
    serde_json::from_value(json!({
        "kind": "update", "id": item.id, "revision": item.revision,
        "input": {"name": "PRIVATE_NEW", "shell": "powershell", "steps": [command(text, "", 1)]}
    }))
    .unwrap()
}

#[test]
fn ordered_steps_round_trip_and_stale_edits_and_deletes_are_rejected() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let steps = vec![
        key("Ctrl+L", 1),
        command("  echo {{이름}} {{개수=10}}  ", "  PRIVATE_WAIT  ", 300),
        command("tool --password={{암호}}", "", 5),
        key("Ctrl+C", 12),
    ];
    let first = store
        .save_terminal_macro(create("  PRIVATE_NAME  ", "posix", steps.clone()))
        .unwrap();
    assert_eq!(first.name, "PRIVATE_NAME");
    assert!(!format!("{first:?}").contains("PRIVATE"));
    assert!(store
        .save_terminal_macro(create("private_name", "cmd", vec![key("Ctrl+C", 1)]))
        .unwrap_err()
        .contains("같은 이름"));
    let other = Store::open_existing(&path).unwrap();
    assert!(other.terminal_macro_is_current(&first.id, 1).unwrap());
    assert!(!other.terminal_macro_is_current("unknown", 1).unwrap());
    assert_eq!(
        serde_json::to_value(other.list_terminal_macros().unwrap()).unwrap(),
        json!([{
            "id": first.id, "revision": 1, "name": "PRIVATE_NAME", "shell": "posix", "steps": steps
        }])
    );
    let saved = store
        .save_terminal_macro(update(&first, "echo PRIVATE_COMMAND"))
        .unwrap();
    assert_eq!(saved.id, first.id);
    assert_eq!(saved.revision, 2);
    assert!(!other.terminal_macro_is_current(&first.id, 1).unwrap());
    assert!(other.terminal_macro_is_current(&saved.id, 2).unwrap());
    assert!(other
        .save_terminal_macro(update(&first, "echo old"))
        .is_err());
    assert!(other.delete_terminal_macro(&first.id, 1).is_err());
    assert_eq!(
        serde_json::to_value(other.list_terminal_macros().unwrap()).unwrap(),
        json!([{
            "id": saved.id, "revision": 2, "name": "PRIVATE_NEW", "shell": "powershell",
            "steps": [command("echo PRIVATE_COMMAND", "", 1)]
        }])
    );
    other
        .delete_terminal_macro(&saved.id, saved.revision)
        .unwrap();
    assert!(!store.terminal_macro_is_current(&saved.id, 2).unwrap());
    assert!(store
        .save_terminal_macro(update(&saved, "echo old"))
        .is_err());
    assert!(store.list_terminal_macros().unwrap().is_empty());
    let audit = store.list_audit_events(None).unwrap();
    assert!(!serde_json::to_string(&audit).unwrap().contains("PRIVATE"));
    assert_eq!(
        audit
            .events
            .iter()
            .map(|e| e.operation.as_str())
            .collect::<Vec<_>>(),
        [
            "terminal_macro.delete",
            "terminal_macro.update",
            "terminal_macro.create"
        ]
    );
    assert!(audit.events.iter().all(|e| e.project_id.is_none()
        && e.profile_id.is_none()
        && e.object_name.is_none()
        && e.affected_count == Some(1)));
}

#[test]
fn validates_shell_key_timeouts_utf8_and_step_count_but_preserves_wait_spaces() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let name = "한".repeat(80);
    let limit = "한".repeat(1365);
    let over = format!("{limit}x");
    for input in [
        create("", "cmd", vec![key("Ctrl+L", 1)]),
        create(&format!("{name}한"), "cmd", vec![key("Ctrl+L", 1)]),
        create("x", "any", vec![key("Ctrl+C", 1)]),
        create("x", "cmd", vec![]),
        create("x", "cmd", vec![key("Ctrl+C", 1); 257]),
        create("x", "cmd", vec![key("Enter", 5)]),
        create("x", "cmd", vec![key("Ctrl+C", 0)]),
        create("x", "cmd", vec![key("Ctrl+L", 301)]),
        create("x", "cmd", vec![command("echo", "", 0)]),
        create("x", "cmd", vec![command("echo", "", 301)]),
        create("x", "cmd", vec![command("  ", "ready", 1)]),
        create("x", "cmd", vec![command(&over, "", 1)]),
        create("x", "cmd", vec![command("echo", &over, 1)]),
    ] {
        assert!(store.save_terminal_macro(input).is_err());
    }
    for mark in [
        '\0', '\r', '\n', '\t', '\x1b', '\x7f', '\u{85}', '\u{061c}', '\u{200f}', '\u{2028}',
        '\u{2029}', '\u{202e}', '\u{2066}', '\u{2069}', '\u{fffd}',
    ] {
        let bad = format!("abc{mark}");
        for input in [
            create(&bad, "cmd", vec![key("Ctrl+C", 1)]),
            create("x", "cmd", vec![command(&bad, "", 1)]),
            create("x", "cmd", vec![command("echo", &bad, 1)]),
        ] {
            assert!(store.save_terminal_macro(input).is_err());
        }
    }
    let mut steps = vec![key("Ctrl+L", 1); 254];
    steps.push(command(&limit, &limit, 300));
    steps.push(command("echo ok", "   ", 1));
    let saved = store
        .save_terminal_macro(create(&name, "cmd", steps.clone()))
        .unwrap();
    assert_eq!(saved.name, name);
    assert_eq!(serde_json::to_value(saved.steps).unwrap(), json!(steps));
}

#[test]
fn secrets_runtime_arguments_and_execution_results_cannot_be_persisted() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for text in [
        "set PGPASSWORD=PRIVATE",
        "curl -u name:PRIVATE host",
        "curl -H 'Authorization: Bearer PRIVATE'",
        "tool --token={{입력=PRIVATE}}",
        "tool {{accessToken=PRIVATE}}",
        "psql postgres://user:PRIVATE@localhost/db",
        "echo ghp_PRIVATE0000000000000000",
        "비밀번호=PRIVATE",
        "zip -P PRIVATE file.zip src",
        "/usr/bin/zip -rPPRIVATE file.zip src",
        "unzip '-PPRIVATE' file.zip",
        "7z a file.7z -pPRIVATE src",
        r#""C:\Program Files\7-Zip\7z.exe" x "-pPRIVATE" file.7z"#,
        "7zz x file.7z -p'PRIVATE'",
        "echo PRIVATE | sudo -S whoami",
        "printf PRIVATE|/usr/bin/sudo -u user -kS id",
        "sudo --stdin whoami <<< 'PRIVATE'",
    ] {
        for input in [
            create("x", "cmd", vec![command(text, "", 1)]),
            create("x", "cmd", vec![command("echo ok", text, 1)]),
            create(text, "cmd", vec![key("Ctrl+C", 1)]),
        ] {
            let error = store.save_terminal_macro(input).unwrap_err();
            assert!(
                error.contains("민감") && !error.contains("PRIVATE") && !error.contains("변수")
            );
        }
    }
    let raw = json!({"kind":"create","input":{"name":"x","shell":"cmd","steps":[command("echo {{x}}", "", 5)]}});
    for field in ["values", "output", "session", "profileId", "revision"] {
        for level in 0..3 {
            let mut value = raw.clone();
            match level {
                0 => value[field] = json!("PRIVATE"),
                1 => value["input"][field] = json!("PRIVATE"),
                _ => value["input"]["steps"][0][field] = json!("PRIVATE"),
            }
            assert!(serde_json::from_value::<TerminalMacroWrite>(value).is_err());
        }
    }
    assert!(store.list_terminal_macros().unwrap().is_empty());
    assert!(store.list_audit_events(None).unwrap().events.is_empty());
}

#[test]
fn short_switches_are_scoped_to_their_utility_and_case() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let steps = [
        "unzip -p file.zip readme",
        "ssh -p 22 user@host",
        "scp -P 2222 file.zip user@host:/tmp",
        "sudo -s",
        "sudo journalctl -S today",
        "7z a backup.7z /projects/source",
        "7z l backup.7z && mkdir -p logs",
    ]
    .map(|text| command(text, "", 5));
    store
        .save_terminal_macro(create("점검", "posix", steps.to_vec()))
        .unwrap();
}

#[test]
fn macro_count_is_independent_of_the_snippet_quota() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute(
        "WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n < 256)
         INSERT INTO terminal_macros(id, name, shell, steps) SELECT 'id-'||n, 'macro-'||n, 'cmd', ?1 FROM nums",
        params![json!([key("Ctrl+C", 10)]).to_string()],
    ).unwrap();
    store
        .save_terminal_macro(create("extra", "cmd", vec![command("dir", "", 5)]))
        .unwrap();
    assert_eq!(store.list_terminal_macros().unwrap().len(), 257);
}

#[test]
fn v77_migration_preserves_snippets_and_backs_up_before_adding_macros() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("기존").unwrap();
    let snippet: TerminalSnippetWrite = serde_json::from_value(json!({
        "kind": "create", "snippet": {"name":"상태","shell":"posix","body":"pwd"}
    }))
    .unwrap();
    let saved = store
        .save_terminal_snippet(Some(&project.id), snippet)
        .unwrap();
    drop(store);
    Connection::open(&path)
        .unwrap()
        .execute_batch("DROP TABLE terminal_macros; PRAGMA user_version=77;")
        .unwrap();
    let migrated = Store::open_existing(&path).unwrap();
    assert!(migrated.list_terminal_macros().unwrap().is_empty());
    assert_eq!(
        migrated.list_terminal_snippets(Some(&project.id)).unwrap()[0].id,
        saved.id
    );
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        80
    );
    let backup = std::fs::read_dir(dir.path())
        .unwrap()
        .flatten()
        .find(|entry| {
            entry
                .file_name()
                .to_string_lossy()
                .starts_with("workspace.sqlite.v77-")
        })
        .unwrap();
    let old = Connection::open(backup.path()).unwrap();
    assert_eq!(
        old.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        77
    );
    assert_eq!(
        old.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name='terminal_macros'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

#[test]
fn failed_migration_rolls_back_the_new_table_and_workspace_version() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    Store::open(&path).unwrap();
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "DROP TABLE terminal_macros;
        CREATE TABLE terminal_macro_names(occupied TEXT); PRAGMA user_version=77;",
    )
    .unwrap();
    assert!(Store::open_existing(&path).is_err());
    assert_eq!(
        db.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0))
            .unwrap(),
        77
    );
    assert_eq!(
        db.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE name='terminal_macros'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
}

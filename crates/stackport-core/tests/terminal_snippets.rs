use rusqlite::{params, Connection};
use serde_json::json;
use stackport_core::{Store, TerminalSnippet, TerminalSnippetWrite};

fn create(name: &str, shell: &str, body: &str) -> TerminalSnippetWrite {
    serde_json::from_value(json!({
        "kind": "create", "snippet": { "name": name, "shell": shell, "body": body }
    }))
    .unwrap()
}

fn update(item: &TerminalSnippet, name: &str, body: &str) -> TerminalSnippetWrite {
    serde_json::from_value(json!({
        "kind": "update", "id": item.id, "revision": item.revision,
        "snippet": { "name": name, "shell": "powershell", "body": body }
    }))
    .unwrap()
}

#[test]
fn scoped_names_and_versions_survive_reopen_and_prevent_stale_writes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("개발").unwrap();
    let second = store.create_project("운영").unwrap();
    let scope = Some(project.id.as_str());
    let other = Some(second.id.as_str());
    let personal = store
        .save_terminal_snippet(None, create("  Status  ", "any", "  echo {{이름}}  "))
        .unwrap();
    let shared = store
        .save_terminal_snippet(scope, create("Status", "cmd", "dir"))
        .unwrap();
    assert_eq!(personal.name, "Status");
    assert_eq!(personal.body, "  echo {{이름}}  ");
    assert_ne!(personal.id, shared.id);
    assert!(store.list_terminal_snippets(other).unwrap().is_empty());
    for target in [None, scope] {
        assert!(store
            .save_terminal_snippet(target, create("status", "posix", "ls"))
            .unwrap_err()
            .contains("같은 이름"));
    }
    for (target, item) in [(None, &shared), (scope, &personal), (other, &shared)] {
        assert!(store
            .save_terminal_snippet(target, update(item, "changed", "Get-Date"))
            .is_err());
        assert!(store
            .delete_terminal_snippet(target, &item.id, item.revision)
            .is_err());
    }
    let saved = store
        .save_terminal_snippet(scope, update(&shared, "Clock", "Get-Date"))
        .unwrap();
    assert_eq!(saved.id, shared.id);
    assert_eq!(saved.revision, 2);
    assert!(store
        .save_terminal_snippet(scope, update(&shared, "Clock", "old"))
        .is_err());
    assert!(store
        .delete_terminal_snippet(scope, &shared.id, shared.revision)
        .is_err());
    let store = Store::open_existing(&path).unwrap();
    assert_eq!(
        store.list_terminal_snippets(None).unwrap()[0].body,
        personal.body
    );
    assert_eq!(
        serde_json::to_value(&store.list_terminal_snippets(scope).unwrap()[0]).unwrap(),
        json!({
            "id": saved.id, "revision": 2, "name": "Clock", "shell": "powershell", "body": "Get-Date"
        })
    );
    store
        .delete_terminal_snippet(scope, &saved.id, saved.revision)
        .unwrap();
    assert!(store.list_terminal_snippets(scope).unwrap().is_empty());
    assert!(store
        .save_terminal_snippet(scope, update(&saved, "Clock", "old"))
        .is_err());
}

#[test]
fn validates_single_line_commands_and_limits_in_unicode_and_utf8() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    let name = "가".repeat(80);
    let body = "글".repeat(1365);
    for write in [
        create(" ", "any", "echo"),
        create("x", "bash", "echo"),
        create("x", "any", " "),
        create(&format!("{name}가"), "any", "echo"),
        create("x", "any", &format!("{body}x")),
    ] {
        assert!(store.save_terminal_snippet(None, write).is_err());
    }
    for control in [
        '\0', '\t', '\n', '\r', '\x1b', '\x7f', '\u{85}', '\u{61c}', '\u{200f}', '\u{2028}',
        '\u{2029}', '\u{202e}', '\u{2066}', '\u{2069}', '\u{fffd}',
    ] {
        let bad = format!("test{control}");
        assert!(store
            .save_terminal_snippet(None, create(&bad, "any", "echo"))
            .is_err());
        assert!(store
            .save_terminal_snippet(None, create("test", "any", &bad))
            .is_err());
    }
    let saved = store
        .save_terminal_snippet(None, create(&name, "posix", &body))
        .unwrap();
    assert_eq!(saved.name, name);
    assert_eq!(saved.body.len(), 4095);
    assert!(serde_json::from_value::<TerminalSnippetWrite>(json!({
        "kind": "create", "project_id": "injected", "snippet": {"name":"x","shell":"any","body":"echo"}
    })).is_err());
}

#[test]
fn refuses_literal_credentials_and_keeps_audit_and_debug_free_of_user_text() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(&dir.path().join("workspace.sqlite")).unwrap();
    for body in [
        "password=PRIVATE_VALUE",
        "export API_TOKEN='PRIVATE_VALUE'",
        "tool --password PRIVATE_VALUE",
        "curl -H 'Authorization: Bearer PRIVATE_VALUE'",
        "Authorization: Basic PRIVATE_VALUE",
        r#"echo '{"api_key":"PRIVATE_VALUE"}'"#,
        "https://user:PRIVATE_VALUE@example.test",
        "token={{토큰}}PRIVATE_VALUE",
        "set PGPASSWORD=PRIVATE_VALUE",
        "curl -u user:PRIVATE_VALUE https://example.test",
        "tool --password={{입력=PRIVATE_VALUE}}",
        "tool {{accessToken=PRIVATE_VALUE}}",
        "tool -Password 'PRIVATE_VALUE'",
    ] {
        let error = store
            .save_terminal_snippet(None, create("PRIVATE_NAME", "any", body))
            .unwrap_err();
        assert!(error.contains("변수"));
        assert!(!error.contains("PRIVATE"));
    }
    assert!(store.list_terminal_snippets(None).unwrap().is_empty());
    let item = store
        .save_terminal_snippet(
            None,
            create(
                "PRIVATE_NAME",
                "posix",
                "curl -H 'Authorization: Bearer {{토큰}}' https://example.test/PRIVATE_BODY",
            ),
        )
        .unwrap();
    assert!(!format!("{item:?}").contains("PRIVATE"));
    assert!(store
        .save_terminal_snippet(None, update(&item, "x", "token=PRIVATE_VALUE"))
        .is_err());
    let saved = store
        .save_terminal_snippet(
            None,
            update(&item, "PRIVATE_NEW", "tool --password={{암호}}"),
        )
        .unwrap();
    store
        .delete_terminal_snippet(None, &saved.id, saved.revision)
        .unwrap();
    let audit = store.list_audit_events(None).unwrap();
    assert!(!serde_json::to_string(&audit).unwrap().contains("PRIVATE"));
    assert_eq!(
        audit
            .events
            .iter()
            .map(|e| e.operation.as_str())
            .collect::<Vec<_>>(),
        [
            "terminal_snippet.delete",
            "terminal_snippet.update",
            "terminal_snippet.create"
        ]
    );
    assert!(audit
        .events
        .iter()
        .all(|e| e.project_id.is_none() && e.object_name.is_none() && e.affected_count == Some(1)));
}

#[test]
fn archival_blocks_project_access_and_duplication_copies_only_project_snippets() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("원본").unwrap();
    let scope = Some(project.id.as_str());
    let personal = store
        .save_terminal_snippet(None, create("개인", "any", "echo ok"))
        .unwrap();
    let item = store
        .save_terminal_snippet(scope, create("시각", "posix", "date"))
        .unwrap();
    let item = store
        .save_terminal_snippet(scope, update(&item, "시각", "Get-Date"))
        .unwrap();
    store.archive_project(&project.id).unwrap();
    assert!(store.list_terminal_snippets(scope).is_err());
    assert!(store
        .save_terminal_snippet(scope, create("추가", "any", "echo"))
        .is_err());
    assert!(store
        .save_terminal_snippet(scope, update(&item, "수정", "echo"))
        .is_err());
    assert!(store
        .delete_terminal_snippet(scope, &item.id, item.revision)
        .is_err());
    store.unarchive_project(&project.id).unwrap();
    let copy = store.duplicate_project(&project.id, "복제").unwrap();
    store.delete_project(&project.id).unwrap();
    assert!(store.list_terminal_snippets(scope).is_err());
    assert!(store
        .save_terminal_snippet(scope, create("추가", "any", "echo"))
        .is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM terminal_snippets WHERE project_id=?1",
            [&project.id],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    let copied = store.list_terminal_snippets(Some(&copy.id)).unwrap();
    assert_eq!(copied.len(), 1);
    assert_ne!(copied[0].id, item.id);
    assert_eq!(copied[0].revision, 1);
    assert_eq!(copied[0].body, item.body);
    assert_eq!(copied[0].shell, item.shell);
    assert_eq!(
        store.list_terminal_snippets(None).unwrap()[0].id,
        personal.id
    );
}

#[test]
fn quota_applies_per_scope_and_still_allows_edits_at_capacity() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("한도").unwrap();
    let db = Connection::open(&path).unwrap();
    for scope in [None, Some(project.id.as_str())] {
        db.execute(
            "WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<127)
             INSERT INTO terminal_snippets(id,project_id,name,shell,body)
             SELECT coalesce(?1,'personal') || n, ?1, 'seed-' || n, 'any', 'echo' FROM nums",
            params![scope],
        )
        .unwrap();
        let last = store
            .save_terminal_snippet(scope, create("last", "any", "echo"))
            .unwrap();
        assert!(store
            .save_terminal_snippet(scope, create("extra", "any", "echo"))
            .unwrap_err()
            .contains("128"));
        assert!(store
            .save_terminal_snippet(scope, update(&last, "last", "Get-Date"))
            .is_ok());
        assert_eq!(store.list_terminal_snippets(scope).unwrap().len(), 128);
    }
}

#[test]
fn v76_migration_preserves_existing_projects_and_creates_empty_collections() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workspace.sqlite");
    let project = Store::open(&path).unwrap().create_project("기존").unwrap();
    Connection::open(&path)
        .unwrap()
        .execute_batch("DROP TABLE terminal_snippets; PRAGMA user_version = 76;")
        .unwrap();
    let store = Store::open_existing(&path).unwrap();
    assert_eq!(store.list_projects().unwrap()[0].id, project.id);
    assert!(store
        .list_terminal_snippets(Some(&project.id))
        .unwrap()
        .is_empty());
    assert!(store.list_terminal_snippets(None).unwrap().is_empty());
    store
        .save_terminal_snippet(None, create("personal", "any", "echo"))
        .unwrap();
    assert!(store
        .save_terminal_snippet(None, create("PERSONAL", "any", "echo"))
        .is_err());
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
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
                .starts_with("workspace.sqlite.v76-")
        })
        .unwrap();
    let old = Connection::open(backup.path()).unwrap();
    assert_eq!(
        old.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        76
    );
}

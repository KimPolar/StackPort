use rusqlite::Connection;
use serde_json::json;
use stackport_core::{
    EditCellChange, EditGridChange, EditInput, EditKey, RowChange, RowInsertField, Store,
};

fn input(value: &str) -> EditInput {
    EditInput {
        kind: "text".into(),
        value: value.into(),
    }
}

fn key(id: &str) -> Vec<EditKey> {
    vec![EditKey {
        name: "id".into(),
        kind: "integer".into(),
        value: id.into(),
    }]
}

fn setup() -> (tempfile::TempDir, Store, String, Connection) {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("source.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch("CREATE TABLE notes (id INTEGER PRIMARY KEY, note TEXT NOT NULL CHECK(note != 'secret-failure'));
        INSERT INTO notes(note) VALUES ('private-old'),('private-other');").unwrap();
    let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("test").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "test", source.to_str().unwrap(), "PROD")
        .unwrap();
    (dir, store, profile.id, db)
}

#[test]
fn store_clones_share_only_prepared_statements_and_a_fresh_workspace_has_no_edit_history() {
    let (dir, store, id, db) = setup();
    let other = store.clone();
    let insert = store
        .begin_row_change(&id, "notes", RowChange::Insert)
        .unwrap();
    let proposal = store
        .preview_row_insert(
            &insert.token,
            vec![RowInsertField {
                column: "note".into(),
                input: input("private-new"),
            }],
        )
        .unwrap();
    assert!(store
        .apply_row_change(&insert.token, &proposal.approval, "")
        .is_err());
    assert!(store.list_edit_history().is_empty());
    store
        .apply_row_change(&insert.token, &proposal.approval, "PROD")
        .unwrap();
    let edit = store.begin_cell_edit(&id, "notes", key("3")).unwrap();
    store
        .preview_cell_edit(&edit.token, "note", input("private-next"))
        .unwrap();
    store.apply_cell_edit(&edit.token, "PROD").unwrap();
    let delete = store
        .begin_row_change(&id, "notes", RowChange::Delete { keys: key("3") })
        .unwrap();
    let preview = delete.preview.unwrap();
    store
        .apply_row_change(&delete.token, &preview.approval, "PROD")
        .unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM notes", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        2
    );
    let log = json!(other.list_edit_history());
    assert_eq!(log.as_array().unwrap().len(), 3);
    for (i, verb) in ["DELETE FROM", "UPDATE OR ABORT", "INSERT OR ABORT"]
        .iter()
        .enumerate()
    {
        let entry = &log[i];
        assert_eq!(entry["engine"], "sqlite");
        assert_eq!(entry["environment"], "PROD");
        assert_eq!(entry["profile_id"], id);
        assert_eq!(entry["table"], "notes");
        assert_eq!(entry["status"], "committed");
        assert_eq!(entry["affected_rows"], 1);
        assert_eq!(entry["commit_attempted"], true);
        let statement = entry["statements"][0]["sql"].as_str().unwrap();
        assert!(statement.starts_with(verb) && statement.contains('?'));
    }
    for hidden in ["private-", &insert.token, &proposal.approval, &delete.token] {
        assert!(!log.to_string().contains(hidden));
    }
    assert!(Store::open_existing(dir.path().join("workspace.sqlite"))
        .unwrap()
        .list_edit_history()
        .is_empty());
    let removed = log[1]["id"].as_str().unwrap().to_owned();
    assert_eq!(other.clear_edit_history(&[removed]).len(), 2);
    assert_eq!(store.list_edit_history().len(), 2);
    let audit = json!(store.list_audit_events(None).unwrap().events).to_string();
    assert!(audit.contains("sqlite.cell.update"));
    assert!(!audit.contains("UPDATE OR ABORT"));
}

#[test]
fn late_failure_records_rollback_and_conflict_without_disclosing_the_error_or_prior_values() {
    let (_dir, store, id, db) = setup();
    let session = store
        .begin_grid_edit(&id, "notes", vec![key("1"), key("2")])
        .unwrap();
    let changes = ["private-first", "secret-failure"]
        .into_iter()
        .enumerate()
        .map(|(row, value)| EditGridChange {
            row,
            cells: vec![EditCellChange {
                column: "note".into(),
                input: input(value),
            }],
        })
        .collect();
    let preview = store.preview_grid_edit(&session.token, changes).unwrap();
    assert!(store
        .apply_grid_edit(&session.token, &preview.approval, "PROD")
        .is_err());
    assert_eq!(
        db.query_row("SELECT note FROM notes WHERE id=1", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "private-old"
    );
    let entry = &json!(store.list_edit_history())[0];
    assert_eq!(entry["status"], "rolled_back");
    assert_eq!(entry["issue"], "constraint");
    assert_eq!(entry["affected_rows"], 0);
    assert_eq!(entry["planned_rows"], 2);
    assert_eq!(entry["first_row"], 2);
    assert_eq!(entry["statements"][0]["repetitions"], 2);
    assert!(!entry.to_string().contains("secret-failure"));
    assert!(!entry.to_string().contains("private-"));
    let edit = store.begin_cell_edit(&id, "notes", key("1")).unwrap();
    store
        .preview_cell_edit(&edit.token, "note", input("private-edited"))
        .unwrap();
    db.execute("UPDATE notes SET note='concurrent' WHERE id=1", [])
        .unwrap();
    assert!(store.apply_cell_edit(&edit.token, "PROD").is_err());
    let log = json!(store.list_edit_history());
    assert_eq!(log[0]["status"], "rolled_back");
    assert_eq!(log[0]["issue"], "conflict");
    assert_eq!(log[0]["first_row"], 1);
    assert_eq!(log[0]["statements"], json!([]));
}

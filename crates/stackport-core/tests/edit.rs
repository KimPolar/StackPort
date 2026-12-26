use rusqlite::Connection;
use stackport_core::{EditCellChange, EditGridChange, EditInput, EditKey, RowChange, RowInsertField, Store};
use std::path::Path;
use tempfile::TempDir;

fn setup(environment: &str) -> (TempDir, Store, String) {
    let dir = tempfile::tempdir().unwrap();
    let source = dir.path().join("data.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch(
        "CREATE TABLE records (id INTEGER PRIMARY KEY, unique_name TEXT UNIQUE,
        note TEXT NOT NULL, count INTEGER, other TEXT, payload BLOB);
        INSERT INTO records VALUES (1, 'key', 'before', 3, 'other', x'00ff');",
    )
    .unwrap();
    drop(db);
    let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("test").unwrap();
    let profile = store
        .create_sqlite_profile(&project.id, "db", source.to_str().unwrap(), environment)
        .unwrap();
    (dir, store, profile.id)
}

fn key() -> Vec<EditKey> {
    vec![EditKey {
        name: "id".into(),
        kind: "integer".into(),
        value: "1".into(),
    }]
}
fn input(kind: &str, value: &str) -> EditInput {
    EditInput {
        kind: kind.into(),
        value: value.into(),
    }
}

#[test]
fn json_import_rolls_back_affinity_changes_and_keeps_selected_storage_types() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute(
        "CREATE TABLE exact_rows (id INTEGER PRIMARY KEY, count INTEGER,
        label TEXT DEFAULT 'fallback', amount TEXT, payload BLOB, ratio REAL)",
        [],
    )
    .unwrap();
    let begin = || {
        store
            .begin_row_change(&profile, "exact_rows", RowChange::ImportFile)
            .unwrap()
    };
    let columns = || {
        ["count", "label", "amount", "payload", "ratio"]
            .map(str::to_owned)
            .to_vec()
    };
    let field = |column: &str, kind, value| RowInsertField {
        column: column.into(),
        input: input(kind, value),
    };
    let rows = |preserve| {
        vec![
            vec![
                field("count", "integer", "9007199254740993"),
                field("label", "text", ""),
                field("amount", "text", "9223372036854775808.123456789"),
                field("payload", "blob_hex", "0041FF"),
                field("ratio", "real", "inf"),
            ],
            vec![if preserve {
                field("count", "integer", "0")
            } else {
                field("count", "text", "9223372036854775808")
            }],
        ]
    };
    let invalid = begin();
    let preview = store
        .preview_json_import(&invalid.token, columns(), rows(false))
        .unwrap();
    assert_eq!(preview.rows[0][3].as_ref().unwrap().display, "\\x0041ff");
    let error = store
        .apply_row_paste(&invalid.token, &preview.approval, "")
        .err()
        .expect("SQLite affinity must be checked");
    assert!(
        error.contains("2행") && error.contains("저장 타입") && error.contains("롤백"),
        "{error}"
    );
    assert_eq!(
        db.query_row("SELECT count(*) FROM exact_rows", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );

    let import = begin();
    let preview = store
        .preview_json_import(&import.token, columns(), rows(true))
        .unwrap();
    assert_eq!(preview.row_count, 2);
    store
        .apply_row_paste(&import.token, &preview.approval, "")
        .unwrap();
    let actual = db
        .query_row(
            "SELECT count, label, amount, hex(payload), ratio FROM exact_rows WHERE id=1",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, f64>(4)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(
        actual,
        (
            9007199254740993,
            String::new(),
            "9223372036854775808.123456789".into(),
            "0041FF".into(),
            f64::INFINITY
        )
    );
    assert_eq!(
        db.query_row("SELECT label FROM exact_rows WHERE id=2", [], |row| row
            .get::<_, String>(
            0
        ))
        .unwrap(),
        "fallback"
    );
}

#[test]
fn delimited_import_validates_all_rows_beyond_the_sample_and_commits_once() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute(
        "CREATE TABLE intake (id INTEGER PRIMARY KEY, tag TEXT NOT NULL UNIQUE)",
        [],
    )
    .unwrap();
    let make_rows = |duplicate_last| {
        (1..=120)
            .map(|index| {
                let value = if duplicate_last && index == 120 {
                    1
                } else {
                    index
                };
                vec![RowInsertField {
                    column: "tag".into(),
                    input: input("text", &format!("file-record-{value}")),
                }]
            })
            .collect()
    };
    let columns = || vec!["tag".into()];
    let count = || {
        db.query_row("SELECT count(*) FROM intake", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };

    let clipboard = store
        .begin_row_change(&profile, "intake", RowChange::Paste)
        .unwrap();
    assert!(store
        .preview_row_paste(&clipboard.token, columns(), make_rows(false))
        .is_err());
    let import = || {
        store
            .begin_row_change(&profile, "intake", RowChange::ImportFile)
            .unwrap()
    };
    let invalid = import();
    let proposal = store
        .preview_row_paste(&invalid.token, columns(), make_rows(true))
        .unwrap();
    assert_eq!((proposal.row_count, proposal.rows.len()), (120, 25));
    assert_eq!(count(), 0);
    let error = store
        .apply_row_paste(&invalid.token, &proposal.approval, "PROD")
        .err()
        .expect("duplicate must roll back");
    assert!(
        error.contains("가져오기 120행") && error.contains("전체를 롤백"),
        "{error}"
    );
    assert_eq!(count(), 0);

    let valid = import();
    let proposal = store
        .preview_row_paste(&valid.token, columns(), make_rows(false))
        .unwrap();
    assert!(store
        .apply_row_paste(&valid.token, &proposal.approval, "")
        .is_err());
    let saved = store
        .apply_row_paste(&valid.token, &proposal.approval, "PROD")
        .unwrap();
    assert_eq!(saved.rows, 120);
    assert_eq!(count(), 120);
    let history = store.list_audit_events(None).unwrap().events;
    assert!(history
        .iter()
        .any(|event| event.operation == "sqlite.row.import"
            && event.outcome == "succeeded"
            && event.affected_count == Some(120)));
    assert!(!serde_json::to_string(&history)
        .unwrap()
        .contains("file-record"));
}

#[test]
fn clipboard_rows_are_previewed_and_applied_atomically() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch("CREATE TABLE pasted (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL UNIQUE ON CONFLICT REPLACE,
        note TEXT DEFAULT 'server default', amount INTEGER NOT NULL DEFAULT 7);
        INSERT INTO pasted(label) VALUES ('occupied');").unwrap();
    let begin = || {
        store
            .begin_row_change(&profile, "pasted", RowChange::Paste)
            .unwrap()
    };
    let fields = |label, note: Option<(&str, &str)>, amount: Option<&str>| {
        let mut fields = vec![RowInsertField {
            column: "label".into(),
            input: input("text", label),
        }];
        if let Some((kind, value)) = note {
            fields.push(RowInsertField {
                column: "note".into(),
                input: input(kind, value),
            });
        }
        if let Some(value) = amount {
            fields.push(RowInsertField {
                column: "amount".into(),
                input: input("integer", value),
            });
        }
        fields
    };
    let columns = || vec!["label".into(), "note".into(), "amount".into()];
    let count = || {
        db.query_row("SELECT count(*) FROM pasted", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    let conflicting = begin();
    let proposed = store
        .preview_row_paste(
            &conflicting.token,
            columns(),
            vec![fields("first", None, None), fields("occupied", None, None)],
        )
        .unwrap();
    assert_eq!(count(), 1);
    assert!(store
        .apply_row_change(&conflicting.token, &proposed.approval, "PROD")
        .is_err());
    assert!(store
        .apply_row_paste(&conflicting.token, &proposed.approval, "prod")
        .is_err());
    let error = store
        .apply_row_paste(&conflicting.token, &proposed.approval, "PROD")
        .err()
        .unwrap();
    assert!(error.contains("2행") && error.contains("롤백"), "{error}");
    assert_eq!(count(), 1);
    assert_eq!(
        db.query_row("SELECT id FROM pasted WHERE label='occupied'", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap(),
        1
    );

    let session = begin();
    let rows = || {
        vec![
            fields("abc", Some(("null", "")), Some("9007199254740993")),
            fields("def", Some(("text", "")), None),
            fields("ghi", None, Some("0")),
        ]
    };
    let previous = store
        .preview_row_paste(&session.token, columns(), rows())
        .unwrap();
    assert_eq!(
        previous.rows[0][2].as_ref().unwrap().display,
        "9007199254740993"
    );
    assert!(previous.rows[1][2].is_none());
    assert!(store
        .preview_row_paste(&session.token, vec!["label".into(), "label".into()], rows())
        .is_err());
    assert!(store
        .apply_row_paste(&session.token, &previous.approval, "PROD")
        .is_err());
    let approved = store
        .preview_row_paste(&session.token, columns(), rows())
        .unwrap();
    assert_eq!(
        store
            .apply_row_paste(&session.token, &approved.approval, "PROD")
            .unwrap()
            .rows,
        3
    );
    assert!(store
        .apply_row_paste(&session.token, &approved.approval, "PROD")
        .is_err());
    assert_eq!(count(), 4);
    let stored = |label| {
        db.query_row(
            "SELECT note, amount FROM pasted WHERE label=?1",
            [label],
            |row| Ok((row.get::<_, Option<String>>(0)?, row.get::<_, i64>(1)?)),
        )
        .unwrap()
    };
    assert_eq!(stored("abc"), (None, 9007199254740993));
    assert_eq!(stored("def"), (Some(String::new()), 7));
    assert_eq!(stored("ghi"), (Some("server default".into()), 0));
    let events = store.list_audit_events(None).unwrap().events;
    assert!(events
        .iter()
        .any(|event| event.operation == "sqlite.row.paste"
            && event.outcome == "succeeded"
            && event.affected_count == Some(3)
            && event.policy == "sqlite-row-change-prod-confirmed"));
}

#[test]
fn clipboard_batch_rolls_back_on_a_deferred_constraint_at_commit() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE parent (id INTEGER PRIMARY KEY);
        INSERT INTO parent VALUES(1);
        CREATE TABLE incoming (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL
            REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);",
    )
    .unwrap();
    let session = store.begin_row_change(&profile, "incoming", RowChange::Paste).unwrap();
    let rows = ["1", "9"].into_iter().map(|parent| vec![RowInsertField {
        column: "parent_id".into(),
        input: input("integer", parent),
    }]).collect();
    let proposal = store.preview_row_paste(&session.token, vec!["parent_id".into()], rows).unwrap();
    let error = store.apply_row_paste(&session.token, &proposal.approval, "").err().unwrap();
    assert!(error.contains("전체 변경을 롤백"), "{error}");
    let remaining: i64 = db.query_row("SELECT count(*) FROM incoming", [], |row| row.get(0)).unwrap();
    assert_eq!(remaining, 0);
}

#[test]
fn several_cells_share_one_approved_update_and_rollback_together() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE multi_cells (id INTEGER PRIMARY KEY, note TEXT NOT NULL,
        amount INTEGER NOT NULL, other TEXT, CHECK(note <> 'paired' OR amount = 8));
        INSERT INTO multi_cells VALUES (1, 'old', 3, 'original');",
    )
    .unwrap();
    let start = || {
        store
            .begin_cell_edit(&profile, "multi_cells", key())
            .unwrap()
    };
    let change = |column: &str, kind, value| EditCellChange {
        column: column.into(),
        input: input(kind, value),
    };
    let stored = || {
        db.query_row("SELECT note, amount, other FROM multi_cells", [], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .unwrap()
    };
    let condition = start();
    let preview = store
        .preview_row_edit(&condition.token, vec![change("note", "text", "paired")])
        .unwrap();
    assert!(store
        .apply_row_edit(&condition.token, &preview.approval, "PROD")
        .is_err());
    assert_eq!(stored(), ("old".into(), 3, "original".into()));

    let edit = start();
    assert_eq!(edit.max_changes, 16);
    let fields = || {
        vec![
            change("note", "text", "paired"),
            change("amount", "integer", "8"),
            change("other", "text", "original"),
        ]
    };
    let previous = store.preview_row_edit(&edit.token, fields()).unwrap();
    assert_eq!(
        previous
            .changes
            .iter()
            .map(|field| field.column.as_str())
            .collect::<Vec<_>>(),
        ["note", "amount"]
    );
    assert_eq!(previous.changes[1].before.display, "3");
    assert_eq!(previous.changes[1].after.display, "8");
    assert!(store
        .preview_row_edit(
            &edit.token,
            vec![change("note", "text", "one"), change("note", "text", "two")]
        )
        .is_err());
    assert!(store
        .apply_row_edit(&edit.token, &previous.approval, "PROD")
        .is_err());
    let current = store.preview_row_edit(&edit.token, fields()).unwrap();
    assert!(store.apply_cell_edit(&edit.token, "PROD").is_err());
    assert!(store
        .apply_row_edit(&edit.token, &current.approval, "prod")
        .is_err());
    assert_eq!(stored(), ("old".into(), 3, "original".into()));
    let applied = store
        .apply_row_edit(&edit.token, &current.approval, "PROD")
        .unwrap();
    assert_eq!(
        applied
            .cells
            .iter()
            .map(|saved| (saved.column.as_str(), saved.actual.display.as_str()))
            .collect::<Vec<_>>(),
        [("note", "paired"), ("amount", "8")]
    );
    assert!(store
        .apply_row_edit(&edit.token, &current.approval, "PROD")
        .is_err());
    assert_eq!(stored(), ("paired".into(), 8, "original".into()));

    let affine = start();
    let proposal = store
        .preview_row_edit(
            &affine.token,
            vec![
                change("note", "text", "should roll back"),
                change("amount", "text", "8"),
            ],
        )
        .unwrap();
    let error = store
        .apply_row_edit(&affine.token, &proposal.approval, "PROD")
        .unwrap_err();
    assert!(
        error.contains("amount") && error.contains("롤백"),
        "{error}"
    );
    assert_eq!(stored(), ("paired".into(), 8, "original".into()));

    let stale = start();
    let proposal = store
        .preview_row_edit(
            &stale.token,
            vec![
                change("note", "text", "stale"),
                change("amount", "integer", "9"),
            ],
        )
        .unwrap();
    db.execute("UPDATE multi_cells SET other='changed elsewhere'", [])
        .unwrap();
    assert!(store
        .apply_row_edit(&stale.token, &proposal.approval, "PROD")
        .unwrap_err()
        .contains("행이 변경"));
    assert_eq!(stored(), ("paired".into(), 8, "changed elsewhere".into()));
    let fresh = start();
    assert!(store
        .preview_row_edit(
            &fresh.token,
            (0..17)
                .map(|_| change("note", "text", "over limit"))
                .collect()
        )
        .is_err());
    let proposal = store
        .preview_row_edit(&fresh.token, vec![change("note", "text", "cancelled")])
        .unwrap();
    store.cancel_cell_edit(&fresh.token).unwrap();
    assert!(store
        .apply_row_edit(&fresh.token, &proposal.approval, "PROD")
        .is_err());
    assert_eq!(stored(), ("paired".into(), 8, "changed elsewhere".into()));

    let history = store.list_audit_events(None).unwrap().events;
    assert!(history
        .iter()
        .any(|event| event.operation == "sqlite.row.update"
            && event.outcome == "succeeded"
            && event.policy == "sqlite-row-update-prod-confirmed"
            && event.affected_count == Some(1)));
    assert!(!serde_json::to_string(&history)
        .unwrap()
        .contains("should roll back"));
}

#[test]
fn selected_grid_rows_commit_once_and_roll_back_earlier_rows_on_late_failure() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute(
        "INSERT INTO records VALUES (2, 'second', 'before-2', 4, 'other-2', NULL)",
        [],
    )
    .unwrap();
    let keys = |id: &str| {
        let mut keys = key();
        keys[0].value = id.into();
        keys
    };
    let start = || {
        store
            .begin_grid_edit(&profile, "records", vec![keys("1"), keys("2")])
            .unwrap()
    };
    let preview = |token: &str, second: EditInput| {
        store
            .preview_grid_edit(
                token,
                vec![
                    EditGridChange {
                        row: 0,
                        cells: vec![EditCellChange {
                            column: "note".into(),
                            input: input("text", "new-first"),
                        }],
                    },
                    EditGridChange {
                        row: 1,
                        cells: vec![EditCellChange {
                            column: "note".into(),
                            input: second,
                        }],
                    },
                ],
            )
            .unwrap()
    };
    let stored =
        || {
            db.query_row(
            "SELECT (SELECT note FROM records WHERE id=1), (SELECT note FROM records WHERE id=2)",
            [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        ).unwrap()
        };
    assert!(store
        .begin_grid_edit(&profile, "records", vec![keys("1"), keys("01")])
        .is_err());

    let session = start();
    let invalid = preview(&session.token, input("null", ""));
    assert_eq!(invalid.rows[1].changes[0].after.kind, "null");
    assert!(store
        .apply_row_edit(&session.token, &invalid.approval, "PROD")
        .is_err());
    assert!(store
        .apply_grid_edit(&session.token, &invalid.approval, "prod")
        .is_err());
    let error = store
        .apply_grid_edit(&session.token, &invalid.approval, "PROD")
        .unwrap_err();
    assert!(error.contains("2번째") && error.contains("롤백"), "{error}");
    assert_eq!(stored(), ("before".into(), "before-2".into()));
    assert!(store
        .apply_grid_edit(&session.token, &invalid.approval, "PROD")
        .is_err());

    let session = start();
    let stale = preview(&session.token, input("text", "new-second"));
    db.execute("UPDATE records SET note='changed elsewhere' WHERE id=2", [])
        .unwrap();
    let error = store
        .apply_grid_edit(&session.token, &stale.approval, "PROD")
        .unwrap_err();
    assert!(
        error.contains("2번째") && error.contains("행이 변경"),
        "{error}"
    );
    assert_eq!(stored(), ("before".into(), "changed elsewhere".into()));

    let session = start();
    let old = preview(&session.token, input("text", "superseded"));
    let ready = preview(&session.token, input("text", "new-second"));
    assert!(store
        .apply_grid_edit(&session.token, &old.approval, "PROD")
        .is_err());
    assert_eq!(ready.rows[1].changes[0].before.display, "changed elsewhere");
    let saved = store
        .apply_grid_edit(&session.token, &ready.approval, "PROD")
        .unwrap();
    assert!(saved.audit_warning.is_none());
    assert_eq!(
        saved
            .rows
            .iter()
            .map(|row| (row.row, row.cells[0].actual.display.as_str()))
            .collect::<Vec<_>>(),
        [(0, "new-first"), (1, "new-second")]
    );
    assert_eq!(stored(), ("new-first".into(), "new-second".into()));
    let history = store.list_audit_events(None).unwrap().events;
    assert!(history
        .iter()
        .any(|event| event.operation == "sqlite.grid.update"
            && event.outcome == "succeeded"
            && event.policy == "sqlite-grid-update-prod-confirmed"
            && event.affected_count == Some(2)));
    assert!(history
        .iter()
        .any(|event| event.operation == "sqlite.grid.update" && event.outcome == "failed"));
    assert!(!serde_json::to_string(&history)
        .unwrap()
        .contains("new-first"));
}

#[test]
fn row_insert_preserves_defaults_and_explicit_values_and_cannot_replace_a_row() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE additions (id INTEGER PRIMARY KEY AUTOINCREMENT, code TEXT UNIQUE ON CONFLICT REPLACE,
         label TEXT NOT NULL, empty_value TEXT DEFAULT 'nonempty', optional TEXT DEFAULT 'nonnull',
         amount INTEGER DEFAULT 7, created TEXT DEFAULT (date('2026-01-02')));",
    ).unwrap();
    let session = store.begin_row_change(&profile, "additions", RowChange::Insert).unwrap();
    assert!(session.columns[0].auto_key);
    assert!(session.columns[2].required);
    assert!(store.preview_row_insert(&session.token, vec![]).is_err());
    let inputs = || vec![
        RowInsertField { column: "code".into(), input: input("text", "private code") },
        RowInsertField { column: "label".into(), input: input("text", "private label") },
        RowInsertField { column: "empty_value".into(), input: input("text", "") },
        RowInsertField { column: "optional".into(), input: input("null", "") },
        RowInsertField { column: "amount".into(), input: input("integer", "0") },
    ];
    let old = store.preview_row_insert(&session.token, inputs()).unwrap();
    let approved = store.preview_row_insert(&session.token, inputs()).unwrap();
    assert!(store.apply_row_change(&session.token, &old.approval, "PROD").is_err());
    assert!(store.apply_row_change(&session.token, &approved.approval, "prod").is_err());
    let count = |table| db.query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row.get::<_, i64>(0)).unwrap();
    assert_eq!(count("additions"), 0);
    let added = store.apply_row_change(&session.token, &approved.approval, "PROD").unwrap();
    assert_eq!(added.fields.len(), 7);
    assert!(store.apply_row_change(&session.token, &approved.approval, "PROD").is_err());
    let stored = db.query_row("SELECT id, empty_value, optional, amount, created FROM additions", [], |row| {
        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, i64>(3)?, row.get::<_, String>(4)?))
    }).unwrap();
    assert_eq!(stored, (1, "".into(), None, 0, "2026-01-02".into()));
    let duplicate = store.begin_row_change(&profile, "additions", RowChange::Insert).unwrap();
    let approval = store.preview_row_insert(&duplicate.token, inputs()).unwrap();
    assert!(store.apply_row_change(&duplicate.token, &approval.approval, "PROD").is_err());
    assert_eq!(count("additions"), 1);
    assert_eq!(db.query_row("SELECT id FROM additions", [], |row| row.get::<_, i64>(0)).unwrap(), 1);
    let events = store.list_audit_events(None).unwrap().events;
    assert!(events.iter().any(|event| event.operation == "sqlite.row.insert" && event.outcome == "succeeded"
        && event.affected_count == Some(1) && event.policy == "sqlite-row-change-prod-confirmed"));
    let serialized = serde_json::to_string(&events).unwrap();
    assert!(!serialized.contains("private code") && !serialized.contains("private label"));
}

#[test]
fn row_delete_rejects_stale_rows_cascades_and_deferred_fk_violations() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    let open = || store.begin_row_change(&profile, "records", RowChange::Delete { keys: key() });
    let cancelled = open().unwrap();
    store.cancel_row_change(&cancelled.token).unwrap();
    assert!(store.apply_row_change(&cancelled.token, &cancelled.preview.unwrap().approval, "").is_err());
    let stale = open().unwrap();
    db.execute("UPDATE records SET payload=x'0102' WHERE id=1", []).unwrap();
    let error = store.apply_row_change(&stale.token, &stale.preview.unwrap().approval, "").err().unwrap();
    assert!(error.contains("행이 변경"), "{error}");

    db.execute_batch("CREATE TABLE cascade_child (parent INTEGER REFERENCES ReCoRdS(id) ON DELETE CASCADE);
        INSERT INTO cascade_child VALUES (1);").unwrap();
    let error = open().err().unwrap();
    assert!(error.contains("연쇄 변경"), "{error}");
    db.execute_batch("DROP TABLE cascade_child;
        CREATE TABLE restrict_child (parent INTEGER REFERENCES records(id) DEFERRABLE INITIALLY DEFERRED);
        INSERT INTO restrict_child VALUES (1);").unwrap();
    let referenced = open().unwrap();
    assert!(store.apply_row_change(&referenced.token, &referenced.preview.unwrap().approval, "").is_err());
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "before");
    db.execute("DELETE FROM restrict_child", []).unwrap();

    let ready = open().unwrap();
    let report = store.apply_row_change(&ready.token, &ready.preview.unwrap().approval, "").unwrap();
    assert!(report.fields.is_empty());
    assert_eq!(db.query_row("SELECT count(*) FROM records", [], |row| row.get::<_, i64>(0)).unwrap(), 0);
}
fn value(path: &Path, column: &str) -> String {
    Connection::open(path)
        .unwrap()
        .query_row(
            &format!("SELECT {column} FROM records WHERE id=1"),
            [],
            |row| row.get(0),
        )
        .unwrap()
}

#[test]
fn preview_is_read_only_apply_is_single_use_and_prod_requires_confirmation() {
    let (dir, store, profile) = setup("PROD");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    assert!(
        !session
            .fields
            .iter()
            .find(|field| field.name == "id")
            .unwrap()
            .editable
    );
    assert!(
        !session
            .fields
            .iter()
            .find(|field| field.name == "unique_name")
            .unwrap()
            .editable
    );
    let payload = session.fields.iter().find(|field| field.name == "payload").unwrap();
    assert!(payload.editable && payload.blob_allowed);
    assert_eq!(payload.current.display, "00FF");
    assert!(store.apply_cell_edit(&session.token, "PROD").is_err());
    assert!(store
        .preview_cell_edit(&session.token, "unique_name", input("text", "not allowed"))
        .is_err());
    let preview = store
        .preview_cell_edit(&session.token, "note", input("text", "after"))
        .unwrap();
    assert_eq!(preview.before.display, "before");
    assert_eq!(preview.after.display, "after");
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "before");
    assert!(store.apply_cell_edit(&session.token, "prod").is_err());
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "before");
    let result = store.apply_cell_edit(&session.token, "PROD").unwrap();
    assert_eq!(result.actual.display, "after");
    assert!(result.audit_warning.is_none());
    assert!(store.apply_cell_edit(&session.token, "PROD").is_err());
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "after");
    let events = store.list_audit_events(None).unwrap().events;
    assert_eq!(events[0].operation, "sqlite.cell.update");
    assert_eq!(events[0].outcome, "succeeded");
    assert_eq!(events[0].policy, "sqlite-cell-update-prod-confirmed");
    assert_eq!(events[0].object_name.as_deref(), Some("records · note"));
    let serialized = serde_json::to_string(&events).unwrap();
    assert!(!serialized.contains("before") && !serialized.contains("after"));
}

#[test]
fn blob_edits_validate_complete_hex_and_require_a_fresh_prod_approval() {
    let (dir, store, profile) = setup("PROD");
    let file = dir.path().join("data.sqlite");
    let edit = store.begin_cell_edit(&profile, "records", key()).unwrap();
    let preview = |hex: &str| {
        store.preview_row_edit(
            &edit.token,
            vec![EditCellChange {
                column: "payload".into(),
                input: input("blob", hex),
            }],
        )
    };
    let token = preview("fFa0123b").unwrap().approval;
    for invalid in [
        "0",
        "00 FF",
        "0xFF",
        "a고",
        "G0",
        "01\n",
        "𝘢",
        &"ab".repeat(8193),
    ] {
        assert!(preview(invalid).is_err());
    }
    assert!(store.apply_row_edit(&edit.token, &token, "PROD").is_err());
    assert!(preview("00ff").is_err(), "Equivalent bytes must be a no-op");
    let plan = preview("fFa0123b").unwrap();
    assert_eq!(plan.changes[0].before.display, "00FF");
    assert_eq!(plan.changes[0].after.kind, "blob");
    assert_eq!(plan.changes[0].after.display, "FFA0123B");
    assert!(!plan.changes[0].after.truncated);
    assert!(store
        .apply_row_edit(&edit.token, &plan.approval, "")
        .is_err());
    assert_eq!(value(&file, "hex(payload)"), "00FF");
    let report = store
        .apply_row_edit(&edit.token, &plan.approval, "PROD")
        .unwrap();
    assert_eq!(report.cells[0].actual.display, "FFA0123B");
    assert_eq!(value(&file, "typeof(payload)"), "blob");
    assert_eq!(value(&file, "hex(payload)"), "FFA0123B");
    assert!(store
        .apply_row_edit(&edit.token, &plan.approval, "PROD")
        .is_err());
    let events = serde_json::to_string(&store.list_audit_events(None).unwrap().events).unwrap();
    assert!(!events.to_uppercase().contains("FFA0123B"));
}

#[test]
fn blob_cells_distinguish_null_empty_and_maximum_size_without_changing_grid_or_paste() {
    let (dir, store, profile) = setup("DEV");
    let file = dir.path().join("data.sqlite");
    let db = Connection::open(&file).unwrap();
    let open = || store.begin_cell_edit(&profile, "records", key()).unwrap();
    for (kind, source) in [("null", ""), ("blob", ""), ("blob", &"a1".repeat(8192))] {
        let session = open();
        let preview = store
            .preview_cell_edit(&session.token, "payload", input(kind, source))
            .unwrap();
        let actual = store.apply_cell_edit(&session.token, "").unwrap().actual;
        assert_eq!(actual.kind, kind);
        assert_eq!(actual.display, preview.after.display);
        assert_eq!(value(&file, "typeof(payload)"), kind);
        if kind == "blob" {
            assert_eq!(actual.display, source.to_ascii_uppercase());
            assert_eq!(value(&file, "hex(payload)"), actual.display);
        }
    }
    let session = open();
    let field = session.fields.iter().find(|f| f.name == "payload").unwrap();
    assert_eq!(field.current.display, "A1".repeat(8192));
    assert!(field.editable && field.blob_allowed);
    let page = store
        .query(&profile, "SELECT payload FROM records", 0)
        .unwrap();
    assert_eq!(page.rows[0][0].display, "[BLOB · 8192 bytes]");
    let paste = store
        .begin_row_change(&profile, "records", RowChange::Paste)
        .unwrap();
    assert!(paste.columns.iter().all(|column| !column.blob_allowed));
    assert!(store
        .preview_row_paste(
            &paste.token,
            vec!["note".into(), "payload".into()],
            vec![blob_insert_fields("41")]
        )
        .is_err());
    db.execute("UPDATE records SET payload=zeroblob(8193)", [])
        .unwrap();
    let over = open();
    let field = over.fields.iter().find(|f| f.name == "payload").unwrap();
    assert!(!field.editable && !field.blob_allowed);
    assert_eq!(field.current.display, "[BLOB · 8193 bytes]");
    assert!(store
        .preview_cell_edit(&over.token, "payload", input("blob", "01"))
        .is_err());
}

fn blob_insert_fields(hex: &str) -> Vec<RowInsertField> {
    [("note", "text", "x"), ("payload", "blob", hex)]
        .into_iter()
        .map(|(column, kind, text)| RowInsertField {
            column: column.into(),
            input: input(kind, text),
        })
        .collect()
}

#[test]
fn blob_insert_verifies_hex_and_storage_with_fresh_prod_approval() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    let session = store
        .begin_row_change(&profile, "records", RowChange::Insert)
        .unwrap();
    assert!(session
        .columns
        .iter()
        .any(|c| c.name == "payload" && c.blob_allowed));
    let preview = |hex: &str| store.preview_row_insert(&session.token, blob_insert_fields(hex));
    let old = preview("77").unwrap();
    for invalid in ["0", "XX", "01  23", "0x00", &"aa".repeat(8193)] {
        assert!(preview(invalid).is_err());
    }
    let apply =
        |approval: &str, confirm: &str| store.apply_row_change(&session.token, approval, confirm);
    assert!(apply(&old.approval, "PROD").is_err());
    let plan = preview("abcd00Ff").unwrap();
    let fields = serde_json::to_value(&plan.fields).unwrap();
    assert_eq!(fields[5]["name"], "payload");
    assert_eq!(fields[5]["cell"]["kind"], "blob");
    assert_eq!(fields[5]["cell"]["display"], "ABCD00FF");
    assert!(apply(&plan.approval, "prod").is_err());
    let count = || {
        db.query_row("SELECT COUNT(*) FROM records", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(count(), 1);
    let report = apply(&plan.approval, "PROD").unwrap();
    assert_eq!(serde_json::to_value(&report.fields).unwrap()[5], fields[5]);
    assert!(apply(&plan.approval, "PROD").is_err());
    assert_eq!(count(), 2);
    let actual = db
        .query_row("SELECT payload FROM records WHERE id=2", [], |row| {
            row.get::<_, Vec<u8>>(0)
        })
        .unwrap();
    assert_eq!(actual, [0xab, 0xcd, 0, 0xff]);
    let events = serde_json::to_string(&store.list_audit_events(None).unwrap().events).unwrap();
    assert!(!events.to_uppercase().contains("ABCD00FF"));
}

#[test]
fn blob_insert_reports_only_explicit_hex_and_keeps_default_and_delete_markers() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute(
        "ALTER TABLE records ADD COLUMN other_blob BLOB DEFAULT x'AF'",
        [],
    )
    .unwrap();
    for hex in ["", &"a1".repeat(8192)] {
        let session = store
            .begin_row_change(&profile, "records", RowChange::Insert)
            .unwrap();
        let plan = store
            .preview_row_insert(&session.token, blob_insert_fields(hex))
            .unwrap();
        let result = store
            .apply_row_change(&session.token, &plan.approval, "")
            .unwrap();
        let fields = serde_json::to_value(&result.fields).unwrap();
        assert_eq!(fields[5]["cell"]["kind"], "blob");
        assert_eq!(fields[5]["cell"]["display"], hex.to_ascii_uppercase());
        assert_eq!(fields[5]["cell"]["truncated"], false);
        assert_eq!(fields[6]["cell"]["display"], "[BLOB · 1 bytes]");
    }
    let deletion = store
        .begin_row_change(&profile, "records", RowChange::Delete { keys: key() })
        .unwrap();
    let fields = serde_json::to_value(deletion.preview.unwrap().fields).unwrap();
    assert_eq!(fields[5]["cell"]["display"], "[BLOB · 2 bytes]");
}

#[test]
fn blob_insert_excludes_keys_and_rolls_back_constraint_violations() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE parent (id BLOB PRIMARY KEY);
         CREATE TABLE child (id INTEGER PRIMARY KEY, code BLOB UNIQUE, ref_id BLOB,
             content BLOB CHECK(length(content) <= 2), FOREIGN KEY(REF_ID) REFERENCES parent);",
    )
    .unwrap();
    let session = store
        .begin_row_change(&profile, "child", RowChange::Insert)
        .unwrap();
    let preview = |name: &str| {
        store.preview_row_insert(
            &session.token,
            vec![RowInsertField {
                column: name.into(),
                input: input("blob", "000102"),
            }],
        )
    };
    for column in &session.columns {
        assert_eq!(column.blob_allowed, column.name == "content");
        if !column.blob_allowed {
            assert!(preview(&column.name).is_err());
        }
    }
    let plan = preview("content").unwrap();
    assert!(store
        .apply_row_change(&session.token, &plan.approval, "")
        .is_err());
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM child", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[test]
fn blob_keys_and_foreign_columns_are_protected_even_when_null() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE parent (id BLOB PRIMARY KEY, label TEXT);
         INSERT INTO parent VALUES (x'01', 'test');
         CREATE TABLE child (id INTEGER PRIMARY KEY, label TEXT, code BLOB UNIQUE,
             parent_id BLOB, unset_id BLOB, FOREIGN KEY(PARENT_ID) REFERENCES parent,
             FOREIGN KEY(unset_id) REFERENCES parent);
         INSERT INTO child VALUES(1, 'test', x'03', x'01', NULL);",
    )
    .unwrap();
    let mut bad_key = key();
    bad_key[0].kind = "blob".into();
    bad_key[0].value = "01".into();
    assert!(store.begin_cell_edit(&profile, "parent", bad_key).is_err());
    let edit = store.begin_cell_edit(&profile, "child", key()).unwrap();
    for name in ["id", "code", "parent_id", "unset_id"] {
        let field = edit.fields.iter().find(|f| f.name == name).unwrap();
        assert!(!field.blob_allowed);
        assert_eq!(field.editable, name == "unset_id");
        assert!(store
            .preview_cell_edit(&edit.token, name, input("blob", "02"))
            .is_err());
    }
}

#[test]
fn blob_grid_staging_detects_conflicts_and_rolls_back_prior_rows() {
    let (dir, store, profile) = setup("DEV");
    let file = dir.path().join("data.sqlite");
    let db = Connection::open(&file).unwrap();
    db.execute(
        "INSERT INTO records(id,note,payload) VALUES (2,'other',x'BB')",
        [],
    )
    .unwrap();
    let start = || {
        let mut second = key();
        second[0].value = "2".into();
        store
            .begin_grid_edit(&profile, "records", vec![key(), second])
            .unwrap()
    };
    let preview = |token: &str| {
        let rows = ["AABB", "00CC"]
            .into_iter()
            .enumerate()
            .map(|(row, hex)| EditGridChange {
                row,
                cells: vec![EditCellChange {
                    column: "payload".into(),
                    input: input("blob", hex),
                }],
            })
            .collect();
        store.preview_grid_edit(token, rows).unwrap()
    };
    let stale = start();
    let plan = preview(&stale.token);
    db.execute("UPDATE records SET payload=x'BC' WHERE id=2", [])
        .unwrap();
    assert!(store
        .apply_grid_edit(&stale.token, &plan.approval, "")
        .is_err());
    assert_eq!(value(&file, "hex(payload)"), "00FF");
    let fresh = start();
    let plan = preview(&fresh.token);
    assert_eq!(plan.rows[1].changes[0].before.display, "BC");
    let result = store
        .apply_grid_edit(&fresh.token, &plan.approval, "")
        .unwrap();
    assert_eq!(result.rows[0].cells[0].actual.display, "AABB");
    assert_eq!(result.rows[1].cells[0].actual.display, "00CC");
}

#[test]
fn grid_snapshot_budget_counts_hex_display_bytes() {
    let (dir, store, profile) = setup("DEV");
    let db = Connection::open(dir.path().join("data.sqlite")).unwrap();
    db.execute_batch(
        "CREATE TABLE images (id INTEGER PRIMARY KEY, a BLOB, b BLOB, c BLOB);
         WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<90)
         INSERT INTO images SELECT i, zeroblob(8192), zeroblob(8192), zeroblob(8192) FROM n;",
    )
    .unwrap();
    let rows = (1..=90)
        .map(|id| {
            let mut keys = key();
            keys[0].value = id.to_string();
            keys
        })
        .collect();
    let reason = store.begin_grid_edit(&profile, "images", rows).unwrap_err();
    assert!(reason.contains("편집할 행 수"), "{reason}");
}

#[test]
fn changes_to_any_field_are_detected_before_preview_and_before_apply() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let first = store.begin_cell_edit(&profile, "records", key()).unwrap();
    Connection::open(&source)
        .unwrap()
        .execute("UPDATE records SET other='concurrent' WHERE id=1", [])
        .unwrap();
    assert!(store
        .preview_cell_edit(&first.token, "note", input("text", "bad"))
        .is_err());
    let second = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&second.token, "note", input("text", "bad"))
        .unwrap();
    Connection::open(&source)
        .unwrap()
        .execute("UPDATE records SET payload=x'0102' WHERE id=1", [])
        .unwrap();
    assert!(store.apply_cell_edit(&second.token, "").is_err());
    assert_eq!(value(&source, "note"), "before");
    assert_eq!(
        store.list_audit_events(None).unwrap().events[0].outcome,
        "failed"
    );
}

#[test]
fn failed_repreview_invalidates_the_previous_proposal() {
    let (dir, store, profile) = setup("DEV");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("text", "first proposal"))
        .unwrap();
    assert!(store
        .preview_cell_edit(&session.token, "count", input("integer", "not an integer"))
        .is_err());
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "before");
}

#[test]
fn quoted_identifiers_and_composite_keys_are_bound_without_injection() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch("CREATE TABLE \"odd\"\"table\" (\"key part\" TEXT NOT NULL, second INTEGER NOT NULL, \"v\"\"alue\" TEXT, PRIMARY KEY(\"key part\", second)) WITHOUT ROWID;").unwrap();
    db.execute(
        "INSERT INTO \"odd\"\"table\" VALUES (?1, 7, 'before')",
        ["x' OR 1=1 --"],
    )
    .unwrap();
    db.execute(
        "INSERT INTO \"odd\"\"table\" VALUES ('other', 7, 'keep')",
        [],
    )
    .unwrap();
    drop(db);
    let keys = vec![
        EditKey {
            name: "second".into(),
            kind: "integer".into(),
            value: "7".into(),
        },
        EditKey {
            name: "key part".into(),
            kind: "text".into(),
            value: "x' OR 1=1 --".into(),
        },
    ];
    let session = store.begin_cell_edit(&profile, "odd\"table", keys).unwrap();
    store
        .preview_cell_edit(&session.token, "v\"alue", input("text", "after"))
        .unwrap();
    store.apply_cell_edit(&session.token, "").unwrap();
    let db = Connection::open(source).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT \"v\"\"alue\" FROM \"odd\"\"table\" WHERE \"key part\"=?1",
            ["x' OR 1=1 --"],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "after"
    );
    assert_eq!(
        db.query_row(
            "SELECT \"v\"\"alue\" FROM \"odd\"\"table\" WHERE \"key part\"='other'",
            [],
            |row| row.get::<_, String>(0)
        )
        .unwrap(),
        "keep"
    );
}

#[test]
fn workspace_metadata_cannot_be_edited_through_a_profile() {
    let (dir, store, _) = setup("DEV");
    let project = store.create_project("metadata").unwrap();
    let path = dir.path().join("workspace.sqlite");
    let profile = store
        .create_sqlite_profile(&project.id, "self", path.to_str().unwrap(), "DEV")
        .unwrap();
    let keys = vec![EditKey {
        name: "id".into(),
        kind: "text".into(),
        value: project.id,
    }];
    assert!(store
        .begin_cell_edit(&profile.id, "projects", keys)
        .is_err());
}

#[test]
fn unknown_environment_cannot_bypass_production_confirmation() {
    let (dir, store, profile) = setup("PROD");
    let db = Connection::open(dir.path().join("workspace.sqlite")).unwrap();
    db.execute_batch("PRAGMA ignore_check_constraints=ON;")
        .unwrap();
    db.execute(
        "UPDATE profiles SET environment='unknown' WHERE id=?1",
        [&profile],
    )
    .unwrap();
    drop(db);
    assert!(store.begin_cell_edit(&profile, "records", key()).is_err());
    assert_eq!(value(&dir.path().join("data.sqlite"), "note"), "before");
}

#[test]
fn unique_parent_key_is_not_editable_when_children_cascade() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE child (id INTEGER PRIMARY KEY, parent TEXT REFERENCES records(unique_name) ON UPDATE CASCADE); INSERT INTO child VALUES (1,'key');").unwrap();
    drop(db);
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    assert!(store
        .preview_cell_edit(&session.token, "unique_name", input("text", "changed"))
        .is_err());
    store
        .preview_cell_edit(&session.token, "note", input("text", "safe"))
        .unwrap();
    store.apply_cell_edit(&session.token, "").unwrap();
    let db = Connection::open(source).unwrap();
    assert_eq!(
        db.query_row("SELECT parent FROM child", [], |row| row
            .get::<_, String>(0))
            .unwrap(),
        "key"
    );
}

#[test]
fn constraint_and_affinity_failures_rollback_the_transaction() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("null", ""))
        .unwrap();
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    assert_eq!(value(&source, "note"), "before");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "count", input("text", "123"))
        .unwrap();
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    let db = Connection::open(&source).unwrap();
    assert_eq!(
        db.query_row("SELECT count FROM records", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        3
    );
    drop(db);
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "count", input("integer", "123"))
        .unwrap();
    store.apply_cell_edit(&session.token, "").unwrap();
    assert_eq!(
        Connection::open(&source)
            .unwrap()
            .query_row("SELECT count FROM records", [], |row| row.get::<_, i64>(0))
            .unwrap(),
        123
    );
}

#[test]
fn unsafe_schema_and_ambiguous_keys_remain_read_only() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let db = Connection::open(&source).unwrap();
    db.execute_batch("CREATE TABLE no_key (name TEXT); INSERT INTO no_key VALUES ('a');
        CREATE TABLE generated (id INTEGER PRIMARY KEY, a INTEGER, b INTEGER AS (a + 1)); INSERT INTO generated (id,a) VALUES(1, 1);
        CREATE TABLE has_trigger (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO has_trigger VALUES (1,'a');
        CREATE TRIGGER changed AFTER UPDATE ON has_trigger BEGIN UPDATE records SET other='bad'; END;
        CREATE TABLE nullable_key (id TEXT PRIMARY KEY, value TEXT); INSERT INTO nullable_key VALUES (NULL,'a');
        CREATE VIEW read_view AS SELECT * FROM records;").unwrap();
    drop(db);
    for table in ["no_key", "generated", "has_trigger", "read_view"] {
        assert!(
            store.begin_cell_edit(&profile, table, key()).is_err(),
            "{table}"
        );
    }
    let nullable = vec![EditKey {
        name: "id".into(),
        kind: "null".into(),
        value: "".into(),
    }];
    assert!(store
        .begin_cell_edit(&profile, "nullable_key", nullable)
        .is_err());
    assert!(store.begin_cell_edit(&profile, "records", vec![]).is_err());
    assert!(store
        .begin_cell_edit(
            &profile,
            "records",
            vec![EditKey {
                name: "id\" OR 1=1 --".into(),
                kind: "integer".into(),
                value: "1".into()
            }]
        )
        .is_err());
    assert_eq!(value(&source, "other"), "other");
}

#[test]
fn schema_or_file_replacement_after_preview_prevents_writes() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("text", "bad"))
        .unwrap();
    Connection::open(&source)
        .unwrap()
        .execute_batch("ALTER TABLE records ADD COLUMN added TEXT")
        .unwrap();
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    assert_eq!(value(&source, "note"), "before");

    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("text", "bad"))
        .unwrap();
    let old_path = dir.path().join("old.sqlite");
    std::fs::rename(&source, &old_path).unwrap();
    std::fs::copy(&old_path, &source).unwrap();
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    assert_eq!(value(&source, "note"), "before");
    assert_eq!(value(&old_path, "note"), "before");
}

#[test]
fn audit_start_failure_prevents_the_change_and_completion_failure_is_explicit() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let metadata = dir.path().join("workspace.sqlite");
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("text", "blocked"))
        .unwrap();
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("CREATE TRIGGER reject_start BEFORE INSERT ON audit_events WHEN NEW.operation='sqlite.cell.update' AND NEW.outcome='started' BEGIN SELECT RAISE(ABORT, 'unavailable'); END;").unwrap();
    drop(db);
    assert!(store.apply_cell_edit(&session.token, "").is_err());
    assert_eq!(value(&source, "note"), "before");
    let db = Connection::open(&metadata).unwrap();
    db.execute_batch("DROP TRIGGER reject_start; CREATE TRIGGER reject_done BEFORE INSERT ON audit_events WHEN NEW.operation='sqlite.cell.update' AND NEW.outcome='succeeded' BEGIN SELECT RAISE(ABORT, 'unavailable'); END;").unwrap();
    drop(db);
    let session = store.begin_cell_edit(&profile, "records", key()).unwrap();
    store
        .preview_cell_edit(&session.token, "note", input("text", "saved"))
        .unwrap();
    let result = store.apply_cell_edit(&session.token, "").unwrap();
    assert!(result.audit_warning.is_some());
    assert_eq!(value(&source, "note"), "saved");
}

#[cfg(windows)]
#[test]
fn read_only_file_cannot_be_modified() {
    let (dir, store, profile) = setup("DEV");
    let source = dir.path().join("data.sqlite");
    let mut permissions = std::fs::metadata(&source).unwrap().permissions();
    permissions.set_readonly(true);
    std::fs::set_permissions(&source, permissions.clone()).unwrap();
    let result = (|| {
        let session = store.begin_cell_edit(&profile, "records", key())?;
        store.preview_cell_edit(&session.token, "note", input("text", "blocked"))?;
        store.apply_cell_edit(&session.token, "")
    })();
    permissions.set_readonly(false);
    std::fs::set_permissions(&source, permissions).unwrap();
    assert!(result.is_err());
    assert_eq!(value(&source, "note"), "before");
}

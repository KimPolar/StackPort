#![cfg(windows)]

use stackport_core::{
    SqlDocument, SqlFileEncoding, SqlRecoveryDraft, SqlRecoveryWrite, Store, TextLineEnding,
};

#[test]
fn stores_only_opted_in_encrypted_checkpoint_and_detects_conflicts() {
    let directory = tempfile::tempdir().unwrap();
    let workspace = directory.path().join("workspace.sqlite");
    let recovery = workspace.with_extension("sql-recovery.sqlite");
    let store = Store::open(&workspace).unwrap();
    let marker = "SELECT 'synthetic private draft marker 58631'";
    let initial = store.sql_recovery().unwrap();
    assert!(initial.supported);
    assert!(!initial.enabled && initial.drafts.is_empty() && !recovery.exists());
    assert!(matches!(
        store
            .save_sql_recovery(
                0,
                true,
                vec![SqlRecoveryDraft {
                    id: "synthetic-draft".into(),
                    project_id: "project".into(),
                    profile_id: "profile".into(),
                    project_name: "project name".into(),
                    profile_name: "connection".into(),
                    title: "SQL 1".into(),
                    document: SqlDocument {
                        text: marker.into(),
                        line_ending: TextLineEnding::Crlf,
                        bom: true,
                        encoding: SqlFileEncoding::Utf8
                    },
                }]
            )
            .unwrap(),
        SqlRecoveryWrite::Saved { revision: 1 }
    ));
    assert!(!std::fs::read(&recovery)
        .unwrap()
        .windows(marker.len())
        .any(|bytes| bytes == marker.as_bytes()));
    assert!(matches!(
        store.save_sql_recovery(0, false, vec![]).unwrap(),
        SqlRecoveryWrite::Conflict { revision: 1 }
    ));
    let restored = Store::open(&workspace).unwrap().sql_recovery().unwrap();
    assert!(restored.enabled);
    assert_eq!(restored.drafts[0].document.text, marker);
    assert!(restored.drafts[0].document.bom);
    assert!(matches!(
        store
            .save_sql_recovery(restored.revision, true, vec![])
            .unwrap(),
        SqlRecoveryWrite::Saved { revision: 2 }
    ));
    assert!(store.sql_recovery().unwrap().drafts.is_empty());
}

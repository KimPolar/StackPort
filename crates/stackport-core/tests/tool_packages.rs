//! These tests only inspect files and observe PATH callbacks. They never run a tool.
use sha2::{Digest, Sha256};
use stackport_core::tool_packages::{
    cleanup, inspect, install, list, remove, rollback, with_verified_paths, Candidate, Catalog,
    Install, Release, Selection, Snapshot,
};
use std::{fs, path::Path};

fn request(state: &Snapshot, candidate: &Candidate, id: &str, version: &str) -> Install {
    Install {
        revision: state.revision.clone(),
        id: id.into(),
        version: version.into(),
        dependencies: Vec::new(),
        sha256: candidate.sha256.clone(),
        expected_sha256: Some(candidate.sha256.to_ascii_uppercase()),
    }
}

fn select(state: &Snapshot, ids: &[&str]) -> Selection {
    Selection {
        revision: state.revision.clone(),
        ids: ids.iter().map(|id| id.to_string()).collect(),
    }
}

fn assert_blocked(data: &Path, selection: &Selection) -> String {
    with_verified_paths::<()>(data, selection, |_| panic!("unexpected PATH approval")).unwrap_err()
}

#[test]
fn preserves_malformed_metadata_and_rejects_stale_or_locked_views() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path();
    let empty = list(data).unwrap();
    assert_eq!(empty.catalog, Catalog::default());
    let original = select(&empty, &[]);
    with_verified_paths(data, &original, |paths| {
        assert!(paths.is_empty());
        assert!(
            list(data).is_err(),
            "the lock must cover the launch callback"
        );
        assert!(cleanup(data, &empty.revision).is_err());
        Ok(())
    })
    .unwrap();
    assert_eq!(list(data).unwrap().revision, empty.revision);

    let stale = Selection {
        revision: "old".into(),
        ids: vec![],
    };
    assert_blocked(data, &stale);
    assert!(cleanup(data, &stale.revision).is_err());
    let path = Path::new(&empty.directory).join("catalog.json");
    assert!(!path.exists());
    for bytes in [
        "not a document",
        r#"{"schema":2,"catalog":{"active":[],"previous":[]},"retired":[]}"#,
        r#"{"schema":1,"catalog":{"active":[],"previous":[]},"retired":[],"path":"SP-PRIVATE"}"#,
        r#"{"schema":1,"catalog":{"active":[],"previous":[]},"retired":[{"id":"sample","version":"1.0.0","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bytes":6,"dependencies":[],"folder":"../SP-PRIVATE"}]}"#,
    ] {
        fs::write(&path, bytes).unwrap();
        assert!(!list(data).unwrap_err().contains("SP-PRIVATE"));
        assert_blocked(data, &original);
        assert!(cleanup(data, &empty.revision).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes.as_bytes());
    }
}

#[test]
fn checksum_and_signature_are_enforced_before_publication() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path();
    let state = list(data).unwrap();
    let path = data.join("unsigned.exe");
    // A PE-shaped test fixture without an embedded signature.
    let mut bytes = [0u8; 128];
    bytes[..2].copy_from_slice(b"MZ");
    bytes[60] = 64;
    bytes[64..68].copy_from_slice(b"PE\0\0");
    bytes[86] = 2;
    bytes[88..90].copy_from_slice(&0x20bu16.to_le_bytes());
    fs::write(&path, bytes).unwrap();
    assert!(inspect(&path).is_err());

    // The core must reject even a manually constructed candidate with a
    // matching digest when the copied file fails signature verification.
    let candidate = Candidate {
        path: path.to_str().unwrap().into(),
        bytes: bytes.len() as u64,
        sha256: format!("{:x}", Sha256::digest(bytes)),
        suggested_version: None,
    };
    let make = || request(&state, &candidate, "sample", "1.0.0");
    let mut mismatch = make();
    mismatch.expected_sha256 = Some("0".repeat(64));
    assert!(install(data, &candidate, mismatch)
        .unwrap_err()
        .contains("SHA-256"));
    let mut stale = make();
    stale.sha256 = "f".repeat(64);
    assert!(install(data, &candidate, stale)
        .unwrap_err()
        .contains("SHA-256"));
    assert!(install(data, &candidate, make()).is_err());
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(list(data).unwrap().revision, state.revision);
    assert_eq!(
        fs::read_dir(&state.directory).unwrap().count(),
        1,
        "only the lock file remains"
    );
}

#[test]
fn excludes_stray_and_modified_files_from_path_and_only_retires_known_bytes() {
    let root = tempfile::tempdir().unwrap();
    let data = root.path();
    let directory = list(data).unwrap().directory;
    let managed = b"managed";
    let release = Release {
        id: "example".into(),
        version: "1.0.0".into(),
        sha256: format!("{:x}", Sha256::digest(managed)),
        bytes: managed.len() as u64,
        dependencies: vec![],
        folder: uuid::Uuid::new_v4().simple().to_string(),
    };
    let folder = Path::new(&directory).join(&release.folder);
    let exe = folder.join("example.exe");
    let stray = folder.join("foreign.dll");
    fs::create_dir(&folder).unwrap();
    fs::write(&exe, managed).unwrap();
    fs::write(&stray, b"unrelated").unwrap();
    let index = serde_json::json!({
        "schema": 1, "catalog": { "active": [release], "previous": [] }, "retired": []
    });
    fs::write(
        Path::new(&directory).join("catalog.json"),
        serde_json::to_vec(&index).unwrap(),
    )
    .unwrap();
    let state = list(data).unwrap();
    let chosen = select(&state, &["example"]);
    assert!(assert_blocked(data, &chosen).contains("PATH"));
    let moved = data.join("foreign.dll");
    fs::rename(&stray, &moved).unwrap();
    fs::write(&exe, b"changed").unwrap();
    assert!(assert_blocked(data, &chosen).contains("SHA-256"));
    fs::rename(&moved, &stray).unwrap();

    let retired = remove(data, &state.revision, "example").unwrap();
    assert_eq!(retired.catalog, Catalog::default());
    assert_eq!(retired.cleanup_pending, 1);
    assert_eq!(fs::read(&exe).unwrap(), b"changed");
    assert_blocked(data, &chosen);
    assert_blocked(data, &select(&retired, &["example"]));
    fs::write(&exe, managed).unwrap();
    let pending = cleanup(data, &retired.revision).unwrap();
    assert_eq!(pending.cleanup_pending, 1);
    assert!(!exe.exists());
    assert_eq!(fs::read(&stray).unwrap(), b"unrelated");
    fs::rename(&stray, &moved).unwrap();
    assert_eq!(cleanup(data, &pending.revision).unwrap().cleanup_pending, 0);
    assert!(!folder.exists());
}

#[cfg(windows)]
mod signed {
    use super::*;
    use stackport_core::tool_packages::Dependency;
    use std::path::PathBuf;

    fn signed_copy(data: &Path) -> (PathBuf, Candidate) {
        let source = std::env::var_os("STACKPORT_TEST_SIGNED_EXE")
            .expect("set STACKPORT_TEST_SIGNED_EXE to a locally trusted signed Windows EXE");
        let path = data.join("검증 도구.exe");
        let bytes = fs::read(source).unwrap();
        fs::write(&path, &bytes).unwrap();
        let candidate = inspect(&path).unwrap();
        assert_eq!(candidate.sha256, format!("{:x}", Sha256::digest(&bytes)));
        assert_eq!(candidate.bytes, bytes.len() as u64);
        (path, candidate)
    }

    #[test]
    #[ignore = "requires STACKPORT_TEST_SIGNED_EXE and offline Windows trust"]
    fn changed_source_after_inspection_is_not_published_even_at_the_same_size() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path();
        let state = list(data).unwrap();
        let (path, candidate) = signed_copy(data);
        let mut bytes = fs::read(&path).unwrap();
        bytes[0] ^= 1;
        fs::write(path, bytes).unwrap();
        let install_request = request(&state, &candidate, "sample", "1.0.0");
        assert!(install(data, &candidate, install_request)
            .unwrap_err()
            .contains("SHA-256"));
        assert_eq!(list(data).unwrap().revision, state.revision);
        assert_eq!(fs::read_dir(&state.directory).unwrap().count(), 1);
    }

    #[test]
    #[ignore = "requires STACKPORT_TEST_SIGNED_EXE and offline Windows trust"]
    fn verified_dependency_paths_follow_updates_rollback_and_deferred_removal() {
        let root = tempfile::tempdir().unwrap();
        let data = root.path();
        let (source, candidate) = signed_copy(data);
        let empty = list(data).unwrap();
        let base = |state: &Snapshot, version| request(state, &candidate, "base", version);
        let client = |state: &Snapshot| Install {
            dependencies: vec![Dependency {
                id: "base".into(),
                requirement: "^1.0".into(),
            }],
            ..request(state, &candidate, "client", "1.0.0")
        };
        assert!(install(data, &candidate, client(&empty)).is_err());
        let added = install(data, &candidate, base(&empty, "1.0.0")).unwrap();
        assert!(install(data, &candidate, client(&empty)).is_err());
        let ready = install(data, &candidate, client(&added)).unwrap();
        let paths = |state: &Snapshot| {
            with_verified_paths(data, &select(state, &["client"]), |dirs| {
                assert_eq!(dirs.len(), 2);
                for (dir, exe) in dirs.iter().zip(["client.exe", "base.exe"]) {
                    assert_eq!(
                        fs::read(Path::new(dir).join(exe)).unwrap(),
                        fs::read(&source).unwrap()
                    );
                }
                Ok(dirs.to_vec())
            })
            .unwrap()
        };
        let original = paths(&ready);
        assert!(remove(data, &ready.revision, "base").is_err());
        assert!(install(data, &candidate, base(&ready, "2.0.0")).is_err());
        assert_eq!(list(data).unwrap().revision, ready.revision);
        let updated = install(data, &candidate, base(&ready, "1.1.0")).unwrap();
        assert_blocked(data, &select(&ready, &["client"]));
        assert!(rollback(data, &ready.revision, "base").is_err());
        assert!(remove(data, &ready.revision, "client").is_err());
        let current = paths(&updated);
        assert_eq!(current[0], original[0]);
        assert_ne!(current[1], original[1]);
        let reverted = rollback(data, &updated.revision, "base").unwrap();
        assert_eq!(paths(&reverted), original);
        let restored = rollback(data, &reverted.revision, "base").unwrap();
        assert_eq!(paths(&restored), current);
        let latest = install(data, &candidate, base(&restored, "1.2.0")).unwrap();
        assert_eq!(latest.cleanup_pending, 0);
        assert!(!Path::new(&original[1]).exists());
        let latest_paths = paths(&latest);
        let single = remove(data, &latest.revision, "client").unwrap();
        assert!(!Path::new(&current[0]).exists());
        let held = fs::File::open(Path::new(&latest_paths[1]).join("base.exe")).unwrap();
        let removed = remove(data, &single.revision, "base").unwrap();
        assert_eq!(removed.catalog, Catalog::default());
        assert_eq!(removed.cleanup_pending, 1);
        assert!(!Path::new(&current[1]).exists());
        assert_blocked(data, &select(&removed, &["base"]));
        drop(held);
        assert_eq!(cleanup(data, &removed.revision).unwrap().cleanup_pending, 0);
        assert!(!Path::new(&latest_paths[1]).exists());
        assert_eq!(inspect(&source).unwrap().sha256, candidate.sha256);
    }
}

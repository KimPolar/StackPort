use serde_json::{json, Value};
use stackport_core::{preview_model_archive, ModelDefinition, Store};
use std::{fs, path::Path};

fn document(name: &str, format: u8) -> ModelDefinition {
    serde_json::from_value(json!({
        "format": format, "name": name, "kind": "physical", "engine": "postgres",
        "entities": [{ "id": "10000000-0000-4000-8000-000000000001", "schema": "report", "name": "orders", "columns": [{
            "id": "20000000-0000-4000-8000-000000000001", "name": "order_id", "data_type": "bigint", "required": true, "primary_key": true
        }] }], "relationships": []
    })).unwrap()
}

fn fingerprint(path: &Path) -> String {
    serde_json::to_value(preview_model_archive(path.to_str().unwrap()).unwrap()).unwrap()
        ["fingerprint"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[test]
fn moves_exact_versions_and_optional_incomplete_draft_between_workspaces() {
    let folder = tempfile::tempdir().unwrap();
    let source = Store::open(&folder.path().join("source.sqlite")).unwrap();
    let target = Store::open(&folder.path().join("target.sqlite")).unwrap();
    let project = source.create_project("Source").unwrap().id;
    let replacement = target.create_project("Target").unwrap().id;
    let original = source
        .create_schema_model(&project, document("Initial", 1))
        .unwrap();
    let mut revised = document("Revised", 2);
    revised.entities[0].columns[0].comment = Some("한글 주석\n둘째 줄".into());
    source
        .save_schema_model(&project, &original, 1, None, revised)
        .unwrap();
    let history = source
        .list_schema_model_versions(&project, &original)
        .unwrap();
    let path = folder.path().join("history.spmodel.json");
    let destination = path.to_str().unwrap();
    assert!(source
        .export_model_archive(&project, &original, 1, None, None, destination)
        .is_err());
    assert!(source
        .export_model_archive(
            &project,
            &original,
            2,
            Some(1),
            Some(document("draft", 2)),
            destination
        )
        .is_err());
    let report = source
        .export_model_archive(
            &project,
            &original,
            2,
            None,
            Some(document("", 2)),
            destination,
        )
        .unwrap();
    assert_eq!(report.versions, 2);
    assert!(report.draft);
    assert!(source
        .open_schema_model(&project, &original)
        .unwrap()
        .draft
        .is_none());
    let before = fs::read(&path).unwrap();
    assert!(source
        .export_model_archive(&project, &original, 2, None, None, destination)
        .is_err());
    assert_eq!(fs::read(&path).unwrap(), before);

    let reviewed = fingerprint(&path);
    let imported = target
        .import_model_archive(&replacement, destination, &reviewed, true)
        .unwrap();
    assert_ne!(imported, original);
    for version in [1, 2] {
        assert_eq!(
            source
                .read_schema_model_version(&project, &original, version)
                .unwrap(),
            target
                .read_schema_model_version(&replacement, &imported, version)
                .unwrap()
        );
    }
    let archived = target
        .list_schema_model_versions(&replacement, &imported)
        .unwrap();
    assert_eq!(
        history
            .iter()
            .map(|version| version.saved_at)
            .collect::<Vec<_>>(),
        archived
            .iter()
            .map(|version| version.saved_at)
            .collect::<Vec<_>>()
    );
    let opened = target.open_schema_model(&replacement, &imported).unwrap();
    assert_eq!(opened.revision, 2);
    let draft = opened.draft.unwrap();
    assert_eq!(draft.document.name, "");
    assert_eq!(
        target
            .save_schema_model(
                &replacement,
                &imported,
                2,
                Some(&draft.stamp),
                document("Continued", 2)
            )
            .unwrap(),
        3
    );
    let saved_only = target
        .import_model_archive(&replacement, destination, &reviewed, false)
        .unwrap();
    assert!(target
        .open_schema_model(&replacement, &saved_only)
        .unwrap()
        .draft
        .is_none());

    let single = folder.path().join("snapshot.json");
    let destination = single.to_str().unwrap();
    let report = source
        .export_model_archive(&project, &original, 2, Some(2), None, destination)
        .unwrap();
    assert_eq!(report.versions, 1);
    let snapshot = target
        .import_model_archive(&replacement, destination, &fingerprint(&single), false)
        .unwrap();
    let versions = target
        .list_schema_model_versions(&replacement, &snapshot)
        .unwrap();
    assert_eq!(
        versions
            .iter()
            .map(|version| version.revision)
            .collect::<Vec<_>>(),
        vec![2]
    );
}

#[test]
fn changed_invalid_and_unrecognized_archives_do_not_create_models() {
    let folder = tempfile::tempdir().unwrap();
    let store = Store::open(&folder.path().join("target.sqlite")).unwrap();
    let project = store.create_project("Target").unwrap().id;
    let path = folder.path().join("incoming.json");
    let destination = path.to_str().unwrap();
    let mut valid = json!({ "kind": "stackport.schema_model", "format": 1,
        "versions": [{"revision": 1, "saved_at": 42, "document": document("First", 1)},
                     {"revision": 2, "saved_at": 43, "document": document("Second", 2)}] });
    fs::write(&path, serde_json::to_vec(&valid).unwrap()).unwrap();
    let reviewed = fingerprint(&path);
    fs::write(&path, serde_json::to_vec_pretty(&valid).unwrap()).unwrap();
    assert!(store
        .import_model_archive(&project, destination, &reviewed, true)
        .unwrap_err()
        .contains("미리보기 이후"));
    for (key, value) in [
        ("format", json!(99)),
        (
            "versions",
            json!([{ "revision": 1, "saved_at": 42, "document": document("", 1) }]),
        ),
        (
            "draft",
            json!({ "base_revision": 1, "document": document("Draft", 2) }),
        ),
    ] {
        let mut edited = valid.clone();
        edited[key] = value;
        let bytes = serde_json::to_vec(&edited).unwrap();
        fs::write(&path, &bytes).unwrap();
        let expected = format!("{:x}", <sha2::Sha256 as sha2::Digest>::digest(&bytes));
        assert!(preview_model_archive(destination).is_err());
        assert!(store
            .import_model_archive(&project, destination, &expected, true)
            .is_err());
    }
    assert!(store.list_schema_models(&project).unwrap().is_empty());
    valid["versions"][1]["revision"] = Value::from(3);
    fs::write(&path, serde_json::to_vec(&valid).unwrap()).unwrap();
    assert!(preview_model_archive(destination).is_err());
}

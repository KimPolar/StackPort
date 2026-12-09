use serde_json::json;
use stackport_core::{
    ModelDefinition, ModelEngine, ModelGlossaryInput, ModelGlossaryVersion, Store,
};
use uuid::Uuid;

fn details(domain: &str, term: &str, standard: &str, prohibited: &[&str]) -> ModelGlossaryInput {
    ModelGlossaryInput {
        domain: domain.into(),
        term: term.into(),
        definition: format!("{term}의 사내 정의"),
        data_type: "VARCHAR(24)".into(),
        standard_name: standard.into(),
        prohibited_names: prohibited.iter().map(|name| (*name).into()).collect(),
    }
}

#[test]
fn upgrades_and_manages_terms_with_scope_and_revision_checks() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("workspace.sqlite");
    let store = Store::open(&path).unwrap();
    let project = store.create_project("Model terms").unwrap();
    let other = store.create_project("Other").unwrap();
    let db = rusqlite::Connection::open(&path).unwrap();
    db.execute_batch("DROP TABLE model_glossary_terms; PRAGMA user_version=69;")
        .unwrap();
    drop(db);
    let store = Store::open(&path).unwrap();
    let shared_input = || details("Sales", "Customer Code", "customer_code", &["old_client"]);
    let shared = store
        .save_model_glossary_term(None, None, shared_input())
        .unwrap();
    let project_term = store
        .save_model_glossary_term(
            Some(&project.id),
            None,
            details(
                " sales ",
                " CUSTOMER   CODE ",
                "account_code",
                &["legacy_customer"],
            ),
        )
        .unwrap();
    assert_ne!(shared.version.id, project_term.version.id);
    let duplicate = store
        .save_model_glossary_term(Some(&project.id), None, shared_input())
        .err()
        .expect("reject the duplicate term");
    assert!(duplicate.contains("이미 등록된"));
    assert_eq!(
        store
            .list_model_glossary(None, "OLD_CLIENT", 0)
            .unwrap()
            .terms
            .len(),
        1
    );
    assert_eq!(
        store
            .list_model_glossary(Some(&project.id), "varchar(24)", 0)
            .unwrap()
            .terms
            .len(),
        1
    );
    assert!(store
        .list_model_glossary(Some(&other.id), "", 0)
        .unwrap()
        .terms
        .is_empty());
    let first = || ModelGlossaryVersion {
        id: project_term.version.id,
        revision: 1,
    };
    let updated = store
        .save_model_glossary_term(
            Some(&project.id),
            Some(first()),
            details("Sales", "Customer Code", "local_code", &["legacy_customer"]),
        )
        .unwrap();
    assert_eq!(updated.version.revision, 2);
    assert!(!store
        .save_model_glossary_term(Some(&project.id), Some(first()), shared_input())
        .is_ok());
    assert!(!store
        .delete_model_glossary_term(Some(&project.id), first())
        .is_ok());
    assert!(!store
        .delete_model_glossary_term(
            None,
            ModelGlossaryVersion {
                id: updated.version.id,
                revision: 2
            }
        )
        .is_ok());
    let copy = store
        .duplicate_project(&project.id, "Copy of glossary")
        .unwrap();
    let duplicate = store
        .list_model_glossary(Some(&copy.id), "", 0)
        .unwrap()
        .terms
        .pop()
        .unwrap();
    assert_eq!(duplicate.details.standard_name, "local_code");
    assert_eq!(duplicate.version.revision, 1);
    assert_ne!(duplicate.version.id, updated.version.id);
    store
        .delete_model_glossary_term(Some(&project.id), updated.version)
        .unwrap();
    assert!(store
        .list_model_glossary(Some(&project.id), "", 0)
        .unwrap()
        .terms
        .is_empty());
    assert_eq!(
        store.list_model_glossary(None, "", 0).unwrap().terms[0]
            .version
            .id,
        shared.version.id
    );
}

#[test]
fn checks_effective_prohibited_words_on_name_boundaries() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(&root.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Project").unwrap();
    let other = store.create_project("Other").unwrap();
    store
        .save_model_glossary_term(
            None,
            None,
            details("Sales", "고객 코드", "customer_code", &["old_client"]),
        )
        .unwrap();
    store
        .save_model_glossary_term(
            None,
            None,
            details("Billing", "고객 코드", "payer_code", &["payer_ref"]),
        )
        .unwrap();
    let edited = store
        .save_model_glossary_term(
            Some(&project.id),
            None,
            details("SALES", "고객 코드", "account_code", &["legacy_customer"]),
        )
        .unwrap();
    let model: ModelDefinition = serde_json::from_value(json!({
        "format": 2, "name": "Glossary", "kind": "logical", "relationships": [],
        "entities": [{"id": Uuid::new_v4(), "name": "InvoiceLine", "columns": [
            {"id": Uuid::new_v4(), "name": "oldClientNumber", "data_type": "TEXT", "required": false, "primary_key": false},
            {"id": Uuid::new_v4(), "name": "LegacyCustomerID", "data_type": "TEXT", "required": false, "primary_key": false},
            {"id": Uuid::new_v4(), "name": "payer_ref_number", "data_type": "TEXT", "required": false, "primary_key": false},
            {"id": Uuid::new_v4(), "name": "old_clientele", "data_type": "TEXT", "required": false, "primary_key": false}
        ]}]
    })).unwrap();
    let issues = |project: &str| {
        store
            .check_model_names(project, &model, ModelEngine::Postgres)
            .unwrap()
            .into_iter()
            .map(|issue| (issue.name.unwrap(), issue.messages.join(" ")))
            .collect::<Vec<_>>()
    };
    let local = issues(&project.id);
    assert_eq!(
        local.iter().map(|item| item.0.as_str()).collect::<Vec<_>>(),
        ["LegacyCustomerID", "payer_ref_number"]
    );
    assert!(local[0].1.contains("account_code"));
    assert!(local[1].1.contains("payer_code"));
    assert_eq!(issues(&other.id)[0].0, "oldClientNumber");
    store
        .delete_model_glossary_term(Some(&project.id), edited.version)
        .unwrap();
    assert_eq!(issues(&project.id), issues(&other.id));
    assert!(store
        .save_model_glossary_term(
            None,
            None,
            details("", "Conflict", "oldClientNumber", &["old_client"])
        )
        .is_err());
    assert!(store
        .save_model_glossary_term(
            None,
            None,
            details("", "Duplicate", "", &["old_client", "OLD CLIENT"])
        )
        .is_err());
}

#[test]
fn lists_multiple_pages_without_mixing_scopes() {
    let root = tempfile::tempdir().unwrap();
    let store = Store::open(&root.path().join("workspace.sqlite")).unwrap();
    let project = store.create_project("Project").unwrap();
    for number in 0..42 {
        let label = format!("Term {number:02}");
        store
            .save_model_glossary_term(Some(&project.id), None, details("Test", &label, "", &[]))
            .unwrap();
    }
    let first = store
        .list_model_glossary(Some(&project.id), "term", 0)
        .unwrap();
    let next = store
        .list_model_glossary(Some(&project.id), "TERM", 1)
        .unwrap();
    let all = first
        .terms
        .iter()
        .chain(&next.terms)
        .map(|entry| entry.details.term.clone())
        .collect::<Vec<_>>();
    assert!(first.has_next);
    assert!(!next.has_next);
    assert_eq!(
        all,
        (0..42)
            .map(|number| format!("Term {number:02}"))
            .collect::<Vec<_>>()
    );
    assert!(store
        .list_model_glossary(None, "", 0)
        .unwrap()
        .terms
        .is_empty());
}

use rusqlite::Connection;
use stackport_core::{
    EditCellChange, EditInput, EditKey, ForeignKeyInput, ForeignKeyPage, ForeignKeyReference, Store,
};
use std::path::PathBuf;

struct Fixture {
    _dir: tempfile::TempDir,
    path: PathBuf,
    store: Store,
    id: String,
}

impl Fixture {
    fn new(sql: &str) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("keys.db");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("keys").unwrap();
        let id = store
            .create_sqlite_profile(&project.id, "keys", path.to_str().unwrap(), "DEV")
            .unwrap()
            .id;
        Self {
            _dir: dir,
            path,
            store,
            id,
        }
    }

    fn reference(&self) -> ForeignKeyReference {
        let mut refs = self.store.sqlite_foreign_keys(&self.id, "CHILD").unwrap();
        assert_eq!(refs.len(), 1);
        refs.pop().unwrap()
    }

    fn page(
        &self,
        reference: &ForeignKeyReference,
        term: &str,
        page: u32,
    ) -> Result<ForeignKeyPage, String> {
        let token = self.store.prepare_query().unwrap();
        let result = self.store.sqlite_foreign_key_page(
            &self.id,
            "child",
            &token,
            ForeignKeyInput {
                reference: reference.clone(),
                term: term.into(),
                page,
            },
        );
        assert!(!self.store.cancel_query(&token).unwrap());
        result
    }
}

#[test]
fn implicit_composite_pk_keeps_declared_order_and_requires_edit_approval() {
    let f = Fixture::new(
        r#"
        CREATE TABLE People(region TEXT, person INTEGER, name TEXT, PRIMARY KEY(person,region)) WITHOUT ROWID;
        INSERT INTO People VALUES ('서울',7,'기존'), ('제주',9007199254740993,'선택');
        CREATE TABLE child(id INTEGER PRIMARY KEY, Site TEXT, Customer INTEGER,
            FOREIGN KEY(customer, site) REFERENCES PEOPLE);
        INSERT INTO child VALUES(1, '서울', 7);
    "#,
    );
    let fk = f.reference();
    assert_eq!(fk.table, "People");
    assert_eq!(fk.columns, ["Customer", "Site"]);
    assert_eq!(fk.target_columns, ["person", "region"]);
    let mut page = f.page(&fk, "선택", 0).unwrap();
    assert_eq!(page.rows.len(), 1);
    let values = page.rows.pop().unwrap().values;
    assert_eq!(values[0].kind, "integer");
    assert_eq!(values[0].value, "9007199254740993");
    assert_eq!(values[1].kind, "text");
    assert_eq!(values[1].value, "제주");
    let edit = f
        .store
        .begin_cell_edit(
            &f.id,
            "child",
            vec![EditKey {
                name: "id".into(),
                kind: "integer".into(),
                value: "1".into(),
            }],
        )
        .unwrap();
    let changes = fk
        .columns
        .into_iter()
        .zip(values)
        .map(|(column, value)| EditCellChange {
            column,
            input: EditInput {
                kind: value.kind,
                value: value.value,
            },
        })
        .collect();
    let preview = f.store.preview_row_edit(&edit.token, changes).unwrap();
    let read = || -> (String, i64) {
        Connection::open(&f.path)
            .unwrap()
            .query_row("SELECT Site, Customer FROM child WHERE id=1", [], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .unwrap()
    };
    assert_eq!(read(), ("서울".into(), 7));
    f.store
        .apply_row_edit(&edit.token, &preview.approval, "")
        .unwrap();
    assert_eq!(read(), ("제주".into(), 9007199254740993));
}

#[test]
fn quoted_unique_targets_ignore_shadow_metadata_and_match_literal_labels() {
    let f = Fixture::new(
        r#"
        CREATE TABLE pragma_foreign_key_list(fake);
        CREATE TABLE pragma_table_list(fake);
        CREATE TABLE pragma_table_xinfo(fake);
        CREATE TABLE pragma_index_list(fake);
        CREATE TABLE pragma_index_xinfo(fake);
        CREATE TABLE "Parent ""목록""" (
            "K""ey" TEXT, Zone INTEGER, password TEXT, extra INTEGER, note TEXT, api_token TEXT,
            item_code TEXT, "표시명" TEXT, UNIQUE(Zone, "K""ey"));
        INSERT INTO "Parent ""목록""" VALUES
            ('aa', 1, 'secretValue', 4, 'memo', 'token', 'A1', 'fake ÄÖÜ'),
            ('bb', 2, 'secretValue', 4, 'memo', 'token', 'A2', printf('%300s','') || '한글 %_''.* ÄÖÜ');
        CREATE TABLE child("group" TEXT PRIMARY KEY, site INTEGER,
            FOREIGN KEY("group", site) REFERENCES "parent ""목록""" ("k""EY",ZONE));
    "#,
    );
    let fk = f.reference();
    assert_eq!(fk.table, "Parent \"목록\"");
    assert_eq!(fk.columns, ["group", "site"]);
    assert_eq!(fk.target_columns, ["K\"ey", "Zone"]);
    let page = f.page(&fk, "한글 %_'.* äöü", 0).unwrap();
    assert_eq!(page.labels, ["표시명", "item_code", "note"]);
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0].values[0].value, "bb");
    assert_eq!(page.rows[0].values[1].value, "2");
    let label = page.rows[0].labels[0].as_deref().unwrap();
    assert!(label.contains("한글 %_'.* ÄÖÜ"));
    assert!(label.chars().count() <= 120);
    assert!(f.page(&fk, "secretValue", 0).unwrap().rows.is_empty());
    assert_eq!(f.page(&fk, "AA", 0).unwrap().rows.len(), 1);
}

#[test]
fn pages_sort_numerically_and_count_unusable_keys_only_within_the_page() {
    let f = Fixture::new(
        "
        CREATE TABLE parent(k UNIQUE, name TEXT);
        WITH RECURSIVE n(i) AS (SELECT 65 UNION ALL SELECT i-1 FROM n WHERE i>1)
        INSERT INTO parent SELECT i, CASE WHEN i % 2 = 0 THEN 'even' ELSE 'odd' END FROM n;
        INSERT INTO parent VALUES(NULL, 'even');
        CREATE TABLE child(k REFERENCES parent(k));
    ",
    );
    let fk = f.reference();
    for (term, first, last) in [("", "1", "29"), ("even", "2", "58")] {
        let page = f.page(&fk, term, 0).unwrap();
        assert_eq!(page.skipped, 1);
        assert_eq!(page.rows.len(), 29);
        assert_eq!(page.rows[0].values[0].value, first);
        assert_eq!(page.rows[28].values[0].value, last);
        assert!(page.has_next);
    }
    let second = f.page(&fk, "even", 1).unwrap();
    assert_eq!(second.skipped, 0);
    assert_eq!(second.rows.len(), 3);
    assert_eq!(second.rows[0].values[0].value, "60");
    assert_eq!(second.rows[2].values[0].value, "64");
    assert!(!second.has_next);
    let last = f.page(&fk, "", 2).unwrap();
    assert_eq!(last.rows.len(), 6);
    assert_eq!(last.rows[0].values[0].value, "60");
    assert!(!last.has_next);
}

#[test]
fn unsupported_values_do_not_produce_partial_or_truncated_keys() {
    let f = Fixture::new(
        "
        CREATE TABLE parent(site TEXT, k, PRIMARY KEY(site,k));
        INSERT INTO parent VALUES
            ('a', NULL), ('a', x'ff'), ('a', 'bad'||char(0)), ('a', 1e999),
            ('a', CAST(x'ff' AS TEXT)), ('a', printf('%4097s','')),
            ('a', 1.125), ('a', ''), ('a', printf('%4096s',''));
        CREATE TABLE child(site TEXT, k, FOREIGN KEY(site,k) REFERENCES parent);
    ",
    );
    let fk = f.reference();
    let page = f.page(&fk, "", 0).unwrap();
    assert_eq!(page.skipped, 6);
    assert_eq!(page.rows.len(), 3);
    assert!(page.rows.iter().all(|row| row.values.len() == 2));
    assert_eq!(page.rows[0].values[1].kind, "real");
    assert_eq!(page.rows[0].values[1].value, "1.125");
    assert_eq!(page.rows[1].values[1].value, "");
    assert_eq!(page.rows[2].values[1].value.len(), 4096);
    assert_eq!(f.page(&fk, "1.125", 0).unwrap().rows.len(), 1);
}

#[test]
fn invalid_targets_and_forged_or_stale_mappings_cannot_redirect_lookup() {
    let f = Fixture::new("
        CREATE TABLE parent(id INTEGER PRIMARY KEY, name TEXT);
        CREATE UNIQUE INDEX partial_name ON parent(name) WHERE id > 0;
        CREATE TABLE other(id INTEGER PRIMARY KEY, name TEXT);
        CREATE VIEW v AS SELECT id FROM other;
        CREATE TABLE incomplete(a, b, PRIMARY KEY(a,b));
        CREATE TABLE child(
            pid REFERENCES parent(id), missing REFERENCES absent, partial REFERENCES parent(name),
            unknown REFERENCES parent(nonexistent), view_id REFERENCES v(id), bad REFERENCES incomplete
        );
    ");
    let fk = f.reference();
    assert_eq!(fk.columns, ["pid"]);
    assert!(f.store.sqlite_foreign_keys(&f.id, "v").unwrap().is_empty());
    let mut forged = fk.clone();
    forged.table = "other".into();
    assert!(f.page(&forged, "", 0).is_err());
    forged = fk.clone();
    forged.target_columns[0] = "name".into();
    assert!(f.page(&forged, "", 0).is_err());
    Connection::open(&f.path)
        .unwrap()
        .execute_batch("DROP TABLE child; CREATE TABLE child(pid REFERENCES other(id));")
        .unwrap();
    assert!(f.page(&fk, "", 0).is_err());
    assert_eq!(f.reference().table, "other");
}

#[test]
fn canceled_or_invalid_search_consumes_only_its_prepared_token() {
    let f = Fixture::new(
        "CREATE TABLE parent(k INTEGER PRIMARY KEY); CREATE TABLE child(k REFERENCES parent);",
    );
    let fk = f.reference();
    let token = f.store.prepare_query().unwrap();
    assert!(f.store.cancel_query(&token).unwrap());
    let run = || {
        f.store.sqlite_foreign_key_page(
            &f.id,
            "child",
            &token,
            ForeignKeyInput {
                reference: fk.clone(),
                term: "".into(),
                page: 0,
            },
        )
    };
    assert!(run().unwrap_err().contains("중단"));
    assert!(run().is_err());
    assert!(f.page(&fk, "\0", 0).is_err());
    assert!(f.page(&fk, "", u32::MAX).is_err());
    assert!(f.page(&fk, "", 0).is_ok());
}

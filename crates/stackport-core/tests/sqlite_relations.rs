use rusqlite::Connection;
use stackport_core::{ForeignKeyValue, RelatedPage, Relation, RelationInput, Store};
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
        let path = dir.path().join("relations.sqlite");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("relations").unwrap();
        let id = store
            .create_sqlite_profile(&project.id, "relations", path.to_str().unwrap(), "DEV")
            .unwrap()
            .id;
        Self {
            _dir: dir,
            path,
            store,
            id,
        }
    }

    fn links(&self, table: &str) -> Vec<Relation> {
        self.store.sqlite_relations(&self.id, table).unwrap()
    }

    fn page(
        &self,
        table: &str,
        relation: &Relation,
        keys: &[(&str, &str)],
        page: u32,
    ) -> Result<RelatedPage, String> {
        let token = self.store.prepare_query().unwrap();
        let input = RelationInput {
            relation: relation.clone(),
            values: keys
                .iter()
                .map(|(kind, value)| ForeignKeyValue {
                    kind: (*kind).to_owned(),
                    value: (*value).to_owned(),
                })
                .collect(),
            page,
        };
        let result = self
            .store
            .sqlite_related_page(&self.id, table, &token, input);
        assert!(!self.store.cancel_query(&token).unwrap());
        result
    }
}

#[test]
fn excludes_secret_like_non_key_columns_from_relationship_previews() {
    let f = Fixture::new(
        "CREATE TABLE account(id INTEGER PRIMARY KEY, name TEXT, api_key TEXT, 비밀번호 TEXT);
         INSERT INTO account VALUES (1, 'owner', 'private', 'password');
         CREATE TABLE child(account_id INTEGER REFERENCES account(id));",
    );
    let parent = &f.links("child")[0];
    let page = f.page("child", parent, &[("integer", "1")], 0).unwrap();
    assert_eq!(page.columns, ["id", "name"]);
    assert_eq!(page.rows[0][1].display, "owner");
    assert!(page.more_columns);
}

#[test]
fn follows_implicit_composite_keys_in_both_directions_using_parent_collation_and_affinity() {
    let f = Fixture::new(
        r#"
        PRAGMA foreign_keys=ON;
        CREATE TABLE pragma_table_list(deceptive);
        CREATE TABLE pragma_foreign_key_list(deceptive);
        CREATE TABLE pragma_table_xinfo(deceptive);
        CREATE TABLE "Company ""목록"""(region TEXT COLLATE NOCASE, "n""o" INTEGER, PRIMARY KEY("n""o",region)) WITHOUT ROWID;
        INSERT INTO "Company ""목록""" VALUES ('A''서울',9007199254740993), ('B',9007199254740993);
        CREATE TABLE orders(note TEXT, site TEXT COLLATE BINARY, code TEXT, FOREIGN KEY(code,site) REFERENCES "company ""목록""");
        CREATE INDEX orders_by_site ON orders(site COLLATE NOCASE);
        INSERT INTO orders VALUES ('first','a''서울','09007199254740993'), ('second','A''서울','9007199254740993'),
            ('other','B','9007199254740993'), ('missing',NULL,'9007199254740993'), ('null key','A''서울',NULL);
    "#,
    );
    let company = "Company \"목록\"";
    let parent = &f.links("ORDERS")[0];
    assert_eq!(parent.direction, "parent");
    assert_eq!(parent.table, company);
    assert_eq!(parent.columns, ["code", "site"]);
    assert_eq!(parent.target_columns, ["n\"o", "region"]);
    let page = f
        .page(
            "orders",
            parent,
            &[("text", "09007199254740993"), ("text", "a'서울")],
            0,
        )
        .unwrap();
    assert_eq!(page.rows.len(), 1);
    assert_eq!(page.rows[0][0].display, "A'서울");
    assert_eq!(page.rows[0][1].kind, "integer");
    assert_eq!(page.rows[0][1].display, "9007199254740993");
    let child = &f.links(company)[0];
    assert_eq!(child.direction, "child");
    assert_eq!(child.columns, parent.target_columns);
    assert_eq!(child.target_columns, parent.columns);
    let page = f
        .page(
            company,
            child,
            &[("integer", "9007199254740993"), ("text", "A'서울")],
            0,
        )
        .unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0][0].display, "first");
    assert_eq!(page.rows[1][0].display, "second");
}

#[test]
fn child_numeric_affinity_cannot_turn_text_01_into_a_match_for_1() {
    let f = Fixture::new(
        "
        CREATE TABLE parent(k TEXT UNIQUE);
        INSERT INTO parent VALUES('01'),('1'),('1.5');
        CREATE TABLE child(c NUMERIC REFERENCES parent(k));
        INSERT INTO child VALUES (1),(1.5);
    ",
    );
    let child = &f.links("parent")[0];
    assert!(f
        .page("parent", child, &[("text", "01")], 0)
        .unwrap()
        .rows
        .is_empty());
    assert_eq!(
        f.page("parent", child, &[("text", "1")], 0)
            .unwrap()
            .rows
            .len(),
        1
    );
    let parent = &f.links("child")[0];
    let result = f.page("child", parent, &[("real", "1.5")], 0).unwrap();
    assert_eq!(result.rows[0][0].display, "1.5");
    assert!(f
        .page("child", parent, &[("text", "1' OR 1=1 --")], 0)
        .unwrap()
        .rows
        .is_empty());
}

#[test]
fn self_references_and_duplicate_fk_ordinals_keep_distinct_targets_and_stable_pages() {
    let f = Fixture::new("
        CREATE TABLE node(id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES node);
        INSERT INTO node VALUES (1,NULL),(2,1);
        CREATE TABLE links(a INTEGER REFERENCES node, b INTEGER REFERENCES node);
        INSERT INTO links VALUES (1,2);
        CREATE TABLE items(id INTEGER PRIMARY KEY, ref INTEGER REFERENCES node, photo BLOB, memo TEXT);
        WITH RECURSIVE ids(i) AS (VALUES(51) UNION ALL SELECT i-1 FROM ids WHERE i>1)
            INSERT INTO items SELECT i,1,x'feed',printf('%5000s','x') FROM ids;
    ");
    let links = f.links("node");
    assert_eq!(links.len(), 5);
    let ids: std::collections::HashSet<_> = links.iter().map(|l| &l.id).collect();
    assert_eq!(ids.len(), 5);
    assert_eq!(links.iter().filter(|l| l.direction == "parent").count(), 1);
    let reverse = links
        .iter()
        .find(|l| l.table == "node" && l.direction == "child")
        .unwrap();
    let key = &[("integer", "1")];
    assert_eq!(
        f.page("node", reverse, key, 0).unwrap().rows[0][0].display,
        "2"
    );
    let children = links.iter().find(|l| l.table == "items").unwrap();
    let first = f.page("node", children, key, 0).unwrap();
    assert_eq!(first.rows.len(), 50);
    assert!(first.has_next);
    assert!(!first.more_columns);
    assert_eq!(first.rows[49][0].display, "50");
    assert_eq!(first.rows[0][2].kind, "blob");
    assert!(first.rows[0][3].truncated);
    let last = f.page("node", children, key, 1).unwrap();
    assert_eq!(last.rows.len(), 1);
    assert_eq!(last.rows[0][0].display, "51");
    assert!(!last.has_next);
}

#[test]
fn bounds_projection_but_keeps_late_keys_and_handles_shadowed_rowid_aliases() {
    let extra = (0..65)
        .map(|i| format!("f{i} TEXT"))
        .collect::<Vec<_>>()
        .join(",");
    let f = Fixture::new(&format!(
        "
        CREATE TABLE parent(k TEXT PRIMARY KEY);
        INSERT INTO parent VALUES ('');
        CREATE TABLE child(rowid, _rowid_, oid, {extra}, ref TEXT REFERENCES parent);
        INSERT INTO child(rowid,ref) VALUES ('b',''), ('a','');
    "
    ));
    let child = &f.links("parent")[0];
    let result = f.page("parent", child, &[("text", "")], 0).unwrap();
    assert_eq!(result.columns.len(), 64);
    assert_eq!(result.columns[63], "ref");
    assert!(result.more_columns);
    assert_eq!(result.rows[0][0].display, "a");
    assert_eq!(result.rows[1][0].display, "b");
}

#[test]
fn revoked_or_forged_links_cannot_redirect_the_query() {
    let f = Fixture::new(
        "
        CREATE TABLE parent(k INTEGER PRIMARY KEY);
        CREATE TABLE child(pid REFERENCES parent, other);
        CREATE TABLE unrelated(pid, other);
        CREATE VIEW v AS SELECT * FROM child;
    ",
    );
    assert!(f.links("v").is_empty());
    let child = &f.links("parent")[0];
    let key = &[("integer", "1")];
    let mut forged = child.clone();
    forged.table = "unrelated".into();
    assert!(f.page("parent", &forged, key, 0).is_err());
    forged = child.clone();
    forged.target_columns[0] = "other".into();
    assert!(f.page("parent", &forged, key, 0).is_err());
    assert!(f.page("parent", child, &[("null", "NULL")], 0).is_err());
    assert!(f.page("parent", child, &[], 0).is_err());
    assert!(f.page("parent", child, key, u32::MAX).is_err());
    let parent = &f.links("child")[0];
    Connection::open(&f.path)
        .unwrap()
        .execute_batch("DROP TABLE child; CREATE TABLE child(pid,other);")
        .unwrap();
    assert!(f.page("parent", child, key, 0).is_err());
    assert!(f.page("child", parent, key, 0).is_err());
}

#[test]
fn cancelled_token_cannot_be_reused_or_cancel_a_fresh_page() {
    let f = Fixture::new(
        "CREATE TABLE parent(k INTEGER PRIMARY KEY); CREATE TABLE child(k REFERENCES parent);",
    );
    let child = &f.links("parent")[0];
    let token = f.store.prepare_query().unwrap();
    assert!(f.store.cancel_query(&token).unwrap());
    let run = || {
        f.store.sqlite_related_page(
            &f.id,
            "parent",
            &token,
            RelationInput {
                relation: child.clone(),
                values: vec![ForeignKeyValue {
                    kind: "integer".into(),
                    value: "1".into(),
                }],
                page: 0,
            },
        )
    };
    assert!(run().unwrap_err().contains("중단"));
    assert!(run().is_err());
    assert!(f
        .page("parent", child, &[("integer", "1")], 0)
        .unwrap()
        .rows
        .is_empty());
}

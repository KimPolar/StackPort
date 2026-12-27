use rusqlite::Connection;
use serde_json::{json, Value};
use stackport_core::{
    DashboardInput, Profile, QueryOutcome, QueryPage, SqlParameterValue, SqlTemplateDialect,
    SqlTemplateInput, SqlTemplateWrite, Store,
};
use tempfile::TempDir;

struct Fixture {
    store: Store,
    profile: Profile,
    db: Connection,
    dir: TempDir,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sales.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE sales(id INTEGER PRIMARY KEY, region TEXT);
             WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<160)
             INSERT INTO sales SELECT i, iif(i%2=0,'서울','대전') FROM seq;
             CREATE VIEW report AS SELECT region FROM sales WHERE id<=120;",
        )
        .unwrap();
        let store = Store::open(dir.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("매출").unwrap();
        let profile = store
            .create_sqlite_profile(&project.id, "매출", path.to_str().unwrap(), "DEV")
            .unwrap();
        Self {
            store,
            profile,
            db,
            dir,
        }
    }

    fn save(&self, name: &str, source: Value) -> String {
        let input: DashboardInput = serde_json::from_value(json!({
            "id":null, "revision":null, "name":name, "source":source,
            "layout":{
                "columns":["a".repeat(64)],
                "charts":[{"title":"","kind":"bar","unit":"","color":"#157b69","labels":true,
                    "dimension":0,"measure":null,"rollup":"count","sort":"desc","limit":8}],
                "filter_columns":[]
            }
        }))
        .unwrap();
        self.store
            .save_dashboard(&self.profile.project_id, input)
            .unwrap()
            .summary
            .id
    }

    fn object(&self, name: &str) -> String {
        self.save(
            name,
            json!({"kind":"sqlite_object","profile_id":self.profile.id,"object":name}),
        )
    }

    fn link(&self, name: &str, template_id: &str) -> String {
        self.save(
            name,
            json!({"kind":"sqlite_template","profile_id":self.profile.id,
            "template_id":template_id,"template_revision":1}),
        )
    }

    fn request(
        &self,
        project: &str,
        dashboard: &str,
        expected: &Profile,
        values: Option<Vec<SqlParameterValue>>,
    ) -> Result<QueryOutcome, String> {
        let token = self.store.prepare_query().unwrap();
        let reply = self
            .store
            .dashboard_dataset_prepared(&token, project, dashboard, 1, expected, values);
        // Validation failures must retire the request just like successful reads.
        assert!(!self.store.cancel_query(&token).unwrap());
        assert!(self
            .store
            .query_prepared(&token, &self.profile.id, "SELECT 1", 0)
            .is_err());
        reply
    }

    fn read(
        &self,
        id: &str,
        values: Option<Vec<SqlParameterValue>>,
    ) -> Result<QueryOutcome, String> {
        self.request(&self.profile.project_id, id, &self.profile, values)
    }

    fn rows(&self, id: &str, values: Option<Vec<SqlParameterValue>>) -> QueryPage {
        let QueryOutcome::Completed { result } = self.read(id, values).unwrap() else {
            panic!("expected a complete dataset");
        };
        assert_eq!(result.page, 0);
        assert!(!result.has_more);
        assert!(result.generated_sql.is_none());
        assert_eq!(result.metrics.rows_read, result.rows.len());
        assert!(result
            .metrics
            .dataset_bytes
            .is_some_and(|bytes| (1..=8 * 1024 * 1024).contains(&bytes)));
        result
    }
}

fn template(name: &str, sql: &str, dialect: SqlTemplateDialect) -> SqlTemplateInput {
    SqlTemplateInput {
        name: name.into(),
        folder: String::new(),
        sql: sql.into(),
        favorite: false,
        dialect,
    }
}

fn create(store: &Store, project: &str, template: SqlTemplateInput) -> String {
    store
        .save_sql_template(project, SqlTemplateWrite::Create { template })
        .unwrap()
        .summary
        .id
}

#[test]
fn reads_whole_objects_and_rejects_values_and_layout_only_requests() {
    let f = Fixture::new();
    let table = f.object("sales");
    let view = f.object("report");
    assert_eq!(f.rows(&table, None).rows.len(), 160);
    let page = f.rows(&view, None);
    assert_eq!(page.columns, ["region"]);
    assert_eq!(page.rows.len(), 120);
    assert!(f.read(&table, Some(vec![SqlParameterValue::Null])).is_err());
    let layout = f.save("layout", json!({"kind":"result"}));
    assert!(f.read(&layout, None).unwrap_err().contains("결과 표"));
    f.db.execute_batch("DROP VIEW report").unwrap();
    assert!(f.read(&view, None).is_err());
}

#[test]
fn matches_only_same_project_and_sqlite_compatible_exact_sql_without_returning_sql() {
    let f = Fixture::new();
    let project = &f.profile.project_id;
    let other = f.store.create_project("다른 프로젝트").unwrap();
    let sql = "SELECT 'private-literal' AS value;";
    for (project_id, name, dialect) in [
        (project, "A", SqlTemplateDialect::Sqlite),
        (project, "B", SqlTemplateDialect::Common),
        (project, "C", SqlTemplateDialect::Postgres),
        (project, "D", SqlTemplateDialect::Mysql),
        (&other.id, "E", SqlTemplateDialect::Sqlite),
    ] {
        create(
            &f.store,
            project_id,
            template(name, &format!("\t{sql}\r\n"), dialect),
        );
    }
    let found = f
        .store
        .dashboard_templates(project, &format!(" {sql} "))
        .unwrap();
    assert_eq!(
        found.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        ["A", "B"]
    );
    assert!(!serde_json::to_string(&found)
        .unwrap()
        .contains("private-literal"));
    for entry in found {
        let id = f.link(&entry.name, &entry.id);
        assert_eq!(f.rows(&id, None).rows[0][0].display, "private-literal");
    }
    for different in [
        "",
        "SELECT 'PRIVATE-LITERAL' AS value;",
        "SELECT 'private-literal' AS value",
    ] {
        assert!(f
            .store
            .dashboard_templates(project, different)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn requires_the_same_project_and_reviewed_profile_for_every_read() {
    let f = Fixture::new();
    let id = f.object("sales");
    let other = f.store.create_project("다른 프로젝트").unwrap();
    assert!(f.request(&other.id, &id, &f.profile, None).is_err());
    let mut expected = f.profile.clone();
    expected.id = "different-profile".into();
    assert!(f
        .request(&f.profile.project_id, &id, &expected, None)
        .is_err());
    let metadata = Connection::open(f.dir.path().join("workspace.sqlite")).unwrap();
    metadata
        .execute(
            "UPDATE profiles SET environment='PROD' WHERE id=?1",
            [&f.profile.id],
        )
        .unwrap();
    assert!(f.read(&id, None).is_err());
    let reviewed = f
        .store
        .list_profiles(&f.profile.project_id)
        .unwrap()
        .remove(0);
    assert_eq!(reviewed.environment, "PROD");
    assert!(matches!(
        f.request(&reviewed.project_id, &id, &reviewed, None),
        Ok(QueryOutcome::Completed { .. })
    ));
    f.store.delete_profile(&f.profile.id).unwrap();
    assert!(f
        .request(&reviewed.project_id, &id, &reviewed, None)
        .is_err());
}

#[test]
fn prompts_for_template_parameters_and_rebinds_them_without_caching_results() {
    let f = Fixture::new();
    let sql = "SELECT count(*) AS total FROM sales WHERE region=:region AND id>=:minimum";
    let saved = create(
        &f.store,
        &f.profile.project_id,
        template("지역", sql, SqlTemplateDialect::Sqlite),
    );
    let id = f.link("지역", &saved);
    let QueryOutcome::ParametersRequired { parameters, .. } = f.read(&id, None).unwrap() else {
        panic!("expected template parameters");
    };
    let slots: Vec<_> = parameters
        .iter()
        .map(|p| (p.index, p.name.as_deref()))
        .collect();
    assert_eq!(slots, [(1, Some(":region")), (2, Some(":minimum"))]);
    let bound = |region: &str| {
        Some(vec![
            SqlParameterValue::Text(region.into()),
            SqlParameterValue::Integer("101".into()),
        ])
    };
    assert_eq!(f.rows(&id, bound("서울")).rows[0][0].display, "30");
    assert_eq!(
        f.rows(&id, bound("서울' OR 1=1 --")).rows[0][0].display,
        "0"
    );
    f.db.execute("DELETE FROM sales WHERE id=160", []).unwrap();
    assert_eq!(f.rows(&id, bound("서울")).rows[0][0].display, "29");
    assert!(matches!(
        f.read(&id, None),
        Ok(QueryOutcome::ParametersRequired { .. })
    ));
}

#[test]
fn refuses_replaced_deleted_or_writable_templates_without_echoing_sql() {
    let f = Fixture::new();
    let project = &f.profile.project_id;
    let item = |sql| template("원본", sql, SqlTemplateDialect::Common);
    let template_id = create(&f.store, project, item("SELECT 1"));
    let id = f.link("원본", &template_id);
    assert_eq!(f.rows(&id, None).rows[0][0].display, "1");
    f.store
        .save_sql_template(
            project,
            SqlTemplateWrite::Update {
                id: template_id.clone(),
                revision: 1,
                template: item("SELECT 'private-literal'"),
            },
        )
        .unwrap();
    let changed = f.read(&id, None).unwrap_err();
    assert!(changed.contains("변경") && !changed.contains("private-literal"));
    f.store
        .delete_sql_template(project, &template_id, 2)
        .unwrap();
    assert!(f.read(&id, None).is_err());
    let write = create(
        &f.store,
        project,
        item("DELETE FROM sales RETURNING 'private-literal'"),
    );
    let blocked = f.read(&f.link("쓰기", &write), None).unwrap_err();
    assert!(!blocked.contains("DELETE") && !blocked.contains("private-literal"));
    assert_eq!(f.rows(&f.object("sales"), None).rows.len(), 160);
}

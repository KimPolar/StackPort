use super::*;
use crate::{snowflake::SnowflakeModelChange, ModelDefinition};

const SESSION: &str = "sync";
const SCHEMA: &str = "PUBLIC";
const ORIGINAL: &str = "prior";
const NEW: &str = "Reviewed; O'Brien";
const ADD: &str = r#"ALTER TABLE "DEMO"."PUBLIC"."Events" ADD COLUMN "extra" NUMBER(12, 0);"#;
const COMMENT: &str =
    r#"ALTER TABLE "DEMO"."PUBLIC"."Events" ALTER COLUMN "id" COMMENT 'Reviewed; O''Brien';"#;

async fn request(fixture: &Fixture) -> (Value, TlsStream<TcpStream>) {
    let (line, body, stream) = fixture.request("PROGRAMMATIC_ACCESS_TOKEN").await;
    assert!(
        line.starts_with(&format!("POST {PATH}?requestId=")),
        "{line}"
    );
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["database"], "DEMO");
    assert_eq!(body["role"], "READER");
    assert_eq!(body["warehouse"], "DEMO_WH");
    (body, stream)
}

async fn catalog(fixture: &Fixture, comment: &str, extra: bool) {
    let mut columns = vec![json!([
        SCHEMA, "Events", "id", "NUMBER", "YES", null, comment, null, "18", "0", "NO", null, null,
        null, null
    ])];
    if extra {
        columns.push(json!([
            SCHEMA, "Events", "extra", "NUMBER", "YES", null, null, null, "12", "0", "NO", null,
            null, null, null
        ]));
    }
    for (expected, rows) in [
        ("INFORMATION_SCHEMA.SCHEMATA", json!([[SCHEMA]])),
        (
            "TABLE_TYPE = 'BASE TABLE'",
            json!([[SCHEMA, "Events", "NO", "NO", "NO", "NO", null]]),
        ),
        ("SHOW IMPORTED KEYS", json!([])),
        ("SHOW EXPORTED KEYS", json!([])),
        ("INFORMATION_SCHEMA.COLUMNS", json!(columns)),
        ("SHOW PRIMARY KEYS", json!([])),
        ("SHOW UNIQUE KEYS", json!([])),
        ("INFORMATION_SCHEMA.CHECK_CONSTRAINTS", json!([])),
        (
            "SELECT TABLE_NAME, TABLE_TYPE",
            json!([["Events", "BASE TABLE"]]),
        ),
        ("INFORMATION_SCHEMA.TABLE_CONSTRAINTS", json!([])),
    ] {
        let (body, stream) = request(fixture).await;
        let sql = body["statement"].as_str().unwrap();
        assert!(sql.contains(expected), "Expected {expected}, got {sql}");
        let data: Vec<Vec<Value>> = serde_json::from_value(rows).unwrap();
        reply(stream, "200 OK", "", &part(data.len(), &[data.len()], data)).await;
    }
}

async fn case_policy(fixture: &Fixture, folded: bool) {
    let (body, stream) = request(fixture).await;
    assert_eq!(
        body["statement"],
        "SHOW PARAMETERS LIKE 'QUOTED_IDENTIFIERS_IGNORE_CASE' IN SESSION"
    );
    let values = vec![vec![
        json!("QUOTED_IDENTIFIERS_IGNORE_CASE"),
        json!(folded.to_string()),
    ]];
    reply(stream, "200 OK", "", &part(1, &[1], values)).await;
}

async fn ddl(fixture: &Fixture, sql: &str) -> TlsStream<TcpStream> {
    let (body, stream) = request(fixture).await;
    assert_eq!(body["statement"], sql);
    assert_eq!(body["parameters"]["MULTI_STATEMENT_COUNT"], "1");
    assert_eq!(body["schema"], SCHEMA);
    assert!(body.get("bindings").is_none());
    stream
}

fn model() -> (ModelDefinition, Vec<SnowflakeModelChange>) {
    let entity = Uuid::new_v4();
    let id = Uuid::new_v4();
    let extra = Uuid::new_v4();
    let document = serde_json::from_value(json!({
        "format":2,"kind":"physical","engine":"snowflake","name":"Model","relationships":[],
        "entities":[{"id":entity,"name":"Events","columns":[
            {"id":id,"name":"id","data_type":"NUMBER(18)","required":false,"primary_key":false,"comment":NEW},
            {"id":extra,"name":"extra","data_type":"NUMBER(12,0)","required":false,"primary_key":false}
        ]}]
    })).unwrap();
    (
        document,
        vec![
            SnowflakeModelChange::AddColumn {
                entity,
                column: extra,
            },
            SnowflakeModelChange::ChangeComment { entity, column: id },
        ],
    )
}

async fn fingerprint(manager: &Manager, profile: &Profile) -> String {
    let snapshot = manager
        .model_baseline(SESSION, &profile.project_id, SCHEMA.into())
        .await
        .unwrap();
    serde_json::to_value(snapshot).unwrap()["fingerprint"]
        .as_str()
        .unwrap()
        .to_owned()
}

async fn review(manager: &Manager, profile: &Profile, fingerprint: &str) -> Value {
    let (document, changes) = model();
    let plan = manager
        .review_model_changes(
            SESSION,
            &profile.project_id,
            SCHEMA.into(),
            fingerprint.into(),
            document,
            changes,
        )
        .await
        .unwrap();
    serde_json::to_value(plan).unwrap()
}

#[tokio::test]
async fn applies_approved_statements_in_order_and_verifies_each_effect() {
    let (fixture, mut api) = fixture(Auth::Pat, true).await;
    api.settings.environment = "PROD".into();
    let directory = tempfile::tempdir().unwrap();
    let (manager, profile) = test_session(directory.path(), api, SESSION, "DEMO");
    let server = tokio::spawn(async move {
        for _ in 0..2 {
            catalog(&fixture, ORIGINAL, false).await;
        }
        case_policy(&fixture, false).await;
        catalog(&fixture, ORIGINAL, false).await;
        for sql in [COMMENT, ADD] {
            let stream = ddl(&fixture, sql).await;
            reply(
                stream,
                "200 OK",
                "",
                &part(1, &[1], vec![vec![json!("ok")]]),
            )
            .await;
            catalog(&fixture, NEW, sql == ADD).await;
        }
    });
    let fingerprint = fingerprint(&manager, &profile).await;
    let plan = review(&manager, &profile, &fingerprint).await;
    assert_eq!(plan["requires_production_confirmation"], true);
    assert_eq!(plan["objects"], json!(["Events"]));
    assert_eq!(plan["statements"], 2);
    assert!(plan["sql"]
        .as_str()
        .unwrap()
        .ends_with(&format!("{COMMENT}\n\n{ADD}\n")));
    let token = plan["token"].as_str().unwrap();
    assert!(manager
        .apply_model_sync(SESSION, token, false, "PROD")
        .await
        .is_err());
    assert!(manager
        .apply_model_sync(SESSION, token, true, "prod")
        .await
        .is_err());
    assert!(manager
        .apply_model_sync(SESSION, "wrong", true, "PROD")
        .await
        .is_err());
    let session = manager.session(SESSION).unwrap();
    let busy = session.operation().unwrap();
    assert!(manager
        .apply_model_sync(SESSION, token, true, "PROD")
        .await
        .is_err());
    drop(busy);
    let report = manager
        .apply_model_sync(SESSION, token, true, "PROD")
        .await
        .unwrap();
    let report = serde_json::to_value(report).unwrap();
    assert_eq!(report["statements"][0]["status"], "applied", "{report}");
    assert_eq!(report["statements"][1]["status"], "applied", "{report}");
    assert_eq!(report["statements"][0]["member"], "id");
    assert_eq!(report["statements"][1]["member"], "extra");
    assert_eq!(report["audit_warning"], false);
    assert!(manager
        .apply_model_sync(SESSION, token, true, "PROD")
        .await
        .is_err());
    server.await.unwrap();
    let db = manager.store.connect().unwrap();
    let counts = db.query_row(
        "SELECT COUNT(*), COUNT(DISTINCT correlation_id), MAX(affected_count)
         FROM audit_events WHERE policy='snowflake-reviewed-ddl-prod-confirmed' AND correlation_id != ?1",
        [token], |row| Ok((row.get::<_,i64>(0)?,row.get::<_,i64>(1)?,row.get::<_,i64>(2)?))
    ).unwrap();
    assert_eq!(counts, (4, 1, 2));
    let scopes = db.prepare("SELECT DISTINCT object_name FROM audit_events WHERE policy='snowflake-reviewed-ddl-prod-confirmed' ORDER BY object_name").unwrap()
        .query_map([], |row| row.get::<_, String>(0)).unwrap().collect::<rusqlite::Result<Vec<_>>>().unwrap();
    assert_eq!(
        scopes,
        [r#""DEMO"."PUBLIC""#, r#""DEMO"."PUBLIC"."Events""#]
    );
}

#[tokio::test]
async fn does_not_send_ddl_for_superseded_cancelled_or_stale_plans() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let directory = tempfile::tempdir().unwrap();
    let (manager, profile) = test_session(directory.path(), api, SESSION, "DEMO");
    let server = tokio::spawn(async move {
        for _ in 0..4 {
            catalog(&fixture, ORIGINAL, false).await;
        }
        case_policy(&fixture, false).await;
        catalog(&fixture, "concurrent", false).await;
        catalog(&fixture, ORIGINAL, false).await;
        case_policy(&fixture, true).await;
        catalog(&fixture, ORIGINAL, false).await;
        catalog(&fixture, "different", false).await;
    });
    let fingerprint = fingerprint(&manager, &profile).await;
    let first = review(&manager, &profile, &fingerprint).await;
    let second = review(&manager, &profile, &fingerprint).await;
    let old = first["token"].as_str().unwrap();
    let cancelled = second["token"].as_str().unwrap();
    assert!(manager
        .apply_model_sync(SESSION, old, true, "")
        .await
        .is_err());
    manager.cancel_model_sync(SESSION, cancelled).unwrap();
    assert!(manager
        .apply_model_sync(SESSION, cancelled, true, "")
        .await
        .is_err());

    for reason in ["다시 비교", "QUOTED_IDENTIFIERS_IGNORE_CASE"] {
        let plan = review(&manager, &profile, &fingerprint).await;
        let token = plan["token"].as_str().unwrap();
        manager.cancel_model_sync(SESSION, old).unwrap();
        let result = manager
            .apply_model_sync(SESSION, token, true, "")
            .await
            .unwrap();
        let report = serde_json::to_value(result).unwrap();
        assert!(
            report["statements"][0]["detail"]
                .as_str()
                .unwrap()
                .contains(reason),
            "{report}"
        );
        for item in report["statements"].as_array().unwrap() {
            assert_eq!(item["status"], "skipped");
        }
        assert!(manager
            .apply_model_sync(SESSION, token, true, "")
            .await
            .is_err());
    }
    let plan = review(&manager, &profile, &fingerprint).await;
    let (document, changes) = model();
    assert!(manager
        .review_model_changes(
            SESSION,
            &profile.project_id,
            SCHEMA.into(),
            fingerprint,
            document,
            changes
        )
        .await
        .is_err());
    server.await.unwrap();
    manager
        .store
        .delete_snowflake_profile(&profile.id, profile.revision)
        .unwrap();
    let result = manager
        .apply_model_sync(SESSION, plan["token"].as_str().unwrap(), true, "")
        .await
        .unwrap();
    let report = serde_json::to_value(result).unwrap();
    assert_eq!(report["statements"][0]["status"], "skipped");
    assert_eq!(report["statements"][1]["status"], "skipped");
}

#[tokio::test]
async fn stops_without_retry_on_lost_response_failed_verification_or_server_rejection() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let directory = tempfile::tempdir().unwrap();
    let (manager, profile) = test_session(directory.path(), api, SESSION, "DEMO");
    let server = tokio::spawn(async move {
        catalog(&fixture, ORIGINAL, false).await;
        for scenario in ["lost", "drift", "wrong_handle", "partial"] {
            catalog(&fixture, ORIGINAL, false).await;
            case_policy(&fixture, false).await;
            catalog(&fixture, ORIGINAL, false).await;
            let stream = ddl(&fixture, COMMENT).await;
            match scenario {
                "lost" => drop(stream),
                "wrong_handle" => {
                    reply(stream, "202 Accepted", "", &status()).await;
                    let (line, _, stream) = fixture.request("PROGRAMMATIC_ACCESS_TOKEN").await;
                    assert!(line.starts_with(&format!("GET {PATH}/{HANDLE}")));
                    reply(
                        stream,
                        "200 OK",
                        "",
                        &encoded(json!({
                            "statementHandle": Uuid::new_v4(), "resultSetMetaData": {"numRows":0}
                        })),
                    )
                    .await;
                    let (line, _, stream) = fixture.request("PROGRAMMATIC_ACCESS_TOKEN").await;
                    assert!(line.starts_with(&format!("POST {PATH}/{HANDLE}/cancel")));
                    reply(stream, "200 OK", "", b"{}").await;
                }
                _ => {
                    reply(
                        stream,
                        "200 OK",
                        "",
                        &part(1, &[1], vec![vec![json!("ok")]]),
                    )
                    .await;
                    if scenario == "drift" {
                        catalog(&fixture, "unexpected", false).await;
                    } else {
                        catalog(&fixture, NEW, false).await;
                        let stream = ddl(&fixture, ADD).await;
                        reply(stream, "422 Unprocessable Entity", "", &encoded(json!({
                            "sqlState":"42501", "message":"sensitive query data", "statementHandle":HANDLE
                        }))).await;
                    }
                }
            }
        }
    });
    let fingerprint = fingerprint(&manager, &profile).await;
    for scenario in ["lost", "drift", "wrong_handle", "partial"] {
        let plan = review(&manager, &profile, &fingerprint).await;
        let token = plan["token"].as_str().unwrap();
        let result = manager
            .apply_model_sync(SESSION, token, true, "")
            .await
            .unwrap();
        let report = serde_json::to_value(result).unwrap();
        let steps = &report["statements"];
        if scenario == "partial" {
            assert_eq!(steps[0]["status"], "applied", "{report}");
            assert_eq!(steps[1]["status"], "rejected", "{report}");
            assert!(steps[1]["detail"].as_str().unwrap().contains("42501"));
            assert!(!report.to_string().contains("sensitive"));
        } else {
            assert_eq!(steps[0]["status"], "unconfirmed", "{report}");
            assert_eq!(steps[1]["status"], "skipped", "{report}");
        }
        assert!(manager
            .apply_model_sync(SESSION, token, true, "")
            .await
            .is_err());
    }
    server.await.unwrap();
    let db = manager.store.connect().unwrap();
    for (operation, count) in [
        ("apply.unconfirmed", 3),
        ("apply.partial", 1),
        ("statement.unconfirmed", 3),
    ] {
        let actual: i64 = db
            .query_row(
                "SELECT COUNT(*) FROM audit_events WHERE operation=?1 AND outcome='failed'",
                [format!("snowflake.model_sync.{operation}")],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(actual, count);
    }
}

#[tokio::test]
async fn requires_start_audit_and_stops_if_a_statement_cannot_be_recorded() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let directory = tempfile::tempdir().unwrap();
    let (manager, profile) = test_session(directory.path(), api, SESSION, "DEMO");
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            catalog(&fixture, ORIGINAL, false).await;
        }
        case_policy(&fixture, false).await;
        catalog(&fixture, ORIGINAL, false).await;
        let stream = ddl(&fixture, COMMENT).await;
        reply(
            stream,
            "200 OK",
            "",
            &part(1, &[1], vec![vec![json!("ok")]]),
        )
        .await;
        catalog(&fixture, NEW, false).await;
    });
    let fingerprint = fingerprint(&manager, &profile).await;
    let plan = review(&manager, &profile, &fingerprint).await;
    let db = manager.store.connect().unwrap();
    db.execute_batch("CREATE TRIGGER fail_start BEFORE INSERT ON audit_events WHEN NEW.operation='snowflake.model_sync.apply'
                       BEGIN SELECT RAISE(ABORT, 'simulate audit failure'); END;").unwrap();
    assert!(manager
        .apply_model_sync(SESSION, plan["token"].as_str().unwrap(), true, "")
        .await
        .is_err());
    db.execute_batch("DROP TRIGGER fail_start;
                       CREATE TRIGGER fail_step BEFORE INSERT ON audit_events WHEN NEW.operation='snowflake.model_sync.statement'
                       BEGIN SELECT RAISE(ABORT, 'simulate audit failure'); END;").unwrap();
    let plan = review(&manager, &profile, &fingerprint).await;
    let result = manager
        .apply_model_sync(SESSION, plan["token"].as_str().unwrap(), true, "")
        .await
        .unwrap();
    let report = serde_json::to_value(result).unwrap();
    assert_eq!(report["audit_warning"], true);
    assert_eq!(report["statements"][0]["status"], "applied");
    assert_eq!(report["statements"][1]["status"], "skipped");
    server.await.unwrap();
}

#[tokio::test]
async fn conflicting_or_ambiguous_ddl_responses_are_not_reported_as_rejections() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let server =
        tokio::spawn(async move {
            for (status, state, handle) in [
                ("422 Unprocessable Entity", "40003", Some(HANDLE)),
                ("422 Unprocessable Entity", "08007", Some(HANDLE)),
                ("422 Unprocessable Entity", "00000", Some(HANDLE)),
                ("422 Unprocessable Entity", "42501", None),
                ("200 OK", "42000", Some(HANDLE)),
            ] {
                let stream = ddl(&fixture, ADD).await;
                reply(stream, status, "", &encoded(json!({
                "statementHandle":handle, "sqlState":state, "resultSetMetaData":{"numRows":0}
            }))).await;
            }
        });
    for _ in 0..5 {
        assert!(api.execute_ddl(SCHEMA, ADD).await.is_err());
    }
    server.await.unwrap();
}

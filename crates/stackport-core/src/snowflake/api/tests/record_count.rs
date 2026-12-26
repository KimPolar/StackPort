use super::*;

const AUTH: &str = "PROGRAMMATIC_ACCESS_TOKEN";
const TABLE: &str = "Order\"s";
const LARGE: &str = "12345678901234567890123456789012345678";

fn clauses() -> TableQueryClauses {
    serde_json::from_value(json!({
        "conjunction": "all",
        "filters": [{"column": "ID", "condition": {"kind": "eq",
            "value": {"kind": "text", "value": LARGE}}}],
        "sort": [{"column": "ID", "direction": "desc", "nulls": "last"}]
    }))
    .unwrap()
}

async fn query(fixture: &Fixture) -> (Value, TlsStream<TcpStream>) {
    let (path, body, stream) = fixture.request(AUTH).await;
    assert!(path.starts_with(&format!("POST {PATH}?requestId=")));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["database"], "DEMO");
    assert!(!body["statement"].as_str().unwrap().contains(LARGE));
    (body, stream)
}

async fn columns(fixture: &Fixture, key: Option<&str>, preview: bool) {
    let (body, stream) = query(fixture).await;
    let sql = body["statement"].as_str().unwrap();
    assert!(sql.contains("INFORMATION_SCHEMA.COLUMNS"));
    assert_eq!(sql.contains("TABLE_CONSTRAINTS"), preview);
    assert_eq!(body["bindings"]["1"]["value"], "Case.Schema");
    assert_eq!(body["bindings"]["2"]["value"], TABLE);
    let mut rows = vec![
        vec![
            json!("Org"),
            json!("TEXT"),
            json!("NO"),
            json!("NO"),
            json!(null),
            json!(null),
        ],
        vec![
            json!("ID"),
            json!("NUMBER"),
            json!("NO"),
            json!("NO"),
            json!("38"),
            json!("0"),
        ],
    ];
    if preview {
        for row in &mut rows {
            row.push(json!(key));
        }
    }
    reply(stream, "200 OK", "", &part(2, &[2], rows)).await;
}

async fn keys(fixture: &Fixture, second: &str) {
    columns(fixture, Some("Mixed PK"), true).await;
    let (body, stream) = query(fixture).await;
    let sql = body["statement"].as_str().unwrap();
    assert!(sql.starts_with(r#"SHOW PRIMARY KEYS IN TABLE "DEMO"."Case.Schema"."Order""s" ->>"#));
    assert!(sql.ends_with(r#"ORDER BY "key_sequence" LIMIT 65"#));
    let rows = vec![
        vec![json!("Mixed PK"), json!("ID"), json!("1")],
        vec![json!("Mixed PK"), json!(second), json!("2")],
    ];
    reply(stream, "200 OK", "", &part(2, &[2], rows)).await;
}

fn filtered(body: &Value) -> &str {
    let sql = body["statement"].as_str().unwrap();
    assert!(sql.contains(r#"FROM "DEMO"."Case.Schema"."Order""s" AS sp_source"#));
    assert!(sql.contains(r#"WHERE sp_source."ID" = TO_DECIMAL(?, 38, 0)"#));
    assert_eq!(
        body["bindings"],
        json!({"1": {"type": "TEXT", "value": LARGE}})
    );
    sql
}

#[tokio::test]
async fn paginates_by_complete_declared_key_and_counts_filtered_rows_on_request() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "records", "DEMO");
    let object = serde_json::to_string(&["Case.Schema", TABLE]).unwrap();
    let server = tokio::spawn(async move {
        for (offset, count) in [(0, 51), (50, 2)] {
            keys(&fixture, "Org").await;
            let (body, stream) = query(&fixture).await;
            let sql = filtered(&body);
            assert!(sql.ends_with(&format!(
                "ORDER BY sp_source.\"ID\" DESC NULLS LAST, sp_source.\"Org\" ASC\nLIMIT 51 OFFSET {offset}"
            )));
            let rows = (0..count)
                .map(|i| {
                    let org = (offset + i).to_string();
                    vec![
                        json!(org),
                        json!(org.len().to_string()),
                        json!(LARGE),
                        json!("38"),
                    ]
                })
                .collect();
            reply(stream, "200 OK", "", &part(count, &[count], rows)).await;
        }
        columns(&fixture, None, false).await;
        let (body, stream) = query(&fixture).await;
        let sql = filtered(&body);
        assert!(sql.starts_with("SELECT COUNT(*) FROM"));
        assert!(!sql.contains("ORDER BY") && !sql.contains("LIMIT") && !sql.contains("OFFSET"));
        reply(
            stream,
            "200 OK",
            "",
            &part(1, &[1], vec![vec![json!("52")]]),
        )
        .await;
    });
    for (page, count, first) in [(0, 50, "0"), (1, 2, "50")] {
        let result = manager
            .data("records", object.clone(), page, clauses())
            .await
            .unwrap();
        let data = serde_json::to_value(result).unwrap();
        assert_eq!(data["has_next"], page == 0);
        assert_eq!(data["stable_order"], true);
        assert_eq!(data["rows"].as_array().unwrap().len(), count);
        assert_eq!(data["rows"][0][0]["text"], first);
        assert_eq!(data["rows"][0][1]["text"], LARGE);
    }
    let request = Uuid::new_v4().to_string();
    let count = manager
        .record_count("records", object, &request, clauses())
        .await
        .unwrap();
    assert_eq!(count, "52");
    assert!(!manager.cancel_query("records", &request).unwrap());
    server.await.unwrap();
}

#[tokio::test]
async fn keyless_view_and_changed_key_do_not_page_in_partial_order() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "records", "DEMO");
    let object = serde_json::to_string(&["Case.Schema", TABLE]).unwrap();
    let server = tokio::spawn(async move {
        columns(&fixture, None, true).await;
        let (body, stream) = query(&fixture).await;
        assert!(filtered(&body).ends_with("LIMIT 50"));
        reply(stream, "200 OK", "", &part(0, &[], vec![])).await;
        keys(&fixture, "not visible").await;
    });
    let data = manager
        .data("records", object.clone(), 0, clauses())
        .await
        .unwrap();
    let data = serde_json::to_value(data).unwrap();
    assert_eq!(data["has_next"], false);
    assert_eq!(data["stable_order"], false);
    let error = manager
        .data("records", object, 1, clauses())
        .await
        .err()
        .unwrap();
    assert!(error.contains("첫 페이지"));
    server.await.unwrap();
}

#[tokio::test]
async fn cancels_pending_count_and_releases_query_registration() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "records", "DEMO");
    let object = serde_json::to_string(&["Case.Schema", TABLE]).unwrap();
    let request = Uuid::new_v4().to_string();
    let server = async {
        columns(&fixture, None, false).await;
        let (body, stream) = query(&fixture).await;
        assert!(filtered(&body).starts_with("SELECT COUNT(*)"));
        reply(stream, "202 Accepted", "", &status()).await;
        let (path, _, _poll) = fixture.request(AUTH).await;
        assert_eq!(path, format!("GET {PATH}/{HANDLE} HTTP/1.1"));
        assert!(manager.cancel_query("records", &request).unwrap());
        let (path, _, stream) = fixture.request(AUTH).await;
        assert_eq!(path, format!("POST {PATH}/{HANDLE}/cancel HTTP/1.1"));
        reply(stream, "200 OK", "", b"{}").await;
    };
    let (result, ()) = timeout(Duration::from_secs(12), async {
        tokio::join!(
            manager.record_count("records", object, &request, clauses()),
            server
        )
    })
    .await
    .unwrap();
    assert!(result.unwrap_err().contains("중단"));
    assert!(!manager.cancel_query("records", &request).unwrap());
}

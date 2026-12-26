use super::*;
use crate::DataSearchInput;

const TOKEN_TYPE: &str = "PROGRAMMATIC_ACCESS_TOKEN";
const TERM: &str = "배송%_'?";

fn input() -> DataSearchInput {
    DataSearchInput {
        term: TERM.into(),
        schema: Some("Case.Schema".into()),
        table: "item".into(),
        column: "tag".into(),
        case_sensitive: false,
        whole: false,
    }
}

async fn query(fixture: &Fixture) -> (Value, TlsStream<TcpStream>) {
    let (request, body, stream) = fixture.request(TOKEN_TYPE).await;
    assert!(request.starts_with(&format!("POST {PATH}?requestId=")));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["database"], "DEMO");
    assert_eq!(body["role"], "READER");
    assert_eq!(body["warehouse"], "DEMO_WH");
    assert!(!body["statement"].as_str().unwrap().contains(TERM));
    (body, stream)
}

async fn catalog(fixture: &Fixture) {
    let (body, stream) = query(fixture).await;
    let sql = body["statement"].as_str().unwrap();
    assert!(sql.contains("TABLE_TYPE = 'BASE TABLE'"));
    assert!(sql.contains("IS_ICEBERG") && sql.contains("IS_DYNAMIC"));
    assert!(!sql.contains("Case.Schema"));
    assert_eq!(body["bindings"]["1"]["value"], "Case.Schema");
    assert_eq!(body["bindings"]["2"]["value"], "item");
    assert_eq!(body["bindings"]["3"]["value"], "tag");
    let rows = vec![
        vec![
            json!("Case.Schema"),
            json!("Item\"s"),
            json!("tag\""),
            json!("TEXT"),
            json!("2"),
        ],
        vec![
            json!("Case.Schema"),
            json!("Item\"s"),
            json!("raw_tag"),
            json!("BINARY"),
            json!("2"),
        ],
        vec![
            json!("Case.Schema"),
            json!("Items"),
            json!("tag"),
            json!("NUMBER"),
            json!("1"),
        ],
    ];
    reply(stream, "200 OK", "", &part(3, &[3], rows)).await;
}

#[tokio::test]
async fn batches_tables_with_single_literal_and_bounded_excerpts() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let server = tokio::spawn(async move {
        catalog(&fixture).await;
        let (body, stream) = query(&fixture).await;
        let sql = body["statement"].as_str().unwrap();
        assert_eq!(sql.matches("UNPIVOT EXCLUDE NULLS").count(), 2);
        assert_eq!(
            sql.matches("FROM \"DEMO\".\"Case.Schema\".\"Item\"\"s\"")
                .count(),
            1
        );
        assert!(sql.contains("sp_source.\"tag\"\"\""));
        assert!(!sql.contains("raw_tag"));
        assert!(sql.contains("POSITION(sp_term, LOWER(sp_cell))"));
        assert!(sql.ends_with("LIMIT 201"));
        assert_eq!(body["bindings"], json!({"1":{"type":"TEXT","value":TERM}}));
        reply(
            stream,
            "200 OK",
            "",
            &part(1, &[1], vec![vec![json!("0"), json!("SP_0"), json!(TERM)]]),
        )
        .await;
    });
    let request = Uuid::new_v4().to_string();
    let result = manager
        .search_values("browse", &request, input())
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(result.scanned_tables, 2);
    assert_eq!(result.skipped_columns, 1);
    assert_eq!(result.hits.len(), 1);
    assert!(!result.truncated);
    let hit = &result.hits[0];
    assert_eq!(hit.column, "tag\"");
    assert_eq!(hit.excerpt, TERM);
    assert_eq!(hit.catalog_id.as_deref(), Some(test_object().as_str()));
    assert!(hit.keys.is_empty());
    assert!(!manager.cancel_query("browse", &request).unwrap());
}

#[tokio::test]
async fn isolates_inaccessible_table_and_limits_results() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let server = tokio::spawn(async move {
        catalog(&fixture).await;
        for _ in 0..2 {
            let (body, stream) = query(&fixture).await;
            let sql = body["statement"].as_str().unwrap();
            assert!(sql.contains("sp_cell = sp_term"));
            assert!(!sql.contains("LOWER("));
            reply(
                stream,
                "422 Unprocessable Entity",
                "",
                &encoded(json!({"sqlState":"42501","message":"sensitive"})),
            )
            .await;
        }
        let (body, stream) = query(&fixture).await;
        assert!(!body["statement"].as_str().unwrap().contains("UNION ALL"));
        reply(
            stream,
            "200 OK",
            "",
            &part(
                201,
                &[201],
                vec![vec![json!("0"), json!("SP_0"), json!("7")]; 201],
            ),
        )
        .await;
    });
    let result = manager
        .search_values(
            "browse",
            &Uuid::new_v4().to_string(),
            DataSearchInput {
                term: "7".into(),
                whole: true,
                case_sensitive: true,
                ..input()
            },
        )
        .await
        .unwrap();
    server.await.unwrap();
    assert_eq!(result.scanned_tables, 1);
    assert_eq!(result.skipped_tables, 1);
    assert_eq!(result.hits.len(), 200);
    assert!(result.truncated);
    assert_eq!(result.hits[0].table, "Items");
}

#[tokio::test]
async fn metadata_resumes_at_a_table_boundary_without_scanning_binary_columns() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let server = tokio::spawn(async move {
        let (body, stream) = query(&fixture).await;
        assert!(body["statement"]
            .as_str()
            .unwrap()
            .contains("QUALIFY ROW_NUMBER()"));
        let row = |table, column, ty, count| {
            vec![
                json!("Case.Schema"),
                json!(format!("Item{table}")),
                json!(format!("tag{column}")),
                json!(ty),
                json!(count),
            ]
        };
        let mut rows = Vec::new();
        for table in 0..8 {
            for column in 0..128 {
                rows.push(row(table, column, "BINARY", "129"));
            }
        }
        rows.push(row(8, 0, "TEXT", "2"));
        reply(stream, "200 OK", "", &part(1025, &[1025], rows)).await;
        let (body, stream) = query(&fixture).await;
        assert_eq!(body["bindings"]["6"]["value"], "Item7");
        let tail = vec![row(8, 0, "TEXT", "2"), row(8, 1, "DATE", "2")];
        reply(stream, "200 OK", "", &part(2, &[2], tail)).await;
        let (body, stream) = query(&fixture).await;
        let sql = body["statement"].as_str().unwrap();
        assert!(sql.contains("Item8") && sql.contains("YYYY-MM-DD"));
        assert!(!sql.contains("UNION ALL"));
        reply(stream, "200 OK", "", &part(0, &[], vec![])).await;
    });
    let report = manager
        .search_values("browse", &Uuid::new_v4().to_string(), input())
        .await
        .unwrap();
    server.await.unwrap();
    assert!(!report.truncated);
    assert_eq!(report.skipped_columns, 8 * 129);
    assert_eq!(report.scanned_tables, 1);
}

#[tokio::test]
async fn cancel_uses_registered_uuid_and_pending_handle_then_releases_slot() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let request = Uuid::new_v4().to_string();
    let server = async {
        catalog(&fixture).await;
        let (_, stream) = query(&fixture).await;
        reply(stream, "202 Accepted", "", &status()).await;
        let (path, _, _poll) = fixture.request(TOKEN_TYPE).await;
        assert_eq!(path, format!("GET {PATH}/{HANDLE} HTTP/1.1"));
        assert!(!manager
            .cancel_query("browse", &Uuid::new_v4().to_string())
            .unwrap());
        assert!(manager.cancel_query("browse", &request).unwrap());
        let (path, _, stream) = fixture.request(TOKEN_TYPE).await;
        assert_eq!(path, format!("POST {PATH}/{HANDLE}/cancel HTTP/1.1"));
        reply(stream, "200 OK", "", b"{}").await;
    };
    let (result, ()) = timeout(Duration::from_secs(12), async {
        tokio::join!(manager.search_values("browse", &request, input()), server)
    })
    .await
    .unwrap();
    assert!(result.unwrap_err().contains("중단"));
    assert!(!manager.cancel_query("browse", &request).unwrap());
}

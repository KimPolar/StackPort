use super::*;
use crate::{ForeignKeyValue, Relation, RelationInput};

const TOKEN_TYPE: &str = "PROGRAMMATIC_ACCESS_TOKEN";
const TENANT: &str = "이름 %'_?";
const ID: &str = "12345678901234567890123456789012345678";

fn input() -> RelationInput {
    RelationInput {
        relation: Relation {
            id: "Order FK".into(),
            direction: "parent".into(),
            schema: "Sales".into(),
            table: "Order\"s".into(),
            object: None,
            columns: vec!["org".into(), "order.id".into()],
            target_columns: vec!["Org".into(), "ID".into()],
        },
        values: [TENANT, ID]
            .into_iter()
            .map(|v| ForeignKeyValue {
                kind: "text".into(),
                value: v.into(),
            })
            .collect(),
        page: 0,
    }
}

async fn query(fixture: &Fixture) -> (Value, TlsStream<TcpStream>) {
    let (request, body, stream) = fixture.request(TOKEN_TYPE).await;
    assert!(request.starts_with(&format!("POST {PATH}?requestId=")));
    let body: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(body["database"], "DEMO");
    assert_eq!(body["role"], "READER");
    let sql = body["statement"].as_str().unwrap();
    assert!(!sql.contains(TENANT) && !sql.contains(ID));
    (body, stream)
}

async fn keys(fixture: &Fixture, reverse: bool, empty: bool) {
    let (body, stream) = query(fixture).await;
    let sql = body["statement"].as_str().unwrap();
    let command = if reverse { "EXPORTED" } else { "IMPORTED" };
    assert!(sql.starts_with(&format!("SHOW {command} KEYS IN TABLE ")));
    assert!(sql.contains("TABLE_TYPE = 'BASE TABLE'"));
    assert!(sql.ends_with("LIMIT 4001"));
    if empty {
        reply(stream, "200 OK", "", &part(0, &[], vec![])).await;
    } else {
        let row = |pos: &str, from: &str, to: &str, ty: &str| {
            [
                "DEMO", "OPS", "Child", "Order FK", from, "DEMO", "Sales", "Order\"s", to, pos, ty,
                ty,
            ]
            .into_iter()
            .map(|s| json!(s))
            .collect()
        };
        let rows = vec![
            row("2", "order.id", "ID", "NUMBER"),
            row("1", "org", "Org", "TEXT"),
        ];
        reply(stream, "200 OK", "", &part(2, &[2], rows)).await;
    }
}

async fn target(fixture: &Fixture, reverse: bool) {
    let (body, stream) = query(fixture).await;
    let (schema, name, org, id) = if reverse {
        ("OPS", "Child", "org", "order.id")
    } else {
        ("Sales", "Order\"s", "Org", "ID")
    };
    assert!(body["statement"]
        .as_str()
        .unwrap()
        .ends_with("ORDER BY ORDINAL_POSITION LIMIT 4097"));
    assert_eq!(body["bindings"]["1"]["value"], schema);
    assert_eq!(body["bindings"]["2"]["value"], name);
    let rows = vec![
        vec![
            json!(org),
            json!("TEXT"),
            json!("NO"),
            json!("NO"),
            json!(null),
            json!(null),
        ],
        vec![
            json!(id),
            json!("NUMBER"),
            json!("NO"),
            json!("NO"),
            json!("38"),
            json!("0"),
        ],
        vec![
            json!("password"),
            json!("TEXT"),
            json!("YES"),
            json!("NO"),
            json!(null),
            json!(null),
        ],
    ];
    reply(stream, "200 OK", "", &part(3, &[3], rows)).await;
    let (body, stream) = query(fixture).await;
    let sql = body["statement"].as_str().unwrap();
    assert!(!sql.contains("password"));
    assert!(sql.contains(&format!(
        r#"WHERE sp_source."{org}" = ? AND sp_source."{id}" = TO_DECIMAL(?, 38, 0) ORDER BY "#
    )));
    if reverse {
        assert!(sql.contains(r#"FROM "DEMO"."OPS"."Child" AS sp_source"#));
        assert!(sql.ends_with("LIMIT 51 OFFSET 50"));
    } else {
        assert!(sql.contains(r#"FROM "DEMO"."Sales"."Order""s" AS sp_source"#));
        assert!(sql.ends_with("LIMIT 51 OFFSET 0"));
    }
    assert_eq!(
        body["bindings"],
        json!({"1":{"type":"TEXT","value":TENANT},"2":{"type":"TEXT","value":ID}})
    );
    let row = vec![
        json!(TENANT),
        json!(TENANT.len().to_string()),
        json!(ID),
        json!("38"),
    ];
    let count = if reverse { 51 } else { 1 };
    reply(
        stream,
        "200 OK",
        "",
        &part(count, &[count], vec![row; count]),
    )
    .await;
}

#[tokio::test]
async fn reads_both_directions_with_bound_composite_values_and_rechecks_mapping() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let server = tokio::spawn(async move {
        keys(&fixture, false, false).await;
        keys(&fixture, true, true).await;
        keys(&fixture, false, false).await;
        target(&fixture, false).await;
        keys(&fixture, false, true).await;
        keys(&fixture, true, false).await;
        keys(&fixture, true, false).await;
        target(&fixture, true).await;
        keys(&fixture, false, false).await;
    });
    let request = Uuid::new_v4().to_string();
    let links = manager.relations("browse", "OPS", "Child").await.unwrap();
    assert_eq!(links, [input().relation]);
    let page = manager
        .related_page("browse", "OPS", "Child", &request, input())
        .await
        .unwrap();
    assert_eq!(page.columns, ["Org", "ID"]);
    assert_eq!(page.rows[0][0].display, TENANT);
    assert_eq!(page.rows[0][1].display, ID);
    assert_eq!(page.rows[0][1].kind, "text");
    assert!(page.more_columns && !page.has_next);
    let mut links = manager
        .relations("browse", "Sales", "Order\"s")
        .await
        .unwrap();
    let child = RelationInput {
        relation: links.pop().unwrap(),
        page: 1,
        ..input()
    };
    let page = manager
        .related_page("browse", "Sales", "Order\"s", &request, child)
        .await
        .unwrap();
    assert_eq!(page.columns, ["org", "order.id"]);
    assert_eq!(page.rows.len(), 50);
    assert!(page.has_next);
    let mut forged = input();
    forged.relation.table = "Other".into();
    let err = manager
        .related_page("browse", "OPS", "Child", &request, forged)
        .await
        .unwrap_err();
    assert!(err.contains("다시") || err.contains("바뀌었습니다"));
    assert!(!manager.cancel_query("browse", &request).unwrap());
    server.await.unwrap();
}

#[tokio::test]
async fn cancels_pending_key_recheck_and_releases_query_slot() {
    let (fixture, api) = fixture(Auth::Pat, true).await;
    let dir = tempfile::tempdir().unwrap();
    let (manager, _) = test_session(dir.path(), api, "browse", "DEMO");
    let request = Uuid::new_v4().to_string();
    let server = async {
        let (_, stream) = query(&fixture).await;
        reply(stream, "202 Accepted", "", &status()).await;
        let (path, _, _poll) = fixture.request(TOKEN_TYPE).await;
        assert_eq!(path, format!("GET {PATH}/{HANDLE} HTTP/1.1"));
        assert!(manager.cancel_query("browse", &request).unwrap());
        let (path, _, stream) = fixture.request(TOKEN_TYPE).await;
        assert_eq!(path, format!("POST {PATH}/{HANDLE}/cancel HTTP/1.1"));
        reply(stream, "200 OK", "", b"{}").await;
    };
    let (result, ()) = timeout(Duration::from_secs(12), async {
        tokio::join!(
            manager.related_page("browse", "OPS", "Child", &request, input()),
            server
        )
    })
    .await
    .unwrap();
    assert!(result.unwrap_err().contains("중단"));
    assert!(!manager.cancel_query("browse", &request).unwrap());
}

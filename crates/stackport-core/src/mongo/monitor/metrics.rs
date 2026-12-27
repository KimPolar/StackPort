use super::super::{message, valid_database, SERVER_TIME};
use crate::Result;
use bson::{doc, Bson, Document};
use futures_util::TryStreamExt;
use mongodb::{Client, Database};
use serde::Serialize;
use tokio::time::timeout;

const PROFILE_LIMIT: usize = 50;
const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;
const MAX_TIME_MS: i64 = SERVER_TIME.as_millis() as i64;

#[derive(Serialize)]
pub(super) struct Connections {
    current: i64,
    available: Option<i64>,
    active: Option<i64>,
    total_created: Option<i64>,
    uptime_seconds: Option<i64>,
    version: Option<String>,
}

#[derive(Serialize)]
pub(super) struct Profiler {
    level: Option<i64>,
    slow_ms: Option<i64>,
    entries: Vec<Entry>,
    truncated: bool,
}

#[derive(Serialize)]
struct Entry {
    at_ms: i64,
    namespace: String,
    operation: &'static str,
    duration_ms: Option<i64>,
    examined: Option<i64>,
    returned: Option<i64>,
}

fn count(doc: &Document, key: &str) -> Option<i64> {
    let value = match doc.get(key)? {
        Bson::Int32(n) => i64::from(*n),
        Bson::Int64(n) => *n,
        Bson::Double(n) if n.fract() == 0.0 => *n as i64,
        _ => return None,
    };
    (0..=MAX_SAFE_INTEGER).contains(&value).then_some(value)
}

pub(super) async fn connections(client: &Client) -> Result<Connections> {
    let status = client
        .database("admin")
        .run_command(doc! {
            "serverStatus": 1, "connections": 1, "maxTimeMS": MAX_TIME_MS,
            "metrics": 0, "wiredTiger": 0, "tcmalloc": 0, "locks": 0,
        })
        .selection_criteria(super::monitor_route())
        .await
        .map_err(message)?;
    connection_metrics(&status)
}

fn connection_metrics(status: &Document) -> Result<Connections> {
    const INVALID: &str = "MongoDB 연결 통계를 읽을 수 없습니다.";
    let counters = status.get_document("connections").map_err(|_| INVALID)?;
    let uptime_seconds = match status.get("uptime") {
        Some(Bson::Double(n)) if (0.0..=MAX_SAFE_INTEGER as f64).contains(n) => Some(*n as i64),
        _ => count(status, "uptime"),
    };
    let version = status.get_str("version").ok().filter(|v| {
        v.len() <= 64
            && v.starts_with(|c: char| c.is_ascii_digit())
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-+_".contains(&b))
    });
    Ok(Connections {
        current: count(counters, "current").ok_or(INVALID)?,
        available: count(counters, "available"),
        active: count(counters, "active"),
        total_created: count(counters, "totalCreated"),
        uptime_seconds,
        version: version.map(str::to_owned),
    })
}

pub(super) async fn profiler(client: &Client, database: &str) -> Result<Profiler> {
    if !valid_database(database) {
        return Err("MongoDB 데이터베이스 이름을 확인하세요.".into());
    }
    let db = client.database(database);
    // Querying the settings is independent of permission to read existing records.
    let (settings, history) = tokio::join!(
        timeout(SERVER_TIME, async {
            db.run_command(doc! { "profile": -1, "maxTimeMS": MAX_TIME_MS })
                .selection_criteria(super::monitor_route())
                .await
        }),
        recent_entries(&db)
    );
    let (level, slow_ms) = match settings {
        Ok(Ok(status)) => profiler_settings(&status),
        _ => (None, None),
    };
    let (entries, truncated) = history?;
    Ok(Profiler {
        level,
        slow_ms,
        entries,
        truncated,
    })
}

fn profiler_settings(status: &Document) -> (Option<i64>, Option<i64>) {
    let level = count(status, "was").filter(|&n| n <= 2);
    // A profiling filter supersedes the slow-operation threshold. Never return its contents.
    let slow_ms = if status.contains_key("filter") {
        None
    } else {
        count(status, "slowms")
    };
    (level, slow_ms)
}

async fn recent_entries(db: &Database) -> Result<(Vec<Entry>, bool)> {
    // Read the capped collection backwards, without sorting its entire history or
    // retrieving command documents, filters, users or client addresses.
    let mut cursor = db
        .collection::<Document>("system.profile")
        .find(doc! {})
        .selection_criteria(super::monitor_route())
        .projection(doc! {
            "_id": 0, "ts": 1, "ns": 1, "op": 1,
            "millis": 1, "docsExamined": 1, "nreturned": 1,
        })
        .sort(doc! { "$natural": -1 })
        .limit(PROFILE_LIMIT as i64 + 1)
        .max_time(SERVER_TIME)
        .await
        .map_err(message)?;
    let mut entries = Vec::new();
    while let Some(row) = cursor.try_next().await.map_err(message)? {
        if entries.len() == PROFILE_LIMIT {
            return Ok((entries, true));
        }
        entries.push(entry(db.name(), &row)?);
    }
    Ok((entries, false))
}

fn entry(database: &str, row: &Document) -> Result<Entry> {
    let at_ms = row
        .get_datetime("ts")
        .ok()
        .map(|value| value.timestamp_millis())
        .filter(|&value| (0..=8_640_000_000_000_000).contains(&value))
        .ok_or("MongoDB 프로파일러 기록의 시각을 읽을 수 없습니다.")?;
    let namespace = row
        .get_str("ns")
        .ok()
        .filter(|name| {
            super::safe_namespace(name)
                && name
                    .split_once('.')
                    .is_some_and(|(db, collection)| db == database && !collection.is_empty())
        })
        .unwrap_or("—");
    let operation = match row.get_str("op").unwrap_or_default() {
        "query" => "query",
        "insert" => "insert",
        "update" => "update",
        "remove" => "remove",
        "getmore" => "getmore",
        "command" => "command",
        "killcursors" => "killcursors",
        _ => "other",
    };
    Ok(Entry {
        at_ms,
        namespace: namespace.into(),
        operation,
        duration_ms: count(row, "millis"),
        examined: count(row, "docsExamined"),
        returned: count(row, "nreturned"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use bson::DateTime;

    #[test]
    fn counters_are_exact_and_unavailable_is_distinct_from_zero() {
        let status = doc! {
            "version": "8.0.38-rc0", "host": "unwanted", "uptime": 47.7,
            "connections": {
                "current": 23, "active": 0_i64, "totalCreated": 4_294_967_300_i64,
                "available": -1, "other": "unwanted",
            }
        };
        let summary = connection_metrics(&status).unwrap();
        assert_eq!(summary.version.as_deref(), Some("8.0.38-rc0"));
        assert_eq!(summary.uptime_seconds, Some(47));
        assert_eq!(summary.current, 23);
        assert_eq!(summary.active, Some(0));
        assert_eq!(summary.total_created, Some(4_294_967_300));
        assert_eq!(summary.available, None);
        assert!(!serde_json::to_string(&summary)
            .unwrap()
            .contains("unwanted"));
        for value in [
            Bson::Double(f64::NAN),
            Bson::Double(2.5),
            Bson::Int64(MAX_SAFE_INTEGER + 1),
            Bson::Null,
        ] {
            assert!(connection_metrics(&doc! { "connections": { "current": value } }).is_err());
        }
    }

    #[test]
    fn settings_do_not_misrepresent_filtered_records() {
        assert_eq!(
            profiler_settings(&doc! { "was": 1, "slowms": 123 }),
            (Some(1), Some(123))
        );
        assert_eq!(
            profiler_settings(&doc! { "was": 1, "slowms": 123, "filter": { "ns": "sensitive" } }),
            (Some(1), None)
        );
        assert_eq!(profiler_settings(&doc! { "was": 3 }), (None, None));
    }

    #[test]
    fn profiler_exports_only_metadata_and_bounded_categories() {
        let mut row = doc! {
            "ts": DateTime::from_millis(123), "op": "query", "ns": "visible.주문.상세",
            "command": { "find": "unwanted" }, "user": "unwanted", "client": "unwanted",
            "millis": 3, "docsExamined": 8_i64, "nreturned": 0,
        };
        assert_eq!(
            serde_json::to_value(entry("visible", &row).unwrap()).unwrap(),
            serde_json::json!({
                "at_ms": 123, "namespace": "visible.주문.상세", "operation": "query",
                "duration_ms": 3, "examined": 8, "returned": 0,
            })
        );
        row.insert("op", "unwanted");
        for ns in [
            "visible.\u{202e}unwanted",
            "other.unwanted",
            "visible.bad\nname",
            &"visible.a".repeat(100),
        ] {
            row.insert("ns", ns);
            let safe = entry("visible", &row).unwrap();
            assert_eq!(safe.namespace, "—");
            assert_eq!(safe.operation, "other");
        }
        row.insert("ts", DateTime::from_millis(i64::MAX));
        assert!(entry("visible", &row).is_err());
    }
}

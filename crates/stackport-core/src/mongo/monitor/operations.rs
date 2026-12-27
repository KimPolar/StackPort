use super::super::{message, valid_database, MongoProfile, SERVER_TIME};
use crate::Result;
use bson::{doc, oid::ObjectId, Bson, Document};
use futures_util::TryStreamExt;
use mongodb::Client;
use serde::Serialize;
use uuid::Uuid;

pub(super) const LIMIT: usize = 50;

#[derive(Serialize)]
pub(super) struct Operation {
    op_id: String,
    namespace: String,
    operation: &'static str,
    elapsed_ms: Option<i64>,
    waiting_for_lock: bool,
    pub(super) cancel_token: Option<String>,
}

#[derive(Debug, PartialEq)]
pub(super) struct Target {
    pub(super) id: i64,
    pub(super) process: ObjectId,
    connection: i64,
    namespace: String,
    operation: &'static str,
    running_us: i64,
}

impl Target {
    pub(super) fn same_read(&self, candidate: &Self) -> bool {
        self.id == candidate.id
            && self.connection == candidate.connection
            && self.process == candidate.process
            && self.namespace == candidate.namespace
            && self.operation == candidate.operation
            && self.running_us <= candidate.running_us
    }
}

pub(super) struct Owner<'a> {
    user: &'a str,
    source: &'a str,
    pub(super) process: ObjectId,
}

// killOp is node-local. Never obtain a target through a router, a server list,
// service discovery, an unauthenticated connection, or a replica set.
pub(super) async fn owner<'a>(
    client: &Client,
    profile: &'a MongoProfile,
    auth_db: Option<&'a str>,
) -> Option<Owner<'a>> {
    let settings = &profile.settings;
    let user = settings.username.as_deref()?;
    let source = auth_db?;
    let host = settings
        .uri
        .strip_prefix("mongodb://")?
        .split(['/', '?'])
        .next()?;
    if host.contains(',')
        || settings
            .uri
            .to_ascii_lowercase()
            .contains("loadbalanced=true")
    {
        return None;
    }
    let hello = client
        .database("admin")
        .run_command(doc! { "hello": 1 })
        .selection_criteria(super::monitor_route())
        .await
        .ok()?;
    Some(Owner {
        user,
        source,
        process: standalone_process(&hello)?,
    })
}

fn standalone_process(hello: &Document) -> Option<ObjectId> {
    if !hello.get_bool("isWritablePrimary").ok()?
        || [
            "setName",
            "isreplicaset",
            "msg",
            "serviceId",
            "configsvr",
            "hosts",
        ]
        .iter()
        .any(|key| hello.contains_key(*key))
    {
        return None;
    }
    hello
        .get_document("topologyVersion")
        .ok()?
        .get_object_id("processId")
        .ok()
}

fn pipeline(all_users: bool, marker: &str, id: Option<i64>) -> Vec<Document> {
    let mut filter = doc! {
        "type": "op", "active": true, "client": { "$type": "string" },
        "opid": { "$exists": true }, "command.comment": { "$ne": marker },
        "command.hello": { "$exists": false }, "command.isMaster": { "$exists": false },
        "command.ismaster": { "$exists": false },
    };
    if let Some(id) = id {
        filter.insert("opid", id);
    }
    // Return only metadata. Extract the first command key, never arbitrary
    // command values (filters, pipelines, comments, documents, credentials).
    vec![
        doc! { "$currentOp": { "allUsers": all_users, "idleConnections": false, "idleSessions": false } },
        doc! { "$match": filter },
        doc! { "$project": {
            "_id": 0, "opid": 1, "ns": 1, "op": 1, "microsecs_running": 1, "secs_running": 1,
            "connectionId": 1, "waitingForLock": 1, "killPending": 1,
            "effectiveUsers.user": 1, "effectiveUsers.db": 1,
            "transactional": { "$or": [
                { "$ne": [ { "$type": "$transaction" }, "missing" ] },
                { "$ne": [ { "$type": "$command.autocommit" }, "missing" ] },
                { "$ne": [ { "$type": "$command.txnNumber" }, "missing" ] },
            ] },
            "kind": { "$arrayElemAt": [ { "$map": {
                "input": { "$objectToArray": { "$ifNull": ["$command", {}] } },
                "as": "part", "in": "$$part.k"
            } }, 0 ] }
        } },
        doc! { "$sort": { "microsecs_running": -1, "opid": 1 } },
        doc! { "$limit": if id.is_some() { 2 } else { (LIMIT+1) as i64 } },
    ]
}

pub(super) async fn read(
    client: &Client,
    all_users: bool,
    id: Option<i64>,
) -> Result<Vec<Document>> {
    let marker = Uuid::new_v4().to_string();
    let mut cursor = client
        .database("admin")
        .aggregate(pipeline(all_users, &marker, id))
        .selection_criteria(super::monitor_route())
        .comment(marker)
        .max_time(SERVER_TIME)
        .await
        .map_err(message)?;
    let mut rows = Vec::new();
    while let Some(row) = cursor.try_next().await.map_err(message)? {
        rows.push(row);
        if rows.len() > LIMIT {
            break;
        }
    }
    Ok(rows)
}

fn number(row: &Document, key: &str) -> Option<i64> {
    match row.get(key)? {
        Bson::Int32(n) if *n >= 0 => Some(i64::from(*n)),
        Bson::Int64(n) if *n >= 0 => Some(*n),
        _ => None,
    }
}

fn kind(row: &Document) -> &'static str {
    const NAMES: &[&str] = &[
        "find",
        "aggregate",
        "count",
        "distinct",
        "getMore",
        "insert",
        "update",
        "delete",
        "findAndModify",
        "bulkWrite",
        "listIndexes",
        "listCollections",
        "createIndexes",
        "dropIndexes",
        "create",
        "drop",
        "explain",
        "collStats",
        "dbStats",
        "validate",
        "query",
        "command",
        "getmore",
        "remove",
    ];
    let name = row
        .get_str("kind")
        .or_else(|_| row.get_str("op"))
        .unwrap_or("");
    NAMES
        .iter()
        .copied()
        .find(|&item| item == name)
        .unwrap_or("기타")
}

fn namespace(row: &Document) -> Option<&str> {
    row.get_str("ns")
        .ok()
        .filter(|name| !name.is_empty() && super::safe_namespace(name))
}

pub(super) fn operation(row: &Document) -> Operation {
    let op_id = number(row, "opid")
        .map(|id| id.to_string())
        .or_else(|| {
            // Shard-qualified operation IDs are display only.
            let raw = row.get_str("opid").ok()?;
            let (shard, id) = raw.rsplit_once(':')?;
            (raw.len() <= 128
                && !shard.is_empty()
                && shard
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
                && id.parse::<u64>().is_ok())
            .then(|| raw.to_owned())
        })
        .unwrap_or_else(|| "—".into());
    Operation {
        op_id,
        namespace: namespace(row).unwrap_or("—").into(),
        operation: kind(row),
        elapsed_ms: number(row, "microsecs_running")
            .map(|n| n / 1000)
            .or_else(|| number(row, "secs_running")?.checked_mul(1000))
            .filter(|n| *n <= (1 << 53) - 1),
        waiting_for_lock: row.get_bool("waitingForLock").unwrap_or(false),
        cancel_token: None,
    }
}

pub(super) fn target(row: &Document, owner: &Owner<'_>) -> Option<Target> {
    let users = row.get_array("effectiveUsers").ok()?;
    let [Bson::Document(user)] = users.as_slice() else {
        return None;
    };
    let namespace = namespace(row)?;
    let (database, collection) = namespace.split_once('.')?;
    let operation = kind(row);
    if user.get_str("user").ok()? != owner.user
        || user.get_str("db").ok()? != owner.source
        || !valid_database(database)
        || matches!(database, "admin" | "local" | "config")
        || collection.is_empty()
        || collection.starts_with("system.")
        || collection.contains('$')
        || !matches!(operation, "find" | "count" | "distinct")
        || row.get_str("kind").ok()? != operation
        || !matches!(row.get_str("op").ok()?, "query" | "command")
        || row.get_bool("transactional").ok()?
        || row.get_bool("killPending").unwrap_or(false)
    {
        return None;
    }
    Some(Target {
        id: number(row, "opid")?,
        connection: number(row, "connectionId")?,
        process: owner.process,
        namespace: namespace.to_owned(),
        operation,
        running_us: number(row, "microsecs_running")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Document {
        doc! {
            "opid": 2147484001_i64, "op": "query", "kind": "find",
            "ns": "reports.invoices", "connectionId": 4_i64,
            "effectiveUsers": [{ "user": "secret-user", "db": "auth" }],
            "transactional": false, "microsecs_running": 51426_i64,
            "command": { "filter": "secret-key" }, "client": "secret-address",
        }
    }

    fn reader() -> Owner<'static> {
        Owner {
            user: "secret-user",
            source: "auth",
            process: ObjectId::new(),
        }
    }

    #[test]
    fn projection_never_serializes_command_arguments_users_or_clients() {
        let mut row = sample();
        let result = serde_json::to_value(operation(&row)).unwrap();
        assert_eq!(result["op_id"], "2147484001");
        assert_eq!(result["elapsed_ms"], 51);
        assert!(!result.to_string().contains("secret"));
        row.insert("kind", "secret-kind");
        row.insert("ns", "reports.\u{202e}secret");
        row.insert("opid", "shard-1:129");
        let display = operation(&row);
        assert_eq!(display.op_id, "shard-1:129");
        assert!(!serde_json::to_string(&display).unwrap().contains("secret"));
        assert!(target(&row, &reader()).is_none());
    }

    #[test]
    fn only_single_account_client_reads_outside_transactions_are_eligible() {
        let owner = reader();
        assert!(target(&sample(), &owner).is_some());
        for change in [
            doc! { "ns": "reports.system.profile" },
            doc! { "ns": "admin.sessions" },
            doc! { "op": "write" },
            doc! { "kind": "aggregate" },
            doc! { "kind": "delete" },
            doc! { "transactional": true },
            doc! { "killPending": true },
            doc! { "connectionId": -1 },
            doc! { "opid": "other:1" },
            doc! { "effectiveUsers": [] },
            doc! { "effectiveUsers": [ {"user":"other", "db":"auth"} ] },
            doc! { "effectiveUsers": [ {"user":"secret-user", "db":"other"} ] },
            doc! { "effectiveUsers": [ {"user":"secret-user", "db":"auth"}, {"user":"other", "db":"auth"} ] },
        ] {
            let mut row = sample();
            row.extend(change);
            assert!(target(&row, &owner).is_none());
        }
        for name in [
            "op",
            "opid",
            "ns",
            "connectionId",
            "microsecs_running",
            "kind",
            "transactional",
            "effectiveUsers",
        ] {
            let mut row = sample();
            row.remove(name);
            assert!(target(&row, &owner).is_none());
        }
    }

    #[test]
    fn reused_identifiers_and_topology_changes_are_rejected() {
        let owner = reader();
        let reviewed = target(&sample(), &owner).unwrap();
        assert!(!reviewed.same_read(&target(&sample(), &reader()).unwrap()));
        for change in [
            doc! {"connectionId": 42},
            doc! {"microsecs_running": 10},
            doc! {"kind": "count"},
            doc! {"ns": "reports.customers"},
            doc! {"opid": 42},
        ] {
            let mut row = sample();
            row.extend(change);
            assert!(!reviewed.same_read(&target(&row, &owner).unwrap()));
        }
        let hello =
            doc! {"isWritablePrimary": true, "topologyVersion": {"processId": owner.process}};
        assert_eq!(standalone_process(&hello), Some(owner.process));
        for key in [
            "setName",
            "msg",
            "serviceId",
            "hosts",
            "configsvr",
            "isreplicaset",
        ] {
            let mut altered = hello.clone();
            altered.insert(key, "present");
            assert!(standalone_process(&altered).is_none());
        }
        let mut newer = sample();
        newer.insert("microsecs_running", 60_000_i64);
        assert!(reviewed.same_read(&target(&newer, &owner).unwrap()));
    }

    #[test]
    fn approval_expires_is_single_use_and_old_cleanup_cannot_discard_a_new_snapshot() {
        use super::super::{Monitor, Review, TTL};
        use std::time::Instant;
        let mut state = Monitor::default();
        let old = state.begin();
        let current = state.begin();
        let op = || Review {
            at: Instant::now(),
            target: target(&sample(), &reader()).unwrap(),
        };
        let approve = |state: &mut Monitor| state.take("key", "2147484001", true, "PROD");
        state.pending.insert(
            "key".into(),
            Review {
                at: Instant::now() - TTL,
                ..op()
            },
        );
        assert!(approve(&mut state).is_err());
        state.pending.insert("key".into(), op());
        assert!(state.take("key", "2147484001", true, "").is_err());
        assert!(approve(&mut state).is_err());
        state.pending.insert("key".into(), op());
        state.discard(&old);
        assert!(approve(&mut state).is_ok());
        assert!(approve(&mut state).is_err());
        state.pending.insert("key".into(), op());
        state.discard(&current);
        assert!(approve(&mut state).is_err());
    }
}

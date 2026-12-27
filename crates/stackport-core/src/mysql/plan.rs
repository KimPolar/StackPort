use super::{
    sql::{prepare_query, sql_error},
    Conn, Params, Queryable, Value,
};
use crate::Result;
use serde::Serialize;
use serde_json::Value as Json;

const MAX_BYTES: usize = 2 * 1024 * 1024;
const MAX_STEPS: usize = 200;
const MAX_DEPTH: usize = 24;

#[derive(Clone, Copy, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum PlanFormat {
    Tree,
    MysqlJson,
    MariadbJson,
}

impl PlanFormat {
    pub(super) fn prefix(self, analyzed: bool) -> Result<&'static str> {
        match (self, analyzed) {
            (Self::Tree, false) => Ok("EXPLAIN FORMAT=TREE"),
            (Self::Tree, true) => Ok("EXPLAIN ANALYZE FORMAT=TREE"),
            (Self::MysqlJson | Self::MariadbJson, false) => Ok("EXPLAIN FORMAT=JSON"),
            (Self::MariadbJson, true) => Ok("ANALYZE FORMAT=JSON"),
            (Self::MysqlJson, true) => {
                Err("MySQL JSON 형식은 예상 실행 계획에만 사용합니다.".into())
            }
        }
    }
}

#[derive(Serialize)]
pub struct MysqlPlan {
    analyzed: bool,
    time_per_loop: bool,
    steps: Vec<Step>,
    truncated: bool,
}

#[derive(Default, Serialize)]
struct Step {
    depth: usize,
    operation: &'static str,
    relation: Option<String>,
    index: Option<String>,
    cost: Option<f64>,
    estimated_rows: Option<f64>,
    actual_rows: Option<f64>,
    loops: Option<f64>,
    time_ms: Option<f64>,
}

pub(super) async fn execute(
    connection: &mut Conn,
    sql: &str,
    values: Vec<Value>,
    format: PlanFormat,
    analyzed: bool,
    expected_version: &str,
) -> Result<MysqlPlan> {
    let prefix = format.prefix(analyzed)?;
    let statement = prepare_query(
        connection,
        sql,
        values.len(),
        Some((prefix, expected_version)),
    )
    .await?;
    let (bytes,): (Vec<u8>,) = connection
        .exec_first(statement, Params::Positional(values))
        .await
        .map_err(sql_error)?
        .ok_or("MySQL 실행 계획을 받지 못했습니다.")?;
    connection.query_drop("ROLLBACK").await.map_err(sql_error)?;
    decode(&bytes, format, analyzed)
}

fn decode(bytes: &[u8], format: PlanFormat, analyzed: bool) -> Result<MysqlPlan> {
    if bytes.len() > MAX_BYTES {
        return Err("MySQL 실행 계획이 2 MiB를 초과합니다.".into());
    }
    let mut plan = MysqlPlan {
        analyzed,
        time_per_loop: format != PlanFormat::MariadbJson,
        steps: Vec::new(),
        truncated: false,
    };
    if format != PlanFormat::Tree {
        let mysql = format == PlanFormat::MysqlJson;
        let document: Json = serde_json::from_slice(bytes).map_err(|_| {
            if mysql {
                "MySQL JSON 실행 계획 형식을 읽을 수 없습니다."
            } else {
                "MariaDB 실행 계획 형식을 읽을 수 없습니다."
            }
        })?;
        if mysql && !document.get("query_block").is_some_and(Json::is_object) {
            return Err("MySQL JSON 실행 계획의 쿼리 블록을 찾을 수 없습니다.".into());
        }
        append_json("root", &document, 0, &mut plan, mysql);
    } else {
        let document =
            std::str::from_utf8(bytes).map_err(|_| "MySQL 실행 계획 형식을 읽을 수 없습니다.")?;
        for line in document.lines() {
            let text = line.trim_start();
            let Some(text) = text.strip_prefix("-> ") else {
                continue;
            };
            let depth = (line.len() - line.trim_start().len()) / 4;
            if plan.steps.len() == MAX_STEPS {
                plan.truncated = true;
                break;
            }
            if depth > MAX_DEPTH {
                plan.truncated = true;
                continue;
            }
            plan.steps.push(tree_step(text.trim_end(), depth));
        }
    }
    if plan.steps.is_empty() {
        return Err("실행 계획에 표시할 단계가 없습니다.".into());
    }
    Ok(plan)
}

fn tree_step(line: &str, depth: usize) -> Step {
    // Keep known operator names and metrics. Server expressions can contain bound values.
    let skipped = line.strip_suffix(" (never executed)");
    let line = skipped.unwrap_or(line);
    let (description, actual) = trailing_group(line, " (actual time=");
    let (description, estimate) = trailing_group(description, " (cost=");
    let (operation, target) = description.split_once(" on ").unwrap_or((description, ""));
    let (relation, index) = target.split_once(" using ").unwrap_or((target, ""));
    let operation = [
        "Covering index range scan",
        "Covering index lookup",
        "Covering index scan",
        "Single-row index lookup",
        "Index range scan",
        "Index lookup",
        "Index scan",
        "Table scan",
        "Table function",
        "Nested loop",
        "Inner hash join",
        "Left hash join",
        "Hash join",
        "Filter",
        "Sort",
        "Group aggregate",
        "Aggregate",
        "Limit",
        "Materialize",
        "Stream results",
        "Append",
        "Window aggregate",
        "Rows fetched before execution",
        "Zero rows",
    ]
    .into_iter()
    .find(|prefix| operation.starts_with(prefix))
    .unwrap_or("Iterator");
    Step {
        depth,
        operation,
        relation: (operation.contains("scan") || operation.contains("lookup"))
            .then(|| simple_identifier(relation))
            .flatten(),
        index: (operation.starts_with("Index") || operation.contains("index"))
            .then(|| simple_identifier(index))
            .flatten(),
        cost: estimate
            .and_then(|metrics| metrics.split_ascii_whitespace().next())
            .and_then(number),
        estimated_rows: estimate.and_then(|metrics| metric(metrics, "rows=")),
        actual_rows: actual.and_then(|metrics| metric(metrics, "rows=")),
        loops: actual
            .and_then(|metrics| metric(metrics, "loops="))
            .or_else(|| skipped.map(|_| 0.0)),
        time_ms: actual
            .and_then(|metrics| metrics.split_ascii_whitespace().next())
            .and_then(|times| times.split_once(".."))
            .and_then(|(_, elapsed)| number(elapsed)),
    }
}

fn trailing_group<'a>(line: &'a str, start: &str) -> (&'a str, Option<&'a str>) {
    if let Some((description, values)) = line.rsplit_once(start) {
        if let Some(values) = values.strip_suffix(')') {
            if !values.contains(['(', ')']) {
                return (description, Some(values));
            }
        }
    }
    (line, None)
}

fn simple_identifier(text: &str) -> Option<String> {
    let token = text.split_ascii_whitespace().next()?;
    (!token.is_empty()
        && token.len() <= 128
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'$' | b'.' | b'`')))
    .then(|| token.to_owned())
}

fn metric(text: &str, key: &str) -> Option<f64> {
    text.split_ascii_whitespace()
        .find_map(|part| part.strip_prefix(key).and_then(number))
}

fn number(text: &str) -> Option<f64> {
    text.parse::<f64>()
        .ok()
        .filter(|number| number.is_finite() && *number >= 0.0)
}

fn mysql_json_step(key: &str, value: &Json, depth: usize, operation: &'static str) -> Step {
    // Only read literal identifier fields. Expressions and messages can contain parameters.
    let identifier = |key| {
        value.get(key).and_then(Json::as_str).and_then(|name| {
            (!name.is_empty()
                && name.chars().count() <= 128
                && name
                    .chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '_' | '$' | '.')))
            .then(|| name.to_owned())
        })
    };
    let metric = |value: &Json| match value {
        Json::String(text) => number(text),
        _ => value.as_f64().filter(|n| n.is_finite() && *n >= 0.0),
    };
    let cost_key = match key {
        "query_block" => "query_cost",
        "table" => "prefix_cost",
        _ => "sort_cost",
    };
    let mut step = Step {
        depth,
        operation,
        cost: value
            .get("cost_info")
            .and_then(|info| info.get(cost_key))
            .and_then(metric),
        ..Step::default()
    };
    if key == "table" {
        step.relation = identifier("table_name");
        step.index = identifier("key");
        // rows_produced_per_join is cumulative across the join, not a per-scan estimate.
        step.estimated_rows = value
            .get("rows_examined_per_scan")
            .or_else(|| value.get("rows"))
            .and_then(metric);
    }
    step
}

fn append_json(key: &str, value: &Json, depth: usize, plan: &mut MysqlPlan, mysql: bool) {
    if !value.is_object() && !value.is_array() {
        return;
    }
    if depth > MAX_DEPTH || plan.steps.len() == MAX_STEPS {
        plan.truncated = true;
        return;
    }
    if let Some(items) = value.as_array() {
        for item in items {
            append_json(key, item, depth, plan, mysql);
        }
        return;
    }
    let read = |key| {
        value
            .get(key)
            .and_then(Json::as_f64)
            .filter(|number| number.is_finite() && *number >= 0.0)
    };
    let name = |key| {
        value.get(key).and_then(Json::as_str).map(|text| {
            text.chars()
                .filter(|character| !character.is_control())
                .take(128)
                .collect()
        })
    };
    let operation = match key {
        "query_block" => "Query block",
        "ordering_operation" if mysql => "Ordering",
        "grouping_operation" if mysql => "Group aggregate",
        "duplicates_removal" if mysql => "Remove duplicates",
        "windowing" if mysql => "Window computation",
        "materialized_from_subquery" if mysql => "Materialize",
        "buffer_result" if mysql => "Buffer result",
        "table" => match value.get("access_type").and_then(Json::as_str) {
            Some("ALL") => "Table scan",
            Some("index") => "Index scan",
            Some("range" | "index_merge") => "Index range scan",
            Some(
                "const" | "system" | "eq_ref" | "ref" | "ref_or_null" | "unique_subquery"
                | "index_subquery",
            ) => "Index lookup",
            _ => "Table access",
        },
        "nested_loop" if value.get("table").is_none() && value.get("block-nl-join").is_none() => {
            "Join input"
        }
        "block-nl-join" => "Block nested-loop join",
        "filesort" => "Sort",
        "temporary_table" => "Temporary table",
        "materialized" => "Materialize",
        "union_result" => "Union",
        "window_functions_computation" => "Window computation",
        _ => "",
    };
    let next_depth = if operation.is_empty() {
        depth
    } else if mysql {
        plan.steps
            .push(mysql_json_step(key, value, depth, operation));
        depth + 1
    } else {
        plan.steps.push(Step {
            depth,
            operation,
            relation: name("table_name"),
            index: name("key"),
            estimated_rows: read("rows"),
            actual_rows: read("r_rows"),
            loops: read("r_loops"),
            time_ms: read("r_total_time_ms").or_else(|| {
                let table = read("r_table_time_ms");
                let other = read("r_other_time_ms");
                (table.is_some() || other.is_some())
                    .then(|| table.unwrap_or(0.0) + other.unwrap_or(0.0))
            }),
            ..Step::default()
        });
        depth + 1
    };
    if let Some(fields) = value.as_object() {
        for (key, child) in fields {
            if matches!(
                key.as_str(),
                "query_block"
                    | "table"
                    | "nested_loop"
                    | "block-nl-join"
                    | "filesort"
                    | "read_sorted_file"
                    | "temporary_table"
                    | "materialized"
                    | "union_result"
                    | "query_specifications"
                    | "window_functions_computation"
                    | "subqueries"
                    | "expression_cache"
                    | "duplicates_removal"
                    | "ordering_operation"
                    | "grouping_operation"
                    | "sorts"
            ) || (mysql
                && matches!(
                    key.as_str(),
                    "windowing"
                        | "buffer_result"
                        | "materialized_from_subquery"
                        | "attached_subqueries"
                        | "select_list_subqueries"
                        | "having_subqueries"
                        | "optimized_away_subqueries"
                ))
            {
                append_json(key, child, next_depth, plan, mysql);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiated_prefixes_keep_json_estimates_separate_from_execution() {
        assert_eq!(
            PlanFormat::MysqlJson.prefix(false).unwrap(),
            "EXPLAIN FORMAT=JSON"
        );
        assert!(PlanFormat::MysqlJson.prefix(true).is_err());
        assert_eq!(
            PlanFormat::MariadbJson.prefix(true).unwrap(),
            "ANALYZE FORMAT=JSON"
        );
        assert_eq!(
            PlanFormat::Tree.prefix(true).unwrap(),
            "EXPLAIN ANALYZE FORMAT=TREE"
        );
        assert_eq!(
            serde_json::to_string(&PlanFormat::MysqlJson).unwrap(),
            r#""mysql_json""#
        );
        assert_eq!(
            serde_json::to_string(&PlanFormat::MariadbJson).unwrap(),
            r#""mariadb_json""#
        );
    }

    #[test]
    fn mysql_json_decodes_a_live_84_range_plan_without_its_bound_values() {
        // Captured from the isolated CAPABILITIES_ONLY fixture, where TREE would normally win.
        let bytes = include_bytes!("../../tests/support/mysql-plan-8.4.json");
        let plan = decode(bytes, PlanFormat::MysqlJson, false).unwrap();
        let [root, order, scan] = plan.steps.as_slice() else {
            panic!("expected a query block, ordering and range scan");
        };
        assert_eq!(root.cost, Some(6.06));
        assert_eq!(order.operation, "Ordering");
        assert_eq!(scan.operation, "Index range scan");
        assert_eq!(scan.relation.as_deref(), Some("sample_limit"));
        assert_eq!(scan.index.as_deref(), Some("PRIMARY"));
        assert_eq!(scan.estimated_rows, Some(29.0));
        assert_eq!(scan.depth, 2);
        let output = serde_json::to_string(&plan).unwrap();
        assert!(!output.contains("visible_db") && !output.contains("between 3 and 31"));
    }

    #[test]
    fn mysql_json_tracks_per_scan_estimates_costs_and_nested_tables_without_expressions() {
        let document = serde_json::json!({
            "query_block": {
                "cost_info": {"query_cost": "9.70"},
                "ordering_operation": {
                    "using_filesort": true, "cost_info": {"sort_cost": "0.9"},
                    "nested_loop": [
                        {"table": {
                            "table_name": "상품", "access_type": "ALL", "rows_examined_per_scan": 30,
                            "attached_condition": "price > 'bound value'", "r_rows": 18
                        }},
                        {"table": {
                            "table_name": "orders", "access_type": "ref", "key": "product_idx",
                            "rows_examined_per_scan": 4, "rows_produced_per_join": 120,
                            "cost_info": {"prefix_cost": "8.80"}, "ref": ["private.account"],
                            "attached_subqueries": [{"query_block": {"table": {
                                "table_name": "inventory", "access_type": "range", "rows": 12
                            }}}]
                        }}
                    ]
                }
            }
        });
        let plan = decode(
            &serde_json::to_vec(&document).unwrap(),
            PlanFormat::MysqlJson,
            false,
        )
        .unwrap();
        assert!(!plan.analyzed && !plan.truncated);
        let steps = &plan.steps;
        assert_eq!(steps.len(), 6);
        assert_eq!(steps[0].cost, Some(9.7));
        assert_eq!(steps[1].cost, Some(0.9));
        assert_eq!(steps[2].relation.as_deref(), Some("상품"));
        assert_eq!(steps[2].actual_rows, None);
        assert_eq!(steps[3].operation, "Index lookup");
        assert_eq!(steps[3].index.as_deref(), Some("product_idx"));
        assert_eq!(steps[3].estimated_rows, Some(4.0));
        assert_eq!(steps[3].cost, Some(8.8));
        assert_eq!(steps[5].depth, 4);
        assert_eq!(steps[5].estimated_rows, Some(12.0));
        let output = serde_json::to_string(&plan).unwrap();
        assert!(!output.contains("bound value") && !output.contains("private.account"));
    }

    #[test]
    fn mysql_json_rejects_unrecognized_roots_and_bounds_steps_and_labels() {
        let malformed = br#"{"operation":"Table scan on secret","inputs":[]}"#;
        assert!(decode(malformed, PlanFormat::MysqlJson, false).is_err());
        let table = serde_json::json!({"table": {
            "table_name": "orders 'secret'", "key": "lookup\nsecret", "access_type": "secret",
            "rows_examined_per_scan": -2, "cost_info": {"prefix_cost": "NaN"},
            "message": "secret", "rows_produced_per_join": 99
        }});
        let document = serde_json::json!({"query_block": {"nested_loop": vec![table; MAX_STEPS]}});
        let plan = decode(
            &serde_json::to_vec(&document).unwrap(),
            PlanFormat::MysqlJson,
            false,
        )
        .unwrap();
        assert!(plan.truncated);
        assert_eq!(plan.steps.len(), MAX_STEPS);
        assert_eq!(plan.steps[1].operation, "Table access");
        assert_eq!(plan.steps[1].estimated_rows, None);
        assert_eq!(plan.steps[1].cost, None);
        assert!(!serde_json::to_string(&plan).unwrap().contains("secret"));
    }

    #[test]
    fn mariadb_json_keeps_measured_rows_and_total_time() {
        let plan = decode(
            br#"{"query_block":{"table":{"table_name":"orders","access_type":"ALL","rows":5,"r_rows":4,"r_loops":2,"r_total_time_ms":1.2}}}"#,
            PlanFormat::MariadbJson,
            true,
        ).unwrap();
        assert!(plan.analyzed && !plan.time_per_loop);
        assert_eq!(plan.steps[1].estimated_rows, Some(5.0));
        assert_eq!(plan.steps[1].actual_rows, Some(4.0));
        assert_eq!(plan.steps[1].loops, Some(2.0));
        assert_eq!(plan.steps[1].time_ms, Some(1.2));
    }

    #[test]
    fn preserves_estimates_for_iterators_that_never_ran() {
        let plan = decode(
            b"-> Filter: (account = 'bound value') (cost=2 rows=1) (actual time=0.02..0.03 rows=0 loops=1)\n    -> Covering index scan on records using owner_idx (cost=1 rows=52) (never executed)\n",
            PlanFormat::Tree,
            true,
        ).unwrap();
        assert_eq!(plan.steps.len(), 2);
        assert_eq!(plan.steps[0].actual_rows, Some(0.0));
        assert_eq!(plan.steps[0].time_ms, Some(0.03));
        let child = &plan.steps[1];
        assert_eq!(child.depth, 1);
        assert_eq!(child.index.as_deref(), Some("owner_idx"));
        assert_eq!(child.estimated_rows, Some(52.0));
        assert_eq!(child.loops, Some(0.0));
        assert_eq!(child.time_ms, None);
        assert!(!serde_json::to_string(&plan)
            .unwrap()
            .contains("bound value"));
    }
}

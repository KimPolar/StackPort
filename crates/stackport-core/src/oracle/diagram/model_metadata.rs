use super::{ident, query_error, rows, OracleDiagramTable, CHANGED, COLUMN_LIMIT, SCOPE};
use crate::{
    model_ddl::{DdlConstraint, DdlIndex, DdlIndexColumn},
    model_ddl_export::{check_expression, engine_dialect},
    schema_model::DEFAULT_SQL_LIMIT,
    ModelEngine, Result,
};
use oracledb::{Connection, Row, ToDbValue};
use std::collections::HashMap;

const DEFINITION_LIMIT: usize = 4_096;

pub(super) fn read(
    connection: &Connection,
    parameters: &[&dyn ToDbValue],
    tables: &mut [OracleDiagramTable],
    table_index: &HashMap<i64, usize>,
) -> Result<()> {
    defaults(connection, parameters, tables)?;
    constraints(connection, parameters, tables, table_index)?;
    indexes(connection, parameters, tables, table_index)
}

fn defaults(
    connection: &Connection,
    parameters: &[&dyn ToDbValue],
    tables: &mut [OracleDiagramTable],
) -> Result<()> {
    let table_names: HashMap<_, _> = tables
        .iter()
        .enumerate()
        .map(|(position, table)| {
            (
                (table.source.schema.clone(), table.source.name.clone()),
                position,
            )
        })
        .collect();
    // Oracle still exposes DATA_DEFAULT as LONG on supported releases.
    let entries = rows(
        connection,
        &format!(
            "{SCOPE}
        SELECT c.owner, c.table_name, c.column_name, c.data_default
        FROM all_tab_cols c
        WHERE c.default_length > 0 AND c.column_id IS NOT NULL AND c.hidden_column = 'NO'
            AND c.identity_column = 'NO' AND c.virtual_column = 'NO'
            AND (c.owner, c.table_name) IN (SELECT owner, table_name FROM graph_tables)
            AND ROWNUM <= {}",
            COLUMN_LIMIT + 1
        ),
        parameters,
    )?;
    if entries.len() > COLUMN_LIMIT {
        return Err("Oracle 관계도 범위의 기본값이 16,000개를 넘습니다.".into());
    }
    let dialect = engine_dialect(ModelEngine::Oracle);
    for row in entries {
        let key = (
            row.get(0).map_err(query_error)?,
            row.get(1).map_err(query_error)?,
        );
        let name = row.get::<&str>(2).map_err(query_error)?;
        let column = tables[*table_names.get(&key).ok_or(CHANGED)?]
            .table
            .columns
            .iter_mut()
            .find(|column| column.name == name)
            .ok_or(CHANGED)?;
        if let Some(value) = row.get::<Option<&str>>(3).map_err(query_error)? {
            let value = value.trim();
            if value.chars().count() > DEFAULT_SQL_LIMIT
                || check_expression(value, ModelEngine::Oracle, dialect).is_some()
            {
                column.default_sql = Some(value.to_owned());
            } else {
                column.has_unmodeled_options = Some(true);
            }
        }
    }
    Ok(())
}

fn constraints(
    connection: &Connection,
    parameters: &[&dyn ToDbValue],
    tables: &mut [OracleDiagramTable],
    table_index: &HashMap<i64, usize>,
) -> Result<()> {
    let entries = rows(connection, &format!(
        "{SCOPE}
        SELECT t.object_id, k.constraint_name, k.constraint_type, k.status, k.validated,
            k.deferrable, k.generated, k.search_condition_vc, cc.column_name
        FROM graph_tables t
        JOIN all_constraints k ON k.owner = t.owner AND k.table_name = t.table_name
            AND k.constraint_type IN ('P', 'U', 'C')
        LEFT JOIN all_cons_columns cc ON cc.owner = k.owner AND cc.constraint_name = k.constraint_name
        ORDER BY t.object_id, k.constraint_name, cc.position FETCH FIRST {} ROWS ONLY", DEFINITION_LIMIT + 1
    ), parameters)?;
    if entries.len() > DEFINITION_LIMIT {
        return Err("Oracle 관계도 범위의 제약 조건 열이 4,096개를 넘습니다.".into());
    }
    let dialect = engine_dialect(ModelEngine::Oracle);
    for group in entries.chunk_by(same_object) {
        let row = &group[0];
        let id = row.get::<i64>(0).map_err(query_error)?;
        let table = &mut tables[*table_index.get(&id).ok_or(CHANGED)?];
        let name = row.get::<String>(1).map_err(query_error)?;
        let kind = row.get::<&str>(2).map_err(query_error)?;
        let ordinary = row.get::<&str>(3).map_err(query_error)? == "ENABLED"
            && row.get::<&str>(4).map_err(query_error)? == "VALIDATED"
            && row.get::<&str>(5).map_err(query_error)? == "NOT DEFERRABLE";
        let columns = group
            .iter()
            .map(|item| item.get::<Option<String>>(8).map_err(query_error))
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect::<Vec<_>>();
        let all_columns_found = !columns.is_empty()
            && columns.iter().all(|name| {
                table
                    .table
                    .columns
                    .iter()
                    .any(|column| column.name == *name)
            });
        match kind {
            "P" => {
                if !ordinary || !all_columns_found {
                    table.unmodeled_options += 1;
                    table.unknown_primary_key = true;
                    if !all_columns_found {
                        table.table.primary_key_name = None;
                        for column in &mut table.table.columns {
                            column.primary_key_position = 0;
                        }
                    }
                }
            }
            "U" => {
                if ordinary && all_columns_found {
                    table.table.constraints.push(DdlConstraint::Unique {
                        name: Some(name),
                        columns,
                    });
                } else {
                    table.table.unmodeled_unique_keys += 1;
                }
            }
            _ => {
                let condition = row
                    .get::<Option<&str>>(7)
                    .map_err(query_error)?
                    .unwrap_or("")
                    .trim();
                let generated = row.get::<&str>(6).map_err(query_error)? == "GENERATED NAME";
                if generated
                    && columns.len() == 1
                    && condition == format!("{} IS NOT NULL", ident(&columns[0]))
                    && table
                        .table
                        .columns
                        .iter()
                        .any(|column| column.name == columns[0] && column.not_null)
                {
                    continue;
                }
                if let Some(expression) = (ordinary && condition.len() < 3_997)
                    .then(|| check_expression(condition, ModelEngine::Oracle, dialect))
                    .flatten()
                {
                    table.table.constraints.push(DdlConstraint::Check {
                        name: Some(name),
                        expression,
                    });
                } else {
                    table.unmodeled_options += 1;
                    table.unknown_checks = true;
                }
            }
        }
    }
    Ok(())
}

fn indexes(
    connection: &Connection,
    parameters: &[&dyn ToDbValue],
    tables: &mut [OracleDiagramTable],
    table_index: &HashMap<i64, usize>,
) -> Result<()> {
    let entries = rows(connection, &format!(
        "{SCOPE}
        SELECT t.object_id, i.index_name, i.owner, i.uniqueness,
            CASE WHEN i.owner = t.owner AND i.index_type IN ('NORMAL', 'FUNCTION-BASED NORMAL')
                AND i.partitioned = 'NO' AND i.status = 'VALID' AND i.visibility = 'VISIBLE'
                AND NVL(i.compression, 'DISABLED') = 'DISABLED' THEN 1 ELSE 0 END,
            c.column_name, c.descend
        FROM graph_tables t
        JOIN all_indexes i ON i.table_owner = t.owner AND i.table_name = t.table_name
        LEFT JOIN all_ind_columns c ON c.index_owner = i.owner AND c.index_name = i.index_name
        WHERE NOT EXISTS (
            SELECT 1 FROM all_constraints k WHERE k.owner = t.owner AND k.table_name = t.table_name
                AND k.constraint_type IN ('P', 'U') AND k.index_owner = i.owner AND k.index_name = i.index_name
        )
        ORDER BY t.object_id, i.index_name, i.owner, c.column_position FETCH FIRST {} ROWS ONLY", DEFINITION_LIMIT + 1
    ), parameters)?;
    if entries.len() > DEFINITION_LIMIT {
        return Err("Oracle 관계도 범위의 인덱스 열이 4,096개를 넘습니다.".into());
    }
    for group in entries.chunk_by(|left, right| {
        same_object(left, right) && left.get::<&str>(2).ok() == right.get::<&str>(2).ok()
    }) {
        let row = &group[0];
        let table = &mut tables[*table_index
            .get(&row.get::<i64>(0).map_err(query_error)?)
            .ok_or(CHANGED)?]
        .table;
        let mut columns = Vec::with_capacity(group.len());
        for item in group {
            if let Some(column) = item
                .get::<Option<String>>(5)
                .map_err(query_error)?
                .filter(|name| table.columns.iter().any(|column| column.name == *name))
            {
                columns.push(DdlIndexColumn {
                    column,
                    descending: item.get::<&str>(6).map_err(query_error)? == "DESC",
                });
            }
        }
        if row.get::<i64>(4).map_err(query_error)? != 1 || columns.len() != group.len() {
            table.unmodeled_indexes += 1;
            continue;
        }
        table.indexes.push(DdlIndex {
            name: row.get(1).map_err(query_error)?,
            unique: row.get::<&str>(3).map_err(query_error)? == "UNIQUE",
            columns,
            where_sql: None,
            include: Vec::new(),
        });
    }
    Ok(())
}

fn same_object(left: &Row, right: &Row) -> bool {
    left.get::<i64>(0).ok() == right.get::<i64>(0).ok()
        && left.get::<&str>(1).ok() == right.get::<&str>(1).ok()
}

pub(super) fn standard_identity_options(value: &str) -> bool {
    !value.trim().is_empty()
        && value.split(',').all(|part| {
            let Some((name, value)) = part.trim().split_once(':') else {
                return false;
            };
            let value = value.trim();
            match name.trim() {
                "START WITH" | "INCREMENT BY" | "MIN_VALUE" => value == "1",
                "MAX_VALUE" => value == "9999999999999999999999999999",
                "CACHE_SIZE" => value == "20",
                "CYCLE_FLAG" | "ORDER_FLAG" | "SCALE_FLAG" | "EXTEND_FLAG" | "SESSION_FLAG"
                | "KEEP_VALUE" => value == "N",
                _ => false,
            }
        })
}

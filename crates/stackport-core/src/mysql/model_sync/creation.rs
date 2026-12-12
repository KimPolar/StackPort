use super::{
    qualified, same_default, Conn, MysqlDiagramTable, MysqlModelBaseline, Queryable, ReadError,
    ReadResult,
};
use crate::{
    model_ddl_export::{constraints_match, ConstraintKind, CreatedConstraint, MysqlModelCreate},
    mysql::diagram::{key_columns, read_diagram_table, KeyColumn},
    ModelEngine,
};
use std::collections::{btree_map::Entry, BTreeMap, HashSet};

fn name_key(name: &str, insensitive: bool) -> String {
    if insensitive {
        name.to_lowercase()
    } else {
        name.to_owned()
    }
}

pub(super) async fn validate(
    connection: &mut Conn,
    snapshot: &MysqlModelBaseline,
    database: &str,
    creations: &[MysqlModelCreate],
) -> ReadResult<Vec<u8>> {
    let (minimum, minimum_name) = if snapshot.engine == ModelEngine::MariaDb {
        ((10, 8, 0), "MariaDB 10.8")
    } else {
        ((8, 0, 0), "MySQL 8.0")
    };
    if connection.server_version() < minimum && creations.iter().flat_map(|table| &table.indexes)
        .flat_map(|index| &index.columns).any(|(_, descending)| *descending)
    {
        return Err(ReadError::InvalidQuery(format!("내림차순 인덱스를 적용하려면 {minimum_name} 이상에 연결하세요.")));
    }
    let insensitive = snapshot.case_insensitive_names;
    let mut occupied: HashSet<_> = snapshot
        .occupied_names
        .iter()
        .map(|name| name_key(name, insensitive))
        .collect();
    let mut selected = HashSet::new();
    for item in creations {
        let name = name_key(&item.table, insensitive);
        if !occupied.insert(name.clone()) {
            return Err(ReadError::InvalidQuery(format!(
                "{} 이름이 이미 사용 중입니다. 이름을 바꾸고 다시 비교하세요.",
                item.label
            )));
        }
        selected.insert(name);
    }
    let schema_key = name_key(database, insensitive);
    let mut references = BTreeMap::new();
    for item in creations {
        for key in &item.keys {
            if key.schema.is_empty() {
                return Err(ReadError::InvalidQuery(format!(
                    "{}의 외래 키가 참조하는 테이블에 데이터베이스를 지정하세요.",
                    item.label
                )));
            }
            let identity = (
                name_key(&key.schema, insensitive),
                name_key(&key.table, insensitive),
            );
            if identity.0 == schema_key && selected.contains(&identity.1) {
                continue;
            }
            let target = match references.entry(identity) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => {
                    let target = read_table(
                        connection,
                        &key.schema,
                        &key.table,
                        snapshot.engine,
                        insensitive,
                    )
                    .await;
                    let target = match target {
                        Err(ReadError::Missing) => return Err(ReadError::InvalidQuery(format!(
                            "외래 키 참조 대상 {}을 조회할 수 없습니다. 새 테이블이면 함께 선택하세요.", qualified(&key.schema, &key.table)
                        ))),
                        other => other?,
                    };
                    entry.insert(target)
                }
            };
            let primary = target
                .diagram
                .columns
                .iter()
                .filter(|column| column.primary_key_position > 0);
            if target.object.kind != "BASE TABLE"
                || target.object.engine.as_deref() != Some("InnoDB")
                || primary.count() != key.pairs.len()
                || !key.pairs.iter().enumerate().all(|(index, (_, to))| {
                    target.diagram.columns.iter().any(|column| {
                        column.primary_key_position == index as i64 + 1
                            && column.name.to_lowercase() == to.to_lowercase()
                    })
                })
            {
                return Err(ReadError::InvalidQuery(format!(
                    "외래 키 참조 대상 {}의 InnoDB 기본 키 구성이 모델과 다릅니다.",
                    qualified(&key.schema, &key.table)
                )));
            }
        }
    }
    serde_json::to_vec(&references.into_values().collect::<Vec<_>>()).map_err(|_| ReadError::Shape)
}

pub(super) async fn read_table(
    connection: &mut Conn,
    schema: &str,
    table: &str,
    engine: ModelEngine,
    insensitive: bool,
) -> ReadResult<MysqlDiagramTable> {
    let (schema_name, table_name) = if insensitive {
        connection
            .exec_first(
                "SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
               AND CAST(LOWER(TABLE_SCHEMA) AS BINARY) = CAST(LOWER(?) AS BINARY)
               AND CAST(LOWER(TABLE_NAME) AS BINARY) = CAST(LOWER(?) AS BINARY)",
                (schema, table, schema, table),
            )
            .await?
            .ok_or(ReadError::Missing)?
    } else {
        (schema.to_owned(), table.to_owned())
    };
    read_diagram_table(
        connection,
        &schema_name,
        &table_name,
        engine == ModelEngine::MariaDb,
    )
    .await
}

pub(super) fn verify_shape(
    created: &MysqlModelCreate,
    table: &MysqlDiagramTable,
) -> ReadResult<()> {
    if table.object.kind == "BASE TABLE"
        && table.object.engine.as_deref() == Some("InnoDB")
        && created.columns.len() == table.diagram.columns.len()
        && created
            .columns
            .iter()
            .zip(&table.diagram.columns)
            .all(|(expected, actual)| {
                let present = !same_default(actual.default_sql.as_deref(), None, !actual.not_null);
                expected.name == actual.name
                    && expected.not_null == actual.not_null
                    && expected.primary_position == actual.primary_key_position
                    && expected.comment == actual.comment
                    && expected.identity == actual.identity
                    && expected.default_present == present
                    && actual.has_unmodeled_options.is_none()
            })
    {
        return Ok(());
    }
    Err(ReadError::InvalidQuery(
        "생성된 테이블의 열과 기본 키를 모델과 대조할 수 없습니다. 다시 비교하세요.".into(),
    ))
}

pub(super) async fn verify_table_constraints(
    connection: &mut Conn,
    created: &MysqlModelCreate,
    table: &MysqlDiagramTable,
    engine: ModelEngine,
) -> ReadResult<()> {
    if created.constraints.is_empty() {
        return Ok(());
    }
    let checks = created
        .constraints
        .iter()
        .any(|rule| rule.kind == ConstraintKind::Check);
    let enforcement = if checks && engine == ModelEngine::Mysql {
        "AND (c.CONSTRAINT_TYPE <> 'CHECK' OR c.ENFORCED = 'YES')"
    } else {
        ""
    };
    let sql = format!(
        "SELECT c.CONSTRAINT_TYPE, c.CONSTRAINT_NAME, k.COLUMN_NAME
        FROM information_schema.TABLE_CONSTRAINTS c
        LEFT JOIN information_schema.KEY_COLUMN_USAGE k
          ON CAST(k.TABLE_SCHEMA AS BINARY) = CAST(c.TABLE_SCHEMA AS BINARY)
         AND CAST(k.TABLE_NAME AS BINARY) = CAST(c.TABLE_NAME AS BINARY)
         AND CAST(k.CONSTRAINT_NAME AS BINARY) = CAST(c.CONSTRAINT_NAME AS BINARY)
         AND c.CONSTRAINT_TYPE = 'UNIQUE' AND k.REFERENCED_TABLE_NAME IS NULL
        WHERE c.TABLE_SCHEMA = ? AND c.TABLE_NAME = ?
          AND CAST(c.TABLE_SCHEMA AS BINARY) = CAST(? AS BINARY)
          AND CAST(c.TABLE_NAME AS BINARY) = CAST(? AS BINARY)
          AND c.CONSTRAINT_TYPE IN ('UNIQUE','CHECK') {enforcement}
        ORDER BY c.CONSTRAINT_TYPE, CAST(c.CONSTRAINT_NAME AS BINARY), k.ORDINAL_POSITION"
    );
    let scope = (table.schema.as_str(), table.object.name.as_str());
    let rows: Vec<(String, String, Option<String>)> = connection
        .exec(sql, (scope.0, scope.1, scope.0, scope.1))
        .await?;
    let mut grouped = BTreeMap::<_, Vec<String>>::new();
    for (kind, name, column) in rows {
        grouped.entry((kind, name)).or_default().extend(column);
    }
    let actual = grouped
        .into_iter()
        .filter(|((kind, name), _)| kind != "UNIQUE" || !created.indexes.iter().any(|index| index.unique && index.name == *name))
        .map(|((kind, name), columns)| CreatedConstraint {
            name: Some(name),
            kind: if kind == "UNIQUE" {
                ConstraintKind::Unique(columns)
            } else {
                ConstraintKind::Check
            },
        })
        .collect();
    if !constraints_match(&created.constraints, actual) {
        return Err(ReadError::InvalidQuery(
            "생성된 UNIQUE 또는 CHECK 제약을 검토한 정의와 대조할 수 없습니다.".into(),
        ));
    }
    Ok(())
}

pub(super) async fn verify_keys(
    connection: &mut Conn,
    created: &MysqlModelCreate,
    table: &MysqlDiagramTable,
    insensitive: bool,
) -> ReadResult<()> {
    let actual = key_columns(connection, &table.schema, Some(&table.object.name)).await?;
    let mut by_name = BTreeMap::<&str, Vec<&KeyColumn>>::new();
    for row in &actual {
        by_name.entry(&row.constraint).or_default().push(row);
    }
    let mut groups: Vec<_> = by_name.into_iter().collect();
    // Match explicit names before unnamed constraints, which the server names automatically.
    let ordered = created
        .keys
        .iter()
        .filter(|key| key.name.is_some())
        .chain(created.keys.iter().filter(|key| key.name.is_none()));
    for key in ordered {
        let matches = groups.iter().position(|(name, columns)| {
            key.name.as_deref().is_none_or(|expected| expected == *name)
                && key.pairs.len() == columns.len()
                && columns
                    .iter()
                    .zip(&key.pairs)
                    .enumerate()
                    .all(|(index, (row, (from, to)))| {
                        row.ordinal == index as i64 + 1
                            && name_key(&row.target.0, insensitive)
                                == name_key(&key.schema, insensitive)
                            && name_key(&row.target.1, insensitive)
                                == name_key(&key.table, insensitive)
                            && row.column.to_lowercase() == from.to_lowercase()
                            && row
                                .target_column
                                .as_ref()
                                .is_some_and(|column| column.to_lowercase() == to.to_lowercase())
                            && equivalent_action(row.delete.as_deref(), key.on_delete.as_deref())
                            && equivalent_action(row.update.as_deref(), key.on_update.as_deref())
                    })
        });
        if let Some(index) = matches {
            groups.swap_remove(index);
        } else {
            return Err(ReadError::InvalidQuery(
                "서버의 외래 키를 모델과 대조할 수 없습니다. 다시 비교하세요.".into(),
            ));
        }
    }
    if !groups.is_empty() {
        return Err(ReadError::InvalidQuery(
            "선택한 모델에 없는 외래 키가 발견됐습니다. 다시 비교하세요.".into(),
        ));
    }
    Ok(())
}

pub(super) async fn ensure_keys_absent(
    connection: &mut Conn,
    table: &MysqlDiagramTable,
) -> ReadResult<()> {
    if key_columns(connection, &table.schema, Some(&table.object.name))
        .await?
        .is_empty()
    {
        return Ok(());
    }
    Err(ReadError::InvalidQuery(
        "외래 키를 추가하기 전에 테이블 구조가 바뀌었습니다. 다시 비교하세요.".into(),
    ))
}

fn equivalent_action(actual: Option<&str>, expected: Option<&str>) -> bool {
    let expected = expected.unwrap_or("RESTRICT");
    actual == Some(expected)
        || matches!(expected, "NO ACTION" | "RESTRICT")
            && matches!(actual, Some("RESTRICT" | "NO ACTION"))
}

use super::{
    check_expression, create_table, create_table_sql, engine_dialect, foreign_key_columns,
    foreign_key_sql, indexes, model_ddl_steps, sql_server_generation as tsql, table_metadata,
    ModelDdlChange,
};
use crate::sql_server::{
    diagram::{ComparisonCoverage, SqlServerDiagramTable, SqlServerModelBaseline},
    quoted_identifier as ident, valid_identifier,
};
use crate::{
    model_ddl::DdlConstraint,
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelColumn, ModelEntity, ModelIndex, ModelTableConstraint},
    ModelDefinition, ModelEngine, Result,
};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use uuid::Uuid;

const ENGINE: ModelEngine = ModelEngine::SqlServer;

struct Guard {
    table: String,
    sql: String,
}

pub(crate) struct Plan {
    pub(crate) objects: Vec<String>,
    pub(crate) lock_tables: Vec<String>,
    pub(crate) statements: Vec<String>,
}

impl Plan {
    pub(crate) fn script(&self) -> Result<String> {
        tsql::script(self.statements.iter().cloned())
    }
}

pub(crate) fn preview(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
    baseline: &SqlServerModelBaseline,
) -> Result<String> {
    compile(document, changes, baseline)?.script()
}

pub(crate) fn compile(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
    baseline: &SqlServerModelBaseline,
) -> Result<Plan> {
    document.encode(false)?;
    if document.engine.is_some_and(|engine| engine != ENGINE)
        || changes.is_empty()
        || changes.len() > 30_000
    {
        return Err("SQL Server 모델과 변경 항목을 확인하세요.".into());
    }
    let entities: HashMap<_, _> = document
        .entities
        .iter()
        .map(|entity| (entity.id, entity))
        .collect();
    let tables: HashMap<_, _> = baseline
        .tables
        .iter()
        .map(|table| {
            (
                (table.source.schema.as_str(), table.source.name.as_str()),
                table,
            )
        })
        .collect();
    let new_tables: HashSet<_> = changes
        .iter()
        .filter_map(|change| match change {
            ModelDdlChange::CreateTable { entity } => Some(*entity),
            _ => None,
        })
        .collect();
    let mut create = Vec::new();
    let mut add = Vec::new();
    let mut defaults = Vec::new();
    let mut index_changes = Vec::new();
    let mut finish = Vec::new();
    let mut guards = BTreeMap::new();
    let mut objects = BTreeSet::new();
    let mut claims = HashSet::new();
    let mut selected_entities = HashSet::new();
    let mut selected_columns = HashSet::new();
    let mut selected_indexes = HashSet::new();
    let mut additions = HashSet::new();
    let mut changed_indexes = HashSet::new();
    for change in changes {
        match change {
            ModelDdlChange::AddColumn { entity, column } => {
                let column = model_column(entity_for(&entities, *entity)?, *column)?;
                additions.insert((*entity, column.name.as_str()));
            }
            ModelDdlChange::SetIndex {
                entity,
                index,
                replace: true,
            } => {
                let index = model_index(entity_for(&entities, *entity)?, *index)?;
                changed_indexes.insert((*entity, index.name.as_str()));
            }
            ModelDdlChange::DropIndex { entity, name } => {
                changed_indexes.insert((*entity, name.as_str()));
            }
            _ => {}
        }
    }
    for change in changes {
        let entity_id = change_entity(change);
        let entity = entity_for(&entities, entity_id)?;
        let (schema, name) = tsql::qualified_table(entity)?;
        objects.insert(name.clone());
        if baseline
            .schema
            .as_deref()
            .is_some_and(|scope| scope != schema)
        {
            return Err("선택한 SQL Server 스키마의 테이블만 변경할 수 있습니다.".into());
        }
        if matches!(change, ModelDdlChange::CreateTable { .. }) {
            if !selected_entities.insert(entity_id) {
                return Err("같은 테이블을 한 번만 선택하세요.".into());
            }
            let occupied = baseline
                .creation_scopes
                .get(schema)
                .ok_or("생성할 스키마의 객체 전체를 볼 수 있는 연결에서 다시 비교하세요.")?;
            for object in std::iter::once(entity.name.as_str())
                .chain(entity.primary_key_name.as_deref())
                .chain(
                    entity
                        .constraints
                        .iter()
                        .filter_map(ModelTableConstraint::name),
                )
                .chain(
                    document
                        .relationships
                        .iter()
                        .filter(|relation| relation.source == entity.id)
                        .filter_map(|relation| relation.name.as_deref()),
                )
            {
                let key = object.to_lowercase();
                if tables.contains_key(&(schema, entity.name.as_str()))
                    || occupied.iter().any(|name| name.to_lowercase() == key)
                    || !claims.insert((schema, key))
                {
                    return Err(format!(
                        "{name}에 필요한 {} 이름이 같은 스키마에서 사용 중입니다.",
                        ident(object)
                    ));
                }
            }
            let table = create_table(entity, ENGINE, engine_dialect(ENGINE))?;
            create.push(tsql::execute(&create_table_sql(&table, "")));
            index_changes.extend(table.indexes.iter().map(|index| index.sql.clone()));
            for relation in document
                .relationships
                .iter()
                .filter(|relation| relation.source == entity_id)
            {
                let target = entity_for(&entities, relation.target)?;
                let definition = table_metadata(target, ENGINE)?;
                let (from, to) = foreign_key_columns(&table, &definition, relation, ENGINE)?;
                tsql::validate_foreign_key(
                    &name,
                    &from,
                    [&relation.on_delete, &relation.on_update],
                )?;
                if from.iter().zip(&to).any(|(left, right)| {
                    compare_type(&left.data_type) != compare_type(&right.data_type)
                }) {
                    return Err(
                        "새 SQL Server 테이블에서 외래 키의 두 열에 같은 자료형을 지정하세요."
                            .into(),
                    );
                }
                if !new_tables.contains(&relation.target) {
                    let live_target = tables.get(&(definition.schema, target.name.as_str()))
                        .ok_or("외래 키의 참조 테이블을 확인할 수 없습니다. 비교 범위를 넓히거나 참조 테이블도 선택하세요.")?;
                    validate_existing_key(live_target, &to, relation.target, &changed_indexes)?;
                    add_guard(&mut guards, live_target)?;
                }
                let fk = foreign_key_sql(&table, &definition.name, relation, &from, &to, ENGINE)?;
                finish.push(tsql::execute(&format!("ALTER TABLE {name} ADD {fk};")));
            }
            for column in &entity.columns {
                if let Some(comment) = &column.comment {
                    finish.push(tsql::column_comment(
                        schema,
                        &entity.name,
                        &column.name,
                        comment,
                    )?);
                }
            }
            continue;
        }
        if new_tables.contains(&entity_id) {
            return Err("새 테이블에 포함된 열과 인덱스는 생성 항목에서 함께 처리합니다.".into());
        }
        let live = tables
            .get(&(schema, entity.name.as_str()))
            .ok_or("비교 범위에서 변경할 SQL Server 테이블을 찾을 수 없습니다.")?;
        let coverage = live
            .coverage
            .as_ref()
            .filter(|info| info.definition_visible && info.ordinary_table)
            .ok_or("정의 전체를 확인할 수 있는 SQL Server 일반 테이블에서 변경을 선택하세요.")?;
        add_guard(&mut guards, live)?;
        match *change {
            ModelDdlChange::AddColumn { column, .. } => {
                let desired = model_column(entity, column)?;
                if !selected_columns.insert((entity_id, desired.name.to_lowercase()))
                    || live
                        .table
                        .columns
                        .iter()
                        .any(|column| column.name.to_lowercase() == desired.name.to_lowercase())
                {
                    return Err(format!(
                        "{name}에서 같은 열이 이미 사용 중입니다. 변경 항목을 확인하세요."
                    ));
                }
                add.push(change.clone());
            }
            ModelDdlChange::ChangeDefault { column, .. } => {
                let desired = model_column(entity, column)?;
                if !selected_columns.insert((entity_id, desired.name.to_lowercase())) {
                    return Err("같은 열을 한 번만 선택하세요.".into());
                }
                defaults.extend(default_statements(&name, desired, live, coverage)?);
            }
            ModelDdlChange::SetIndex { index, replace, .. } => {
                let desired = model_index(entity, index)?;
                if !selected_indexes.insert((entity_id, desired.name.to_lowercase())) {
                    return Err("같은 인덱스를 한 번만 선택하세요.".into());
                }
                if replace {
                    index_changes.push(drop_index(&name, &desired.name, live, coverage)?);
                } else if coverage
                    .occupied_index_names
                    .iter()
                    .any(|name| name.to_lowercase() == desired.name.to_lowercase())
                {
                    return Err("같은 이름의 SQL Server 인덱스가 이미 있습니다.".into());
                }
                let metadata = table_metadata(entity, ENGINE)?;
                let present: HashSet<_> = live
                    .table
                    .columns
                    .iter()
                    .map(|column| column.name.as_str())
                    .collect();
                if desired.columns.iter().any(|part| {
                    let column = metadata.columns[&part.column];
                    !present.contains(column.name.as_str())
                        && !additions.contains(&(entity_id, column.name.as_str()))
                }) {
                    return Err("인덱스에 필요한 새 열도 함께 선택하세요.".into());
                }
                index_changes.extend(
                    indexes::build(
                        entity,
                        &metadata,
                        ENGINE,
                        engine_dialect(ENGINE),
                        std::iter::once(desired),
                    )?
                    .into_iter()
                    .map(|index| index.sql),
                );
            }
            ModelDdlChange::DropIndex {
                name: ref index_name,
                ..
            } => {
                if !selected_indexes.insert((entity_id, index_name.to_lowercase())) {
                    return Err("같은 인덱스를 한 번만 선택하세요.".into());
                }
                index_changes.push(drop_index(&name, index_name, live, coverage)?);
            }
            ModelDdlChange::CreateTable { .. } => unreachable!(),
        }
    }
    let columns = if add.is_empty() {
        Vec::new()
    } else {
        model_ddl_steps(document, ENGINE, &add)?
    };
    let database = tsql::literal(&baseline.database);
    let guard = format!("IF CONVERT(varbinary(256), DB_NAME()) <> CONVERT(varbinary(256), {database})\n    THROW 50001, N'비교한 SQL Server 데이터베이스에서 실행하세요.', 1;");
    let (lock_tables, guards): (Vec<_>, Vec<_>) = guards
        .into_values()
        .map(|guard| (guard.table, guard.sql))
        .unzip();
    let statements = std::iter::once(guard)
        .chain(guards)
        .chain(create)
        .chain(
            columns
                .into_iter()
                .map(|step| tsql::execute(&step.sql(ENGINE))),
        )
        .chain(defaults)
        .chain(index_changes)
        .chain(finish)
        .collect();
    Ok(Plan {
        objects: objects.into_iter().collect(),
        lock_tables,
        statements,
    })
}

fn entity_for<'a>(entities: &HashMap<Uuid, &'a ModelEntity>, id: Uuid) -> Result<&'a ModelEntity> {
    entities
        .get(&id)
        .copied()
        .ok_or_else(|| "변경할 모델의 테이블을 찾을 수 없습니다.".into())
}

fn model_column(entity: &ModelEntity, id: Uuid) -> Result<&ModelColumn> {
    entity
        .columns
        .iter()
        .find(|column| column.id == id)
        .ok_or_else(|| "변경할 모델의 열을 찾을 수 없습니다.".into())
}

fn model_index(entity: &ModelEntity, id: Uuid) -> Result<&crate::schema_model::ModelIndex> {
    entity
        .indexes
        .iter()
        .find(|index| index.id == id)
        .ok_or_else(|| "변경할 모델의 인덱스를 찾을 수 없습니다.".into())
}

fn add_guard(guards: &mut BTreeMap<i32, Guard>, table: &SqlServerDiagramTable) -> Result<()> {
    let coverage = table
        .coverage
        .as_ref()
        .filter(|coverage| !coverage.modified.is_empty())
        .ok_or("SQL Server 테이블의 변경 시점을 확인할 수 없습니다.")?;
    guards.entry(table.id).or_insert_with(|| {
        let qualified = format!("{}.{}", ident(&table.source.schema), ident(&table.source.name));
        let name = tsql::literal(&qualified);
        let modified = tsql::literal(&coverage.modified);
        let changed = tsql::literal(&format!("{qualified} 구조가 달라졌습니다. 다시 비교하세요."));
        let sql = format!("IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE object_id = OBJECT_ID({name}, N'U')\n    AND object_id = {} AND CONVERT(nvarchar(30), modify_date, 126) = {modified})\n    THROW 50002, {changed}, 1;", table.id);
        Guard { table: qualified, sql }
    });
    Ok(())
}

fn compare_type(value: &str) -> String {
    if value.contains('.') {
        return value.trim().into();
    }
    let (base, args) = value
        .trim()
        .split_once('(')
        .map_or((value.trim(), ""), |(base, args)| (base.trim(), args));
    let base = base
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    let base = match base.as_str() {
        "integer" => "int",
        "numeric" | "dec" => "decimal",
        "timestamp" => "rowversion",
        "double precision" => "float",
        kind => kind,
    };
    let args = args
        .trim_end_matches(')')
        .split_whitespace()
        .collect::<String>()
        .to_ascii_lowercase();
    match (base, args.as_str()) {
        ("float", "" | "53") => "float".into(),
        ("float", value)
            if value
                .parse::<u8>()
                .is_ok_and(|bits| (1..=53).contains(&bits)) =>
        {
            if value.parse::<u8>().is_ok_and(|bits| bits <= 24) {
                "real"
            } else {
                "float"
            }
            .into()
        }
        ("decimal", "") => "decimal(18,0)".into(),
        ("decimal", value) if !value.contains(',') => format!("decimal({value},0)"),
        ("char" | "varchar" | "nchar" | "nvarchar" | "binary" | "varbinary", "") => {
            format!("{base}(1)")
        }
        ("time" | "datetime2" | "datetimeoffset", "") => format!("{base}(7)"),
        (_, "") => base.into(),
        _ => format!("{base}({args})"),
    }
}

fn validate_existing_key(
    table: &SqlServerDiagramTable,
    columns: &[&ModelColumn],
    entity: Uuid,
    changed: &HashSet<(Uuid, &str)>,
) -> Result<()> {
    let right_columns = columns.iter().all(|column| {
        table.table.columns.iter().any(|actual| {
            actual.name == column.name
                && compare_type(&actual.declared_type) == compare_type(&column.data_type)
        })
    });
    let mut primary: Vec<_> = table
        .table
        .columns
        .iter()
        .filter(|column| column.primary_key_position > 0)
        .collect();
    primary.sort_by_key(|column| column.primary_key_position);
    let same_key = |actual: &[String]| {
        actual
            .iter()
            .map(String::as_str)
            .eq(columns.iter().map(|column| column.name.as_str()))
    };
    let key = primary.iter().map(|column| column.name.as_str()).eq(columns.iter().map(|column| column.name.as_str()))
        || table.table.constraints.iter().any(|constraint| matches!(constraint, DdlConstraint::Unique { columns, .. } if same_key(columns)))
        || table.table.indexes.iter().any(|index| index.unique && index.where_sql.is_none()
            && !changed.contains(&(entity, index.name.as_str()))
            && index.columns.iter().map(|part| part.column.as_str()).eq(columns.iter().map(|column| column.name.as_str())));
    if !right_columns || !key {
        return Err(
            "SQL Server 참조 테이블의 실제 자료형과 기본 키 또는 UNIQUE 키 순서를 확인하세요."
                .into(),
        );
    }
    Ok(())
}

fn default_statements(
    name: &str,
    desired: &ModelColumn,
    live: &SqlServerDiagramTable,
    coverage: &ComparisonCoverage,
) -> Result<Vec<String>> {
    let previous = live
        .table
        .columns
        .iter()
        .find(|column| column.name == desired.name)
        .ok_or("기본값을 변경할 기존 SQL Server 열을 찾을 수 없습니다.")?;
    if !valid_identifier(&desired.name)
        || desired.identity.is_some()
        || !coverage.ordinary_column_names.contains(&desired.name)
        || previous
            .default_sql
            .as_ref()
            .is_some_and(|value| value.chars().count() > crate::schema_model::DEFAULT_SQL_LIMIT)
        || compare_type(&desired.data_type) != compare_type(&previous.declared_type)
        || previous.not_null != (desired.required || desired.primary_key)
        || (previous.primary_key_position > 0) != desired.primary_key
    {
        return Err(
            "자료형과 키가 같고 정의를 확인할 수 있는 일반 열의 기본값을 선택하세요.".into(),
        );
    }
    let old = coverage.default_constraints.get(&desired.name);
    if previous.default_sql.is_some() != old.is_some()
        || old.is_some_and(|name| !valid_identifier(name))
    {
        return Err("SQL Server 기본값 제약의 이름을 확인할 수 없습니다.".into());
    }
    let mut statements = Vec::new();
    if let Some(old) = old {
        statements.push(tsql::execute(&format!(
            "ALTER TABLE {name} DROP CONSTRAINT {};",
            ident(old)
        )));
    }
    if let Some(value) = &desired.default_sql {
        let expression = check_expression(value, ENGINE, engine_dialect(ENGINE))
            .ok_or("SQL Server 기본값에 SQL 표현식 하나를 입력하세요.")?;
        let constraint = old.map_or_else(String::new, |old| format!("CONSTRAINT {} ", ident(old)));
        statements.push(tsql::execute(&format!(
            "ALTER TABLE {name} ADD {constraint}DEFAULT ({expression}) FOR {};",
            ident(&desired.name)
        )));
    }
    if statements.is_empty() {
        return Err("선택한 SQL Server 열에 변경할 기본값이 없습니다.".into());
    }
    Ok(statements)
}

fn drop_index(
    table: &str,
    name: &str,
    live: &SqlServerDiagramTable,
    coverage: &ComparisonCoverage,
) -> Result<String> {
    if !valid_identifier(name)
        || coverage
            .protected_index_names
            .iter()
            .any(|protected| protected == name)
        || !live.table.indexes.iter().any(|index| index.name == name)
    {
        return Err("기본 키·제약·외래 키에서 사용하거나 세부 옵션을 확인할 수 없는 SQL Server 인덱스는 교체하거나 삭제할 수 없습니다.".into());
    }
    Ok(tsql::execute(&format!(
        "DROP INDEX {} ON {table};",
        ident(name)
    )))
}

pub(crate) fn verify(
    document: &ModelDefinition,
    changes: &[ModelDdlChange],
    after: &SqlServerModelBaseline,
) -> Result<()> {
    let entities: HashMap<_, _> = document
        .entities
        .iter()
        .map(|entity| (entity.id, entity))
        .collect();
    let tables: HashMap<_, _> = after
        .tables
        .iter()
        .map(|table| {
            (
                (table.source.schema.as_str(), table.source.name.as_str()),
                table,
            )
        })
        .collect();
    for change in changes {
        let entity = entity_for(&entities, change_entity(change))?;
        let (schema, name) = tsql::qualified_table(entity)?;
        let mismatch = || format!("{name}의 적용 결과를 카탈로그에서 확인하지 못했습니다.");
        let table = tables
            .get(&(schema, entity.name.as_str()))
            .ok_or_else(mismatch)?;
        let coverage = table
            .coverage
            .as_ref()
            .filter(|coverage| coverage.definition_visible)
            .ok_or_else(mismatch)?;
        let verified = match *change {
            ModelDdlChange::CreateTable { .. } => {
                verify_created_table(document, &entities, &tables, entity, table)?
            }
            ModelDdlChange::AddColumn { column, .. }
            | ModelDdlChange::ChangeDefault { column, .. } => {
                let expected = model_column(entity, column)?;
                table
                    .table
                    .columns
                    .iter()
                    .find(|actual| actual.name == expected.name)
                    .is_some_and(|actual| {
                        column_matches(actual, expected)
                            && coverage.default_constraints.contains_key(&actual.name)
                                == expected.default_sql.is_some()
                    })
            }
            ModelDdlChange::SetIndex { index, .. } => {
                index_matches(&table.table, entity, model_index(entity, index)?)
            }
            ModelDdlChange::DropIndex { ref name, .. } => {
                !coverage.occupied_index_names.contains(name)
            }
        };
        if !verified {
            return Err(mismatch());
        }
    }
    Ok(())
}

fn change_entity(change: &ModelDdlChange) -> Uuid {
    match *change {
        ModelDdlChange::CreateTable { entity }
        | ModelDdlChange::AddColumn { entity, .. }
        | ModelDdlChange::ChangeDefault { entity, .. }
        | ModelDdlChange::SetIndex { entity, .. }
        | ModelDdlChange::DropIndex { entity, .. } => entity,
    }
}

fn column_matches(actual: &DiagramColumn, expected: &ModelColumn) -> bool {
    // SQL Server qualifies user-defined types and supplies built-in type arguments.
    let actual_type = unquote_type(&actual.declared_type);
    let expected_type = unquote_type(&expected.data_type);
    let unqualified_type = !expected_type.contains('.')
        && actual_type
            .rsplit_once('.')
            .is_some_and(|(_, name)| name == expected_type);
    (actual_type == expected_type || unqualified_type)
        && actual.not_null
            == (expected.required || expected.primary_key || expected.identity.is_some())
        && actual.identity == expected.identity
        && (actual.primary_key_position > 0) == expected.primary_key
        && actual.default_sql.is_some() == expected.default_sql.is_some()
}

fn unquote_type(value: &str) -> String {
    use sqlparser::ast::DataType;
    use sqlparser::parser::Parser;

    let dialect = engine_dialect(ENGINE);
    if !value.contains('(') && (value.contains('.') || value.starts_with('[')) {
        if let Some(DataType::Custom(name, _)) =
            super::fragment(dialect, value, Parser::parse_data_type)
        {
            return name
                .0
                .iter()
                .map(|part| {
                    part.as_ident()
                        .map(|value| value.value.as_str())
                        .unwrap_or("")
                })
                .collect::<Vec<_>>()
                .join(".");
        }
    }
    compare_type(value)
}

fn index_matches(actual: &DiagramTable, entity: &ModelEntity, expected: &ModelIndex) -> bool {
    actual.indexes.iter().any(|index| {
        index.name == expected.name
            && index.unique == expected.unique
            && index.where_sql.is_some() == expected.where_sql.is_some()
            && index
                .columns
                .iter()
                .map(|column| (column.column.as_str(), column.descending))
                .eq(expected.columns.iter().filter_map(|part| {
                    model_column(entity, part.column)
                        .ok()
                        .map(|column| (column.name.as_str(), part.descending))
                }))
    })
}

fn verify_created_table(
    document: &ModelDefinition,
    entities: &HashMap<Uuid, &ModelEntity>,
    tables: &HashMap<(&str, &str), &SqlServerDiagramTable>,
    entity: &ModelEntity,
    actual: &SqlServerDiagramTable,
) -> Result<bool> {
    let desired = table_metadata(entity, ENGINE)?;
    let table = &actual.table;
    if table.columns.len() != entity.columns.len()
        || !table
            .columns
            .iter()
            .zip(&entity.columns)
            .all(|(actual, expected)| {
                actual.name == expected.name
                    && column_matches(actual, expected)
                    && actual.comment == expected.comment
                    && actual.primary_key_position
                        == desired
                            .primary
                            .iter()
                            .position(|column| column.id == expected.id)
                            .map_or(0, |position| position as i64 + 1)
            })
        || entity
            .primary_key_name
            .as_ref()
            .is_some_and(|name| Some(name) != table.primary_key_name.as_ref())
        || table.constraints.len() != entity.constraints.len()
        || !entity.constraints.iter().all(|expected| {
            table
                .constraints
                .iter()
                .any(|actual| match (actual, expected) {
                    (
                        DdlConstraint::Unique { name, columns },
                        ModelTableConstraint::Unique {
                            name: expected_name,
                            columns: expected,
                            ..
                        },
                    ) => {
                        expected_name
                            .as_ref()
                            .is_none_or(|expected| Some(expected) == name.as_ref())
                            && columns
                                .iter()
                                .map(String::as_str)
                                .eq(expected.iter().map(|id| desired.columns[id].name.as_str()))
                    }
                    (
                        DdlConstraint::Check { name, .. },
                        ModelTableConstraint::Check {
                            name: expected_name,
                            ..
                        },
                    ) => expected_name
                        .as_ref()
                        .is_none_or(|expected| Some(expected) == name.as_ref()),
                    _ => false,
                })
        })
        || table.indexes.len() != entity.indexes.len()
        || !entity
            .indexes
            .iter()
            .all(|index| index_matches(table, entity, index))
    {
        return Ok(false);
    }
    let mut remaining = table.foreign_keys.len();
    for relation in document
        .relationships
        .iter()
        .filter(|relation| relation.source == entity.id)
    {
        let target_entity = entity_for(entities, relation.target)?;
        let target = table_metadata(target_entity, ENGINE)?;
        let Some(target_live) = tables.get(&(target.schema, target_entity.name.as_str())) else {
            return Ok(false);
        };
        let (from, to) = foreign_key_columns(&desired, &target, relation, ENGINE)?;
        let matches = table
            .foreign_keys
            .iter()
            .filter(|row| row.sequence == 0)
            .any(|first| {
                first.target_table == target_live.table.name
                    && relation
                        .name
                        .as_ref()
                        .is_none_or(|name| Some(name) == first.name.as_ref())
                    && first.on_delete == referential_action(relation.on_delete.as_deref())
                    && first.on_update == referential_action(relation.on_update.as_deref())
                    && table
                        .foreign_keys
                        .iter()
                        .filter(|row| row.id == first.id)
                        .map(|row| (row.from_column.as_str(), row.to_column.as_deref()))
                        .eq(from
                            .iter()
                            .zip(&to)
                            .map(|(from, to)| (from.name.as_str(), Some(to.name.as_str()))))
            });
        if !matches || remaining < from.len() {
            return Ok(false);
        }
        remaining -= from.len();
    }
    Ok(remaining == 0)
}

fn referential_action(action: Option<&str>) -> &str {
    match action {
        None | Some("RESTRICT") => "NO ACTION",
        Some(value) => value,
    }
}

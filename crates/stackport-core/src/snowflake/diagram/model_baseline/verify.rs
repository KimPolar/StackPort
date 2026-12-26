use super::{
    changes::{canonical_type, reference_keys},
    SnowflakeDiagramTable, SnowflakeModelBaseline,
};
use crate::{
    model_ddl::{DdlConstraint, DdlIndex},
    model_ddl_export::snowflake_generation::{SnowflakeDdlEffect as Effect, SnowflakeDdlStep},
    schema_diagram::{DiagramColumn, DiagramTable},
    schema_model::{ModelColumn, ModelEntity, ModelIndex, ModelTableConstraint},
    ForeignKeyInfo, ModelDefinition, Result,
};
use serde::Serialize;
use std::collections::HashMap;
use uuid::Uuid;

const DRIFT: &str = "선택한 변경 외에 Snowflake 스키마나 조회 범위가 달라졌습니다.";
const INCOMPLETE: &str = "변경한 Snowflake 테이블의 전체 정의를 확인할 수 없습니다.";
const COLUMN: &str = "변경한 열의 순서, 자료형 또는 속성이 모델과 일치하는지 확인할 수 없습니다.";
const KEYS: &str = "생성한 테이블의 기본 키, UNIQUE 또는 CHECK 제약 조건을 확인할 수 없습니다.";
const INDEX: &str = "하이브리드 보조 인덱스의 상태와 키 및 INCLUDE 열을 확인할 수 없습니다.";
const FOREIGN: &str = "외래 키의 이름, 참조 열 순서 또는 변경 동작을 확인할 수 없습니다.";

fn same<T: Serialize + ?Sized>(a: &T, b: &T) -> Result<bool> {
    let encode = |value: &T| serde_json::to_vec(value).map_err(|_| INCOMPLETE);
    Ok(encode(a)? == encode(b)?)
}

fn table<'a>(
    snapshot: &'a SnowflakeModelBaseline,
    name: &str,
) -> Option<&'a SnowflakeDiagramTable> {
    snapshot
        .tables
        .iter()
        .find(|entry| entry.source.schema == snapshot.schema && entry.source.name == name)
}

fn complete(snapshot: &SnowflakeModelBaseline, live: &SnowflakeDiagramTable) -> bool {
    snapshot
        .coverage
        .get(&live.id)
        .is_some_and(|scope| scope.complete_definition)
}

// The fingerprint necessarily changes. Compare its catalog inputs, including visible
// neighbors, separately from the one table the statement was meant to change.
fn verify_scope(
    before: &SnowflakeModelBaseline,
    after: &SnowflakeModelBaseline,
    target: &SnowflakeDiagramTable,
    create: bool,
) -> Result<()> {
    let name = &target.source.name;
    let old = before.occupied_names.as_ref().ok_or(INCOMPLETE)?;
    let new = after.occupied_names.as_ref().ok_or(INCOMPLETE)?;
    if before.database != after.database
        || before.schema != after.schema
        || old.contains(name) == create
        || !new.contains(name)
        || new.len() != old.len() + usize::from(create)
        || !old.is_subset(new)
        || after.coverage.len() != before.coverage.len() + usize::from(create)
        || after.tables.len() != before.tables.len() + usize::from(create)
    {
        return Err(DRIFT.into());
    }
    for (id, coverage) in &before.coverage {
        if !same(coverage, after.coverage.get(id).ok_or(DRIFT)?)? {
            return Err(DRIFT.into());
        }
    }
    let mut others = after.tables.iter().filter(|entry| entry.id != target.id);
    for old in before.tables.iter().filter(|entry| entry.id != target.id) {
        let new = others.next().ok_or(DRIFT)?;
        // These flags aren't serialized for the diagram UI.
        if old.ordinary_table != new.ordinary_table
            || old.unknown_checks != new.unknown_checks
            || !same(old, new)?
        {
            return Err(DRIFT.into());
        }
    }
    if others.next().is_some() {
        return Err(DRIFT.into());
    }
    Ok(())
}

pub(super) fn verify_step(
    before: &SnowflakeModelBaseline,
    after: &SnowflakeModelBaseline,
    document: &ModelDefinition,
    step: &SnowflakeDdlStep,
) -> Result<()> {
    let entity = document
        .entities
        .iter()
        .find(|entity| {
            entity.name == step.table
                && entity.schema.as_deref().unwrap_or("PUBLIC") == after.schema
        })
        .ok_or(INCOMPLETE)?;
    let live = table(after, &step.table).ok_or(INCOMPLETE)?;
    if live.hybrid != entity.snowflake_hybrid || !complete(after, live) {
        return Err(INCOMPLETE.into());
    }
    let previous = table(before, &step.table);
    let create = matches!(&step.effect, Effect::CreateTable { .. });
    if previous.is_none() != create {
        return Err(DRIFT.into());
    }
    verify_scope(before, after, live, create)?;
    let actual = &live.table;
    if let Effect::CreateTable { foreign_keys } = &step.effect {
        verify_created_table(entity, actual)?;
        return verify_foreign_keys(
            after,
            document,
            entity,
            &[],
            &actual.foreign_keys,
            foreign_keys,
        );
    }
    let previous = previous.ok_or(DRIFT)?;
    let old = &previous.table;
    if !complete(before, previous)
        || previous.id != live.id
        || previous.hybrid != live.hybrid
        || old.name != actual.name
        || old.primary_key_name != actual.primary_key_name
        || old.constraints != actual.constraints
        || !matches!(&step.effect, Effect::CreateIndex { .. }) && old.indexes != actual.indexes
        || !matches!(&step.effect, Effect::AddForeignKey { .. })
            && old.foreign_keys != actual.foreign_keys
    {
        return Err(DRIFT.into());
    }
    let column_by_id = |id: &Uuid| {
        entity
            .columns
            .iter()
            .find(|field| field.id == *id)
            .ok_or(COLUMN)
    };
    match &step.effect {
        Effect::AddColumn { column } => {
            let expected = column_by_id(column)?;
            let (added, existing) = actual.columns.split_last().ok_or(COLUMN)?;
            if !matches_column(added, expected, 0)
                || old.columns.iter().any(|c| c.name == added.name)
            {
                return Err(COLUMN.into());
            }
            if !same(old.columns.as_slice(), existing)? {
                return Err(DRIFT.into());
            }
        }
        Effect::ChangeComment { column } => {
            let expected = column_by_id(column)?;
            let position = old
                .columns
                .iter()
                .position(|c| c.name == expected.name)
                .ok_or(COLUMN)?;
            let prior = &old.columns[position];
            let current = actual.columns.get(position).ok_or(COLUMN)?;
            if prior.comment == expected.comment || current.comment != expected.comment {
                return Err("열 주석 변경을 확인할 수 없습니다.".into());
            }
            if !same(&old.columns[..position], &actual.columns[..position])?
                || !same(
                    &old.columns[position + 1..],
                    &actual.columns[position + 1..],
                )?
                || prior.name != current.name
                || prior.declared_type != current.declared_type
                || prior.primary_key_position != current.primary_key_position
                || prior.not_null != current.not_null
                || prior.default_sql != current.default_sql
                || prior.identity != current.identity
                || prior.snowflake_identity != current.snowflake_identity
                || prior.has_unmodeled_options != current.has_unmodeled_options
            {
                return Err(DRIFT.into());
            }
        }
        Effect::CreateIndex { index } => {
            let expected = entity
                .indexes
                .iter()
                .find(|i| i.id == *index)
                .ok_or(INDEX)?;
            if !same(&old.columns, &actual.columns)?
                || !actual
                    .indexes
                    .iter()
                    .filter(|i| i.name != expected.name)
                    .eq(&old.indexes)
            {
                return Err(DRIFT.into());
            }
            if actual.indexes.len() != old.indexes.len() + 1
                || !matches_index(&actual.indexes, expected, &column_names(entity))
            {
                return Err(INDEX.into());
            }
        }
        Effect::AddForeignKey { relationship } => {
            if !same(&old.columns, &actual.columns)? {
                return Err(DRIFT.into());
            }
            verify_foreign_keys(
                after,
                document,
                entity,
                &old.foreign_keys,
                &actual.foreign_keys,
                &[*relationship],
            )?;
        }
        Effect::CreateTable { .. } => unreachable!(),
    }
    Ok(())
}

fn matches_column(actual: &DiagramColumn, expected: &ModelColumn, position: i64) -> bool {
    let data_type = canonical_type(&expected.data_type) == canonical_type(&actual.declared_type);
    let numbering = match (&expected.snowflake_identity, &actual.snowflake_identity) {
        (None, None) => expected.identity.is_none(),
        (None, Some(options)) => expected.identity.is_some() && options.numbers() == Some((1, 1)),
        (Some(want), Some(got)) => {
            want.numbers().is_some()
                && want.numbers() == got.numbers()
                && (want.ordered.is_none() || want.ordered == got.ordered)
        }
        _ => false,
    };
    data_type
        && numbering
        && actual.name == expected.name
        && actual.primary_key_position == position
        && actual.not_null == expected.required
        && actual.identity == expected.identity
        && actual.comment == expected.comment
        && actual.default_sql.as_deref().map(str::trim)
            == expected.default_sql.as_deref().map(str::trim)
}

fn column_names(entity: &ModelEntity) -> HashMap<Uuid, &str> {
    entity
        .columns
        .iter()
        .map(|field| (field.id, field.name.as_str()))
        .collect()
}

fn matches_index(indexes: &[DdlIndex], expected: &ModelIndex, names: &HashMap<Uuid, &str>) -> bool {
    let Some(index) = indexes.iter().find(|i| i.name == expected.name) else {
        return false;
    };
    // INDEX_COLUMNS records key sequence, but returns included columns in name order.
    let mut include = expected
        .include
        .iter()
        .filter_map(|id| names.get(id).copied())
        .collect::<Vec<_>>();
    include.sort_unstable();
    let mut actual = index.include.iter().map(String::as_str).collect::<Vec<_>>();
    actual.sort_unstable();
    index.unique == expected.unique
        && index.where_sql == expected.where_sql
        && include.len() == expected.include.len()
        && include == actual
        && index.columns.len() == expected.columns.len()
        && index
            .columns
            .iter()
            .zip(&expected.columns)
            .all(|(part, wanted)| {
                names.get(&wanted.column).copied() == Some(part.column.as_str())
                    && part.descending == wanted.descending
            })
}

fn matches_name(actual: &Option<String>, expected: &Option<String>) -> bool {
    actual.is_some() && (expected.is_none() || actual == expected)
}

fn verify_created_table(entity: &ModelEntity, live: &DiagramTable) -> Result<()> {
    let mut primary: Vec<_> = entity
        .columns
        .iter()
        .filter(|field| field.primary_key)
        .collect();
    primary.sort_by_key(|field| field.primary_key_position.unwrap_or(u32::MAX));
    let positions: HashMap<_, _> = primary
        .iter()
        .enumerate()
        .map(|(i, field)| (field.id, i as i64 + 1))
        .collect();
    if live.columns.len() != entity.columns.len()
        || !live
            .columns
            .iter()
            .zip(&entity.columns)
            .all(|(actual, expected)| {
                matches_column(actual, expected, *positions.get(&expected.id).unwrap_or(&0))
            })
    {
        return Err(COLUMN.into());
    }
    if primary.is_empty() != live.primary_key_name.is_none()
        || !primary.is_empty() && !matches_name(&live.primary_key_name, &entity.primary_key_name)
        || live.constraints.len() != entity.constraints.len()
    {
        return Err(KEYS.into());
    }
    let names = column_names(entity);
    let mut remaining: Vec<_> = live.constraints.iter().collect();
    let mut rules: Vec<_> = entity.constraints.iter().collect();
    // Bind explicit names before matching constraints with server-generated names.
    rules.sort_by_key(|rule| rule.name().is_none());
    for rule in rules {
        let position = remaining
            .iter()
            .position(|actual| match (actual, rule) {
                (
                    DdlConstraint::Unique { name, columns },
                    ModelTableConstraint::Unique {
                        name: wanted,
                        columns: fields,
                        ..
                    },
                ) => {
                    matches_name(name, wanted)
                        && columns
                            .iter()
                            .map(|s| Some(s.as_str()))
                            .eq(fields.iter().map(|id| names.get(id).copied()))
                }
                (
                    DdlConstraint::Check { name, expression },
                    ModelTableConstraint::Check {
                        name: wanted,
                        expression: sql,
                        ..
                    },
                ) => matches_name(name, wanted) && expression.trim() == sql.trim(),
                _ => false,
            })
            .ok_or(KEYS)?;
        remaining.swap_remove(position);
    }
    if entity.indexes.len() != live.indexes.len()
        || !entity
            .indexes
            .iter()
            .all(|index| matches_index(&live.indexes, index, &names))
    {
        return Err(INDEX.into());
    }
    Ok(())
}

fn verify_foreign_keys(
    after: &SnowflakeModelBaseline,
    document: &ModelDefinition,
    source: &ModelEntity,
    old: &[ForeignKeyInfo],
    actual: &[ForeignKeyInfo],
    additions: &[Uuid],
) -> Result<()> {
    let mut remaining: HashMap<_, _> = actual
        .chunk_by(|a, b| a.name == b.name)
        .map(|fields| (fields[0].name.as_deref(), fields))
        .collect();
    // The diagram numbers FK groups in name order. Inserting a key can change every
    // subsequent group ID, but no other attribute of an existing reference.
    for group in old.chunk_by(|a, b| a.name == b.name) {
        let current = remaining.remove(&group[0].name.as_deref()).ok_or(DRIFT)?;
        if group.len() != current.len()
            || !group.iter().zip(current).all(|(prior, now)| {
                prior.sequence == now.sequence
                    && prior.target_table == now.target_table
                    && prior.from_column == now.from_column
                    && prior.to_column == now.to_column
                    && prior.on_delete == now.on_delete
                    && prior.on_update == now.on_update
            })
        {
            return Err(DRIFT.into());
        }
    }
    if remaining.len() != additions.len() {
        return Err(FOREIGN.into());
    }
    let from = column_names(source);
    let mut relations = additions
        .iter()
        .map(|id| {
            document
                .relationships
                .iter()
                .find(|key| key.id == *id && key.source == source.id)
                .ok_or(FOREIGN)
        })
        .collect::<std::result::Result<Vec<_>, _>>()?;
    relations.sort_by_key(|key| key.name.is_none());
    for relation in relations {
        let target = document
            .entities
            .iter()
            .find(|e| e.id == relation.target)
            .ok_or(FOREIGN)?;
        let live = table(after, &target.name).ok_or(FOREIGN)?;
        if target.schema.as_deref().unwrap_or("PUBLIC") != after.schema
            || !complete(after, live)
            || live.hybrid != source.snowflake_hybrid
        {
            return Err(FOREIGN.into());
        }
        let to = column_names(target);
        let mut pairs = HashMap::new();
        let mut requested = Vec::new();
        for pair in &relation.fields {
            let field = *to.get(&pair.target).ok_or(FOREIGN)?;
            requested.push(field);
            pairs.insert(field, *from.get(&pair.source).ok_or(FOREIGN)?);
        }
        // DDL follows the referenced key's order, which can differ from the drawing.
        let keys = reference_keys(live).keys;
        let mut candidates = keys.iter().filter(|key| {
            key.len() == requested.len() && key.iter().all(|name| pairs.contains_key(name.as_str()))
        });
        let ordered = candidates
            .clone()
            .find(|key| key.iter().map(String::as_str).eq(requested.iter().copied()))
            .or_else(|| candidates.next())
            .ok_or(FOREIGN)?;
        let name = remaining
            .iter()
            .find(|(_, group)| {
                matches_name(&group[0].name, &relation.name)
                    && group.len() == ordered.len()
                    && group
                        .iter()
                        .zip(ordered)
                        .enumerate()
                        .all(|(i, (actual, column))| {
                            actual.sequence == i as i64
                                && actual.target_table == live.id
                                && actual.to_column.as_ref() == Some(column)
                                && actual.from_column == pairs[column.as_str()]
                                && actual.on_delete
                                    == relation.on_delete.as_deref().unwrap_or("NO ACTION")
                                && actual.on_update
                                    == relation.on_update.as_deref().unwrap_or("NO ACTION")
                        })
            })
            .map(|(name, _)| *name)
            .ok_or(FOREIGN)?;
        remaining.remove(&name);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        model_ddl::DdlIndexColumn,
        schema_model::{ModelIdentity, SnowflakeIdentity},
        snowflake::diagram::{model_baseline::Coverage, Source},
    };
    use serde_json::json;

    fn document() -> ModelDefinition {
        let entity = Uuid::new_v4();
        let id = Uuid::new_v4();
        let code = Uuid::new_v4();
        let parent = Uuid::new_v4();
        let previous = Uuid::new_v4();
        serde_json::from_value(json!({
            "format":2, "kind":"physical", "name":"Review", "engine":"snowflake",
            "entities":[{"id":entity, "name":"Events", "snowflake_hybrid":true, "primary_key_name":"PK",
                "columns":[
                    {"id":id, "name":"ID", "data_type":"INT", "required":true, "primary_key":true,
                        "identity":"by_default", "snowflake_identity":{"start":"7","increment":"3","ordered":false}},
                    {"id":code, "name":"CODE", "data_type":"VARCHAR(16)", "required":false, "primary_key":false},
                    {"id":parent, "name":"PARENT", "data_type":"NUMBER(38, 0)", "required":false, "primary_key":false},
                    {"id":previous, "name":"PREV", "data_type":"VARCHAR(16)", "required":false, "primary_key":false},
                    {"id":Uuid::new_v4(), "name":"NOTE", "data_type":"VARCHAR(16)", "required":false,
                        "primary_key":false, "comment":"O'Brien"}
                ],
                "indexes":[{"id":Uuid::new_v4(), "name":"IX", "columns":[{"column":parent},{"column":previous}],
                    "include":[id,code]}],
                "constraints":[
                    {"id":Uuid::new_v4(), "kind":"unique", "name":"UQ", "columns":[code,id]},
                    {"id":Uuid::new_v4(), "kind":"check", "expression":"ID > 0"}
                ]
            }],
            "relationships":[{"id":Uuid::new_v4(), "source":entity, "target":entity, "name":"FK",
                "cardinality":"many_to_one", "identifying":false, "optional":true,
                "fields":[{"source":parent,"target":id},{"source":previous,"target":code}]}]
        })).unwrap()
    }

    fn step(effect: Effect) -> SnowflakeDdlStep {
        SnowflakeDdlStep {
            table: "Events".into(),
            sql: String::new(),
            effect,
        }
    }

    fn key(sequence: i64, from: &str, to: &str) -> ForeignKeyInfo {
        ForeignKeyInfo {
            id: 0,
            sequence,
            target_table: "events".into(),
            from_column: from.into(),
            to_column: Some(to.into()),
            on_delete: "NO ACTION".into(),
            on_update: "NO ACTION".into(),
            name: Some("FK".into()),
        }
    }

    fn empty() -> SnowflakeModelBaseline {
        SnowflakeModelBaseline {
            database: "D".into(),
            schema: "PUBLIC".into(),
            occupied_names: Some(Default::default()),
            tables: vec![],
            coverage: Default::default(),
            fingerprint: String::new(),
        }
    }

    fn snapshot() -> SnowflakeModelBaseline {
        let mut baseline = empty();
        let column = |name: &str, declared: &str| DiagramColumn {
            name: name.into(),
            declared_type: declared.into(),
            primary_key_position: i64::from(name == "ID"),
            not_null: name == "ID",
            default_sql: None,
            comment: (name == "NOTE").then(|| "O'Brien".into()),
            has_unmodeled_options: None,
            identity: (name == "ID").then_some(ModelIdentity::ByDefault),
            snowflake_identity: (name == "ID").then(|| SnowflakeIdentity {
                start: "7".into(),
                increment: "3".into(),
                ordered: Some(false),
            }),
        };
        baseline
            .occupied_names
            .as_mut()
            .unwrap()
            .insert("Events".into());
        baseline.coverage.insert(
            "events".into(),
            Coverage {
                table_kind_known: true,
                primary_key_known: true,
                unique_keys_known: true,
                checks_known: true,
                foreign_keys_known: true,
                unconfirmed_foreign_keys: vec![],
                indexes_known: true,
                complete_definition: true,
            },
        );
        baseline.tables.push(SnowflakeDiagramTable {
            id: "events".into(),
            source: Source {
                schema: "PUBLIC".into(),
                name: "Events".into(),
            },
            label: "Events".into(),
            hybrid: true,
            ordinary_table: true,
            unknown_checks: false,
            unmodeled_options: 0,
            table: DiagramTable {
                name: "events".into(),
                primary_key_name: Some("PK".into()),
                columns: vec![
                    column("ID", "NUMBER(38,0)"),
                    column("CODE", "TEXT(16)"),
                    column("PARENT", "NUMBER(38,0)"),
                    column("PREV", "TEXT(16)"),
                    column("NOTE", "TEXT(16)"),
                ],
                foreign_keys: vec![key(0, "PREV", "CODE"), key(1, "PARENT", "ID")],
                constraints: vec![
                    DdlConstraint::Check {
                        name: Some("SYS_CONSTRAINT_A".into()),
                        expression: "ID > 0".into(),
                    },
                    DdlConstraint::Unique {
                        name: Some("UQ".into()),
                        columns: vec!["CODE".into(), "ID".into()],
                    },
                ],
                unmodeled_unique_keys: 0,
                unmodeled_indexes: 0,
                indexes: vec![DdlIndex {
                    name: "IX".into(),
                    unique: false,
                    where_sql: None,
                    include: vec!["CODE".into(), "ID".into()],
                    columns: ["PARENT", "PREV"]
                        .into_iter()
                        .map(|name| DdlIndexColumn {
                            column: name.into(),
                            descending: false,
                        })
                        .collect(),
                }],
            },
        });
        baseline
    }

    #[test]
    fn verifies_created_keys_expressions_and_numbering() {
        let model = document();
        let create = step(Effect::CreateTable {
            foreign_keys: vec![model.relationships[0].id],
        });
        let check = |live: &SnowflakeModelBaseline| verify_step(&empty(), live, &model, &create);
        check(&snapshot()).unwrap();
        let mut live = snapshot();
        live.tables[0].table.primary_key_name = Some("OTHER".into());
        assert_eq!(check(&live).unwrap_err(), KEYS);
        let mut live = snapshot();
        if let DdlConstraint::Check { expression, .. } = &mut live.tables[0].table.constraints[0] {
            *expression = "ID >= 0".into();
        }
        assert_eq!(check(&live).unwrap_err(), KEYS);
        let mut live = snapshot();
        live.tables[0].table.columns[0]
            .snowflake_identity
            .as_mut()
            .unwrap()
            .ordered = Some(true);
        assert_eq!(check(&live).unwrap_err(), COLUMN);
        let mut live = snapshot();
        live.tables[0].table.foreign_keys.swap(0, 1);
        assert_eq!(check(&live).unwrap_err(), FOREIGN);
        let mut live = snapshot();
        live.coverage.get_mut("events").unwrap().complete_definition = false;
        assert_eq!(check(&live).unwrap_err(), INCOMPLETE);
    }

    #[test]
    fn adding_a_key_can_renumber_but_cannot_change_older_keys() {
        let model = document();
        let add = step(Effect::AddForeignKey {
            relationship: model.relationships[0].id,
        });
        let old = ForeignKeyInfo {
            name: Some("Z".into()),
            ..key(0, "PARENT", "ID")
        };
        let mut before = snapshot();
        before.tables[0].table.foreign_keys = vec![old.clone()];
        let mut after = snapshot();
        after.tables[0]
            .table
            .foreign_keys
            .push(ForeignKeyInfo { id: 1, ..old });
        verify_step(&before, &after, &model, &add).unwrap();
        after.tables[0].table.foreign_keys[2].on_delete = "RESTRICT".into();
        assert_eq!(
            verify_step(&before, &after, &model, &add).unwrap_err(),
            DRIFT
        );
    }

    #[test]
    fn checks_column_and_comment_deltas_against_existing_catalog() {
        let model = document();
        let column = model.entities[0].columns[4].id;
        let add = step(Effect::AddColumn { column });
        let comment = step(Effect::ChangeComment { column });
        let mut before = snapshot();
        let mut after = snapshot();
        before.tables[0].table.columns.pop();
        verify_step(&before, &after, &model, &add).unwrap();
        after.tables[0].table.columns[4].declared_type = "TEXT(17)".into();
        assert_eq!(
            verify_step(&before, &after, &model, &add).unwrap_err(),
            COLUMN
        );
        let mut before = snapshot();
        let mut after = snapshot();
        before.tables[0].table.columns[4].comment = None;
        verify_step(&before, &after, &model, &comment).unwrap();
        assert!(verify_step(&after, &after, &model, &comment).is_err());
        after.tables[0].table.columns[4].default_sql = Some("'unrelated'".into());
        assert_eq!(
            verify_step(&before, &after, &model, &comment).unwrap_err(),
            DRIFT
        );
        let mut after = snapshot();
        after
            .occupied_names
            .as_mut()
            .unwrap()
            .insert("ConcurrentView".into());
        assert_eq!(
            verify_step(&before, &after, &model, &comment).unwrap_err(),
            DRIFT
        );
    }

    #[test]
    fn an_unrelated_schema_neighbor_is_still_part_of_the_review() {
        let model = document();
        let add = step(Effect::AddColumn {
            column: model.entities[0].columns[4].id,
        });
        let mut before = snapshot();
        let mut after = snapshot();
        before.tables[0].table.columns.pop();
        for baseline in [&mut before, &mut after] {
            let mut neighbor = snapshot().tables.remove(0);
            neighbor.source.schema = "Other".into();
            neighbor.id = "other_events".into();
            neighbor.table.name = neighbor.id.clone();
            neighbor.table.foreign_keys.clear();
            baseline.tables.push(neighbor);
        }
        verify_step(&before, &after, &model, &add).unwrap();
        after.tables[1].table.columns[0].not_null = false;
        assert_eq!(
            verify_step(&before, &after, &model, &add).unwrap_err(),
            DRIFT
        );
    }

    #[test]
    fn index_requires_exact_key_order_and_included_set() {
        let model = document();
        let add = step(Effect::CreateIndex {
            index: model.entities[0].indexes[0].id,
        });
        let mut before = snapshot();
        before.tables[0].table.indexes.clear();
        let mut after = snapshot();
        verify_step(&before, &after, &model, &add).unwrap();
        after.tables[0].table.indexes[0].columns.reverse();
        assert_eq!(
            verify_step(&before, &after, &model, &add).unwrap_err(),
            INDEX
        );
        let mut after = snapshot();
        after.tables[0].table.indexes[0].include.pop();
        assert_eq!(
            verify_step(&before, &after, &model, &add).unwrap_err(),
            INDEX
        );
    }
}

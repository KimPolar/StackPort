use super::{
    create_statement, creation_order, identifier, validate_foreign_key, ExistingSnowflakeTable,
    SnowflakeDdlEffect, SnowflakeDdlStep,
};
use crate::{
    model_ddl_export::{
        create_table, engine_dialect, foreign_key_columns, foreign_key_sql, quoted, table_metadata,
        Table,
    },
    schema_model::ModelEntity,
    ModelDefinition, ModelEngine, Result,
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

fn existing_target<'a>(
    entity: &'a ModelEntity,
    existing: &HashMap<&str, ExistingSnowflakeTable>,
) -> Result<Table<'a>> {
    let mut table = table_metadata(entity, ModelEngine::Snowflake)?;
    let target = existing.get(entity.name.as_str()).ok_or_else(|| {
        format!(
            "참조 대상 {}을 비교 범위에서 확인하거나 생성 항목에 포함하세요.",
            table.name
        )
    })?;
    if target.hybrid != entity.snowflake_hybrid {
        return Err(format!(
            "참조 대상 {}의 테이블 종류가 모델과 다릅니다.",
            table.name
        ));
    }
    // A draft can add or reorder keys. Only complete keys from the current catalog qualify.
    let columns: HashMap<_, _> = entity
        .columns
        .iter()
        .map(|c| (c.name.as_str(), c.id))
        .collect();
    table.keys = target
        .keys
        .iter()
        .filter_map(|key| {
            key.iter()
                .map(|name| columns.get(name.as_str()).copied())
                .collect::<Option<Vec<_>>>()
        })
        .collect();
    Ok(table)
}

pub(crate) fn selected_creations(
    document: &ModelDefinition,
    database: &str,
    schema: &str,
    selected: &HashSet<Uuid>,
    existing: &HashMap<&str, ExistingSnowflakeTable>,
) -> Result<Vec<SnowflakeDdlStep>> {
    if selected.is_empty() {
        return Ok(Vec::new());
    }
    identifier(database, "대상 데이터베이스")?;
    let database = quoted(database);
    let engine = ModelEngine::Snowflake;
    let relations: Vec<_> = document
        .relationships
        .iter()
        .filter(|relation| selected.contains(&relation.source))
        .collect();
    let targets: HashSet<_> = relations.iter().map(|relation| relation.target).collect();
    let entities: Vec<_> = document
        .entities
        .iter()
        .filter(|entity| selected.contains(&entity.id) || targets.contains(&entity.id))
        .collect();
    let mut positions = HashMap::new();
    let mut names = HashSet::new();
    let mut tables = Vec::new();
    for entity in &entities {
        if entity.schema.as_deref().unwrap_or("PUBLIC") != schema {
            return Err(format!(
                "생성할 테이블과 참조 대상은 비교한 {} 스키마에 있어야 합니다.",
                quoted(schema)
            ));
        }
        if !names.insert(&entity.name) {
            return Err(format!(
                "출력 스키마에서 {} 이름이 중복됩니다.",
                quoted(&entity.name)
            ));
        }
        let mut table = if selected.contains(&entity.id) {
            if existing.contains_key(entity.name.as_str()) {
                return Err(format!("{} 테이블이 이미 있습니다.", quoted(&entity.name)));
            }
            create_table(entity, engine, engine_dialect(engine))?
        } else {
            existing_target(entity, existing)?
        };
        table.name = format!("{database}.{}", table.name);
        positions.insert(entity.id, tables.len());
        tables.push(table);
    }
    if !selected.iter().all(|id| positions.contains_key(id)) {
        return Err("생성할 Snowflake 테이블을 찾을 수 없습니다.".into());
    }
    let dependencies: Vec<_> = relations
        .iter()
        .map(|relation| (positions[&relation.source], positions[&relation.target]))
        .collect();
    let (order, ranks) = creation_order(&dependencies, tables.len());
    let mut inline = vec![Vec::new(); tables.len()];
    let mut deferred = Vec::new();
    for (relation, (source, target)) in relations.into_iter().zip(dependencies) {
        let from_table = &tables[source];
        let to_table = &tables[target];
        let label = format!("{} → {}", from_table.name, to_table.name);
        validate_foreign_key(&label, entities[source], entities[target], relation)?;
        let (from, to) = foreign_key_columns(from_table, to_table, relation, engine)?;
        let definition = foreign_key_sql(from_table, &to_table.name, relation, &from, &to, engine)?;
        if ranks[target] <= ranks[source] {
            tables[source].definitions.push(definition);
            inline[source].push(relation.id);
        } else {
            deferred.push(SnowflakeDdlStep {
                table: entities[source].name.clone(),
                sql: format!("ALTER TABLE {} ADD {definition};", from_table.name),
                effect: SnowflakeDdlEffect::AddForeignKey {
                    relationship: relation.id,
                },
            });
        }
    }
    let mut statements = Vec::new();
    for index in order {
        if selected.contains(&entities[index].id) {
            statements.push(SnowflakeDdlStep {
                table: entities[index].name.clone(),
                sql: create_statement(&tables[index], entities[index].snowflake_hybrid),
                effect: SnowflakeDdlEffect::CreateTable {
                    foreign_keys: std::mem::take(&mut inline[index]),
                },
            });
        }
    }
    statements.extend(deferred);
    Ok(statements)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_ddl_export::snowflake_generation::index_sql;
    use serde_json::json;

    fn model(hybrid: bool, cycle: bool) -> ModelDefinition {
        let child = Uuid::new_v4();
        let parent = Uuid::new_v4();
        let id = Uuid::new_v4();
        let account = Uuid::new_v4();
        let zone = Uuid::new_v4();
        let number = Uuid::new_v4();
        let region = Uuid::new_v4();
        let column = |id, name, primary| {
            json!({
                "id":id, "name":name, "data_type":"NUMBER", "required":true, "primary_key":primary
            })
        };
        let mut reference = column(account, "Account", false);
        reference["comment"] = json!("O'Brien");
        let mut relationships = vec![json!({
            "id":Uuid::new_v4(), "source":child,"target":parent, "name":"FK",
            "cardinality":"many_to_one","identifying":false,"optional":false,
            "fields":[{"source":zone,"target":region},{"source":account,"target":number}]
        })];
        if cycle {
            relationships.push(json!({
                "id":Uuid::new_v4(), "source":parent,"target":child,
                "cardinality":"many_to_one","identifying":false,"optional":false,
                "fields":[{"source":number,"target":id}]
            }));
        }
        let indexes = if hybrid {
            vec![
                json!({"id":Uuid::new_v4(),"name":"IX","columns":[{"column":account}],"include":[zone]}),
            ]
        } else {
            Vec::new()
        };
        let document: ModelDefinition = serde_json::from_value(json!({
            "format":2,"kind":"physical","name":"Changes","engine":"snowflake",
            "entities":[
                {"id":child,"name":"Child","snowflake_hybrid":hybrid,"indexes":indexes,
                    "columns":[column(id,"ID",true),reference,column(zone,"Zone",false)]},
                {"id":parent,"name":"Parent","schema":"PUBLIC","snowflake_hybrid":hybrid,
                    "columns":[column(number,"Number",true),column(region,"Region",true)]}
            ],
            "relationships":relationships
        }))
        .unwrap();
        document.encode(false).unwrap();
        document
    }

    #[test]
    fn selected_tables_are_qualified_and_only_forward_cycle_edges_are_deferred() {
        let document = model(true, false);
        let selected = document.entities.iter().map(|entity| entity.id).collect();
        let steps =
            selected_creations(&document, "D\"B", "PUBLIC", &selected, &HashMap::new()).unwrap();
        assert_eq!(steps.len(), 2);
        for step in &steps {
            step.validate_for_apply().unwrap();
        }
        assert_eq!(steps[0].table, "Parent");
        assert_eq!(steps[1].table, "Child");
        assert_eq!(
            steps[1].effect,
            SnowflakeDdlEffect::CreateTable {
                foreign_keys: vec![document.relationships[0].id]
            }
        );
        assert!(steps[0]
            .sql
            .starts_with("CREATE HYBRID TABLE \"D\"\"B\".\"PUBLIC\".\"Parent\""));
        assert!(steps[1].sql.contains("FOREIGN KEY (\"Account\", \"Zone\") REFERENCES \"D\"\"B\".\"PUBLIC\".\"Parent\" (\"Number\", \"Region\")"));
        assert!(steps[1].sql.contains("COMMENT 'O''Brien'"));
        assert!(steps[1]
            .sql
            .contains("INDEX \"IX\" (\"Account\") INCLUDE (\"Zone\")"));

        let cycle = model(false, true);
        let selected = cycle.entities.iter().map(|entity| entity.id).collect();
        let steps = selected_creations(&cycle, "DB", "PUBLIC", &selected, &HashMap::new()).unwrap();
        assert_eq!(steps.len(), 3);
        for step in &steps {
            step.validate_for_apply().unwrap();
        }
        assert_eq!(
            steps[0].effect,
            SnowflakeDdlEffect::CreateTable {
                foreign_keys: vec![]
            }
        );
        assert_eq!(
            steps[1].effect,
            SnowflakeDdlEffect::CreateTable {
                foreign_keys: vec![cycle.relationships[1].id]
            }
        );
        assert_eq!(
            steps[2].effect,
            SnowflakeDdlEffect::AddForeignKey {
                relationship: cycle.relationships[0].id
            }
        );
        assert_eq!(steps[2].table, "Child");
        assert!(steps[0]
            .sql
            .starts_with("CREATE TABLE \"DB\".\"PUBLIC\".\"Child\""));
        assert!(steps[1]
            .sql
            .contains("REFERENCES \"DB\".\"PUBLIC\".\"Child\""));
        assert!(steps[2]
            .sql
            .starts_with("ALTER TABLE \"DB\".\"PUBLIC\".\"Child\" ADD CONSTRAINT \"FK\""));
    }

    #[test]
    fn referenced_tables_require_confirmed_keys_in_the_selected_schema() {
        let mut document = model(false, false);
        let selected = HashSet::from([document.entities[0].id]);
        let mut live = HashMap::new();
        let generate = |document: &ModelDefinition,
                        live: &HashMap<&str, ExistingSnowflakeTable>| {
            selected_creations(document, "DB", "PUBLIC", &selected, live)
        };
        assert!(generate(&document, &live).is_err());
        live.insert(
            "Parent",
            ExistingSnowflakeTable {
                hybrid: false,
                keys: vec![vec!["Number".into()]],
            },
        );
        assert!(generate(&document, &live).is_err());
        live.get_mut("Parent").unwrap().keys = vec![vec!["Region".into(), "Number".into()]];
        let steps = generate(&document, &live).unwrap();
        assert_eq!(steps.len(), 1);
        assert!(steps[0].sql.contains("FOREIGN KEY (\"Zone\", \"Account\") REFERENCES \"DB\".\"PUBLIC\".\"Parent\" (\"Region\", \"Number\")"));
        live.get_mut("Parent").unwrap().hybrid = true;
        assert!(generate(&document, &live).is_err());
        live.get_mut("Parent").unwrap().hybrid = false;
        document.entities[1].schema = Some("Elsewhere".into());
        assert!(generate(&document, &live).is_err());
    }

    #[test]
    fn hybrid_index_columns_are_checked_for_inline_and_standalone_sql() {
        let mut document = model(true, false);
        let child = &document.entities[0];
        let selected = document.entities.iter().map(|entity| entity.id).collect();
        let index = |entity: &ModelEntity| {
            index_sql(
                entity,
                &entity.indexes[0],
                "IX",
                "\"DB\".\"PUBLIC\".\"Child\"",
            )
        };
        assert_eq!(
            index(child).unwrap(),
            "CREATE INDEX \"IX\" ON \"DB\".\"PUBLIC\".\"Child\" (\"Account\") INCLUDE (\"Zone\");"
        );
        for (position, declared) in [
            (1, "timestamp_tz(9)"),
            (1, "VECTOR(FLOAT, 3)"),
            (2, "GEOGRAPHY"),
            (2, "VARIANT"),
        ] {
            document.entities[0].columns[position].data_type = declared.into();
            assert!(index(&document.entities[0]).is_err());
            assert!(
                selected_creations(&document, "DB", "PUBLIC", &selected, &HashMap::new()).is_err()
            );
            document.entities[0].columns[position].data_type = "NUMBER".into();
        }
        let mut duplicate = serde_json::to_value(&document.entities[0].indexes[0]).unwrap();
        duplicate["id"] = json!(Uuid::new_v4());
        duplicate["name"] = json!("IX2");
        document.entities[0]
            .indexes
            .push(serde_json::from_value(duplicate).unwrap());
        assert!(selected_creations(&document, "DB", "PUBLIC", &selected, &HashMap::new()).is_err());
    }
}

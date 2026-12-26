use super::*;
use crate::snowflake::diagram::{model_baseline::Coverage, Source};
use serde_json::json;
use SnowflakeModelChange::*;

fn snapshot() -> SnowflakeModelBaseline {
    let table = SnowflakeDiagramTable {
        id: "events".into(),
        source: Source {
            schema: "PUBLIC".into(),
            name: "Events".into(),
        },
        label: "Events".into(),
        hybrid: true,
        unmodeled_options: 0,
        ordinary_table: true,
        unknown_checks: false,
        table: DiagramTable {
            name: "events".into(),
            columns: vec![DiagramColumn {
                name: "ID".into(),
                declared_type: "NUMBER(38,0)".into(),
                primary_key_position: 1,
                not_null: true,
                default_sql: None,
                comment: Some("기존 열".into()),
                has_unmodeled_options: None,
                identity: None,
                snowflake_identity: None,
            }],
            foreign_keys: vec![],
            primary_key_name: Some("PK_EVENTS".into()),
            constraints: vec![],
            unmodeled_unique_keys: 0,
            indexes: vec![],
            unmodeled_indexes: 0,
        },
    };
    let mut coverage = std::collections::BTreeMap::new();
    coverage.insert(
        table.id.clone(),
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
    SnowflakeModelBaseline {
        database: "D\"B".into(),
        schema: "PUBLIC".into(),
        tables: vec![table],
        coverage,
        occupied_names: Some(["Events".into(), "Summary".into()].into_iter().collect()),
        fingerprint: String::new(),
    }
}

fn draft() -> ModelDefinition {
    let id = Uuid::new_v4();
    let label = Uuid::new_v4();
    serde_json::from_value(json!({
        "format":2, "kind":"physical", "name":"Review", "engine":"snowflake", "relationships":[],
        "entities":[
            {"id":Uuid::new_v4(), "name":"Events", "snowflake_hybrid":true,
             "columns":[
                {"id":id,"name":"ID","data_type":"INT","required":true,"primary_key":true},
                {"id":label,"name":"Dis\"play","data_type":"VARCHAR(16)","required":false,"primary_key":false,"comment":"O'Brien \\ note"}
             ],
             "indexes":[{"id":Uuid::new_v4(),"name":"IX_Label","columns":[{"column":label}],"include":[id]}]},
            {"id":Uuid::new_v4(), "name":"Summary", "columns":[
                {"id":Uuid::new_v4(),"name":"X","data_type":"NUMBER","required":false,"primary_key":false}
             ]}
        ]
    })).unwrap()
}

#[test]
fn selected_columns_precede_dependent_indexes_and_preserve_literals() {
    let baseline = snapshot();
    let model = draft();
    let table = &model.entities[0];
    let entity = table.id;
    let index = table.indexes[0].id;
    let column = table.columns[1].id;
    let add_index = SetIndex {
        entity,
        index,
        replace: false,
    };
    let missing = baseline.change_script(&model, &[add_index]).unwrap_err();
    assert!(missing.contains("새 열도 함께"));
    let sql = baseline
        .change_script(
            &model,
            &[
                SetIndex {
                    entity,
                    index,
                    replace: false,
                },
                AddColumn { entity, column },
                ChangeComment {
                    entity,
                    column: table.columns[0].id,
                },
            ],
        )
        .unwrap();
    assert_eq!(
        sql.lines()
            .filter(|row| !row.is_empty() && !row.starts_with("--"))
            .collect::<Vec<_>>(),
        [
            r#"ALTER TABLE "D""B"."PUBLIC"."Events" ALTER COLUMN "ID" UNSET COMMENT;"#,
            r#"ALTER TABLE "D""B"."PUBLIC"."Events" ADD COLUMN "Dis""play" VARCHAR(16) COMMENT 'O''Brien \\ note';"#,
            r#"CREATE INDEX "IX_Label" ON "D""B"."PUBLIC"."Events" ("Dis""play") INCLUDE ("ID");"#,
        ]
    );
}

#[test]
fn collisions_incomplete_metadata_and_invalid_requests_fail_as_a_whole() {
    let mut baseline = snapshot();
    let mut model = draft();
    let entity = model.entities[0].id;
    let column = model.entities[0].columns[1].id;
    let add = || AddColumn { entity, column };
    let create = CreateTable {
        entity: model.entities[1].id,
    };
    assert!(baseline.change_script(&model, &[add(), create]).is_err());
    assert!(baseline.change_script(&model, &[add(), add()]).is_err());
    assert!(baseline
        .change_script(&model, &[ChangeComment { entity, column }])
        .is_err());
    assert!(baseline
        .change_script(
            &model,
            &[SetIndex {
                entity,
                index: model.entities[0].indexes[0].id,
                replace: true
            }]
        )
        .is_err());
    model.entities[0].columns[1].required = true;
    assert!(baseline.change_script(&model, &[add()]).is_err());
    model.entities[0].columns[1].required = false;
    model.entities[0].columns[1].data_type = "INT; DROP TABLE anything".into();
    assert!(baseline.change_script(&model, &[add()]).is_err());
    model.entities[0].columns[1].data_type = "NUMBER".into();
    model.entities[1].name = "Available".into();
    let create = || CreateTable {
        entity: model.entities[1].id,
    };
    let sql = baseline.change_script(&model, &[create()]).unwrap();
    assert!(sql.contains(r#"CREATE TABLE "D""B"."PUBLIC"."Available""#));
    assert!(!sql.contains("Events"));
    baseline
        .coverage
        .get_mut("events")
        .unwrap()
        .complete_definition = false;
    assert!(baseline.change_script(&model, &[create(), add()]).is_err());
    baseline.occupied_names = None;
    assert!(baseline.change_script(&model, &[create()]).is_err());
}

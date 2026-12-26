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
    let mut steps = baseline
        .change_steps(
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
    for step in &steps {
        assert_eq!(step.table, "Events");
        step.validate_for_apply().unwrap();
    }
    assert_eq!(
        steps[0].effect,
        SnowflakeDdlEffect::ChangeComment {
            column: table.columns[0].id
        }
    );
    assert_eq!(steps[1].effect, SnowflakeDdlEffect::AddColumn { column });
    assert_eq!(steps[2].effect, SnowflakeDdlEffect::CreateIndex { index });
    let sql = SnowflakeModelBaseline::script(&steps).unwrap();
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
    steps[0].sql = steps[0].sql.replace("UNSET COMMENT", "DROP DEFAULT");
    assert!(steps[0].validate_for_apply().is_err());
    steps[1].sql = steps[1].sql.replace("VARCHAR(16)", "VARCHAR(16) NOT NULL");
    assert!(steps[1].validate_for_apply().is_err());
}

#[test]
fn direct_steps_validate_quoted_delimiters_and_reject_extra_operations() {
    let baseline = snapshot();
    let mut model = draft();
    let table = &mut model.entities[1];
    table.name = "New;\"--log".into();
    table.columns[0].name = "A;B".into();
    table.columns[0].data_type = "VARCHAR(32)".into();
    table.columns[0].default_sql = Some("'a;''--b'".into());
    table.columns[0].comment = Some("quoted '; \\ ; /* note */".into());
    let request = [CreateTable { entity: table.id }];
    let mut steps = baseline.change_steps(&model, &request).unwrap();
    let step = &mut steps[0];
    step.validate_for_apply().unwrap();
    assert_eq!(step.table, "New;\"--log");
    let original = step.sql.clone();
    step.sql.push_str(" SELECT 1;");
    assert!(step.validate_for_apply().is_err());
    step.sql = original.replace("CREATE TABLE", "CREATE OR REPLACE TABLE");
    assert!(step.validate_for_apply().is_err());
    step.sql = original.replace("VARCHAR(32)", "VARCHAR(32) /* extra */");
    assert!(step.validate_for_apply().is_err());
    step.sql = original;
    step.table = "Wrong".into();
    assert!(step.validate_for_apply().is_err());
    model.entities[1].columns[0].default_sql = Some("'ok'); SELECT 1; --".into());
    assert!(baseline.change_steps(&model, &request).is_err());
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

#[test]
fn implicit_string_lengths_match_the_rendered_catalog_types() {
    for (model, live) in [
        ("VARCHAR", "TEXT(16777216)"),
        ("VARBINARY", "BINARY(8388608)"),
        ("CHAR", "VARCHAR(1)"),
        ("CHARACTER(16)", "TEXT(16)"),
    ] {
        assert_eq!(canonical_type(model), canonical_type(live));
    }
    assert_ne!(canonical_type("VARCHAR"), canonical_type("TEXT(134217728)"));
    assert_ne!(canonical_type("CHAR"), canonical_type("TEXT(10)"));
}

#[test]
fn blocks_ddl_if_the_expected_result_no_longer_fits_the_catalog() {
    let mut baseline = snapshot();
    let mut document = draft();
    document.entities[1].name = "Extra".into();
    let steps = baseline
        .change_steps(
            &document,
            &[CreateTable {
                entity: document.entities[1].id,
            }],
        )
        .unwrap();
    let occupied = baseline.occupied_names.as_mut().unwrap();
    while occupied.len() < super::super::OBJECT_LIMIT {
        occupied.insert(format!("View{}", occupied.len()));
    }
    assert!(baseline.check_capacity(&document, &steps).is_err());
    baseline.occupied_names.as_mut().unwrap().remove("Summary");
    assert!(baseline.check_capacity(&document, &steps).is_ok());
    let add = baseline
        .change_steps(
            &document,
            &[AddColumn {
                entity: document.entities[0].id,
                column: document.entities[0].columns[1].id,
            }],
        )
        .unwrap();
    baseline.tables[0]
        .table
        .columns
        .resize_with(crate::snowflake::diagram::COLUMN_LIMIT, || DiagramColumn {
            name: "existing".into(),
            declared_type: "NUMBER".into(),
            primary_key_position: 0,
            not_null: false,
            default_sql: None,
            comment: None,
            has_unmodeled_options: None,
            identity: None,
            snowflake_identity: None,
        });
    assert!(baseline.check_capacity(&document, &add).is_err());
    assert!(baseline.check_capacity(&document, &steps).is_err());
    baseline.tables[0].table.columns.pop();
    assert!(baseline.check_capacity(&document, &add).is_ok());
}

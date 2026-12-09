use crate::{
    schema_model::{ModelCardinality, ModelColumn, ModelEntity},
    sql_file::validate_definition,
    ModelDefinition, ModelEngine, Result,
};
use serde::Serialize;
use sqlparser::{
    dialect::{Dialect, PostgreSqlDialect, SQLiteDialect},
    parser::Parser,
    tokenizer::Token,
};
use std::collections::{BTreeSet, HashMap, HashSet};
use uuid::Uuid;

#[derive(Serialize)]
pub struct ModelDdlPreview {
    sql: String,
    schemas: usize,
    tables: Vec<String>,
    foreign_keys: Vec<DdlDependency>,
    warnings: Vec<String>,
}

#[derive(Serialize)]
struct DdlDependency {
    source: String,
    target: String,
    source_columns: Vec<String>,
    target_columns: Vec<String>,
}

struct Table<'a> {
    name: String,
    schema: &'a str,
    columns: HashMap<Uuid, &'a ModelColumn>,
    primary: Vec<&'a ModelColumn>,
    definitions: Vec<String>,
}

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

fn names<'a>(columns: impl IntoIterator<Item = &'a ModelColumn>) -> String {
    columns
        .into_iter()
        .map(|column| quoted(&column.name))
        .collect::<Vec<_>>()
        .join(", ")
}

fn fragment<'a, T>(
    dialect: &'a dyn Dialect,
    text: &str,
    parse: impl FnOnce(&mut Parser<'a>) -> std::result::Result<T, sqlparser::parser::ParserError>,
) -> Option<T> {
    let mut parser = Parser::new(dialect)
        .with_recursion_limit(48)
        .try_with_sql(text)
        .ok()?;
    let value = parse(&mut parser).ok()?;
    (parser.peek_token().token == Token::EOF).then_some(value)
}

fn column_sql(
    column: &ModelColumn,
    table: &str,
    engine: ModelEngine,
    dialect: &dyn Dialect,
) -> Result<String> {
    if engine == ModelEngine::Postgres && column.name.len() > 63 {
        return Err(format!(
            "{table}.{}의 이름은 PostgreSQL에서 63바이트까지 사용할 수 있습니다.",
            quoted(&column.name)
        ));
    }
    let mut sql = quoted(&column.name);
    let declared = column.data_type.trim();
    if !declared.is_empty() || engine == ModelEngine::Postgres {
        let data_type = fragment(dialect, declared, Parser::parse_data_type)
            .ok_or_else(|| format!("{table}.{sql}에 대상 엔진의 자료형을 입력하세요."))?;
        sql.push(' ');
        sql.push_str(&data_type.to_string());
    }
    if column.required {
        sql.push_str(" NOT NULL");
    }
    if let Some(default) = &column.default_sql {
        let value = fragment(dialect, default, Parser::parse_expr).ok_or_else(|| {
            format!(
                "{table}.{}의 기본값 표현식을 확인하세요.",
                quoted(&column.name)
            )
        })?;
        sql.push_str(&format!(" DEFAULT ({value})"));
    }
    Ok(sql)
}

fn create_table<'a>(
    entity: &'a ModelEntity,
    engine: ModelEngine,
    dialect: &dyn Dialect,
) -> Result<Table<'a>> {
    let schema = match engine {
        ModelEngine::Postgres => {
            let schema = entity.schema.as_deref().unwrap_or("public");
            if schema.len() > 63 || entity.name.len() > 63 {
                return Err(format!("{}.{}의 스키마와 테이블 이름은 PostgreSQL에서 각각 63바이트까지 사용할 수 있습니다.", quoted(schema), quoted(&entity.name)));
            }
            schema
        }
        ModelEngine::Sqlite => match entity.schema.as_deref() {
            None => "main",
            Some(schema) if schema.eq_ignore_ascii_case("main") => "main",
            Some(schema) if schema.eq_ignore_ascii_case("temp") => "temp",
            Some(schema) => {
                return Err(format!(
                    "{}.{}의 SQLite 스키마는 main 또는 temp로 지정하세요.",
                    quoted(schema),
                    quoted(&entity.name)
                ))
            }
        },
    };
    let name = format!("{}.{}", quoted(schema), quoted(&entity.name));
    if entity.columns.is_empty() {
        return Err(format!("{name}에 열을 추가하세요."));
    }
    let mut definitions = entity
        .columns
        .iter()
        .map(|column| column_sql(column, &name, engine, dialect))
        .collect::<Result<Vec<_>>>()?;
    let columns = entity
        .columns
        .iter()
        .map(|column| (column.id, column))
        .collect();
    let mut primary: Vec<_> = entity
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .collect();
    primary.sort_by_key(|column| column.primary_key_position.unwrap_or(u32::MAX));
    if !primary.is_empty() {
        definitions.push(format!("PRIMARY KEY ({})", names(primary.iter().copied())));
    }
    Ok(Table {
        name,
        schema,
        columns,
        primary,
        definitions,
    })
}

pub fn preview_schema_model_ddl(
    document: &ModelDefinition,
    engine: ModelEngine,
) -> Result<ModelDdlPreview> {
    document.encode(false)?;
    if document.engine.is_some_and(|source| source != engine) {
        return Err("모델의 원본 DB 엔진을 선택하세요.".into());
    }
    if document.entities.is_empty() {
        return Err("모델에 엔터티를 추가하세요.".into());
    }

    let dialect: &dyn Dialect = match engine {
        ModelEngine::Sqlite => &SQLiteDialect {},
        ModelEngine::Postgres => &PostgreSqlDialect {},
    };
    let mut tables = document
        .entities
        .iter()
        .map(|entity| create_table(entity, engine, dialect))
        .collect::<Result<Vec<_>>>()?;
    let mut seen = HashSet::new();
    let mut schemas = BTreeSet::new();
    for (entity, table) in document.entities.iter().zip(&tables) {
        let name = match engine {
            ModelEngine::Sqlite => entity.name.to_ascii_lowercase(),
            ModelEngine::Postgres => entity.name.clone(),
        };
        if !seen.insert((table.schema, name)) {
            return Err(format!("출력 스키마에서 {} 이름이 중복됩니다.", table.name));
        }
        if engine == ModelEngine::Postgres && table.schema != "public" {
            schemas.insert(table.schema);
        }
    }

    let indexes: HashMap<_, _> = document
        .entities
        .iter()
        .enumerate()
        .map(|(index, entity)| (entity.id, index))
        .collect();
    let mut alter = Vec::new();
    let mut foreign_keys = Vec::new();
    let mut unmapped_cardinality = 0;
    let mut inconsistent_actions = 0;
    for relation in &document.relationships {
        let source_index = indexes[&relation.source];
        let source = &tables[source_index];
        let target = &tables[indexes[&relation.target]];
        let label = format!("{} → {}", source.name, target.name);
        if relation.fields.is_empty() {
            return Err(format!("{label} 관계의 외래 키 열을 연결하세요."));
        }
        if engine == ModelEngine::Sqlite && source.schema != target.schema {
            return Err(format!(
                "{label} 관계의 두 테이블을 같은 SQLite 스키마에 두세요."
            ));
        }
        if relation.fields.len() != target.primary.len()
            || relation
                .fields
                .iter()
                .any(|pair| !target.columns[&pair.target].primary_key)
        {
            return Err(format!(
                "{label} 관계가 대상 테이블의 전체 기본 키를 참조하도록 열을 연결하세요."
            ));
        }
        let from: Vec<_> = relation
            .fields
            .iter()
            .map(|pair| source.columns[&pair.source])
            .collect();
        let to: Vec<_> = relation
            .fields
            .iter()
            .map(|pair| target.columns[&pair.target])
            .collect();
        let unique_source =
            source.primary.len() == from.len() && from.iter().all(|column| column.primary_key);
        if !matches!(
            (relation.cardinality, unique_source),
            (ModelCardinality::OneToOne, true) | (ModelCardinality::ManyToOne, false)
        ) {
            unmapped_cardinality += 1;
        }
        let actions = [&relation.on_delete, &relation.on_update];
        if actions
            .into_iter()
            .flatten()
            .any(|action| action == "SET NULL")
            && from.iter().any(|column| {
                column.required || column.primary_key && engine == ModelEngine::Postgres
            })
        {
            inconsistent_actions += 1;
        }
        let target_name = if engine == ModelEngine::Postgres {
            target.name.clone()
        } else {
            quoted(&document.entities[indexes[&relation.target]].name)
        };
        let mut definition = format!(
            "FOREIGN KEY ({}) REFERENCES {target_name} ({})",
            names(from.iter().copied()),
            names(to.iter().copied())
        );
        if let Some(action) = &relation.on_delete {
            definition.push_str(&format!(" ON DELETE {action}"));
        }
        if let Some(action) = &relation.on_update {
            definition.push_str(&format!(" ON UPDATE {action}"));
        }
        foreign_keys.push(DdlDependency {
            source: source.name.clone(),
            target: target.name.clone(),
            source_columns: from.iter().map(|column| column.name.clone()).collect(),
            target_columns: to.iter().map(|column| column.name.clone()).collect(),
        });
        match engine {
            ModelEngine::Postgres => {
                alter.push(format!("ALTER TABLE {} ADD {definition};", source.name))
            }
            ModelEngine::Sqlite => tables[source_index].definitions.push(definition),
        }
    }

    let mut warnings = Vec::new();
    if unmapped_cardinality > 0 {
        warnings.push(format!("관계 {unmapped_cardinality}개의 카디널리티를 현재 키 구성으로 보장할 수 없습니다. SQL에는 연결된 열의 외래 키를 출력합니다."));
    }
    if inconsistent_actions > 0 {
        warnings.push(format!("외래 키 {inconsistent_actions}개의 SET NULL 동작이 필수 열에 적용되면 실패할 수 있습니다."));
    }
    if engine == ModelEngine::Sqlite && tables.iter().any(|table| table.schema == "temp") {
        warnings.push("temp 스키마에 생성되는 테이블은 SQLite 연결을 닫으면 사라집니다.".into());
    }
    let mut statements = vec![match engine {
        ModelEngine::Sqlite => "PRAGMA foreign_keys = ON;\nBEGIN;".into(),
        ModelEngine::Postgres => "BEGIN;".into(),
    }];
    statements.extend(
        schemas
            .iter()
            .map(|schema| format!("CREATE SCHEMA IF NOT EXISTS {};", quoted(schema))),
    );
    statements.extend(tables.iter().map(|table| {
        format!(
            "CREATE TABLE {} (\n  {}\n);",
            table.name,
            table.definitions.join(",\n  ")
        )
    }));
    statements.extend(alter);
    statements.push("COMMIT;\n".into());
    let sql = statements.join("\n\n");
    validate_definition(&sql)?;
    Ok(ModelDdlPreview {
        sql,
        schemas: schemas.len(),
        tables: tables.into_iter().map(|table| table.name).collect(),
        foreign_keys,
        warnings,
    })
}

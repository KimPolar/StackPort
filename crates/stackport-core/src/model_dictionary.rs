use crate::{
    local_file::write_new_file,
    result_export::formula_prefix,
    schema_document::{Document, DocumentText, TOO_LARGE},
    schema_model::{ModelCardinality, ModelEntity, ModelKind},
    ModelDefinition, ModelEngine, Result, SchemaDocumentFormat,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, fmt::Write};
use uuid::Uuid;

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelDictionaryFormat {
    Markdown,
    Html,
    Csv,
    Pdf,
}

impl ModelDictionaryFormat {
    pub fn extension(self) -> &'static str {
        match self {
            Self::Markdown => "md",
            Self::Html => "html",
            Self::Csv => "csv",
            Self::Pdf => "pdf",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Markdown => "Markdown",
            Self::Html => "HTML",
            Self::Csv => "CSV",
            Self::Pdf => "PDF",
        }
    }
}

#[derive(Serialize)]
pub struct ModelDictionary {
    pub text: String,
    pub entities: usize,
    pub columns: usize,
    pub relationships: usize,
}

fn entity_label(entity: &ModelEntity) -> String {
    let quote = |value: &str| {
        if value.contains(['.', '"']) {
            format!("\"{}\"", value.replace('"', "\"\""))
        } else {
            value.to_owned()
        }
    };
    match &entity.schema {
        Some(schema) => format!("{}.{}", quote(schema), quote(&entity.name)),
        None => quote(&entity.name),
    }
}

fn csv_row(writer: &mut DocumentText, fields: &[&str]) -> std::fmt::Result {
    for (index, field) in fields.iter().enumerate() {
        if index > 0 {
            writer.write_char(',')?;
        }
        writer.write_char('"')?;
        if formula_prefix(field) {
            writer.write_char('\'')?;
        }
        for (index, part) in field.split('"').enumerate() {
            if index > 0 {
                writer.write_str("\"\"")?;
            }
            writer.write_str(part)?;
        }
        writer.write_char('"')?;
    }
    writer.write_str("\r\n")
}

pub fn render_model_dictionary(
    model: &ModelDefinition,
    revision: Option<i64>,
    scope: Option<Uuid>,
    format: ModelDictionaryFormat,
) -> Result<ModelDictionary> {
    model.validate_for_save()?;
    let entities: Vec<_> = model
        .entities
        .iter()
        .filter(|entity| scope.is_none_or(|id| id == entity.id))
        .collect();
    if entities.is_empty() {
        return Err("문서로 만들 엔터티를 찾을 수 없습니다.".into());
    }
    let relationships: Vec<_> = model
        .relationships
        .iter()
        .filter(|relation| scope.is_none_or(|id| relation.source == id || relation.target == id))
        .collect();
    let tables: HashMap<_, _> = model
        .entities
        .iter()
        .map(|entity| {
            let columns: HashMap<_, _> = entity
                .columns
                .iter()
                .map(|column| (column.id, column.name.as_str()))
                .collect();
            (entity.id, (entity_label(entity), columns))
        })
        .collect();
    let version = revision.map_or_else(
        || "편집 중인 초안".into(),
        |number| format!("버전 {number}"),
    );
    let kind = match model.kind {
        ModelKind::Conceptual => "개념 모델",
        ModelKind::Logical => "논리 모델",
        ModelKind::Physical => "물리 모델",
        ModelKind::Hybrid => "하이브리드 모델",
    };
    let engine = match model.engine {
        Some(ModelEngine::Sqlite) => " · SQLite",
        Some(ModelEngine::Postgres) => " · PostgreSQL",
        None => "",
    };
    let columns = entities.iter().map(|entity| entity.columns.len()).sum();
    let mut references: HashMap<_, Vec<String>> = HashMap::new();
    let relationship_rows = relationships
        .iter()
        .map(|relation| {
            let (source_label, source) = &tables[&relation.source];
            let (target_label, target) = &tables[&relation.target];
            let mut mapping = Vec::with_capacity(relation.fields.len());
            for pair in &relation.fields {
                let from = source[&pair.source];
                let to = target[&pair.target];
                mapping.push(format!("{from} → {to}"));
                references
                    .entry((relation.source, pair.source))
                    .or_default()
                    .push(format!("{target_label}.{to}"));
            }
            let cardinality = match relation.cardinality {
                ModelCardinality::OneToOne => "1:1",
                ModelCardinality::OneToMany => "1:N",
                ModelCardinality::ManyToOne => "N:1",
                ModelCardinality::ManyToMany => "N:M",
            };
            [
                relation.name.clone().unwrap_or_default(),
                format!("{source_label} → {target_label}"),
                if mapping.is_empty() {
                    "열 연결 미지정".into()
                } else {
                    mapping.join(", ")
                },
                format!(
                    "{cardinality} · {} · {}",
                    if relation.identifying {
                        "식별"
                    } else {
                        "비식별"
                    },
                    if relation.optional {
                        "선택"
                    } else {
                        "필수"
                    }
                ),
                relation.on_update.clone().unwrap_or_default(),
                relation.on_delete.clone().unwrap_or_default(),
            ]
        })
        .collect::<Vec<_>>();

    let render = || -> std::result::Result<String, std::fmt::Error> {
        let document_format = match format {
            ModelDictionaryFormat::Markdown => SchemaDocumentFormat::Markdown,
            ModelDictionaryFormat::Html | ModelDictionaryFormat::Pdf => SchemaDocumentFormat::Html,
            ModelDictionaryFormat::Csv => {
                let mut out = DocumentText::default();
                out.write_char('\u{feff}')?;
                csv_row(
                    &mut out,
                    &[
                        "모델",
                        "버전",
                        "스키마",
                        "엔터티",
                        "열",
                        "자료형",
                        "필수",
                        "기본값",
                        "기본 키 순서",
                        "참조 열",
                        "주석",
                    ],
                )?;
                for entity in &entities {
                    let primary = primary_positions(entity);
                    for column in &entity.columns {
                        let key = primary
                            .get(&column.id)
                            .map_or_else(String::new, usize::to_string);
                        let refs = references
                            .get(&(entity.id, column.id))
                            .map_or_else(String::new, |targets| targets.join(", "));
                        csv_row(
                            &mut out,
                            &[
                                &model.name,
                                &version,
                                entity.schema.as_deref().unwrap_or_default(),
                                &entity.name,
                                &column.name,
                                &column.data_type,
                                requirement(column.required),
                                column.default_sql.as_deref().unwrap_or_default(),
                                &key,
                                &refs,
                                column.comment.as_deref().unwrap_or_default(),
                            ],
                        )?;
                    }
                }
                return Ok(out.0);
            }
        };
        let metadata = format!(
            "{kind}{engine} · {version} · 엔터티 {}개 · 열 {columns}개 · 관계 {}개",
            entities.len(),
            relationships.len()
        );
        let mut document = Document::with_title(
            document_format,
            &format!("{} 데이터 사전", model.name),
            &metadata,
            true,
        )?;
        for entity in &entities {
            document.heading(2, &tables[&entity.id].0)?;
            let primary = primary_positions(entity);
            if !primary.is_empty() {
                let mut keys: Vec<_> = entity
                    .columns
                    .iter()
                    .filter(|column| column.primary_key)
                    .collect();
                keys.sort_by_key(|column| primary[&column.id]);
                let names = keys
                    .into_iter()
                    .map(|column| column.name.as_str())
                    .collect::<Vec<_>>()
                    .join(", ");
                let key_label = entity
                    .primary_key_name
                    .as_deref()
                    .map_or_else(|| names.clone(), |name| format!("{name} ({names})"));
                document.paragraph(&format!("기본 키 · {key_label}"))?;
            }
            document.table(
                ["열", "자료형", "필수", "기본값", "기본 키", "주석"],
                entity.columns.iter().map(|column| {
                    [
                        column.name.clone(),
                        column.data_type.clone(),
                        requirement(column.required).into(),
                        column.default_sql.clone().unwrap_or_default(),
                        primary
                            .get(&column.id)
                            .map_or_else(String::new, usize::to_string),
                        column.comment.clone().unwrap_or_default(),
                    ]
                }),
            )?;
        }
        if !relationship_rows.is_empty() {
            document.heading(2, "관계와 외래 키")?;
            document.table(
                [
                    "이름",
                    "엔터티",
                    "연결 열",
                    "관계",
                    "수정 동작",
                    "삭제 동작",
                ],
                relationship_rows,
            )?;
        }
        document.finish()
    };
    Ok(ModelDictionary {
        text: render().map_err(|_| TOO_LARGE)?,
        entities: entities.len(),
        columns,
        relationships: relationships.len(),
    })
}

fn primary_positions(entity: &ModelEntity) -> HashMap<Uuid, usize> {
    let mut columns: Vec<_> = entity
        .columns
        .iter()
        .filter(|column| column.primary_key)
        .collect();
    columns.sort_by_key(|column| column.primary_key_position.unwrap_or(u32::MAX));
    columns
        .into_iter()
        .enumerate()
        .map(|(index, column)| (column.id, index + 1))
        .collect()
}

fn requirement(required: bool) -> &'static str {
    if required {
        "필수"
    } else {
        "NULL 허용"
    }
}

pub fn save_model_dictionary(
    destination: &str,
    format: ModelDictionaryFormat,
    content: &[u8],
) -> Result<usize> {
    write_new_file(
        destination,
        Some(format.extension()),
        ".stackport-dictionary-",
        content,
    )
}

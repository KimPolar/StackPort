use crate::model_ddl_export::{engine_dialect, fragment};
use crate::{ModelDefinition, ModelEngine, ModelNameIssue, Result, Store};
use serde::{Deserialize, Serialize};
use sqlparser::parser::Parser;
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelBulkColumnEdit {
    entity: Uuid,
    column: Uuid,
    name: String,
    data_type: String,
    required: bool,
    comment: Option<String>,
}

#[derive(Serialize)]
pub struct ModelBulkPreview {
    document: ModelDefinition,
    naming: Vec<ModelNameIssue>,
    warnings: Vec<String>,
}

impl Store {
    pub fn preview_model_bulk_edit(
        &self,
        project: &str,
        mut document: ModelDefinition,
        edits: Vec<ModelBulkColumnEdit>,
    ) -> Result<ModelBulkPreview> {
        document.encode(true)?;
        let mut pending = HashMap::new();
        for edit in edits {
            if pending.insert((edit.entity, edit.column), edit).is_some() {
                return Err("같은 열의 변경이 중복되었습니다.".into());
            }
        }
        let mut name_changes = HashSet::new();
        let mut key_changes = HashSet::new();
        let mut changed = false;
        for entity in &mut document.entities {
            for column in &mut entity.columns {
                let key = (entity.id, column.id);
                let Some(edit) = pending.remove(&key) else {
                    continue;
                };
                let comment = edit.comment.filter(|comment| !comment.trim().is_empty());
                if edit.name != column.name {
                    name_changes.insert((entity.id, edit.name.clone()));
                }
                if edit.data_type != column.data_type {
                    if let Some(engine) = document.engine {
                        let declared = edit.data_type.trim();
                        let permits_empty = engine == ModelEngine::Sqlite && declared.is_empty();
                        if !permits_empty
                            && fragment(engine_dialect(engine), declared, Parser::parse_data_type)
                                .is_none()
                        {
                            return Err(format!(
                                "{}.{}의 자료형을 확인하세요.",
                                entity.name, edit.name
                            ));
                        }
                    }
                }
                if edit.data_type != column.data_type || edit.required != column.required {
                    key_changes.insert(key);
                }
                changed |= edit.name != column.name
                    || edit.data_type != column.data_type
                    || edit.required != column.required
                    || comment != column.comment;
                column.name = edit.name;
                column.data_type = edit.data_type;
                column.required = edit.required;
                column.comment = comment;
                if column.comment.is_some() {
                    document.format = 2;
                }
            }
        }
        if !pending.is_empty() {
            return Err("변경할 열을 현재 모델에서 찾을 수 없습니다.".into());
        }
        if !changed {
            return Err("변경한 열이 없습니다.".into());
        }
        document.validate_for_save()?;
        let naming_engine = document.engine.filter(|engine| engine.mysql_family()).unwrap_or(ModelEngine::Postgres);
        let naming =
            self.check_model_names(project, &document, naming_engine)?
                .into_iter()
                .filter(|issue| {
                    issue.is_column()
                        && issue.name.as_ref().is_some_and(|name| {
                            name_changes.contains(&(issue.entity, name.clone()))
                        })
                })
                .collect();
        let related = document
            .relationships
            .iter()
            .filter(|relation| {
                relation.fields.iter().any(|pair| {
                    key_changes.contains(&(relation.source, pair.source))
                        || key_changes.contains(&(relation.target, pair.target))
                })
            })
            .count();
        let mut warnings = Vec::new();
        if related > 0 {
            warnings.push(format!(
                "연결된 관계 {related}개의 자료형과 필수 조건을 확인하세요."
            ));
        }
        Ok(ModelBulkPreview {
            document,
            naming,
            warnings,
        })
    }
}

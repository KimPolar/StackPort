use crate::{
    insert_audit,
    local_file::write_new_file,
    model_dictionary::csv_row,
    schema_document::{Document, DocumentText, MAX_BYTES, MAX_OBJECTS, TOO_LARGE},
    AuditRecord, ModelDictionaryFormat, Result, SchemaDocumentFormat, SchemaDocumentReport, Store,
};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::fmt;
use uuid::Uuid;

pub(crate) const MAX_COLUMNS: usize = 16_000;
pub(crate) const MAX_RULES: usize = 8_000;

#[derive(Serialize)]
pub(crate) struct DictionarySource {
    pub engine: &'static str,
    pub operation: &'static str,
    pub connection: String,
    pub environment: String,
    pub scope: String,
    pub project: String,
    pub profile: String,
    pub note: &'static str,
}

#[derive(Serialize)]
pub struct SchemaDictionary {
    pub(crate) source: DictionarySource,
    pub(crate) objects: Vec<DictionaryObject>,
}

#[derive(Default, Serialize)]
pub(crate) struct DictionaryObject {
    pub schema: String,
    pub name: String,
    pub kind: &'static str,
    pub comment: String,
    pub columns: Vec<DictionaryColumn>,
    pub rules: Vec<DictionaryRule>,
}

#[derive(Serialize)]
pub(crate) struct DictionaryColumn {
    pub name: String,
    pub declared_type: String,
    pub not_null: bool,
    pub default: String,
    pub key_position: Option<usize>,
    pub comment: String,
    pub attributes: String,
}

#[derive(Serialize)]
pub(crate) struct DictionaryRule {
    pub kind: &'static str,
    pub name: String,
    pub detail: String,
}

#[derive(Serialize)]
pub struct SchemaDictionaryPreview {
    pub text: String,
    pub fingerprint: String,
    pub objects: usize,
    pub columns: usize,
    pub rules: usize,
}

impl SchemaDictionary {
    fn count(&self) -> Result<(usize, usize)> {
        let columns: usize = self.objects.iter().map(|object| object.columns.len()).sum();
        let rules: usize = self.objects.iter().map(|object| object.rules.len()).sum();
        if self.objects.is_empty() {
            return Err("데이터 사전으로 만들 수 있는 테이블 또는 뷰가 없습니다.".into());
        }
        if self.objects.len() > MAX_OBJECTS || columns > MAX_COLUMNS || rules > MAX_RULES {
            return Err(
                "데이터 사전의 객체·열 또는 규칙 한도를 넘었습니다. 객체 한 개를 선택하세요."
                    .into(),
            );
        }
        Ok((columns, rules))
    }

    fn fingerprint(&self) -> Result<String> {
        let encoded =
            serde_json::to_vec(self).map_err(|_| "데이터 사전의 구조를 확인할 수 없습니다.")?;
        Ok(format!("{:x}", Sha256::digest(encoded)))
    }

    pub fn preview(&self) -> Result<SchemaDictionaryPreview> {
        let (columns, rules) = self.count()?;
        let text = self.render(ModelDictionaryFormat::Html, None)?;
        Ok(SchemaDictionaryPreview {
            text,
            fingerprint: self.fingerprint()?,
            objects: self.objects.len(),
            columns,
            rules,
        })
    }

    pub fn render(
        &self,
        format: ModelDictionaryFormat,
        fingerprint: Option<&str>,
    ) -> Result<String> {
        self.count()?;
        if let Some(expected) = fingerprint {
            if self.fingerprint()? != expected {
                return Err("미리보기 이후 조회 범위나 객체 구조가 달라졌습니다. 미리보기를 새로고침하세요.".into());
            }
        }
        match format {
            ModelDictionaryFormat::Csv => self.csv(),
            ModelDictionaryFormat::Markdown => self.document(SchemaDocumentFormat::Markdown),
            ModelDictionaryFormat::Html | ModelDictionaryFormat::Pdf => {
                self.document(SchemaDocumentFormat::Html)
            }
        }
        .map_err(|_| TOO_LARGE.into())
    }

    fn document(&self, format: SchemaDocumentFormat) -> std::result::Result<String, fmt::Error> {
        let source = &self.source;
        let title = format!("{} 데이터 사전", source.engine);
        let metadata = format!(
            "{} · {} · {} · 객체 {}개",
            source.connection,
            source.environment,
            source.scope,
            self.objects.len()
        );
        let mut document = Document::with_title(format, &title, &metadata, true)?;
        if !source.note.is_empty() {
            document.paragraph(source.note)?;
        }
        for object in &self.objects {
            document.heading(
                2,
                &format!("{} {}.{}", object.kind, object.schema, object.name),
            )?;
            if !object.comment.is_empty() {
                document.paragraph(&object.comment)?;
            }
            document.heading(3, "열")?;
            document.table(
                [
                    "열",
                    "자료형",
                    "NOT NULL",
                    "기본값",
                    "기본 키 순서",
                    "주석",
                    "속성",
                ],
                object.columns.iter().map(|column| {
                    [
                        column.name.clone(),
                        column.declared_type.clone(),
                        required(column.not_null).into(),
                        column.default.clone(),
                        column
                            .key_position
                            .map(|value| value.to_string())
                            .unwrap_or_default(),
                        column.comment.clone(),
                        column.attributes.clone(),
                    ]
                }),
            )?;
            if !object.rules.is_empty() {
                document.heading(3, "키와 규칙")?;
                document.table(
                    ["종류", "이름", "정의"],
                    object
                        .rules
                        .iter()
                        .map(|rule| [rule.kind.into(), rule.name.clone(), rule.detail.clone()]),
                )?;
            }
        }
        document.finish()
    }

    fn csv(&self) -> std::result::Result<String, fmt::Error> {
        let mut out = DocumentText(String::from('\u{FEFF}'));
        csv_row(
            &mut out,
            &[
                "엔진",
                "스키마",
                "객체",
                "종류",
                "객체 주석",
                "항목",
                "이름",
                "자료형",
                "NOT NULL",
                "기본값",
                "기본 키 순서",
                "열 주석",
                "상세",
            ],
        )?;
        for object in &self.objects {
            let table = [
                self.source.engine,
                &object.schema,
                &object.name,
                object.kind,
                &object.comment,
            ];
            for column in &object.columns {
                let position = column
                    .key_position
                    .map(|value| value.to_string())
                    .unwrap_or_default();
                csv_row(
                    &mut out,
                    &[
                        table.as_slice(),
                        &[
                            "열",
                            &column.name,
                            &column.declared_type,
                            required(column.not_null),
                            &column.default,
                            &position,
                            &column.comment,
                            &column.attributes,
                        ],
                    ]
                    .concat(),
                )?;
            }
            for rule in &object.rules {
                csv_row(
                    &mut out,
                    &[
                        table.as_slice(),
                        &[rule.kind, &rule.name, "", "", "", "", "", &rule.detail],
                    ]
                    .concat(),
                )?;
            }
        }
        Ok(out.0)
    }

    pub fn save(
        &self,
        store: &Store,
        destination: &str,
        format: ModelDictionaryFormat,
        bytes: &[u8],
    ) -> Result<SchemaDocumentReport> {
        if bytes.len() > MAX_BYTES {
            return Err(TOO_LARGE.into());
        }
        let correlation = Uuid::new_v4().to_string();
        let source = &self.source;
        let audit = |outcome, affected_count| AuditRecord {
            correlation_id: &correlation,
            operation: source.operation,
            project_id: Some(&source.project),
            profile_id: Some(&source.profile),
            environment: Some(&source.environment),
            object_name: None,
            outcome,
            affected_count,
        };
        insert_audit(&store.connect()?, audit("started", None))?;
        let result = write_new_file(
            destination,
            Some(format.extension()),
            ".stackport-schema-",
            bytes,
        );
        let (state, count) = if result.is_ok() {
            ("succeeded", Some(self.objects.len() as i64))
        } else {
            ("failed", None)
        };
        let audit_warning = store
            .connect()
            .and_then(|db| insert_audit(&db, audit(state, count)))
            .err()
            .map(|_| "완료 작업 기록을 저장하지 못했습니다.".to_owned());
        result.map(|size_bytes| SchemaDocumentReport {
            objects: self.objects.len(),
            size_bytes,
            audit_warning,
        })
    }
}

fn required(value: bool) -> &'static str {
    if value {
        "예"
    } else {
        ""
    }
}

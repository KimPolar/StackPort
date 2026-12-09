use crate::{
    db_error, require_changed, valid_name, workspace_resume::active_project_name, Result, Store,
};
use rusqlite::{params, Connection, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use uuid::Uuid;

pub(crate) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS model_glossary_terms (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK(revision > 0),
    domain TEXT NOT NULL,
    term TEXT NOT NULL,
    domain_key TEXT NOT NULL,
    term_key TEXT NOT NULL,
    definition TEXT NOT NULL,
    data_type TEXT NOT NULL,
    standard_name TEXT NOT NULL,
    prohibited_names TEXT NOT NULL CHECK(json_valid(prohibited_names) AND json_type(prohibited_names) = 'array'),
    search_text TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS model_glossary_shared ON model_glossary_terms(domain_key, term_key)
    WHERE project_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS model_glossary_project ON model_glossary_terms(project_id, domain_key, term_key)
    WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS model_glossary_page ON model_glossary_terms(project_id, term_key, domain_key, id);";

const PAGE_SIZE: usize = 40;
const TEXT_LIMIT: usize = 4_096;
const NAME_LIMIT: usize = 256;

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelGlossaryInput {
    pub domain: String,
    pub term: String,
    pub definition: String,
    pub data_type: String,
    pub standard_name: String,
    pub prohibited_names: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ModelGlossaryVersion {
    pub id: Uuid,
    pub revision: i64,
}

#[derive(Serialize)]
pub struct ModelGlossaryTerm {
    #[serde(flatten)]
    pub version: ModelGlossaryVersion,
    #[serde(flatten)]
    pub details: ModelGlossaryInput,
}

#[derive(Serialize)]
pub struct ModelGlossaryPage {
    pub terms: Vec<ModelGlossaryTerm>,
    pub has_next: bool,
}

fn key(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn tokens(value: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut current = String::new();
    let mut previous: Option<char> = None;
    let mut chars = value.chars().peekable();
    while let Some(ch) = chars.next() {
        let delimiter = !ch.is_alphanumeric();
        let camel_boundary = ch.is_uppercase()
            && previous.is_some_and(|before| {
                before.is_lowercase()
                    || before.is_ascii_digit()
                    || (before.is_uppercase()
                        && chars.peek().is_some_and(|next| next.is_lowercase()))
            });
        if (delimiter || camel_boundary) && !current.is_empty() {
            tokens.push(std::mem::take(&mut current));
        }
        if !delimiter {
            current.extend(ch.to_lowercase());
        }
        previous = (!delimiter).then_some(ch);
    }
    if !current.is_empty() {
        tokens.push(current);
    }
    tokens
}

fn short(value: &str, limit: usize) -> bool {
    value.chars().count() <= limit && !value.chars().any(char::is_control)
}

impl ModelGlossaryInput {
    fn validate(&mut self) -> Result<()> {
        self.term = valid_name(&self.term)?.into();
        self.domain = self.domain.trim().into();
        self.definition = self.definition.trim().into();
        self.data_type = self.data_type.trim().into();
        self.standard_name = self.standard_name.trim().into();
        if !short(&self.domain, 80)
            || !short(&self.data_type, NAME_LIMIT)
            || !short(&self.standard_name, NAME_LIMIT)
        {
            return Err("도메인은 80자, 자료형과 표준명은 256자까지 한 줄로 입력하세요.".into());
        }
        if self.definition.chars().count() > TEXT_LIMIT || self.definition.contains('\0') {
            return Err("정의는 4,096자까지 입력하세요.".into());
        }
        if self
            .prohibited_names
            .iter()
            .try_fold(0usize, |total, item| total.checked_add(item.len() + 1))
            .is_none_or(|total| total > TEXT_LIMIT * 4)
        {
            return Err("금지어 목록이 너무 깁니다.".into());
        }
        let standard = tokens(&self.standard_name);
        let mut unique = HashSet::new();
        for prohibited in &mut self.prohibited_names {
            *prohibited = prohibited.trim().into();
            let phrase = tokens(prohibited);
            if !short(prohibited, NAME_LIMIT) || phrase.is_empty() {
                return Err("금지어에 문자 또는 숫자를 포함해 256자까지 입력하세요.".into());
            }
            if standard
                .windows(phrase.len())
                .any(|window| window == phrase)
            {
                return Err("같은 용어의 표준명에 포함된 단어는 금지어에서 빼세요.".into());
            }
            if !unique.insert(phrase) {
                return Err("금지어 목록에 같은 이름이 있습니다.".into());
            }
        }
        Ok(())
    }

    fn search_text(&self) -> String {
        [
            self.domain.as_str(),
            self.term.as_str(),
            self.definition.as_str(),
            self.data_type.as_str(),
            self.standard_name.as_str(),
        ]
        .into_iter()
        .map(key)
        .chain(self.prohibited_names.iter().map(|alias| key(alias)))
        .collect::<Vec<_>>()
        .join("\n")
    }
}

fn checked_project(db: &Connection, project: Option<&str>) -> Result<()> {
    if let Some(project) = project {
        if active_project_name(db, project)?.is_none() {
            return Err("활성 프로젝트를 선택하세요.".into());
        }
    }
    Ok(())
}

fn term_from_row(row: &Row<'_>) -> rusqlite::Result<ModelGlossaryTerm> {
    fn parse<T>(
        row: &Row<'_>,
        index: usize,
        convert: impl FnOnce(&str) -> std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>,
    ) -> rusqlite::Result<T> {
        let text: String = row.get(index)?;
        convert(&text).map_err(|cause| {
            rusqlite::Error::FromSqlConversionFailure(index, rusqlite::types::Type::Text, cause)
        })
    }
    Ok(ModelGlossaryTerm {
        version: ModelGlossaryVersion {
            id: parse(row, 0, |text| Uuid::parse_str(text).map_err(Into::into))?,
            revision: row.get(1)?,
        },
        details: ModelGlossaryInput {
            domain: row.get(2)?,
            term: row.get(3)?,
            definition: row.get(4)?,
            data_type: row.get(5)?,
            standard_name: row.get(6)?,
            prohibited_names: parse(row, 7, |text| {
                serde_json::from_str(text).map_err(Into::into)
            })?,
        },
    })
}

impl Store {
    pub fn list_model_glossary(
        &self,
        project: Option<&str>,
        search: &str,
        page: u32,
    ) -> Result<ModelGlossaryPage> {
        let db = self.connect()?;
        checked_project(&db, project)?;
        let mut statement = db.prepare("SELECT id, revision, domain, term, definition, data_type, standard_name, prohibited_names
            FROM model_glossary_terms WHERE project_id IS ?1 AND (?2 = '' OR instr(search_text, ?2) > 0)
            ORDER BY term_key, domain_key, id LIMIT ?3 OFFSET ?4").map_err(db_error)?;
        let mut terms = statement
            .query_map(
                params![
                    project,
                    key(search),
                    (PAGE_SIZE + 1) as i64,
                    i64::from(page) * PAGE_SIZE as i64
                ],
                term_from_row,
            )
            .map_err(db_error)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(db_error)?;
        let has_next = terms.len() > PAGE_SIZE;
        terms.truncate(PAGE_SIZE);
        Ok(ModelGlossaryPage { terms, has_next })
    }

    pub fn save_model_glossary_term(
        &self,
        project: Option<&str>,
        previous: Option<ModelGlossaryVersion>,
        mut details: ModelGlossaryInput,
    ) -> Result<ModelGlossaryTerm> {
        details.validate()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        checked_project(&tx, project)?;
        let id = previous.as_ref().map_or_else(Uuid::new_v4, |term| term.id);
        let revision = previous
            .as_ref()
            .map_or(Some(1), |term| term.revision.checked_add(1))
            .ok_or("용어 버전 한도에 도달했습니다.")?;
        let domain_key = key(&details.domain);
        let term_key = key(&details.term);
        let duplicate: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM model_glossary_terms
            WHERE project_id IS ?1 AND domain_key=?2 AND term_key=?3 AND id<>?4)",
                params![project, domain_key, term_key, id.to_string()],
                |row| row.get(0),
            )
            .map_err(db_error)?;
        if duplicate {
            return Err("이 범위의 같은 도메인에 이미 등록된 용어입니다.".into());
        }
        let prohibited = serde_json::to_string(&details.prohibited_names)
            .map_err(|_| "금지어를 기록할 수 없습니다.")?;
        let saved_id = id.to_string();
        let search_text = details.search_text();
        let args = params![
            saved_id,
            project,
            revision,
            details.domain,
            details.term,
            domain_key,
            term_key,
            details.definition,
            details.data_type,
            details.standard_name,
            prohibited,
            search_text,
        ];
        match previous {
            Some(previous) => {
                let changed = tx.execute("UPDATE model_glossary_terms SET revision=?3, domain=?4, term=?5, domain_key=?6, term_key=?7,
                    definition=?8, data_type=?9, standard_name=?10, prohibited_names=?11, search_text=?12
                    WHERE id=?1 AND project_id IS ?2 AND revision=?13",
                    rusqlite::params_from_iter(args.iter().copied().chain(std::iter::once(&previous.revision as &dyn rusqlite::ToSql))),
                ).map_err(db_error)?;
                require_changed(
                    changed,
                    "용어가 변경되었습니다. 목록을 갱신한 뒤 다시 편집하세요.",
                )?;
            }
            None => {
                tx.execute("INSERT INTO model_glossary_terms
                    (id, project_id, revision, domain, term, domain_key, term_key, definition, data_type, standard_name, prohibited_names, search_text)
                    VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)", args).map_err(db_error)?;
            }
        }
        tx.commit().map_err(db_error)?;
        Ok(ModelGlossaryTerm {
            version: ModelGlossaryVersion { id, revision },
            details,
        })
    }

    pub fn delete_model_glossary_term(
        &self,
        project: Option<&str>,
        version: ModelGlossaryVersion,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        checked_project(&tx, project)?;
        let changed = tx
            .execute(
                "DELETE FROM model_glossary_terms WHERE id=?1 AND project_id IS ?2 AND revision=?3",
                params![version.id.to_string(), project, version.revision],
            )
            .map_err(db_error)?;
        require_changed(
            changed,
            "용어가 변경되었습니다. 목록을 갱신한 뒤 다시 확인하세요.",
        )?;
        tx.commit().map_err(db_error)
    }
}

pub(crate) fn copy_terms(db: &Connection, source: &str, destination: &str) -> Result<usize> {
    let mut statement = db
        .prepare("SELECT id FROM model_glossary_terms WHERE project_id=?1")
        .map_err(db_error)?;
    let ids = statement
        .query_map([source], |row| row.get::<_, String>(0))
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    let mut copy = db.prepare("INSERT INTO model_glossary_terms
        (id, project_id, revision, domain, term, domain_key, term_key, definition, data_type, standard_name, prohibited_names, search_text)
        SELECT ?1, ?2, 1, domain, term, domain_key, term_key, definition, data_type, standard_name, prohibited_names, search_text
        FROM model_glossary_terms WHERE id=?3 AND project_id=?4").map_err(db_error)?;
    for id in &ids {
        copy.execute(params![Uuid::new_v4().to_string(), destination, id, source])
            .map_err(db_error)?;
    }
    Ok(ids.len())
}

#[derive(Default)]
pub(crate) struct GlossaryNames {
    by_phrase: HashMap<Vec<String>, Vec<String>>,
    max_tokens: usize,
}

impl GlossaryNames {
    pub(crate) fn read(db: &Connection, project: &str) -> Result<Self> {
        let mut query = db.prepare("SELECT term, standard_name, prohibited_names FROM model_glossary_terms term
            WHERE prohibited_names <> '[]' AND (project_id=?1 OR (project_id IS NULL AND NOT EXISTS (
                SELECT 1 FROM model_glossary_terms own WHERE own.project_id=?1
                  AND own.domain_key=term.domain_key AND own.term_key=term.term_key
            )))").map_err(db_error)?;
        let mut entries = query.query([project]).map_err(db_error)?;
        let mut index = Self::default();
        while let Some(row) = entries.next().map_err(db_error)? {
            let term: String = row.get(0).map_err(db_error)?;
            let standard: String = row.get(1).map_err(db_error)?;
            let names: String = row.get(2).map_err(db_error)?;
            let names: Vec<String> =
                serde_json::from_str(&names).map_err(|_| "용어집의 금지어를 읽을 수 없습니다.")?;
            for prohibited in names {
                let phrase = tokens(&prohibited);
                index.max_tokens = index.max_tokens.max(phrase.len());
                let mut message =
                    format!("‘{term}’ 용어의 금지어 ‘{prohibited}’가 포함되어 있습니다.");
                if !standard.is_empty() {
                    message.push_str(&format!(" 표준명은 ‘{standard}’입니다."));
                }
                index.by_phrase.entry(phrase).or_default().push(message);
            }
        }
        Ok(index)
    }

    pub(crate) fn warnings(&self, name: &str) -> BTreeSet<&str> {
        let mut messages = BTreeSet::new();
        if !self.by_phrase.is_empty() {
            let parts = tokens(name);
            for start in 0..parts.len() {
                for end in (start + 1)..=parts.len().min(start + self.max_tokens) {
                    if let Some(matches) = self.by_phrase.get(&parts[start..end]) {
                        messages.extend(matches.iter().map(String::as_str));
                    }
                }
            }
        }
        messages
    }
}

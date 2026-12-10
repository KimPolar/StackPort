use super::{
    digest, ensure_active_model_profile, ensure_identity, identity, PendingSync, SchemaSyncPreview,
    Step, StepKind, SyncSource,
};
use crate::{
    db_error, open_schema_db, quote_identifier, sql_file::validate_definition,
    sql_statement::statement_ranges, Result, Store,
};
use rusqlite::{Connection, OptionalExtension};
use serde::Deserialize;
use std::{collections::HashSet, path::Path, time::Instant};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SqliteViewDraft {
    name: String,
    replace: bool,
    select: String,
}

pub(super) struct ViewChange {
    name: String,
    columns: Vec<String>,
    triggers: Vec<String>,
}

impl Store {
    pub fn preview_sqlite_view(
        &self,
        profile_id: &str,
        draft: SqliteViewDraft,
    ) -> Result<SchemaSyncPreview> {
        let target = self.profile(profile_id)?;
        ensure_active_model_profile(self, &target)?;
        let target_identity = identity(&target.path)?;
        if target_identity == identity(&self.path)? {
            return Err("사용자 데이터베이스 파일을 선택하세요.".into());
        }
        let mut name = draft.name;
        if !draft.replace {
            name = name.trim().to_owned();
        }
        if name.is_empty()
            || name.len() > 1024
            || name.chars().any(char::is_control)
            || name.to_ascii_lowercase().starts_with("sqlite_")
        {
            return Err("뷰 이름을 확인하세요.".into());
        }
        let db = open_schema_db(Path::new(&target.path))?;
        let existing = db.query_row(
            "SELECT name, type FROM main.sqlite_schema WHERE name = ?1 COLLATE NOCASE AND type IN ('table', 'view', 'index')",
            [&name], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        ).optional().map_err(db_error)?;
        match (draft.replace, existing) {
            (true, Some((current, kind))) if kind == "view" => name = current,
            (true, _) => return Err("변경할 기존 뷰를 찾을 수 없습니다.".into()),
            (false, Some(_)) => {
                return Err("같은 이름의 객체가 있습니다. 다른 이름을 입력하세요.".into())
            }
            (false, None) => {}
        }

        validate_definition(&draft.select)?;
        let mut ranges = statement_ranges(&draft.select);
        let range = ranges.next().ok_or("뷰에 저장할 조회 SQL을 입력하세요.")?;
        if ranges.next().is_some() {
            return Err("뷰에 저장할 조회 문장은 하나여야 합니다.".into());
        }
        let select = draft.select[range]
            .trim_end()
            .trim_end_matches(';')
            .trim_end();
        let statement = db.prepare(select).map_err(db_error)?;
        if !statement.readonly()
            || statement.is_explain() != 0
            || statement.column_count() == 0
            || statement.parameter_count() != 0
        {
            return Err("뷰에는 값이 확정된 조회 SQL을 사용하세요.".into());
        }
        // Only a query valid inside a subquery can be used as the view body.
        db.prepare(&format!("SELECT 1 FROM (\n{select}\n) LIMIT 0"))
            .map_err(db_error)?;
        let columns: Vec<String> = statement
            .column_names()
            .into_iter()
            .map(str::to_owned)
            .collect();
        let mut unique = HashSet::new();
        if columns
            .iter()
            .any(|column| !unique.insert(column.to_ascii_lowercase()))
        {
            return Err("이름이 같은 결과 열에 서로 다른 별칭을 지정하세요.".into());
        }
        let mut steps = Vec::new();
        let triggers = if draft.replace {
            if view_columns(&db, &name)? != columns {
                return Err("기존 뷰와 조회 결과의 열 이름과 순서를 일치시키세요.".into());
            }
            steps.push(Step {
                kind: StepKind::DropView,
                object: name.clone(),
                sql: format!("DROP VIEW main.{};", quote_identifier(&name)),
            });
            view_triggers(&db, &name)?
        } else {
            Vec::new()
        };
        let column_list = columns
            .iter()
            .map(|column| quote_identifier(column))
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "CREATE VIEW main.{} ({column_list}) AS\n{select}\n;",
            quote_identifier(&name)
        );
        validate_definition(&sql)?;
        steps.push(Step {
            kind: StepKind::View,
            object: name.clone(),
            sql,
        });
        steps.extend(triggers.iter().map(|sql| Step {
            kind: StepKind::Trigger,
            object: name.clone(),
            sql: format!("{sql}\n;"),
        }));

        let target_digest = digest(&db)?;
        ensure_identity(&target_identity, &target.path)?;
        self.register_schema_review(PendingSync {
            created: Instant::now(),
            source: SyncSource::View(ViewChange {
                name: name.clone(),
                columns,
                triggers,
            }),
            target,
            target_identity,
            target_digest,
            objects: vec![(name, "view".into())],
            steps,
        })
    }
}

impl ViewChange {
    pub(super) fn verify(&self, db: &Connection) -> Result<()> {
        if view_columns(db, &self.name)? != self.columns
            || view_triggers(db, &self.name)? != self.triggers
        {
            return Err("적용한 뷰의 결과 열이나 트리거가 검토한 구조와 일치하지 않습니다.".into());
        }
        Ok(())
    }
}

fn view_columns(db: &Connection, name: &str) -> Result<Vec<String>> {
    Ok(Store::object_columns(db, name)?
        .into_iter()
        .map(|column| column.name)
        .collect())
}

fn view_triggers(db: &Connection, name: &str) -> Result<Vec<String>> {
    let mut statement = db.prepare(
        "SELECT sql FROM main.sqlite_schema WHERE type = 'trigger' AND tbl_name = ?1 COLLATE NOCASE ORDER BY rowid",
    ).map_err(db_error)?;
    let rows = statement
        .query_map([name], |row| row.get(0))
        .map_err(db_error)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_error)
}

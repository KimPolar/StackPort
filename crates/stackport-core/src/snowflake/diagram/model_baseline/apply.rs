use super::super::{COLUMN_LIMIT, TABLE_LIMIT};
use super::{
    quote, read_baseline, verify::verify_step, Manager, Session, SnowflakeModelBaseline,
    SnowflakeModelChange, OBJECT_LIMIT,
};
use crate::{
    insert_audit,
    model_ddl_export::snowflake_generation::{SnowflakeDdlEffect, SnowflakeDdlStep},
    snowflake::{api::DdlResponse, Profile, CLOSED, OPERATION_SLOTS},
    AuditRecord, ModelDefinition, Result, Store,
};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    time::{Duration, Instant},
};
use uuid::Uuid;

const MAX_CHANGES: usize = 32;
const MAX_STATEMENTS: usize = 64;
const TTL: Duration = Duration::from_secs(300);
const STATE_ERROR: &str = "Snowflake 적용 검토 상태를 읽을 수 없습니다.";
const REVIEW_REQUIRED: &str = "Snowflake 적용 검토가 만료되었거나 사용되었습니다. 다시 검토하세요.";
const CHANGED: &str = "Snowflake 스키마 정의가 달라졌습니다. 다시 비교하세요.";

pub(in crate::snowflake) struct Review {
    token: String,
    expires: Instant,
    schema: String,
    fingerprint: String,
    document: ModelDefinition,
    steps: Vec<SnowflakeDdlStep>,
}

impl Review {
    fn claim(
        slot: &mut Option<Self>,
        token: &str,
        confirmed: bool,
        requires_prod: bool,
        production: &str,
    ) -> Result<Self> {
        if slot
            .as_ref()
            .is_some_and(|plan| plan.expires <= Instant::now())
        {
            *slot = None;
        }
        if slot.as_ref().is_none_or(|plan| plan.token != token) {
            return Err(REVIEW_REQUIRED.into());
        }
        if !confirmed || requires_prod && production != "PROD" {
            return Err("대상과 SQL을 검토하세요. 운영 환경에서는 PROD를 입력하세요.".into());
        }
        slot.take().ok_or(REVIEW_REQUIRED.into())
    }

    fn member_name(&self, step: &SnowflakeDdlStep) -> Option<String> {
        let entity = self.document.entities.iter().find(|entity| {
            entity.name == step.table && entity.schema.as_deref().unwrap_or("PUBLIC") == self.schema
        })?;
        match step.effect {
            SnowflakeDdlEffect::CreateTable { .. } => None,
            SnowflakeDdlEffect::AddColumn { column }
            | SnowflakeDdlEffect::ChangeComment { column } => entity
                .columns
                .iter()
                .find(|item| item.id == column)
                .map(|item| item.name.clone()),
            SnowflakeDdlEffect::CreateIndex { index } => entity
                .indexes
                .iter()
                .find(|item| item.id == index)
                .map(|item| item.name.clone()),
            SnowflakeDdlEffect::AddForeignKey { relationship } => self
                .document
                .relationships
                .iter()
                .find(|item| item.id == relationship)
                .and_then(|item| item.name.clone()),
        }
    }
}

impl SnowflakeModelBaseline {
    // Reject plans we already know cannot fit in the post-DDL catalog snapshot.
    pub(super) fn check_capacity(
        &self,
        document: &ModelDefinition,
        steps: &[SnowflakeDdlStep],
    ) -> Result<()> {
        let occupied = self.occupied_names.as_ref().ok_or(CHANGED)?;
        let mut tables = 0;
        let mut columns = self
            .tables
            .iter()
            .map(|entry| entry.table.columns.len())
            .sum::<usize>();
        for step in steps {
            match step.effect {
                SnowflakeDdlEffect::CreateTable { .. } => {
                    let entity = document
                        .entities
                        .iter()
                        .find(|item| {
                            item.name == step.table
                                && item.schema.as_deref().unwrap_or("PUBLIC") == self.schema
                        })
                        .ok_or(CHANGED)?;
                    tables += 1;
                    columns += entity.columns.len();
                }
                SnowflakeDdlEffect::AddColumn { .. } => columns += 1,
                _ => {}
            }
        }
        if self.tables.len() + tables > TABLE_LIMIT
            || occupied.len() + tables > OBJECT_LIMIT
            || columns > COLUMN_LIMIT
        {
            return Err("적용 후 테이블·뷰 또는 열의 개수가 카탈로그 조회 한도를 넘습니다. 변경 범위를 줄이세요.".into());
        }
        Ok(())
    }
}

#[derive(Serialize)]
pub struct SnowflakeModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    statements: usize,
    requires_production_confirmation: bool,
}

#[derive(Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Applied,
    Rejected,
    Unconfirmed,
    Skipped,
}

#[derive(Serialize)]
struct StatementReport {
    position: usize,
    table: String,
    member: Option<String>,
    operation: &'static str,
    status: Status,
    detail: Option<String>,
}

#[derive(Serialize)]
pub struct SnowflakeModelSyncReport {
    statements: Vec<StatementReport>,
    audit_warning: bool,
}

impl Manager {
    pub async fn review_model_changes(
        &self,
        id: &str,
        project: &str,
        schema: String,
        fingerprint: String,
        document: ModelDefinition,
        changes: Vec<SnowflakeModelChange>,
    ) -> Result<SnowflakeModelSyncPreview> {
        if !(1..=MAX_CHANGES).contains(&changes.len()) {
            return Err(format!(
                "한 번에 적용할 Snowflake 변경을 1~{MAX_CHANGES}개 선택하세요."
            ));
        }
        let session = self.session(id)?;
        let baseline = self.model_baseline(id, project, schema.clone()).await?;
        if baseline.fingerprint != fingerprint {
            return Err(CHANGED.into());
        }
        let _permit = session.operation()?;
        let (steps, sql, document) = tokio::task::spawn_blocking(move || -> Result<_> {
            let steps = baseline.change_steps(&document, &changes)?;
            if !(1..=MAX_STATEMENTS).contains(&steps.len()) {
                return Err(format!(
                    "한 번에 적용할 Snowflake DDL을 1~{MAX_STATEMENTS}문으로 선택하세요."
                ));
            }
            for step in &steps {
                step.validate_for_apply()?;
            }
            baseline.check_capacity(&document, &steps)?;
            let sql = SnowflakeModelBaseline::script(&steps)?;
            Ok((steps, sql, document))
        })
        .await
        .map_err(|_| "Snowflake 변경 검토를 준비할 수 없습니다.")??;
        let token = Uuid::new_v4().to_string();
        let preview = SnowflakeModelSyncPreview {
            token: token.clone(),
            objects: steps
                .iter()
                .map(|step| step.table.clone())
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect(),
            statements: steps.len(),
            requires_production_confirmation: session.profile.settings.environment == "PROD",
            sql,
        };
        let mut slot = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        if session.api.operation_token().is_cancelled() {
            return Err(CLOSED.into());
        }
        *slot = Some(Review {
            token,
            expires: Instant::now() + TTL,
            schema,
            fingerprint,
            document,
            steps,
        });
        Ok(preview)
    }

    pub fn cancel_model_sync(&self, id: &str, token: &str) -> Result<()> {
        let session = self.session(id)?;
        let mut slot = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        if slot.as_ref().is_some_and(|plan| plan.token == token) {
            *slot = None;
        }
        Ok(())
    }

    pub async fn apply_model_sync(
        &self,
        id: &str,
        token: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<SnowflakeModelSyncReport> {
        let session = self.session(id)?;
        // Reserve every slot so the SQL editor and other applies cannot interleave with verification.
        let _exclusive = session
            .operations
            .try_acquire_many(OPERATION_SLOTS)
            .map_err(|_| {
                "같은 Snowflake 연결에서 작업이 진행 중입니다. 완료 후 다시 시도하세요."
            })?;
        let review = {
            let mut slot = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
            Review::claim(
                &mut slot,
                token,
                confirmed,
                session.profile.settings.environment == "PROD",
                production,
            )?
        };
        let log = ApplyLog {
            store: self.store.clone(),
            profile: session.profile.clone(),
            scope: format!("{}.{}", quote(&session.database), quote(&review.schema)),
            correlation: Uuid::new_v4().to_string(),
        };
        log.record("snowflake.model_sync.apply", "started", None, None)
            .await?;
        let mut report = self.run_review(id, &session, &review, &log).await;
        let applied = report
            .statements
            .iter()
            .filter(|row| row.status == Status::Applied)
            .count();
        let (operation, outcome) = if report
            .statements
            .iter()
            .any(|row| row.status == Status::Unconfirmed)
        {
            ("snowflake.model_sync.apply.unconfirmed", "failed")
        } else if applied == report.statements.len() {
            ("snowflake.model_sync.apply", "succeeded")
        } else if applied > 0 {
            ("snowflake.model_sync.apply.partial", "failed")
        } else {
            ("snowflake.model_sync.apply", "failed")
        };
        report.audit_warning |= log
            .record(operation, outcome, None, Some(applied as i64))
            .await
            .is_err();
        Ok(report)
    }

    async fn before_apply(
        &self,
        session: &Session,
        id: &str,
        review: &Review,
    ) -> Result<SnowflakeModelBaseline> {
        self.validate_model_profile(session, &session.profile.project_id)
            .await?;
        // A case-folding session can resolve a quoted target to a different object.
        let parameters = session
            .api
            .query(
                "SHOW PARAMETERS LIKE 'QUOTED_IDENTIFIERS_IGNORE_CASE' IN SESSION",
                &[],
                2,
            )
            .await?;
        if !matches!(parameters.as_slice(), [row] if matches!(row.as_slice(),
            [Some(key), Some(value), ..] if key == "QUOTED_IDENTIFIERS_IGNORE_CASE" && value.eq_ignore_ascii_case("false")))
        {
            return Err("Snowflake에서 따옴표로 감싼 이름의 대소문자가 유지되는지 확인하세요 (QUOTED_IDENTIFIERS_IGNORE_CASE = FALSE).".into());
        }
        let baseline = read_baseline(session, id, review.schema.clone()).await?;
        if baseline.fingerprint != review.fingerprint {
            return Err(CHANGED.into());
        }
        Ok(baseline)
    }

    async fn run_review(
        &self,
        id: &str,
        session: &Session,
        review: &Review,
        log: &ApplyLog,
    ) -> SnowflakeModelSyncReport {
        let mut report = SnowflakeModelSyncReport {
            statements: review
                .steps
                .iter()
                .enumerate()
                .map(|(index, step)| StatementReport {
                    position: index + 1,
                    table: step.table.clone(),
                    member: review.member_name(step),
                    operation: match step.effect {
                        SnowflakeDdlEffect::CreateTable { .. } => "테이블 생성",
                        SnowflakeDdlEffect::AddForeignKey { .. } => "외래 키 추가",
                        SnowflakeDdlEffect::AddColumn { .. } => "열 추가",
                        SnowflakeDdlEffect::ChangeComment { .. } => "열 주석 변경",
                        SnowflakeDdlEffect::CreateIndex { .. } => "보조 인덱스 생성",
                    },
                    status: Status::Skipped,
                    detail: None,
                })
                .collect(),
            audit_warning: false,
        };
        let mut baseline = match self.before_apply(session, id, review).await {
            Ok(baseline) => baseline,
            Err(message) => {
                report.statements[0].detail = Some(message);
                return report;
            }
        };
        let stop = session.api.operation_token();
        for (step, row) in review.steps.iter().zip(&mut report.statements) {
            if let Err(message) = self
                .validate_model_profile(session, &session.profile.project_id)
                .await
            {
                row.detail = Some(message);
                break;
            }
            if stop.is_cancelled() {
                row.detail = Some(CLOSED.into());
                break;
            }
            let result = session.api.execute_ddl(&review.schema, &step.sql).await;
            let (status, detail) = match result {
                Ok(DdlResponse::Executed) => {
                    match read_baseline(session, id, review.schema.clone()).await.and_then(|after| {
                        verify_step(&baseline, &after, &review.document, step)?;
                        Ok(after)
                    }) {
                        Ok(verified) => {
                            baseline = verified;
                            (Status::Applied, None)
                        }
                        Err(reason) => (Status::Unconfirmed, Some(format!(
                            "서버가 실행을 완료했지만 결과를 검증하지 못했습니다. {reason} 스키마를 다시 비교하세요."
                        ))),
                    }
                }
                Ok(DdlResponse::Rejected(reason)) => (Status::Rejected, Some(reason)),
                Err(reason) => (
                    Status::Unconfirmed,
                    Some(format!(
                        "{reason} 실행 여부를 확인한 뒤 스키마를 다시 비교하세요."
                    )),
                ),
            };
            row.status = status;
            row.detail = detail;
            let (operation, outcome) = match status {
                Status::Applied => ("snowflake.model_sync.statement", "succeeded"),
                Status::Rejected => ("snowflake.model_sync.statement", "failed"),
                Status::Unconfirmed => ("snowflake.model_sync.statement.unconfirmed", "failed"),
                Status::Skipped => unreachable!(),
            };
            if log
                .record(operation, outcome, Some(&step.table), None)
                .await
                .is_err()
            {
                report.audit_warning = true;
                break;
            }
            if status != Status::Applied {
                break;
            }
        }
        report
    }
}

#[derive(Clone)]
struct ApplyLog {
    store: Store,
    profile: Profile,
    scope: String,
    correlation: String,
}

impl ApplyLog {
    async fn record(
        &self,
        operation: &'static str,
        outcome: &'static str,
        table: Option<&str>,
        count: Option<i64>,
    ) -> Result<()> {
        let log = self.clone();
        let object = match table {
            Some(name) => format!("{}.{}", self.scope, quote(name)),
            None => self.scope.clone(),
        };
        tokio::task::spawn_blocking(move || {
            insert_audit(
                &log.store.connect()?,
                AuditRecord {
                    correlation_id: &log.correlation,
                    operation,
                    project_id: Some(&log.profile.project_id),
                    profile_id: Some(&log.profile.id),
                    environment: Some(&log.profile.settings.environment),
                    object_name: Some(&object),
                    outcome,
                    affected_count: count,
                },
            )
        })
        .await
        .map_err(|_| "Snowflake 변경 기록을 저장하지 못했습니다.")?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn rejects_an_expired_review_even_with_the_right_token_and_confirmation() {
        let mut slot = Some(Review {
            token: "token".into(),
            expires: Instant::now(),
            schema: "PUBLIC".into(),
            fingerprint: String::new(),
            document: serde_json::from_value(json!({
                "format":2, "kind":"physical", "engine":"snowflake", "name":"test",
                "entities":[], "relationships":[]
            }))
            .unwrap(),
            steps: Vec::new(),
        });
        assert!(Review::claim(&mut slot, "token", true, true, "PROD").is_err());
        assert!(slot.is_none());
    }
}

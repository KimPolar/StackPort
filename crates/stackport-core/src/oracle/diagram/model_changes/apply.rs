use super::{read_baseline, same_default, Manager, Session, SNAPSHOT_CHANGED};
use crate::{
    insert_audit,
    model_ddl_export::{OracleChangePlan, OracleDdlEffect, OracleDdlStep},
    oracle::{connect, query_error, Profile, CLOSED, IO_TIMEOUT},
    AuditRecord, ModelDdlChange, ModelDefinition, Result, Store,
};
use oracledb::Error;
use serde::Serialize;
use std::{
    collections::{BTreeSet, HashMap},
    sync::{atomic::Ordering, Arc},
    time::{Duration, Instant},
};
use uuid::Uuid;

const MAX_CHANGES: usize = 32;
const MAX_STATEMENTS: usize = 64;
const REVIEW_TTL: Duration = Duration::from_secs(300);
const STATEMENT_TIMEOUT: Duration = Duration::from_secs(90);
const STATE_ERROR: &str = "Oracle 변경 적용 상태를 읽을 수 없습니다.";
const REVIEW_REQUIRED: &str = "Oracle 적용 검토가 만료되었거나 사용되었습니다. 다시 검토하세요.";

#[derive(Default)]
pub(in crate::oracle) struct State {
    pending: Option<Review>,
    applying: bool,
}

struct Review {
    token: String,
    expires: Instant,
    schema: String,
    fingerprint: String,
    plan: OracleChangePlan,
}

impl State {
    fn claim(
        &mut self,
        token: &str,
        confirmed: bool,
        requires_prod: bool,
        production: &str,
    ) -> Result<Review> {
        if self.applying {
            return Err("이 Oracle 연결에서 모델 변경을 적용하는 중입니다.".into());
        }
        if self
            .pending
            .as_ref()
            .is_none_or(|review| review.token != token || review.expires <= Instant::now())
        {
            return Err(REVIEW_REQUIRED.into());
        }
        if !confirmed || requires_prod && production != "PROD" {
            return Err("대상 연결과 SQL을 검토하세요. 운영 환경에서는 PROD를 입력하세요.".into());
        }
        let review = self.pending.take().ok_or(REVIEW_REQUIRED)?;
        self.applying = true;
        Ok(review)
    }
}

struct Applying(Arc<Session>);

impl Drop for Applying {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.model_sync.lock() {
            state.applying = false;
        }
    }
}

#[derive(Serialize)]
pub struct OracleModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    statements: usize,
    requires_production_confirmation: bool,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Applied,
    Rejected,
    Unconfirmed,
    Skipped,
}

struct StepResult {
    status: Status,
    detail: Option<String>,
}

impl StepResult {
    fn applied() -> Self {
        Self {
            status: Status::Applied,
            detail: None,
        }
    }
    fn stopped(status: Status, detail: impl Into<String>) -> Self {
        Self {
            status,
            detail: Some(detail.into()),
        }
    }
}

#[derive(Serialize)]
struct StatementReport {
    position: usize,
    table: String,
    operation: &'static str,
    status: Status,
    detail: Option<String>,
}

#[derive(Serialize)]
pub struct OracleModelSyncReport {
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
        changes: Vec<ModelDdlChange>,
    ) -> Result<OracleModelSyncPreview> {
        if !(1..=MAX_CHANGES).contains(&changes.len()) {
            return Err(format!(
                "한 번에 적용할 Oracle 변경을 1~{MAX_CHANGES}개 선택하세요."
            ));
        }
        let session = self.session(id)?;
        let baseline = self.model_baseline(id, project, schema.clone()).await?;
        let plan = baseline.checked_change_plan(&schema, &fingerprint, document, &changes)?;
        if plan.steps.len() > MAX_STATEMENTS {
            return Err(format!(
                "한 번에 실행할 Oracle DDL을 {MAX_STATEMENTS}개 이하로 선택하세요."
            ));
        }
        let sql = plan.script()?;
        let token = Uuid::new_v4().to_string();
        let objects = plan
            .steps
            .iter()
            .map(|step| step.table.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let statements = plan.steps.len();
        let requires_production_confirmation = session.profile.settings.environment == "PROD";
        let mut state = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        if session.closed.load(Ordering::Acquire) {
            return Err(CLOSED.into());
        }
        if state.applying {
            return Err("이 Oracle 연결에서 모델 변경을 적용하는 중입니다.".into());
        }
        state.pending = Some(Review {
            token: token.clone(),
            expires: Instant::now() + REVIEW_TTL,
            schema,
            fingerprint,
            plan,
        });
        Ok(OracleModelSyncPreview {
            token,
            objects,
            sql,
            statements,
            requires_production_confirmation,
        })
    }

    pub fn cancel_model_sync(&self, id: &str, token: &str) -> Result<()> {
        let session = self.session(id)?;
        let mut state = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        if state
            .pending
            .as_ref()
            .is_some_and(|review| review.token == token)
        {
            state.pending = None;
        }
        Ok(())
    }

    pub async fn apply_model_sync(
        &self,
        id: &str,
        token: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<OracleModelSyncReport> {
        let session = self.session(id)?;
        let session = self
            .validate_model_session(id, &session.profile.project_id)
            .await?;
        if session.closed.load(Ordering::Acquire) {
            return Err(CLOSED.into());
        }
        let requires_prod = session.profile.settings.environment == "PROD";
        let review = session.model_sync.lock().map_err(|_| STATE_ERROR)?.claim(
            token,
            confirmed,
            requires_prod,
            production,
        )?;
        let applying = Applying(session);
        let store = self.store.clone();
        let id = id.to_owned();
        tokio::task::spawn_blocking(move || {
            let session = &applying.0;
            audit(
                &store,
                &session.profile,
                &review.token,
                "oracle.model_sync.apply",
                "started",
                None,
                None,
            )?;
            let mut report = apply(session, &id, &store, &review);
            let applied = report
                .statements
                .iter()
                .filter(|step| step.status == Status::Applied)
                .count();
            let unconfirmed = report
                .statements
                .iter()
                .any(|step| step.status == Status::Unconfirmed);
            let (operation, outcome) = if unconfirmed {
                ("oracle.model_sync.apply.unconfirmed", "failed")
            } else if applied == report.statements.len() {
                ("oracle.model_sync.apply", "succeeded")
            } else if applied > 0 {
                ("oracle.model_sync.apply.partial", "failed")
            } else {
                ("oracle.model_sync.apply", "failed")
            };
            report.audit_warning |= audit(
                &store,
                &session.profile,
                &review.token,
                operation,
                outcome,
                None,
                Some(applied as i64),
            )
            .is_err();
            Ok(report)
        })
        .await
        .map_err(|_| "Oracle 실행 결과를 확인할 수 없습니다. 구조와 작업 기록을 다시 읽으세요.")?
    }
}

fn apply(session: &Session, id: &str, store: &Store, review: &Review) -> OracleModelSyncReport {
    let prepared = || -> Result<_> {
        if session.closed.load(Ordering::Acquire) {
            return Err(CLOSED.into());
        }
        let (connection, wallet) = connect(&session.profile.settings, session.operation_config()?)?;
        connection
            .execute("ALTER SESSION SET DDL_LOCK_TIMEOUT = 5", &[])
            .map_err(query_error)?;
        let baseline = read_baseline(&connection, id, &review.schema)?;
        if baseline.fingerprint != review.fingerprint || baseline.scope.is_none() {
            return Err(SNAPSHOT_CHANGED.into());
        }
        Ok((connection, wallet, baseline))
    };
    let (connection, _wallet, reviewed) = match prepared() {
        Ok(prepared) => prepared,
        Err(message) => {
            return run_steps(&review.plan.steps, |_| {
                StepResult::stopped(Status::Skipped, message.clone())
            })
        }
    };
    let mut latest = None;
    let mut created_ids = HashMap::new();
    let mut audit_warning = false;
    let mut report = run_steps(&review.plan.steps, |step| {
        if session.closed.load(Ordering::Acquire) {
            return StepResult::stopped(Status::Skipped, CLOSED);
        }
        let baseline = latest.as_ref().unwrap_or(&reviewed);
        let id_for = |schema: &str, name: &str| {
            reviewed
                .table(schema, name)
                .map(|table| table.id)
                .or_else(|| {
                    (schema == review.schema)
                        .then(|| created_ids.get(name).copied())
                        .flatten()
                })
        };
        let current_table = baseline.table(&review.schema, &step.table);
        let previous_id = current_table.map(|table| table.id);
        let Some(scope) = &baseline.scope else {
            return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
        };
        if matches!(step.effect, OracleDdlEffect::CreateTable { .. }) {
            if scope.occupied_objects.contains(&step.table) {
                return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
            }
        } else if previous_id.is_none() || previous_id != id_for(&review.schema, &step.table) {
            return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
        }
        if let OracleDdlEffect::ForeignKey {
            target_schema,
            target_table,
            ..
        } = &step.effect
        {
            let target = baseline
                .table(target_schema, target_table)
                .map(|table| table.id);
            if target.is_none() || target != id_for(target_schema, target_table) {
                return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
            }
        }
        let original_table = reviewed.table(&review.schema, &step.table);
        if let OracleDdlEffect::Default { column, .. } = &step.effect {
            let original = original_table
                .and_then(|table| table.table.columns.iter().find(|item| &item.name == column));
            let current = current_table
                .and_then(|table| table.table.columns.iter().find(|item| &item.name == column));
            if !original.zip(current).is_some_and(|(old, current)| {
                old.declared_type == current.declared_type
                    && old.not_null == current.not_null
                    && old.identity == current.identity
                    && old.primary_key_position == current.primary_key_position
                    && old.has_unmodeled_options == current.has_unmodeled_options
                    && same_default(old.default_sql.as_deref(), current.default_sql.as_deref())
            }) {
                return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
            }
        }
        if let OracleDdlEffect::DropIndex(name) = &step.effect {
            // Recheck the protected index immediately before a destructive statement.
            let current = match read_baseline(&connection, id, &review.schema) {
                Ok(current) => current,
                Err(message) => return StepResult::stopped(Status::Skipped, message),
            };
            if current.fingerprint != baseline.fingerprint {
                return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
            }
            let eligible = current.scope.as_ref().and_then(|scope| {
                current
                    .table(&review.schema, &step.table)
                    .map(|table| scope.check_drop(table, name))
            });
            let reviewed_index = original_table
                .and_then(|table| table.table.indexes.iter().find(|index| &index.name == name));
            let current_index = current
                .table(&review.schema, &step.table)
                .and_then(|table| table.table.indexes.iter().find(|index| &index.name == name));
            if !matches!(eligible, Some(Ok(()))) || reviewed_index != current_index {
                return StepResult::stopped(Status::Skipped, SNAPSHOT_CHANGED);
            }
        }
        if let Err(error) = connection.set_call_timeout(Some(STATEMENT_TIMEOUT)) {
            return StepResult::stopped(Status::Skipped, query_error(error));
        }
        let sql = step.sql.strip_suffix(';').unwrap_or(&step.sql);
        let result = match connection.execute(sql, &[]) {
            Err(error) => statement_error(error),
            Ok(_) => match connection
                .set_call_timeout(Some(IO_TIMEOUT))
                .map_err(query_error)
                .and_then(|()| read_baseline(&connection, id, &review.schema))
            {
                Ok(after) if after.verifies(&review.schema, step, previous_id) => {
                    if matches!(step.effect, OracleDdlEffect::CreateTable { .. }) {
                        if let Some(table) = after.table(&review.schema, &step.table) {
                            created_ids.insert(step.table.clone(), table.id);
                        }
                    }
                    latest = Some(after);
                    StepResult::applied()
                }
                _ => StepResult::stopped(
                    Status::Unconfirmed,
                    "Oracle의 실행 응답을 받았지만 변경 결과를 카탈로그에서 확인하지 못했습니다.",
                ),
            },
        };
        let (operation, outcome) = match result.status {
            Status::Applied => ("oracle.model_sync.statement", "succeeded"),
            Status::Rejected => ("oracle.model_sync.statement", "failed"),
            Status::Unconfirmed => ("oracle.model_sync.statement.unconfirmed", "failed"),
            Status::Skipped => return result,
        };
        audit_warning |= audit(
            store,
            &session.profile,
            &review.token,
            operation,
            outcome,
            Some(&step.table),
            None,
        )
        .is_err();
        result
    });
    report.audit_warning = audit_warning;
    report
}

fn statement_error(error: Error) -> StepResult {
    let code = error.db_error_code();
    match code {
        Some(code @ (54 | 904 | 955 | 1408 | 1418 | 1430 | 1452 | 2267 | 2270 | 1031 | 942)) => {
            StepResult::stopped(
                Status::Rejected,
                format!("Oracle이 DDL 실행을 거부했습니다. 서버 오류 ORA-{code:05}"),
            )
        }
        _ => StepResult::stopped(
            Status::Unconfirmed,
            code.map_or_else(
                || "Oracle 실행 응답을 확인하지 못했습니다.".into(),
                |code| format!("DDL 확정 여부를 확인하지 못했습니다. 서버 오류 ORA-{code:05}"),
            ),
        ),
    }
}

fn run_steps(
    steps: &[OracleDdlStep],
    mut execute: impl FnMut(&OracleDdlStep) -> StepResult,
) -> OracleModelSyncReport {
    let mut stopped = false;
    let statements = steps
        .iter()
        .enumerate()
        .map(|(index, step)| {
            let result = if stopped {
                StepResult {
                    status: Status::Skipped,
                    detail: None,
                }
            } else {
                execute(step)
            };
            stopped |= result.status != Status::Applied;
            let operation = match &step.effect {
                OracleDdlEffect::CreateTable { .. } => "테이블 생성",
                OracleDdlEffect::AddColumn(_) => "열 추가",
                OracleDdlEffect::Default { .. } => "기본값 변경",
                OracleDdlEffect::CreateIndex(_) => "인덱스 생성",
                OracleDdlEffect::DropIndex(_) => "인덱스 삭제",
                OracleDdlEffect::ForeignKey { .. } => "외래 키 추가",
                OracleDdlEffect::Comment { .. } => "열 주석 추가",
            };
            StatementReport {
                position: index + 1,
                table: step.table.clone(),
                operation,
                status: result.status,
                detail: result.detail,
            }
        })
        .collect();
    OracleModelSyncReport {
        statements,
        audit_warning: false,
    }
}

fn audit(
    store: &Store,
    profile: &Profile,
    token: &str,
    operation: &'static str,
    outcome: &'static str,
    object: Option<&str>,
    count: Option<i64>,
) -> Result<()> {
    insert_audit(
        &store.connect()?,
        AuditRecord {
            correlation_id: token,
            operation,
            project_id: Some(&profile.project_id),
            profile_id: Some(&profile.id),
            environment: Some(&profile.settings.environment),
            object_name: object,
            outcome,
            affected_count: count,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn steps() -> Vec<OracleDdlStep> {
        ["A", "B", "C"]
            .into_iter()
            .map(|table| OracleDdlStep {
                table: table.into(),
                sql: String::new(),
                effect: OracleDdlEffect::DropIndex(format!("IX_{table}")),
            })
            .collect()
    }

    #[test]
    fn stops_after_a_rejected_or_unconfirmed_statement_and_keeps_prior_results() {
        for failure in [Status::Rejected, Status::Unconfirmed] {
            let plan = steps();
            let mut attempted = Vec::new();
            let mut failure = Some(failure);
            let report = run_steps(&plan, |step| {
                attempted.push(step.table.clone());
                if step.table == "B" {
                    StepResult::stopped(failure.take().unwrap(), "확인용 오류")
                } else {
                    StepResult::applied()
                }
            });
            assert_eq!(attempted, ["A", "B"]);
            assert_eq!(report.statements[0].status, Status::Applied);
            assert!(matches!(
                report.statements[1].status,
                Status::Rejected | Status::Unconfirmed
            ));
            assert_eq!(report.statements[1].detail.as_deref(), Some("확인용 오류"));
            assert_eq!(report.statements[2].status, Status::Skipped);
            assert_eq!(report.statements[2].position, 3);
        }
    }

    #[test]
    fn requires_a_fresh_single_use_review_and_explicit_production_confirmation() {
        let review = || Review {
            token: "test-token".into(),
            expires: Instant::now() + REVIEW_TTL,
            schema: "APP".into(),
            fingerprint: "before".into(),
            plan: OracleChangePlan { steps: steps() },
        };
        let mut state = State {
            pending: Some(review()),
            applying: false,
        };
        assert!(state.claim("other", true, true, "PROD").is_err());
        assert!(state.claim("test-token", false, true, "PROD").is_err());
        assert!(state.claim("test-token", true, true, "prod").is_err());
        assert!(state.claim("test-token", true, true, "PROD").is_ok());
        assert!(state.claim("test-token", true, true, "PROD").is_err());
        state.applying = false;
        assert!(state.claim("test-token", true, false, "").is_err());
        state.pending = Some(Review {
            expires: Instant::now(),
            ..review()
        });
        assert!(state.claim("test-token", true, false, "").is_err());
    }
}

use super::{
    connect,
    diagram::{model_baseline_on, require_fingerprint},
    required_text, Manager, Session, SqlClient, TIMEOUT,
};
use crate::{
    insert_audit,
    model_ddl_export::sql_server_changes::{compile, verify, Plan},
    AuditRecord, ModelDdlChange, ModelDefinition, Result, Store,
};
use serde::Serialize;
use std::{
    sync::atomic::Ordering,
    time::{Duration, Instant},
};
use tiberius::error::Error;
use tokio::{task::spawn_blocking, time::timeout};
use uuid::Uuid;

const REVIEW_LIFETIME: Duration = Duration::from_secs(300);
const APPLY_TIMEOUT: Duration = Duration::from_secs(120);
const STATE_ERROR: &str = "SQL Server 모델 적용 상태를 읽을 수 없습니다.";
const NEW_REVIEW: &str = "SQL Server 적용 검토가 만료되었거나 사용되었습니다. 다시 검토하세요.";

#[derive(Default)]
pub(super) struct State {
    review: Option<Review>,
    applying: bool,
}

struct Review {
    token: String,
    expires: Instant,
    schema: Option<String>,
    database: String,
    fingerprint: String,
    plan: Plan,
    document: ModelDefinition,
    changes: Vec<ModelDdlChange>,
}

impl State {
    fn take_review(
        &mut self,
        token: &str,
        confirmed: bool,
        requires_prod: bool,
        production: &str,
    ) -> Result<Review> {
        if self.applying {
            return Err("이 SQL Server 연결에서 모델 변경을 적용하는 중입니다.".into());
        }
        if self
            .review
            .as_ref()
            .is_none_or(|review| review.token != token || review.expires <= Instant::now())
        {
            return Err(NEW_REVIEW.into());
        }
        if !confirmed || (requires_prod && production != "PROD") {
            return Err(
                "대상과 SQL을 검토했는지 확인하세요. 운영 환경에서는 PROD를 입력하세요.".into(),
            );
        }
        let review = self.review.take().ok_or(NEW_REVIEW)?;
        self.applying = true;
        Ok(review)
    }
}

struct Applying<'a>(&'a Session);

impl Drop for Applying<'_> {
    fn drop(&mut self) {
        if let Ok(mut state) = self.0.model_sync.lock() {
            state.applying = false;
        }
    }
}

#[derive(Serialize)]
pub struct ModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    requires_production_confirmation: bool,
}

#[derive(Serialize)]
pub struct ModelSyncReport {
    objects: usize,
    status: &'static str,
    audit_warning: bool,
}

impl Manager {
    pub async fn review_model_changes(
        &self,
        id: &str,
        project_id: &str,
        schema: Option<String>,
        fingerprint: String,
        document: ModelDefinition,
        changes: Vec<ModelDdlChange>,
    ) -> Result<ModelSyncPreview> {
        if changes.is_empty() || changes.len() > 32 {
            return Err("한 번에 적용할 SQL Server 변경을 1~32개 선택하세요.".into());
        }
        let session = self.session(id)?;
        let baseline = self.model_baseline(id, project_id, schema).await?;
        require_fingerprint(&baseline, &fingerprint)?;
        let (review, sql) = spawn_blocking(move || -> Result<_> {
            let plan = compile(&document, &changes, &baseline)?;
            let sql = plan.script()?;
            Ok((
                Review {
                    token: Uuid::new_v4().to_string(),
                    expires: Instant::now() + REVIEW_LIFETIME,
                    schema: baseline.schema,
                    database: baseline.database,
                    fingerprint,
                    plan,
                    document,
                    changes,
                },
                sql,
            ))
        })
        .await
        .map_err(|_| "SQL Server 변경 검토를 준비할 수 없습니다.")??;
        let preview = ModelSyncPreview {
            token: review.token.clone(),
            objects: review.plan.objects.clone(),
            sql,
            requires_production_confirmation: session.profile.settings.environment == "PROD",
        };
        let mut state = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        require_open(&session)?;
        if state.applying {
            return Err("이 SQL Server 연결에서 모델 변경을 적용하는 중입니다.".into());
        }
        state.review = Some(review);
        Ok(preview)
    }

    pub fn cancel_model_sync(&self, id: &str, token: &str) -> Result<()> {
        let session = self.session(id)?;
        let mut state = session.model_sync.lock().map_err(|_| STATE_ERROR)?;
        if state
            .review
            .as_ref()
            .is_some_and(|review| review.token == token)
        {
            state.review = None;
        }
        Ok(())
    }

    pub async fn apply_model_sync(
        &self,
        id: &str,
        token: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<ModelSyncReport> {
        let session = self.session(id)?;
        self.validate_model_session(id, &session.profile.project_id)
            .await?;
        require_open(&session)?;
        let requires_prod = session.profile.settings.environment == "PROD";
        let review = session
            .model_sync
            .lock()
            .map_err(|_| STATE_ERROR)?
            .take_review(token, confirmed, requires_prod, production)?;
        let _applying = Applying(&session);
        let objects = review.plan.objects.len();
        write_audit(&self.store, &session, &review, "started", None).await?;
        let result = apply(&session, id, &review).await;
        let outcome = result.as_ref().copied().unwrap_or("failed");
        let audit_warning = write_audit(
            &self.store,
            &session,
            &review,
            outcome,
            (outcome == "succeeded").then_some(objects as i64),
        )
        .await
        .is_err();
        let status = result.map_err(|message| {
            if audit_warning {
                format!("{message} 완료 작업 기록을 저장하지 못했습니다.")
            } else {
                message
            }
        })?;
        Ok(ModelSyncReport {
            objects,
            status,
            audit_warning,
        })
    }
}

async fn apply(session: &Session, id: &str, review: &Review) -> Result<&'static str> {
    require_open(session)?;
    let auth = session
        .operation_auth()?
        .ok_or("SQL Server 연결이 닫혔습니다. 다시 연결하고 비교하세요.")?;
    let mut client = timeout(TIMEOUT, connect(&session.profile.settings, auth))
        .await
        .map_err(|_| "SQL Server 적용 연결 시간이 초과되었습니다.")??;
    timeout(
        APPLY_TIMEOUT,
        prepare_transaction(&mut client, session, id, review),
    )
    .await
    .map_err(|_| "SQL Server 변경 적용 시간이 초과되었습니다. 변경을 확정하지 않았습니다.")??;
    require_open(session)?;
    // The dedicated connection drops on every exit. A lost reply to COMMIT is ambiguous.
    Ok(
        match timeout(TIMEOUT, batch(&mut client, "COMMIT TRANSACTION;")).await {
            Ok(Ok(())) => "succeeded",
            _ => "unconfirmed",
        },
    )
}

async fn prepare_transaction(
    client: &mut SqlClient,
    session: &Session,
    id: &str,
    review: &Review,
) -> Result<()> {
    let row = client
        .simple_query("SELECT DB_NAME();")
        .await
        .map_err(operation_error)?
        .into_row()
        .await
        .map_err(operation_error)?
        .ok_or("SQL Server 대상 데이터베이스를 읽을 수 없습니다.")?;
    if required_text(&row, 0)? != review.database {
        return Err("검토한 SQL Server 데이터베이스에 다시 연결하세요.".into());
    }
    batch(client, "SET IMPLICIT_TRANSACTIONS OFF; SET XACT_ABORT ON; SET LOCK_TIMEOUT 5000; SET NOCOUNT ON; BEGIN TRANSACTION;").await?;
    for table in &review.plan.lock_tables {
        batch(
            client,
            &format!(
                "SELECT TOP (1) 1 FROM {table} WITH (TABLOCKX, HOLDLOCK) OPTION (EXPAND VIEWS);"
            ),
        )
        .await?;
    }
    let before = model_baseline_on(client, id, review.schema.clone()).await?;
    require_fingerprint(&before, &review.fingerprint)?;
    require_open(session)?;
    batch(client, &review.plan.statements.join("\n\n")).await?;
    let after = model_baseline_on(client, id, review.schema.clone()).await?;
    verify(&review.document, &review.changes, &after)?;
    batch(client, "IF XACT_STATE() <> 1 OR @@TRANCOUNT <> 1 THROW 50003, N'모델 변경 트랜잭션을 확인할 수 없습니다.', 1;").await
}

fn require_open(session: &Session) -> Result<()> {
    if session.closed.load(Ordering::Acquire) {
        Err("SQL Server 연결이 닫혔습니다. 다시 연결하고 비교하세요.".into())
    } else {
        Ok(())
    }
}

async fn batch(client: &mut SqlClient, sql: &str) -> Result<()> {
    client
        .simple_query(sql)
        .await
        .map_err(operation_error)?
        .into_results()
        .await
        .map_err(operation_error)?;
    Ok(())
}

fn operation_error(error: Error) -> String {
    match error.code() {
        Some(1205 | 1222) => {
            "다른 작업이 SQL Server 테이블을 사용 중입니다. 다시 비교한 뒤 적용하세요.".into()
        }
        Some(50001 | 50002) => {
            "비교 이후 SQL Server 대상이나 테이블 구조가 달라졌습니다. 다시 비교하세요.".into()
        }
        Some(229 | 262 | 2760 | 15151) => {
            "현재 SQL Server 계정의 테이블 변경 권한과 대상 스키마를 확인하세요.".into()
        }
        Some(code) => format!("SQL Server 모델 변경에 실패했습니다. 서버 오류 코드 {code}"),
        None => "SQL Server 모델 변경 중 연결 오류가 발생했습니다.".into(),
    }
}

async fn write_audit(
    store: &Store,
    session: &Session,
    review: &Review,
    outcome: &'static str,
    count: Option<i64>,
) -> Result<()> {
    let store = store.clone();
    let profile = session.profile.clone();
    let token = review.token.clone();
    let (operation, outcome) = if outcome == "unconfirmed" {
        ("sql_server.model_sync.apply.unconfirmed", "failed")
    } else {
        ("sql_server.model_sync.apply", outcome)
    };
    spawn_blocking(move || {
        insert_audit(
            &store.connect()?,
            AuditRecord {
                correlation_id: &token,
                operation,
                project_id: Some(&profile.project_id),
                profile_id: Some(&profile.id),
                environment: Some(&profile.settings.environment),
                object_name: None,
                outcome,
                affected_count: count,
            },
        )
    })
    .await
    .map_err(|_| "SQL Server 모델 변경 작업 기록을 저장하지 못했습니다.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_requires_confirmation_expires_and_can_only_be_claimed_once() {
        let mut state = State {
            review: Some(Review {
                token: "review".into(), expires: Instant::now() + REVIEW_LIFETIME, schema: None, database: "fixture".into(),
                fingerprint: String::new(), plan: Plan { objects: vec![], lock_tables: vec![], statements: vec![] },
                document: serde_json::from_str(r#"{"format":2,"name":"Fixture","kind":"physical","engine":"sql_server","entities":[],"relationships":[]}"#).unwrap(),
                changes: vec![],
            }),
            applying: false,
        };
        assert!(state.take_review("other", true, false, "").is_err());
        assert!(state.take_review("review", false, true, "PROD").is_err());
        assert!(state.take_review("review", true, true, "").is_err());
        let mut review = state
            .take_review("review", true, true, "PROD")
            .ok()
            .unwrap();
        assert!(state.take_review("review", true, true, "PROD").is_err());
        state.applying = false;
        assert!(state.take_review("review", true, false, "").is_err());
        review.expires = Instant::now();
        state.review = Some(review);
        assert!(state.take_review("review", true, true, "PROD").is_err());
    }
}

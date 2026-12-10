use super::{
    check_column_access, qualified, scoped_steps, snapshot, validate_changes, MysqlModelBaseline,
};
use crate::{
    insert_audit,
    model_ddl_export::{mysql_change_script, ModelDdlOperation, ModelDdlStep, MYSQL_MODEL_MODE},
    mysql::{
        diagram::read_diagram_table, read_message, sql::open_request_connection, through_tunnel,
        Conn, Error, MysqlDiagramTable, MysqlManager, OptsBuilder, Queryable, ReadError,
        ReadResult, Session, READ, UTF8_SESSION,
    },
    AuditRecord, ModelDdlChange, ModelDefinition, ModelEngine, Result,
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    future::Future,
    time::{Duration, Instant},
};
use tokio::time::timeout;
use uuid::Uuid;

const MAX_CHANGES: usize = 32;
const REVIEW_TTL: Duration = Duration::from_secs(600);

pub(in crate::mysql) struct Plan {
    token: String,
    expires: Instant,
    database: String,
    fingerprint: String,
    engine: ModelEngine,
    targets: Vec<Target>,
}

struct Target {
    before: MysqlDiagramTable,
    changes: Vec<ModelDdlStep>,
    sql: String,
}

#[derive(Serialize)]
pub struct MysqlModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    requires_production_confirmation: bool,
}

#[derive(Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ApplyState {
    Skipped,
    Applied,
    Rejected,
    Unverified,
}

#[derive(Serialize)]
struct TableReport {
    table: String,
    state: ApplyState,
    detail: Option<String>,
}

#[derive(Serialize)]
pub struct MysqlModelSyncReport {
    tables: Vec<TableReport>,
    audit_warning: bool,
}

impl MysqlManager {
    pub async fn preview_model_sync(
        &self,
        id: &str,
        project: &str,
        database: String,
        fingerprint: String,
        document: ModelDefinition,
        changes: Vec<ModelDdlChange>,
    ) -> Result<MysqlModelSyncPreview> {
        if !(1..=MAX_CHANGES).contains(&changes.len()) {
            return Err(format!("적용할 열 변경을 1~{MAX_CHANGES}개 선택하세요."));
        }
        let (session, engine) = self.model_session(id, project).await?;
        let steps = scoped_steps(&database, engine, &document, &changes)?;
        let mut slot = session
            .pending_model_sync
            .try_lock()
            .map_err(|_| "현재 연결에서 모델 변경을 처리하고 있습니다.")?;
        *slot = None;
        let plan = self
            .read(id, |connection| {
                Box::pin(async move {
                    let baseline = snapshot(connection, &database, engine).await?;
                    validate_changes(
                        connection,
                        &baseline,
                        &database,
                        &fingerprint,
                        &document,
                        &steps,
                    )
                    .await?;
                    prepare(baseline, database, steps)
                })
            })
            .await?;
        let preview = MysqlModelSyncPreview {
            token: plan.token.clone(),
            objects: plan.targets.iter().map(Target::label).collect(),
            sql: mysql_change_script(plan.targets.iter().map(|target| target.sql.clone()))?,
            requires_production_confirmation: session.environment == "PROD",
        };
        *slot = Some(plan);
        Ok(preview)
    }

    pub fn cancel_model_sync(&self, id: &str, token: &str) -> Result<()> {
        let session = self.session(id)?;
        let mut slot = session
            .pending_model_sync
            .try_lock()
            .map_err(|_| "현재 연결에서 모델 변경을 처리하고 있습니다.")?;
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
    ) -> Result<MysqlModelSyncReport> {
        let session = self.session(id)?;
        if !confirmed || (session.environment == "PROD" && production != "PROD") {
            return Err("대상과 SQL을 검토하고 운영 환경에서는 PROD를 입력하세요.".into());
        }
        let mut slot = session
            .pending_model_sync
            .try_lock()
            .map_err(|_| "현재 연결에서 모델 변경을 처리하고 있습니다.")?;
        if slot
            .as_ref()
            .is_none_or(|plan| plan.token != token || plan.expires <= Instant::now())
        {
            return Err(
                "모델 변경 적용 검토가 만료되었거나 이미 실행되었습니다. 다시 비교하세요.".into(),
            );
        }
        let plan = slot.take().expect("validated plan token");
        self.model_session(id, &session.project_id).await?;
        let options = OptsBuilder::from_opts(session.options.clone())
            .stmt_cache_size(0)
            .init(vec![UTF8_SESSION]);
        let mut connection = open_request_connection(&session, options).await?;
        task(&session, async {
            connection
                .query_drop("SET SESSION lock_wait_timeout = 3")
                .await?;
            let before = snapshot(&mut connection, &plan.database, plan.engine).await?;
            if before.fingerprint != plan.fingerprint {
                return Err(ReadError::InvalidQuery(
                    "검토 이후 데이터베이스 구조가 바뀌었습니다. 다시 비교하세요.".into(),
                ));
            }
            if plan
                .targets
                .iter()
                .any(|target| target.sql.contains(['\\', '"']))
            {
                for statement in MYSQL_MODEL_MODE {
                    connection.query_drop(statement).await?;
                }
            }
            Ok(())
        })
        .await?;

        let store = self.store.clone();
        let mut tables: Vec<_> = plan
            .targets
            .iter()
            .map(|target| TableReport {
                table: target.label(),
                state: ApplyState::Skipped,
                detail: None,
            })
            .collect();
        for (target, report) in plan.targets.iter().zip(&mut tables) {
            if let Err(detail) = target.apply(&session, &plan, &mut connection, report).await {
                report.detail = Some(detail);
                break;
            }
        }
        // Dropping this dedicated connection also releases locks after a network or server error.
        drop(connection);
        let applied = tables
            .iter()
            .filter(|report| report.state == ApplyState::Applied)
            .count();
        let unverified = tables
            .iter()
            .any(|report| report.state == ApplyState::Unverified);
        let audit_session = session.clone();
        let audit_warning = !tokio::task::spawn_blocking(move || {
            insert_audit(
                &store.connect()?,
                AuditRecord {
                    correlation_id: &plan.token,
                    operation: if unverified {
                        "mysql.model.sync.unverified"
                    } else {
                        "mysql.model.sync"
                    },
                    project_id: Some(&audit_session.project_id),
                    profile_id: Some(&audit_session.profile_id),
                    environment: Some(&audit_session.environment),
                    object_name: Some(&plan.database),
                    outcome: if applied == plan.targets.len() {
                        "succeeded"
                    } else {
                        "failed"
                    },
                    affected_count: Some(applied as i64),
                },
            )
        })
        .await
        .is_ok_and(|result| result.is_ok());
        Ok(MysqlModelSyncReport {
            tables,
            audit_warning,
        })
    }
}

fn prepare(
    baseline: MysqlModelBaseline,
    database: String,
    steps: Vec<ModelDdlStep>,
) -> ReadResult<Plan> {
    let mut groups: BTreeMap<String, Vec<ModelDdlStep>> = BTreeMap::new();
    for step in steps {
        groups.entry(step.table.clone()).or_default().push(step);
    }
    let mut targets = Vec::with_capacity(groups.len());
    for before in baseline
        .tables
        .into_iter()
        .filter(|table| table.schema == database)
    {
        let Some(changes) = groups.remove(&before.object.name) else {
            continue;
        };
        let label = qualified(&database, &before.object.name);
        if before.object.kind != "BASE TABLE" || before.object.engine.as_deref() != Some("InnoDB") {
            return Err(ReadError::InvalidQuery(format!(
                "{label}은 InnoDB 일반 테이블에서만 직접 적용할 수 있습니다."
            )));
        }
        let clauses = changes
            .iter()
            .map(|step| step.clause.as_str())
            .collect::<Vec<_>>()
            .join(",\n  ");
        let sql = format!("ALTER TABLE {label}\n  {clauses},\n  ALGORITHM=INSTANT;");
        targets.push(Target {
            before,
            changes,
            sql,
        });
    }
    if !groups.is_empty() {
        return Err(ReadError::Shape);
    }
    Ok(Plan {
        token: Uuid::new_v4().to_string(),
        expires: Instant::now() + REVIEW_TTL,
        database,
        fingerprint: baseline.fingerprint,
        engine: baseline.engine,
        targets,
    })
}

async fn task<T>(session: &Session, future: impl Future<Output = ReadResult<T>>) -> Result<T> {
    let mut closed = session.closed.subscribe();
    through_tunnel(session.tunnel.as_ref(), async {
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err("연결이 닫혔습니다. 다시 연결해 비교하세요.".into()),
            result = timeout(READ, future) => result.map_err(|_| "변경 처리 시간이 초과되었습니다.")?
                .map_err(|error| read_message(&error).to_owned()),
        }
    }).await
}

impl Target {
    fn label(&self) -> String {
        qualified(&self.before.schema, &self.before.object.name)
    }

    async fn current(&self, connection: &mut Conn, plan: &Plan) -> ReadResult<MysqlDiagramTable> {
        read_diagram_table(
            connection,
            &plan.database,
            &self.before.object.name,
            plan.engine == ModelEngine::MariaDb,
        )
        .await
    }

    async fn apply(
        &self,
        session: &Session,
        plan: &Plan,
        connection: &mut Conn,
        report: &mut TableReport,
    ) -> Result<()> {
        report.state = ApplyState::Rejected;
        let label = self.label();
        task(session, async {
            if let Err(error) = connection
                .query_drop(format!("LOCK TABLES {label} WRITE"))
                .await
            {
                if let Error::Server(server) = &error {
                    return Err(ReadError::InvalidQuery(match server.code {
                        1044 | 1142 | 1227 => {
                            "선택한 테이블에 LOCK TABLES 권한이 필요합니다.".into()
                        }
                        1205 | 1213 => {
                            "잠금을 얻지 못했습니다. 다른 작업이 끝난 뒤 다시 비교하세요.".into()
                        }
                        _ => read_message(&ReadError::Server(error)).to_owned(),
                    }));
                }
                return Err(error.into());
            }
            check_column_access(connection, &label).await?;
            let current = self.current(connection, plan).await?;
            let encode = |table: &MysqlDiagramTable| {
                serde_json::to_vec(&(&table.object, &table.diagram.columns))
                    .map_err(|_| ReadError::Shape)
            };
            if encode(&current)? != encode(&self.before)? {
                return Err(ReadError::InvalidQuery(
                    "검토한 테이블의 구조나 권한이 바뀌었습니다. 다시 비교하세요.".into(),
                ));
            }
            Ok(())
        })
        .await?;

        // A missing response after dispatch cannot establish whether the statement committed.
        report.state = ApplyState::Unverified;
        let server_error = task(session, async {
            match connection.query_drop(&self.sql).await {
                Ok(()) => Ok(None),
                Err(Error::Server(error)) => Ok(Some(error)),
                Err(error) => Err(error.into()),
            }
        })
        .await?;
        if let Some(error) = server_error {
            report.state = ApplyState::Rejected;
            let code = error.code;
            let message = match code {
                1142 | 1143 => "테이블 변경 권한을 확인하세요.",
                1205 | 1213 => "잠금을 얻지 못했습니다. 다른 작업이 끝난 뒤 다시 비교하세요.",
                1845 | 1846 | 1847 | 4092 | 4158 => {
                    "대상 테이블에서 ALGORITHM=INSTANT로 변경할 수 없습니다. 비교 화면에서 변경 SQL을 저장할 수 있습니다."
                }
                _ => "서버가 변경을 거부했습니다. 테이블 정의와 선택한 변경을 확인하세요.",
            };
            return Err(format!("{message} (서버 코드 {code})"));
        }
        task(session, async {
            if !self.verified(&self.current(connection, plan).await?) {
                return Err(ReadError::InvalidQuery(
                    "서버에 반영된 구조를 변경 세트와 대조할 수 없습니다. 다시 비교하세요.".into(),
                ));
            }
            Ok(())
        })
        .await?;
        report.state = ApplyState::Applied;
        task(session, async {
            Ok(connection.query_drop("UNLOCK TABLES").await?)
        })
        .await
    }

    fn verified(&self, after: &MysqlDiagramTable) -> bool {
        let before = &self.before.diagram.columns;
        let columns = &after.diagram.columns;
        let added: Vec<_> = self
            .changes
            .iter()
            .filter(|step| matches!(step.operation, ModelDdlOperation::AddColumn))
            .collect();
        if columns.len() != before.len() + added.len()
            || after.object.kind != self.before.object.kind
            || after.object.engine != self.before.object.engine
        {
            return false;
        }
        let (existing, new) = columns.split_at(before.len());
        before.iter().zip(existing).all(|(old, current)| {
            let default = self.changes.iter().find_map(|step| match step.operation {
                ModelDdlOperation::ChangeDefault { present } if step.column == old.name => {
                    Some(present)
                }
                _ => None,
            });
            let present =
                !super::same_default(current.default_sql.as_deref(), None, !current.not_null);
            old.name == current.name
                && old.declared_type == current.declared_type
                && old.primary_key_position == current.primary_key_position
                && old.not_null == current.not_null
                && old.comment == current.comment
                && old.has_unmodeled_options == current.has_unmodeled_options
                && default.map_or_else(
                    || old.default_sql == current.default_sql,
                    |expected| present == expected,
                )
        }) && added.iter().zip(new).all(|(step, column)| {
            column.name == step.column
                && !column.not_null
                && column.primary_key_position == 0
                && super::same_default(column.default_sql.as_deref(), None, true)
                && column.has_unmodeled_options.is_none()
        })
    }
}

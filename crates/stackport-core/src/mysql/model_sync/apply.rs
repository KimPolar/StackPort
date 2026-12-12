use super::{
    check_column_access, creation, qualified, scoped_steps, snapshot, validate_changes, validate_index_order,
    MysqlModelBaseline,
};
use crate::{
    insert_audit,
    model_ddl_export::{
        mysql_model_script, ModelDdlOperation, MysqlModelAlter, MysqlModelCreate, MYSQL_MODEL_MODE,
    },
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
const INDEX_TIMEOUT: Duration = Duration::from_secs(300);

pub(in crate::mysql) struct Plan {
    token: String,
    expires: Instant,
    database: String,
    fingerprint: String,
    references: Vec<u8>,
    engine: ModelEngine,
    case_insensitive_names: bool,
    creations: Vec<MysqlModelCreate>,
    targets: Vec<Target>,
}

struct Target {
    before: MysqlDiagramTable,
    changes: MysqlModelAlter,
    sql: String,
}

#[derive(Serialize)]
pub struct MysqlModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    created_tables: usize,
    index_tables: usize,
    implicit_index_drops: Vec<String>,
    requires_production_confirmation: bool,
}

#[derive(Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum ApplyState {
    Skipped,
    Applied,
    Partial,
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
            return Err(format!("적용할 변경을 1~{MAX_CHANGES}개 선택하세요."));
        }
        let (session, engine) = self.model_session(id, project).await?;
        let (creations, mut steps) = scoped_steps(&database, engine, &document, &changes)?;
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
                        &mut steps,
                    )
                    .await?;
                    let references =
                        creation::validate(connection, &baseline, &database, &creations).await?;
                    prepare(baseline, database, creations, references, steps)
                })
            })
            .await?;
        let preview = MysqlModelSyncPreview {
            token: plan.token.clone(),
            objects: plan
                .creations
                .iter()
                .map(|item| item.label.clone())
                .chain(plan.targets.iter().map(Target::label))
                .collect(),
            sql: mysql_model_script(
                &plan.creations,
                plan.targets.iter().map(|target| target.changes.reviewed_sql()),
                plan.targets.iter().any(|target| !target.changes.indexes.is_empty()),
            )?,
            created_tables: plan.creations.len(),
            index_tables: plan.targets.iter().filter(|target| !target.changes.indexes.is_empty()).count(),
            implicit_index_drops: plan.targets.iter().flat_map(|target| {
                target.changes.implicit_index_drops.iter().map(|name| format!("{} · {name}", target.label()))
            }).collect(),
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
            let references =
                creation::validate(&mut connection, &before, &plan.database, &plan.creations)
                    .await?;
            if references != plan.references {
                return Err(ReadError::InvalidQuery(
                    "검토 이후 외래 키 참조 테이블의 구조가 바뀌었습니다. 다시 비교하세요.".into(),
                ));
            }
            validate_index_order(&connection, plan.engine, plan.targets.iter().flat_map(|target| &target.changes.indexes).filter_map(|change| change.create.as_ref()))?;
            if plan.creations.iter().any(|item| item.key_sql.is_some()) || plan.targets.iter().any(|target| !target.changes.indexes.is_empty()) {
                connection
                    .query_drop("SET SESSION foreign_key_checks = 1")
                    .await?;
            }
            if plan
                .targets
                .iter()
                .map(|target| target.sql.as_str())
                .chain(plan.creations.iter().flat_map(|item| {
                    std::iter::once(item.sql.as_str()).chain(item.key_sql.as_deref())
                }))
                .any(|sql| sql.contains(['\\', '"']))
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
            .creations
            .iter()
            .map(|item| item.label.clone())
            .chain(plan.targets.iter().map(Target::label))
            .map(|table| TableReport {
                table,
                state: ApplyState::Skipped,
                detail: None,
            })
            .collect();
        plan.apply(&session, &mut connection, &mut tables).await;
        // Dropping this dedicated connection also releases locks after a network or server error.
        drop(connection);
        let applied = tables
            .iter()
            .filter(|report| report.state == ApplyState::Applied)
            .count();
        let unverified = tables
            .iter()
            .any(|report| report.state == ApplyState::Unverified);
        let affected = tables
            .iter()
            .filter(|report| matches!(report.state, ApplyState::Applied | ApplyState::Partial))
            .count();
        let complete = applied == tables.len();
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
                    outcome: if complete { "succeeded" } else { "failed" },
                    affected_count: Some(affected as i64),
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
    creations: Vec<MysqlModelCreate>,
    references: Vec<u8>,
    steps: Vec<MysqlModelAlter>,
) -> ReadResult<Plan> {
    let mut groups: BTreeMap<_, _> = steps.into_iter().map(|step| (step.table.clone(), step)).collect();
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
        let sql = changes.sql();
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
        references,
        engine: baseline.engine,
        case_insensitive_names: baseline.case_insensitive_names,
        creations,
        targets,
    })
}

impl Plan {
    async fn apply(&self, session: &Session, connection: &mut Conn, reports: &mut [TableReport]) {
        let (created, existing) = reports.split_at_mut(self.creations.len());
        let mut shapes = Vec::with_capacity(created.len());
        for (item, report) in self.creations.iter().zip(&mut *created) {
            report.state = ApplyState::Unverified;
            match execute_creation_sql(session, connection, &item.sql).await {
                Ok(Some(detail)) => {
                    report.state = ApplyState::Rejected;
                    report.detail = Some(detail);
                    return;
                }
                Err(detail) => {
                    report.detail = Some(detail);
                    return;
                }
                Ok(None) => {}
            }
            match self.created_shape(session, connection, item).await {
                Ok(table) => {
                    shapes.push(table);
                    if item.key_sql.is_some() {
                        report.state = ApplyState::Partial;
                        report.detail =
                            Some("테이블 생성 완료 · 외래 키 추가는 실행하지 않았습니다.".into());
                    } else {
                        report.state = ApplyState::Applied;
                    }
                }
                Err(detail) => {
                    report.detail = Some(format!("테이블 생성 응답을 받았습니다. {detail}"));
                    return;
                }
            }
        }
        for ((item, report), before) in self.creations.iter().zip(created).zip(shapes) {
            let Some(sql) = &item.key_sql else { continue };
            let result = self
                .apply_keys(session, connection, item, &before, sql, report)
                .await;
            if let Err(detail) = result {
                report.detail = Some(format!("테이블 생성 완료 · {detail}"));
                return;
            }
        }
        for (target, report) in self.targets.iter().zip(existing) {
            if let Err(detail) = target.apply(session, self, connection, report).await {
                report.detail = Some(detail);
                return;
            }
        }
    }

    async fn created_shape(
        &self,
        session: &Session,
        connection: &mut Conn,
        item: &MysqlModelCreate,
    ) -> Result<MysqlDiagramTable> {
        task(session, async {
            let table = creation::read_table(
                connection,
                &item.schema,
                &item.table,
                self.engine,
                self.case_insensitive_names,
            )
            .await?;
            creation::verify_shape(item, &table)?;
            creation::verify_table_constraints(connection, item, &table, self.engine).await?;
            crate::mysql::structure::verify_model_indexes(connection, &table.schema, &table.object.name, &item.indexes).await?;
            Ok(table)
        })
        .await
    }

    async fn apply_keys(
        &self,
        session: &Session,
        connection: &mut Conn,
        item: &MysqlModelCreate,
        before: &MysqlDiagramTable,
        sql: &str,
        report: &mut TableReport,
    ) -> Result<()> {
        let table = task(session, async {
            let table = creation::read_table(
                connection,
                &item.schema,
                &item.table,
                self.engine,
                self.case_insensitive_names,
            )
            .await?;
            if table_signature(&table)? != table_signature(before)? {
                return Err(ReadError::InvalidQuery(
                    "외래 키를 추가하기 전에 테이블 구조가 바뀌었습니다. 다시 비교하세요.".into(),
                ));
            }
            creation::ensure_keys_absent(connection, &table).await?;
            creation::verify_table_constraints(connection, item, &table, self.engine).await?;
            crate::mysql::structure::verify_model_indexes(connection, &table.schema, &table.object.name, &item.indexes).await?;
            Ok(table)
        })
        .await?;
        report.state = ApplyState::Unverified;
        if let Some(detail) = execute_creation_sql(session, connection, sql).await? {
            report.state = ApplyState::Partial;
            return Err(detail);
        }
        task(
            session,
            creation::verify_keys(connection, item, &table, self.case_insensitive_names),
        )
        .await?;
        report.state = ApplyState::Applied;
        report.detail = None;
        Ok(())
    }
}

async fn execute_creation_sql(
    session: &Session,
    connection: &mut Conn,
    sql: &str,
) -> Result<Option<String>> {
    task(session, async {
        match connection.query_drop(sql).await {
            Ok(()) => Ok(None),
            Err(Error::Server(error)) => {
                let code = error.code;
                let message = match code {
                    1044 | 1142 | 1143 | 1227 => "테이블 생성 또는 외래 키 적용 권한을 확인하세요.",
                    1050 => "같은 이름의 객체가 이미 있습니다. 다시 비교하세요.",
                    1205 | 1213 => "잠금을 얻지 못했습니다. 다른 작업이 끝난 뒤 다시 비교하세요.",
                    1005 | 1215 | 1822 | 1824 | 3780 => {
                        "외래 키의 참조 대상과 양쪽 열의 자료형을 확인하세요."
                    }
                    _ => "서버가 테이블 또는 외래 키 정의를 거부했습니다.",
                };
                Ok(Some(format!("{message} (서버 코드 {code})")))
            }
            Err(error) => Err(error.into()),
        }
    })
    .await
}

async fn task<T>(session: &Session, future: impl Future<Output = ReadResult<T>>) -> Result<T> {
    task_with_timeout(session, READ, future).await
}

async fn task_with_timeout<T>(session: &Session, limit: Duration, future: impl Future<Output = ReadResult<T>>) -> Result<T> {
    let mut closed = session.closed.subscribe();
    through_tunnel(session.tunnel.as_ref(), async {
        tokio::select! {
            biased;
            _ = closed.wait_for(|closed| *closed) => Err("연결이 닫혔습니다. 다시 연결해 비교하세요.".into()),
            result = timeout(limit, future) => result.map_err(|_| "변경 처리 시간이 초과되었습니다.")?
                .map_err(|error| read_message(&error).to_owned()),
        }
    }).await
}

fn table_signature(table: &MysqlDiagramTable) -> ReadResult<Vec<u8>> {
    let indexes: Vec<_> = table.index_catalog.iter().map(|index| (&index.name, &index.fingerprint)).collect();
    let keys: Vec<_> = table.diagram.foreign_keys.iter().map(|key| (
        &key.name, key.sequence, &key.from_column, &key.target_table, &key.to_column, &key.on_update, &key.on_delete,
    )).collect();
    serde_json::to_vec(&(&table.object, &table.diagram.columns, indexes, keys)).map_err(|_| ReadError::Shape)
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
            if table_signature(&current)? != table_signature(&self.before)? {
                return Err(ReadError::InvalidQuery(
                    "검토한 테이블의 구조나 권한이 바뀌었습니다. 다시 비교하세요.".into(),
                ));
            }
            Ok(())
        })
        .await?;

        // A missing response after dispatch cannot establish whether the statement committed.
        report.state = ApplyState::Unverified;
        let index_change = !self.changes.indexes.is_empty();
        let limit = if index_change { INDEX_TIMEOUT } else { READ };
        let server_error = task_with_timeout(session, limit, async {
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
                1061 => "같은 이름의 인덱스가 있습니다. 다시 비교하세요.",
                1062 => "기존 데이터에 중복값이 있어 UNIQUE 인덱스를 만들 수 없습니다.",
                1075 => "자동 증가 열에 필요한 키 또는 인덱스를 확인하세요.",
                1553 => "외래 키에 필요한 인덱스입니다. 참조 관계를 확인하세요.",
                1205 | 1213 => "잠금을 얻지 못했습니다. 다른 작업이 끝난 뒤 다시 비교하세요.",
                1845 | 1846 | 1847 | 4092 | 4158 if index_change => {
                    "대상 테이블에서 ALGORITHM=INPLACE로 변경할 수 없습니다. 테이블 구조와 인덱스를 확인하세요."
                }
                1845 | 1846 | 1847 | 4092 | 4158 => {
                    "대상 테이블에서 ALGORITHM=INSTANT로 변경할 수 없습니다. 비교 화면에서 변경 SQL을 저장할 수 있습니다."
                }
                _ => "서버가 변경을 거부했습니다. 테이블 정의와 선택한 변경을 확인하세요.",
            };
            return Err(format!("{message} (서버 코드 {code})"));
        }
        let removed = task(session, async {
            let after = self.current(connection, plan).await?;
            self.verified_indexes(&after).filter(|_| self.verified_columns(&after)).ok_or_else(|| ReadError::InvalidQuery(
                "서버에 반영된 구조를 변경 세트와 대조할 수 없습니다. 다시 비교하세요.".into(),
            ))
        })
        .await?;
        report.state = ApplyState::Applied;
        if !removed.is_empty() {
            report.detail = Some(format!("서버가 기존 외래 키 보조 인덱스를 정리했습니다. {}", removed.join(", ")));
        }
        task(session, async {
            Ok(connection.query_drop("UNLOCK TABLES").await?)
        })
        .await
    }

    fn verified_indexes(&self, after: &MysqlDiagramTable) -> Option<Vec<String>> {
        let mut remaining: BTreeMap<_, _> = after.index_catalog.iter().map(|index| (index.name.to_lowercase(), index)).collect();
        for change in &self.changes.indexes {
            let actual = remaining.remove(&change.name.to_lowercase());
            if !match &change.create {
                Some(index) => actual.is_some_and(|actual| actual.matches(index)),
                None => actual.is_none(),
            } {
                return None;
            }
        }
        let mut implicit_drops = Vec::new();
        for before in &self.before.index_catalog {
            let key = before.name.to_lowercase();
            if self.changes.indexes.iter().any(|change| change.name.to_lowercase() == key) { continue; }
            match remaining.remove(&key) {
                Some(actual) if actual.fingerprint == before.fingerprint => {}
                None if self.changes.implicit_index_drops.contains(&before.name) => implicit_drops.push(before.name.clone()),
                _ => return None,
            }
        }
        remaining.is_empty().then_some(implicit_drops)
    }

    fn verified_columns(&self, after: &MysqlDiagramTable) -> bool {
        let before = &self.before.diagram.columns;
        let columns = &after.diagram.columns;
        let added: Vec<_> = self
            .changes
            .columns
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
            let default = self.changes.columns.iter().find_map(|step| match step.operation {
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
                && old.identity == current.identity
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
                && column.identity.is_none()
        })
    }
}

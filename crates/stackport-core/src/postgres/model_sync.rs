use super::{
    diagram::{self, Column, Table},
    edit,
    session::pg_error,
};
use crate::{
    model_ddl_export::{postgres_model_steps, ModelDdlChange, ModelDdlOperation, ModelDdlStep},
    quote_identifier, ModelDefinition, ModelEngine, Result,
};
use serde::Serialize;
use std::{
    collections::{BTreeMap, HashMap},
    time::{Duration, Instant},
};
use tokio::time::timeout;
use tokio_postgres::{Client, Transaction};
use uuid::Uuid;

mod creation;
use creation::CreationPlan;

const TTL: Duration = Duration::from_secs(600);
const MAX_CHANGES: usize = 32;

#[derive(Default)]
pub(super) struct State {
    baseline: Option<Baseline>,
    review: Option<Plan>,
}

struct Baseline {
    token: String,
    expires: Instant,
    tables: Vec<Table>,
    creation_scopes: Vec<diagram::CreationScope>,
}

pub(super) struct Plan {
    token: String,
    expires: Instant,
    targets: Vec<Target>,
    creation: CreationPlan,
}

struct Target {
    before: Table,
    steps: Vec<ModelDdlStep>,
}

#[derive(Serialize)]
pub struct PostgresModelSyncPreview {
    token: String,
    objects: Vec<String>,
    sql: String,
    requires_production_confirmation: bool,
}

#[derive(Serialize)]
pub struct PostgresModelSyncReport {
    pub(super) objects: usize,
    pub(super) columns: usize,
    pub(super) tables: usize,
    pub(super) audit_warning: bool,
}

impl State {
    pub(super) fn record_baseline(&mut self, diagram: &mut diagram::PostgresModelBaseline) {
        let token = Uuid::new_v4().to_string();
        self.baseline = Some(Baseline {
            token: token.clone(),
            expires: Instant::now() + TTL,
            tables: diagram.diagram.tables.clone(),
            creation_scopes: diagram.creation_scopes.clone(),
        });
        self.review = None;
        diagram.review_token = token;
    }

    pub(super) fn prepare(
        &self,
        baseline: &str,
        document: &ModelDefinition,
        changes: &[ModelDdlChange],
    ) -> Result<Plan> {
        let baseline = self
            .baseline
            .as_ref()
            .filter(|item| item.token == baseline && item.expires > Instant::now())
            .ok_or("모델 비교 기준이 만료되었습니다. 다시 비교하세요.")?;
        if changes.is_empty() || changes.len() > MAX_CHANGES {
            return Err(format!(
                "PostgreSQL에 적용할 변경을 1~{MAX_CHANGES}개 선택하세요."
            ));
        }
        let (tables, statements) = postgres_model_steps(document, changes)?;
        let creation = CreationPlan::new(tables, &baseline.creation_scopes)?;
        let available: HashMap<_, _> = baseline
            .tables
            .iter()
            .map(|table| ((table.schema.as_str(), table.name.as_str()), table))
            .collect();
        let mut targets = BTreeMap::<_, Target>::new();
        for step in statements {
            let table = available
                .get(&(step.schema.as_str(), step.table.as_str()))
                .ok_or("비교할 때 읽은 PostgreSQL 테이블을 선택하세요.")?;
            if !table.can_apply_model || !table.can_add_columns {
                return Err(format!(
                    "{}의 소유 권한이 있는 일반 테이블을 선택하세요.",
                    table.label
                ));
            }
            let column = table
                .columns
                .iter()
                .find(|column| column.name == step.column);
            match (column, &step.operation) {
                (None, ModelDdlOperation::AddColumn) => {}
                (Some(column), ModelDdlOperation::ChangeDefault { .. })
                    if column.can_change_default
                        && column.default_sql.as_deref().is_none_or(|value| {
                            value.chars().count() <= crate::schema_model::DEFAULT_SQL_LIMIT
                        }) => {}
                _ => {
                    return Err(format!(
                        "{}.{} 열의 구조가 적용할 변경과 맞지 않습니다. 다시 비교하세요.",
                        table.label, step.column
                    ))
                }
            }
            targets
                .entry((step.schema.clone(), step.table.clone()))
                .or_insert_with(|| Target {
                    before: (*table).clone(),
                    steps: Vec::new(),
                })
                .steps
                .push(step);
        }
        Ok(Plan {
            token: Uuid::new_v4().to_string(),
            expires: baseline.expires,
            targets: targets.into_values().collect(),
            creation,
        })
    }

    pub(super) fn review(
        &mut self,
        baseline: &str,
        plan: Plan,
        production: bool,
    ) -> Result<PostgresModelSyncPreview> {
        if self
            .baseline
            .as_ref()
            .is_none_or(|item| item.token != baseline || item.expires <= Instant::now())
        {
            return Err("비교 기준이 변경되었습니다. 다시 비교하세요.".into());
        }
        let preview = plan.preview(production);
        self.review = Some(plan);
        Ok(preview)
    }

    pub(super) fn discard(&mut self, token: &str) {
        if self
            .baseline
            .as_ref()
            .is_some_and(|item| item.token == token)
        {
            self.baseline = None;
            self.review = None;
        } else if self.review.as_ref().is_some_and(|item| item.token == token) {
            self.review = None;
        }
    }

    pub(super) fn take_review(&mut self, token: &str) -> Result<Plan> {
        if self
            .review
            .as_ref()
            .is_none_or(|plan| plan.token != token || plan.expires <= Instant::now())
        {
            return Err("PostgreSQL 변경 미리보기가 만료되었습니다. 다시 검토하세요.".into());
        }
        Ok(self.review.take().expect("checked review"))
    }
}

impl Plan {
    fn preview(&self, production: bool) -> PostgresModelSyncPreview {
        let statements: Vec<_> = std::iter::once("BEGIN;".to_string())
            .chain(self.targets.iter().map(Target::lock))
            .chain(self.creation.tables.iter().map(|table| table.sql.clone()))
            .chain(
                self.targets
                    .iter()
                    .flat_map(|target| target.steps.iter().map(|step| step.sql(ModelEngine::Postgres))),
            )
            .chain(self.creation.tables.iter().flat_map(|table| table.finish_sql()).map(str::to_owned))
            .chain(std::iter::once("COMMIT;\n".into()))
            .collect();
        PostgresModelSyncPreview {
            token: self.token.clone(),
            objects: self
                .targets
                .iter()
                .map(|target| target.before.label.clone())
                .chain(self.creation.tables.iter().map(|table| table.label.clone()))
                .collect(),
            sql: statements.join("\n\n"),
            requires_production_confirmation: production,
        }
    }

    async fn read_targets(&self, tx: &Transaction<'_>) -> Result<HashMap<u32, Table>> {
        let ids = self.targets.iter().map(|target| target.before.id).collect();
        Ok(diagram::read_diagram(tx, ids, None, false)
            .await?
            .tables
            .into_iter()
            .map(|table| (table.id, table))
            .collect())
    }

    pub(super) async fn prepare(&mut self, tx: &Transaction<'_>) -> Result<()> {
        self.recheck_targets(tx).await?;
        self.creation.prepare(tx).await
    }

    async fn recheck_targets(&self, tx: &Transaction<'_>) -> Result<()> {
        if self.targets.is_empty() {
            return Ok(());
        }
        let tables = self.read_targets(tx).await?;
        for target in &self.targets {
            if tables.get(&target.before.id) != Some(&target.before) {
                return Err(format!(
                    "{} 대상 구조나 권한이 변경되었습니다. 다시 비교하세요.",
                    target.before.label
                ));
            }
        }
        Ok(())
    }

    pub(super) async fn apply(
        &self,
        client: &mut Client,
    ) -> Result<Option<PostgresModelSyncReport>> {
        let tx = timeout(Duration::from_secs(32), async {
            let tx = client
                .build_transaction()
                .read_only(false)
                .start()
                .await
                .map_err(pg_error)?;
            for target in &self.targets {
                tx.execute(&target.lock(), &[]).await.map_err(pg_error)?;
            }
            self.recheck_targets(&tx).await?;
            self.creation.recheck(&tx).await?;
            for table in &self.creation.tables {
                tx.execute(&table.sql, &[]).await.map_err(pg_error)?;
            }
            for target in &self.targets {
                for step in &target.steps {
                    tx.execute(&step.sql(ModelEngine::Postgres), &[]).await.map_err(pg_error)?;
                }
            }
            for table in &self.creation.tables {
                for sql in table.finish_sql() {
                    tx.execute(sql, &[]).await.map_err(pg_error)?;
                }
            }
            if !self.targets.is_empty() {
                let after = self.read_targets(&tx).await?;
                for target in &self.targets {
                    if !after.get(&target.before.id).is_some_and(|table| target.verified(table)) {
                        return Err(format!("{}의 열 구성이 검토한 변경과 일치하지 않습니다.", target.before.label));
                    }
                }
            }
            self.creation.verify(&tx).await?;
            Ok::<_, String>(tx)
        })
        .await
        .map_err(|_| "PostgreSQL 모델 변경을 검증하는 시간이 초과되었습니다.")??;
        if !edit::commit(tx).await? {
            return Ok(None);
        }
        Ok(Some(PostgresModelSyncReport {
            objects: self.targets.len() + self.creation.tables.len(),
            columns: self.targets.iter().map(|target| target.steps.len()).sum(),
            tables: self.creation.tables.len(),
            audit_warning: false,
        }))
    }
}

impl Target {
    fn lock(&self) -> String {
        format!(
            "LOCK TABLE ONLY {}.{} IN ACCESS EXCLUSIVE MODE NOWAIT;",
            quote_identifier(&self.before.schema),
            quote_identifier(&self.before.name)
        )
    }

    fn verified(&self, table: &Table) -> bool {
        let added: Vec<_> = self
            .steps
            .iter()
            .filter(|step| matches!(step.operation, ModelDdlOperation::AddColumn))
            .collect();
        if table.columns.len() != self.before.columns.len() + added.len() {
            return false;
        }
        let (existing, new) = table.columns.split_at(self.before.columns.len());
        let defaults: HashMap<_, _> = self
            .steps
            .iter()
            .filter_map(|step| match step.operation {
                ModelDdlOperation::ChangeDefault { present } => {
                    Some((step.column.as_str(), present))
                }
                ModelDdlOperation::AddColumn => None,
            })
            .collect();
        self.before
            .columns
            .iter()
            .zip(existing)
            .all(|(before, after)| {
                if let Some(present) = defaults.get(before.name.as_str()) {
                    after.default_oid.is_some() == *present
                        && column_without_default(after) == column_without_default(before)
                } else {
                    before == after
                }
            })
            && added.iter().zip(new).all(|(step, column)| {
                column.name == step.column
                    && !column.not_null
                    && column.primary_key_position == 0
                    && column.default_oid.is_none()
                    && column.can_change_default
            })
    }
}

fn column_without_default(column: &Column) -> Column {
    let mut column = column.clone();
    column.default_oid = None;
    column.default_sql = None;
    column
}

//! Project-local dashboard definitions. Versions contain a chart layout and
//! optional source references, never query text, parameter values or datasets.
use super::{
    db_error, insert_audit, require_changed, sql_templates::require_active_project, valid_name,
    AuditRecord, Result, Store,
};
use rusqlite::{params, Connection, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

mod fields;

pub(super) const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS dashboards (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name TEXT NOT NULL COLLATE NOCASE,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 100),
    UNIQUE (project_id, name)
);
CREATE TABLE IF NOT EXISTS dashboard_revisions (
    dashboard_id TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 100),
    name TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    chart_count INTEGER NOT NULL CHECK (chart_count BETWEEN 1 AND 48),
    source TEXT NOT NULL,
    layout TEXT NOT NULL,
    PRIMARY KEY (dashboard_id, revision)
);";

// v80 only allowed a single page. Widen the summary constraint inside the
// workspace migration transaction without decoding or rewriting old layouts.
pub(super) fn migrate_v80(db: &Connection) -> Result<()> {
    db.execute_batch("ALTER TABLE dashboard_revisions RENAME TO dashboard_revisions_v80;")
        .map_err(db_error)?;
    db.execute_batch(SCHEMA).map_err(db_error)?;
    db.execute_batch(
        "INSERT INTO dashboard_revisions(rowid, dashboard_id, revision, name, updated_at, chart_count, source, layout)
         SELECT rowid, dashboard_id, revision, name, updated_at, chart_count, source, layout
         FROM dashboard_revisions_v80;
         DROP TABLE dashboard_revisions_v80;",
    )
    .map_err(db_error)
}

const MAX_DASHBOARDS: i64 = 128;
const MAX_VERSIONS: i64 = 100;
const STALE: &str = "대시보드가 변경되었거나 삭제되었습니다. 목록을 새로 고친 뒤 다시 시도하세요.";
const INVALID: &str = "대시보드 구성을 확인할 수 없습니다.";
const BAD_FIELD: &str = "대시보드의 열 구성이 올바르지 않습니다.";
const BAD_CHART: &str = "차트 설정이 올바르지 않습니다.";
const BAD_CONTROL: &str = "공통 필터의 열, 방식과 이름을 확인하세요.";
const BAD_PAGE: &str = "페이지 이름과 페이지별 차트 수를 확인하세요.";

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum DashboardSource {
    Result {},
    SqliteObject {
        profile_id: String,
        object: String,
    },
    SqliteTemplate {
        profile_id: String,
        template_id: String,
        template_revision: i64,
    },
}

// An omitted display setting keeps the legacy chart behavior. An explicit
// null is malformed, just like any other value of the wrong type.
fn display_setting<'de, D, T>(de: D) -> std::result::Result<Option<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(de).map(Some)
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardChart {
    pub title: String,
    pub kind: String,
    pub unit: String,
    pub color: String,
    pub labels: bool,
    #[serde(
        default,
        deserialize_with = "display_setting",
        skip_serializing_if = "Option::is_none"
    )]
    pub tooltip: Option<String>,
    #[serde(
        default,
        deserialize_with = "display_setting",
        skip_serializing_if = "Option::is_none"
    )]
    pub legend: Option<String>,
    #[serde(
        default,
        deserialize_with = "display_setting",
        skip_serializing_if = "Option::is_none"
    )]
    pub grid: Option<bool>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub dimension: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub axis: Option<usize>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub measure: Option<usize>,
    pub rollup: String,
    pub sort: String,
    pub limit: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardControl {
    pub column: usize,
    pub mode: String,
    pub name: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardPage {
    pub name: String,
    pub count: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardLayout {
    pub columns: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<fields::CalculatedField>,
    pub charts: Vec<DashboardChart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pages: Vec<DashboardPage>,
    pub filter_columns: Vec<usize>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub controls: Vec<DashboardControl>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DashboardInput {
    #[serde(deserialize_with = "Option::deserialize")]
    pub id: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub revision: Option<i64>,
    pub name: String,
    pub source: DashboardSource,
    pub layout: DashboardLayout,
}

#[derive(Debug, Serialize)]
pub struct DashboardSummary {
    pub id: String,
    pub name: String,
    pub revision: i64,
    pub updated_at: String,
    pub chart_count: usize,
    pub source: DashboardSource,
}

#[derive(Debug, Serialize)]
pub struct Dashboard {
    #[serde(flatten)]
    pub summary: DashboardSummary,
    pub layout: DashboardLayout,
    pub latest_revision: i64,
}

fn plain_text(value: &str, limit: usize) -> bool {
    value.len() <= limit * 4
        && value.encode_utf16().count() <= limit
        && !value.chars().any(char::is_control)
}

impl DashboardChart {
    fn valid_display(&self) -> bool {
        let kind = self.kind.as_str();
        let side_legend = matches!(kind, "pie" | "donut" | "treemap");
        let legend = match self.legend.as_deref() {
            None => true,
            Some("left") => side_legend,
            Some("hidden") => {
                side_legend || matches!(kind, "pareto" | "waterfall" | "box" | "range" | "heatmap")
            }
            _ => false,
        };
        let grid = match self.grid {
            None => true,
            Some(false) => matches!(
                kind,
                "bar"
                    | "horizontal"
                    | "lollipop"
                    | "line"
                    | "area"
                    | "pareto"
                    | "waterfall"
                    | "scatter"
                    | "bubble"
                    | "histogram"
                    | "box"
                    | "range"
                    | "radar"
            ),
            Some(true) => false,
        };
        legend && grid && matches!(self.tooltip.as_deref(), None | Some("rows" | "off"))
    }

    fn valid_grouping(&self, len: usize, text_fields: &HashSet<usize>) -> bool {
        let pair = matches!(self.kind.as_str(), "scatter" | "bubble" | "map" | "heatmap");
        let text = |i| text_fields.contains(&i);
        if pair != self.axis.is_some()
            || self
                .axis
                .is_some_and(|y| y >= len || self.dimension.is_none() || self.dimension == Some(y))
            || (self.rollup != "distinct" && self.measure.is_some_and(text))
            || (pair
                && self.kind != "heatmap"
                && (self.dimension.is_some_and(text) || self.axis.is_some_and(text)))
        {
            return false;
        }
        match self.kind.as_str() {
            "histogram" => {
                return self.rollup == "count" && self.dimension.is_none() && self.measure.is_some()
            }
            "box" | "range" if self.rollup != "mean" => return false,
            "scatter" if self.rollup != "count" => return false,
            "bubble" | "map" if !matches!(self.rollup.as_str(), "sum" | "count") => return false,
            "pareto" if self.sort != "desc" => return false,
            _ => {}
        }
        (self.rollup == "count") == self.measure.is_none()
    }
}

impl DashboardPage {
    pub(super) fn validate(pages: &[Self], chart_count: usize) -> Result<()> {
        // Pages partition the ordered chart list. An omitted page list is the
        // original single page layout and retains its six-chart limit.
        let per_page = 1..=6;
        if pages.is_empty() {
            if !per_page.contains(&chart_count) {
                return Err("한 페이지에는 1개에서 6개까지 차트를 저장할 수 있습니다.".into());
            }
            return Ok(());
        }
        if pages.len() > 8 {
            return Err("대시보드에는 최대 8개 페이지를 저장할 수 있습니다.".into());
        }
        let mut names = HashSet::new();
        let mut total = 0;
        for page in pages {
            let name = page.name.as_str();
            if !per_page.contains(&page.count)
                || name.is_empty()
                || !plain_text(name, 40)
                || name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') != name
                || !names.insert(name)
            {
                return Err(BAD_PAGE.into());
            }
            total += page.count;
        }
        if total != chart_count {
            return Err(BAD_PAGE.into());
        }
        Ok(())
    }
}

impl DashboardLayout {
    fn validate_controls(&self, text_fields: &HashSet<usize>) -> Result<()> {
        // A control describes one existing filter column. Selections and bounds
        // belong to the open dashboard and must not be stored in the revision.
        let mut available: HashSet<_> = self.filter_columns.iter().copied().collect();
        let mut names = HashSet::new();
        for control in &self.controls {
            let valid_mode = match control.mode.as_str() {
                "value" => true,
                "number" => !text_fields.contains(&control.column),
                "date" => {
                    control.column < self.columns.len() || text_fields.contains(&control.column)
                }
                _ => false,
            };
            let name = control.name.as_str();
            if !available.remove(&control.column)
                || !valid_mode
                || !plain_text(name, 48)
                || name.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}') != name
                || (!name.is_empty() && !names.insert(name))
            {
                return Err(BAD_CONTROL.into());
            }
        }
        Ok(())
    }

    fn validate(&self) -> Result<()> {
        let sources = self.columns.len();
        let len = sources + self.fields.len();
        if !(1..=128).contains(&sources)
            || self.columns.iter().any(|s| {
                s.len() != 64
                    || !s
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            || self.columns.iter().collect::<HashSet<_>>().len() != sources
            || self.filter_columns.len() > len
            || self.filter_columns.iter().any(|&i| i >= len)
            || self.filter_columns.iter().collect::<HashSet<_>>().len() != self.filter_columns.len()
        {
            return Err(BAD_FIELD.into());
        }
        DashboardPage::validate(&self.pages, self.charts.len())?;
        let mut used: HashSet<_> = self.filter_columns.iter().copied().collect();
        let text_fields = fields::validate(&self.fields, sources, &mut used)?;
        self.validate_controls(&text_fields)?;
        for chart in &self.charts {
            if !plain_text(&chart.title, 60)
                || !plain_text(&chart.unit, 12)
                || !matches!(
                    chart.kind.as_str(),
                    "bar"
                        | "horizontal"
                        | "line"
                        | "area"
                        | "pie"
                        | "donut"
                        | "lollipop"
                        | "kpi"
                        | "treemap"
                        | "table"
                        | "funnel"
                        | "pareto"
                        | "waterfall"
                        | "radar"
                        | "box"
                        | "range"
                        | "histogram"
                        | "scatter"
                        | "bubble"
                        | "map"
                        | "heatmap"
                )
                || !matches!(
                    chart.rollup.as_str(),
                    "count" | "distinct" | "sum" | "mean" | "min" | "max"
                )
                || !matches!(chart.sort.as_str(), "source" | "label" | "asc" | "desc")
                || !matches!(chart.limit, 3 | 5 | 8 | 10 | 12)
                || chart.color.len() != 7
                || !chart.color.starts_with('#')
                || !chart.color.bytes().skip(1).all(|b| b.is_ascii_hexdigit())
                || chart.dimension.is_some_and(|i| i >= len)
                || chart.measure.is_some_and(|i| i >= len)
                || !chart.valid_display()
                || !chart.valid_grouping(len, &text_fields)
            {
                return Err(BAD_CHART.into());
            }
            used.extend(chart.dimension);
            used.extend(chart.axis);
            used.extend(chart.measure);
        }
        // Calculations can be saved for later use. Only source fingerprints
        // must be consumed, except for the anchor of an ungrouped count.
        used.retain(|&i| i < sources);
        if used.len().max(1) != sources {
            return Err(BAD_FIELD.into());
        }
        Ok(())
    }
}

// Old layouts remain readable if the referenced connection or template is
// removed. Validate links when publishing; a reference never grants access.
fn verify_source(db: &Connection, project_id: &str, source: &DashboardSource) -> Result<()> {
    let profile_id =
        match source {
            DashboardSource::Result {} => return Ok(()),
            DashboardSource::SqliteObject { profile_id, object } => {
                if object.trim().is_empty() || !plain_text(object, 1024) {
                    return Err("SQLite 테이블 또는 뷰 이름을 확인하세요.".into());
                }
                profile_id
            }
            DashboardSource::SqliteTemplate {
                profile_id,
                template_id,
                template_revision,
            } => {
                let found: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM sql_templates WHERE project_id = ?1 AND id = ?2
                 AND revision = ?3 AND dialect IN ('sqlite','common'))",
                params![project_id, template_id, template_revision], |row| row.get(0),
            ).map_err(db_error)?;
                if !found {
                    return Err("현재 프로젝트의 SQLite SQL 템플릿과 버전을 확인하세요.".into());
                }
                profile_id
            }
        };
    let found: bool = db
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM profiles WHERE project_id = ?1 AND id = ?2)",
            params![project_id, profile_id],
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if !found {
        return Err("현재 프로젝트의 SQLite 연결을 찾을 수 없습니다.".into());
    }
    Ok(())
}

impl Store {
    pub fn list_dashboards(&self, project_id: &str) -> Result<Vec<DashboardSummary>> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        require_active_project(&tx, project_id)?;
        let mut statement = tx.prepare(
            "SELECT d.id, r.name, r.revision, r.updated_at, r.chart_count, r.source
             FROM dashboards d JOIN dashboard_revisions r ON r.dashboard_id = d.id AND r.revision = d.revision
             WHERE d.project_id = ?1 ORDER BY r.updated_at DESC, d.name, d.id",
        ).map_err(db_error)?;
        let mut rows = statement.query([project_id]).map_err(db_error)?;
        let mut dashboards = Vec::new();
        while let Some(row) = rows.next().map_err(db_error)? {
            dashboards.push(summary(row)?);
        }
        Ok(dashboards)
    }

    pub fn read_dashboard(
        &self,
        project_id: &str,
        id: &str,
        revision: Option<i64>,
    ) -> Result<Dashboard> {
        let mut db = self.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        require_active_project(&tx, project_id)?;
        load(&tx, project_id, id, revision)
    }

    pub fn save_dashboard(&self, project_id: &str, input: DashboardInput) -> Result<Dashboard> {
        let name = valid_name(&input.name)?;
        if !plain_text(name, 100) {
            return Err("대시보드 이름에는 제어 문자 없이 100자까지 입력하세요.".into());
        }
        input.layout.validate()?;
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        require_active_project(&tx, project_id)?;
        verify_source(&tx, project_id, &input.source)?;
        let (id, revision, operation) = match (input.id, input.revision) {
            (None, None) => {
                let count: i64 = tx
                    .query_row(
                        "SELECT count(*) FROM dashboards WHERE project_id = ?1",
                        [project_id],
                        |row| row.get(0),
                    )
                    .map_err(db_error)?;
                if count >= MAX_DASHBOARDS {
                    return Err("프로젝트에는 대시보드를 최대 128개 저장할 수 있습니다.".into());
                }
                let id = Uuid::new_v4().to_string();
                tx.execute(
                    "INSERT INTO dashboards(id, project_id, name, revision) VALUES(?1, ?2, ?3, 1)",
                    params![id, project_id, name],
                )
                .map_err(write_error)?;
                (id, 1, "dashboard.create")
            }
            (Some(id), Some(revision)) if (1..=MAX_VERSIONS).contains(&revision) => {
                if revision == MAX_VERSIONS {
                    return Err("버전 100개를 모두 사용했습니다. 다른 이름으로 저장하세요.".into());
                }
                let changed = tx
                    .execute(
                        "UPDATE dashboards SET name = ?4, revision = revision + 1
                     WHERE project_id = ?1 AND id = ?2 AND revision = ?3",
                        params![project_id, id, revision, name],
                    )
                    .map_err(write_error)?;
                require_changed(changed, STALE)?;
                (id, revision + 1, "dashboard.update")
            }
            _ => return Err(STALE.into()),
        };
        tx.execute(
            "INSERT INTO dashboard_revisions(dashboard_id, revision, name, chart_count, source, layout)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, revision, name, input.layout.charts.len(),
                serde_json::to_string(&input.source).map_err(|_| INVALID)?,
                serde_json::to_string(&input.layout).map_err(|_| INVALID)?],
        ).map_err(db_error)?;
        let saved = load(&tx, project_id, &id, None)?;
        record(&tx, project_id, operation)?;
        tx.commit().map_err(db_error)?;
        Ok(saved)
    }

    pub fn delete_dashboard(&self, project_id: &str, id: &str, revision: i64) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(db_error)?;
        require_active_project(&tx, project_id)?;
        let changed = tx
            .execute(
                "DELETE FROM dashboards WHERE project_id = ?1 AND id = ?2 AND revision = ?3",
                params![project_id, id, revision],
            )
            .map_err(db_error)?;
        require_changed(changed, STALE)?;
        record(&tx, project_id, "dashboard.delete")?;
        tx.commit().map_err(db_error)
    }
}

fn summary(row: &Row<'_>) -> Result<DashboardSummary> {
    let source: String = row.get(5).map_err(db_error)?;
    Ok(DashboardSummary {
        id: row.get(0).map_err(db_error)?,
        name: row.get(1).map_err(db_error)?,
        revision: row.get(2).map_err(db_error)?,
        updated_at: row.get(3).map_err(db_error)?,
        chart_count: row.get(4).map_err(db_error)?,
        source: serde_json::from_str(&source).map_err(|_| INVALID)?,
    })
}

fn load(db: &Connection, project_id: &str, id: &str, revision: Option<i64>) -> Result<Dashboard> {
    let mut statement = db.prepare(
        "SELECT d.id, r.name, r.revision, r.updated_at, r.chart_count, r.source, r.layout, d.revision
         FROM dashboards d JOIN dashboard_revisions r ON r.dashboard_id = d.id
         AND r.revision = coalesce(?3, d.revision) WHERE d.project_id = ?1 AND d.id = ?2",
    ).map_err(db_error)?;
    let mut rows = statement
        .query(params![project_id, id, revision])
        .map_err(db_error)?;
    let row = rows.next().map_err(db_error)?.ok_or(STALE)?;
    let summary = summary(row)?;
    let json: String = row.get(6).map_err(db_error)?;
    let layout: DashboardLayout = serde_json::from_str(&json).map_err(|_| INVALID)?;
    layout.validate()?;
    if summary.chart_count != layout.charts.len() {
        return Err(INVALID.into());
    }
    Ok(Dashboard {
        summary,
        layout,
        latest_revision: row.get(7).map_err(db_error)?,
    })
}

fn write_error(error: rusqlite::Error) -> String {
    if matches!(&error, rusqlite::Error::SqliteFailure(code, _) if code.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_UNIQUE)
    {
        return "프로젝트에 같은 이름의 대시보드가 있습니다.".into();
    }
    db_error(error)
}

fn record(db: &Connection, project_id: &str, operation: &'static str) -> Result<()> {
    insert_audit(
        db,
        AuditRecord {
            correlation_id: &Uuid::new_v4().to_string(),
            operation,
            project_id: Some(project_id),
            profile_id: None,
            environment: None,
            object_name: None,
            outcome: "succeeded",
            affected_count: Some(1),
        },
    )
}

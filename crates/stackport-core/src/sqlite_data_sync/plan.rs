use super::snapshot::{RowPair, Snapshot};
use super::{
    db_error, has_triggers, open_schema_db, snapshots, Change, Counts, Result, Review, Sample,
    SqliteDataSyncSelection, Statements, Store, REVIEW_LIFETIME,
};
use rusqlite::{Connection, DatabaseName};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, path::Path, sync::Arc};
use uuid::Uuid;

pub(super) const PAGE_SIZE: usize = 12;
pub(super) const PEER_SCHEMA: &str = "sync_peer";

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum SyncSide {
    Source,
    Target,
}

impl SyncSide {
    pub(super) const ALL: [Self; 2] = [Self::Source, Self::Target];

    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Source => "기준",
            Self::Target => "대상",
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
pub struct SqliteSyncSides<T> {
    pub source: T,
    pub target: T,
}

impl<T> SqliteSyncSides<T> {
    pub(super) fn get(&self, side: SyncSide) -> &T {
        match side {
            SyncSide::Source => &self.source,
            SyncSide::Target => &self.target,
        }
    }

    pub(super) fn get_mut(&mut self, side: SyncSide) -> &mut T {
        match side {
            SyncSide::Source => &mut self.source,
            SyncSide::Target => &mut self.target,
        }
    }
}

#[derive(Deserialize)]
pub struct SqliteDataDifferencePageInput {
    change: Change,
    offset: usize,
}

#[derive(Serialize)]
pub struct SqliteDataDifferencePage {
    rows: Vec<Sample>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Decision {
    KeepSource,
    KeepTarget,
    #[default]
    Skip,
}

#[derive(Deserialize)]
struct RowDecision {
    row_id: usize,
    decision: Decision,
}

#[derive(Deserialize)]
pub struct SqliteDataSyncPlanInput {
    bidirectional: bool,
    selection: SqliteDataSyncSelection,
    #[serde(default)]
    priority: Decision,
    #[serde(default)]
    rows: Vec<RowDecision>,
}

pub(super) struct PlannedRow {
    pub id: usize,
    pub side: SyncSide,
    pub change: Change,
}

#[derive(Default)]
pub(super) struct Plan {
    pub rows: Vec<PlannedRow>,
    pub counts: SqliteSyncSides<Counts>,
}

impl Plan {
    fn push(&mut self, id: usize, side: SyncSide, change: Change) {
        self.rows.push(PlannedRow { id, side, change });
        *self.counts.get_mut(side).for_change(change) += 1;
    }

    pub(super) fn writes(&self, side: SyncSide) -> bool {
        self.counts.get(side).writes() > 0
    }

    pub(super) fn legacy(
        selection: &SqliteDataSyncSelection,
        source: &Snapshot,
        target: &Snapshot,
    ) -> Self {
        let mut plan = Self::default();
        for (id, change, _) in numbered(source, target) {
            if selection.includes(change) {
                plan.push(id, SyncSide::Target, change);
            }
        }
        plan
    }

    fn choose(
        input: SqliteDataSyncPlanInput,
        source: &Snapshot,
        target: &Snapshot,
    ) -> Result<Self> {
        if input.bidirectional && input.selection.delete {
            return Err("양방향 동기화에서 삭제할 행은 직접 선택하세요.".into());
        }
        if input.rows.len() > source.rows.len() + target.rows.len() {
            return Err("현재 비교에서 선택한 행을 찾을 수 없습니다.".into());
        }
        let mut decisions = HashMap::new();
        for row in &input.rows {
            if decisions.insert(row.row_id, row.decision).is_some() {
                return Err("같은 행에는 한 가지 처리만 선택하세요.".into());
            }
        }
        let mut plan = Self::default();
        for (id, change, _) in numbered(source, target) {
            let decision = decisions.remove(&id);
            if change == Change::OutsideScope {
                if decision.is_some_and(|decision| decision != Decision::Skip) {
                    return Err("범위 충돌이 있는 행은 동기화할 수 없습니다.".into());
                }
                continue;
            }
            let decision = decision.unwrap_or_else(|| input.default_decision(change));
            match decision {
                Decision::KeepSource => plan.push(id, SyncSide::Target, change),
                Decision::KeepTarget if input.bidirectional => {
                    let reversed = match change {
                        Change::Insert => Change::Delete,
                        Change::Delete => Change::Insert,
                        Change::Update => Change::Update,
                        Change::OutsideScope => unreachable!(),
                    };
                    plan.push(id, SyncSide::Source, reversed);
                }
                Decision::KeepTarget | Decision::Skip => {}
            }
        }
        if !decisions.is_empty() {
            return Err("현재 비교에서 선택한 행을 찾을 수 없습니다.".into());
        }
        if plan.rows.is_empty() {
            return Err("적용할 행을 선택하세요.".into());
        }
        Ok(plan)
    }
}

impl SqliteDataSyncPlanInput {
    fn default_decision(&self, change: Change) -> Decision {
        if !self.bidirectional {
            return if self.selection.includes(change) {
                Decision::KeepSource
            } else {
                Decision::Skip
            };
        }
        match change {
            Change::Insert if self.selection.insert => Decision::KeepSource,
            Change::Delete if self.selection.insert => Decision::KeepTarget,
            Change::Update if self.selection.update => self.priority,
            _ => Decision::Skip,
        }
    }
}

pub(super) struct Approval {
    pub id: String,
    pub plan: Plan,
}

#[derive(Serialize)]
struct DestinationPreview {
    counts: Counts,
    sql: Statements,
}

#[derive(Serialize)]
pub struct SqliteDataSyncPreview {
    approval: String,
    destinations: SqliteSyncSides<Option<DestinationPreview>>,
    requires_production_confirmation: bool,
}

pub(super) fn numbered<'a>(
    source: &'a Snapshot,
    target: &'a Snapshot,
) -> impl Iterator<Item = (usize, Change, RowPair<'a>)> {
    source
        .differences(target)
        .filter_map(|row| Some((row.change()?, row)))
        .enumerate()
        .map(|(index, (change, row))| (index + 1, change, row))
}

impl Store {
    pub fn sqlite_data_differences(
        &self,
        token: &str,
        request: SqliteDataDifferencePageInput,
    ) -> Result<SqliteDataDifferencePage> {
        let review = self.sqlite_data_sync.context(token)?;
        let (source, target) = review.read_checked(self)?;
        let rows = numbered(&source, &target)
            .filter(|(_, change, _)| *change == request.change)
            .skip(request.offset)
            .take(PAGE_SIZE)
            .map(|(id, change, row)| Sample::from_pair(id, change, row))
            .collect();
        Ok(SqliteDataDifferencePage { rows })
    }

    pub fn preview_sqlite_data_sync(
        &self,
        token: &str,
        input: SqliteDataSyncPlanInput,
    ) -> Result<SqliteDataSyncPreview> {
        let review = self.sqlite_data_sync.context(token)?;
        review.check_profiles(self)?;
        let source_db = open_schema_db(Path::new(&review.source.path))?;
        let target_db = open_schema_db(Path::new(&review.target.path))?;
        let (source, target) = snapshots(&source_db, &target_db, &review.input)?;
        review.check_profiles(self)?;
        review.check_digests(&source, &target)?;
        let plan = Plan::choose(input, &source, &target)?;
        let both = plan.writes(SyncSide::Source) && plan.writes(SyncSide::Target);
        let mut destinations = SqliteSyncSides::default();
        let mut production = false;
        for (side, db) in [
            (SyncSide::Source, &source_db),
            (SyncSide::Target, &target_db),
        ] {
            if plan.writes(side) {
                let table = &review.side(side).table;
                ensure_journal(db, "main", side, both)?;
                if has_triggers(db, "main", table)? {
                    return Err(format!(
                        "{} 테이블에 트리거가 있어 적용할 수 없습니다.",
                        side.label()
                    ));
                }
                let schema = if both && side == SyncSide::Source {
                    PEER_SCHEMA
                } else {
                    "main"
                };
                *destinations.get_mut(side) = Some(DestinationPreview {
                    counts: *plan.counts.get(side),
                    sql: Statements::new_in(
                        schema,
                        table,
                        &source.columns,
                        review.input.keys.len(),
                    ),
                });
                production |= review.profile(side).environment == "PROD";
            }
        }
        let approval = Uuid::new_v4().to_string();
        let mut pending = self.sqlite_data_sync.lock()?;
        let entry = pending
            .get_mut(token)
            .filter(|entry| {
                entry.review.created.elapsed() < REVIEW_LIFETIME
                    && Arc::ptr_eq(&entry.review, &review)
            })
            .ok_or(super::REVIEW_EXPIRED)?;
        entry.approval = Some(Approval {
            id: approval.clone(),
            plan,
        });
        Ok(SqliteDataSyncPreview {
            approval,
            destinations,
            requires_production_confirmation: production,
        })
    }
}

pub(super) fn ensure_journal(
    db: &Connection,
    schema: &str,
    side: SyncSide,
    both: bool,
) -> Result<()> {
    let journal: String = db
        .pragma_query_value(
            Some(DatabaseName::Attached(schema)),
            "journal_mode",
            |row| row.get(0),
        )
        .map_err(db_error)?;
    if both && !matches!(journal.as_str(), "delete" | "truncate" | "persist") {
        return Err(format!("두 파일을 함께 변경하려면 모두 디스크 롤백 저널을 사용해야 합니다. {} 파일의 저널 모드는 {journal}입니다.", side.label()));
    }
    if journal == "off" {
        return Err(format!(
            "{} SQLite의 롤백 저널을 켠 뒤 다시 비교하세요.",
            side.label()
        ));
    }
    Ok(())
}

impl Review {
    fn read_checked(&self, store: &Store) -> Result<(Snapshot, Snapshot)> {
        self.check_profiles(store)?;
        let source = open_schema_db(Path::new(&self.source.path))?;
        let target = open_schema_db(Path::new(&self.target.path))?;
        let (left, right) = snapshots(&source, &target, &self.input)?;
        self.check_profiles(store)?;
        self.check_digests(&left, &right)?;
        Ok((left, right))
    }
}

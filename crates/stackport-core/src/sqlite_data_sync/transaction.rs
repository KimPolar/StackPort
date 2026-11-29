use super::plan::{ensure_journal, numbered, Plan, SyncSide, PEER_SCHEMA};
use super::snapshot::Snapshot;
use super::{
    db_error, has_triggers, open_schema_db, Change, Counts, Result, Review, SqliteDataSyncReport,
    SqliteDataSyncSelection, SqliteSyncSides, Statements, Store, REVIEW_EXPIRED,
};
use crate::{edit::open_edit_db, insert_audit, open_user_db, snapshot_sqlite, AuditRecord};
use rusqlite::{params_from_iter, Connection, DatabaseName, TransactionBehavior};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

type Backups = SqliteSyncSides<Option<PathBuf>>;
type Reports = SqliteSyncSides<Option<SqliteDataSyncReport>>;
type Changes = Vec<(Vec<u8>, Change)>;

enum Selection<'a> {
    Legacy(&'a SqliteDataSyncSelection),
    Reviewed(&'a Plan),
}

impl Store {
    pub fn apply_sqlite_data_sync(
        &self,
        token: &str,
        selection: SqliteDataSyncSelection,
        backup: &str,
        confirmed: bool,
        production: &str,
    ) -> Result<SqliteDataSyncReport> {
        if !confirmed || !(selection.insert || selection.update || selection.delete) {
            return Err("적용할 변경과 대상 연결을 확인하세요.".into());
        }
        let backups = SqliteSyncSides {
            source: None,
            target: Some(backup_path(Some(backup))?),
        };
        let review = {
            let mut pending = self.sqlite_data_sync.lock()?;
            let entry = pending.get(token).ok_or(REVIEW_EXPIRED)?;
            if entry.approval.is_some() {
                return Err("행별 변경을 검토한 뒤에는 해당 검토로 적용하세요.".into());
            }
            confirm_production(&entry.review, &backups, production)?;
            pending.remove(token).expect("review still locked").review
        };
        let result = apply_audited(
            self,
            token,
            &review,
            &backups,
            Selection::Legacy(&selection),
        )?;
        Ok(result.target.expect("target report"))
    }

    pub fn apply_reviewed_sqlite_data_sync(
        &self,
        token: &str,
        approval: &str,
        backups: SqliteSyncSides<Option<String>>,
        confirmed: bool,
        production: &str,
    ) -> Result<SqliteSyncSides<Option<SqliteDataSyncReport>>> {
        if !confirmed {
            return Err("변경 연결과 적용할 행을 확인하세요.".into());
        }
        let (entry, backups) = {
            let mut pending = self.sqlite_data_sync.lock()?;
            let entry = pending.get(token).ok_or(REVIEW_EXPIRED)?;
            let approved = entry
                .approval
                .as_ref()
                .filter(|plan| plan.id == approval)
                .ok_or("변경 검토가 바뀌었습니다. 적용할 행을 다시 검토하세요.")?;
            let mut paths = Backups::default();
            for side in SyncSide::ALL {
                if approved.plan.writes(side) {
                    *paths.get_mut(side) = Some(backup_path(backups.get(side).as_deref())?);
                }
            }
            if paths.source.is_some() && paths.source == paths.target {
                return Err("서로 다른 사전 백업 경로를 선택하세요.".into());
            }
            confirm_production(&entry.review, &paths, production)?;
            (pending.remove(token).expect("review still locked"), paths)
        };
        let approved = entry.approval.expect("approval still locked");
        apply_audited(
            self,
            token,
            &entry.review,
            &backups,
            Selection::Reviewed(&approved.plan),
        )
    }
}

fn backup_path(text: Option<&str>) -> Result<PathBuf> {
    let path = Path::new(text.unwrap_or_default().trim());
    if !path.is_absolute()
        || !path
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(crate::local_file::valid_filename)
    {
        return Err("변경할 연결마다 새 백업 파일의 절대 경로를 지정하세요.".into());
    }
    Ok(path.to_path_buf())
}

fn confirm_production(review: &Review, backups: &Backups, production: &str) -> Result<()> {
    if production != "PROD"
        && SyncSide::ALL
            .into_iter()
            .any(|side| backups.get(side).is_some() && review.profile(side).environment == "PROD")
    {
        return Err("운영 환경 변경을 확인하려면 PROD를 입력하세요.".into());
    }
    Ok(())
}

fn apply_audited(
    store: &Store,
    token: &str,
    review: &Review,
    backups: &Backups,
    selection: Selection<'_>,
) -> Result<Reports> {
    let audit = |outcome, reports: Option<&Reports>| -> Result<()> {
        let mut db = store.connect()?;
        let tx = db.transaction().map_err(db_error)?;
        for side in SyncSide::ALL {
            if backups.get(side).is_none() {
                continue;
            }
            let profile = review.profile(side);
            let affected_count = reports
                .and_then(|reports| reports.get(side).as_ref())
                .map(|report| report.applied.writes() as i64);
            insert_audit(
                &tx,
                AuditRecord {
                    correlation_id: token,
                    operation: "sqlite.data.sync",
                    project_id: Some(&profile.project_id),
                    profile_id: Some(&profile.id),
                    environment: Some(&profile.environment),
                    object_name: Some(&review.side(side).table),
                    outcome,
                    affected_count,
                },
            )?;
        }
        tx.commit().map_err(db_error)
    };
    audit("started", None)?;
    let mut result = apply(store, review, backups, selection);
    let status = if result.is_ok() {
        "succeeded"
    } else {
        "failed"
    };
    if audit(status, result.as_ref().ok()).is_err() {
        let warning = "완료 작업 기록을 저장하지 못했습니다.";
        match &mut result {
            Ok(reports) => {
                for side in SyncSide::ALL {
                    if let Some(report) = reports.get_mut(side) {
                        report.audit_warning = Some(warning.into());
                    }
                }
            }
            Err(error) => error.push_str(&format!(" {warning}")),
        }
    }
    result
}

fn apply(
    store: &Store,
    review: &Review,
    backups: &Backups,
    selection: Selection<'_>,
) -> Result<Reports> {
    review.check_profiles(store)?;
    let both = backups.source.is_some() && backups.target.is_some();
    let main = if backups.target.is_some() {
        SyncSide::Target
    } else {
        SyncSide::Source
    };
    let peer = if main == SyncSide::Target {
        SyncSide::Source
    } else {
        SyncSide::Target
    };
    let mut write_db = open_edit_db(&review.profile(main).path)?;
    let read_db = if both {
        write_db
            .execute(
                "ATTACH DATABASE ?1 AS sync_peer",
                [&review.profile(peer).path],
            )
            .map_err(db_error)?;
        for schema in ["main", PEER_SCHEMA] {
            write_db
                .pragma_update(Some(DatabaseName::Attached(schema)), "synchronous", "FULL")
                .map_err(db_error)?;
        }
        None
    } else {
        Some(open_schema_db(Path::new(&review.profile(peer).path))?)
    };
    let tx = write_db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(db_error)?;
    review.check_profiles(store)?;
    time_limit(&tx);
    let schema = |side| {
        if both && side == peer {
            PEER_SCHEMA
        } else {
            "main"
        }
    };
    let db = |side| -> &Connection {
        if side == peer {
            read_db.as_ref().unwrap_or(&tx)
        } else {
            &tx
        }
    };
    let snapshot = |side| {
        Snapshot::read_in(
            db(side),
            schema(side),
            review.side(side),
            &review.input.keys,
            &review.input.columns,
        )
    };
    let mut source = snapshot(SyncSide::Source)?;
    let mut target = snapshot(SyncSide::Target)?;
    review.check_digests(&source, &target)?;

    for side in SyncSide::ALL {
        if backups.get(side).is_some() {
            ensure_journal(&tx, schema(side), side, both)?;
            if has_triggers(&tx, schema(side), &review.side(side).table)? {
                return Err(format!(
                    "{} 테이블에 트리거가 있어 적용할 수 없습니다.",
                    side.label()
                ));
            }
        }
    }
    let legacy;
    let plan = match selection {
        Selection::Legacy(selection) => {
            legacy = Plan::legacy(selection, &source, &target);
            &legacy
        }
        Selection::Reviewed(plan) => plan,
    };
    if plan.rows.is_empty() {
        return Err("선택한 유형에 적용할 행이 없습니다.".into());
    }
    let mut changes = SqliteSyncSides::<Changes>::default();
    let mut planned = plan.rows.iter().peekable();
    for (id, _, row) in numbered(&source, &target) {
        if planned.peek().is_some_and(|step| step.id == id) {
            let step = planned.next().expect("matching step");
            changes
                .get_mut(step.side)
                .push((row.key.clone(), step.change));
        }
    }
    if planned.next().is_some() {
        return Err("검토한 행을 찾을 수 없습니다. 다시 비교하세요.".into());
    }

    let mut backup_files = SqliteSyncSides::<Option<String>>::default();
    let result = (|| {
        for side in SyncSide::ALL {
            if let Some(path) = backups.get(side) {
                let backup_db = open_user_db(Path::new(&review.profile(side).path))?;
                review.check_profiles(store)?;
                *backup_files.get_mut(side) = Some(snapshot_sqlite(&backup_db, path, None)?.path);
            }
        }
        time_limit(&tx);
        let mut applied = SqliteSyncSides::<Counts>::default();
        for side in SyncSide::ALL {
            let changes = changes.get(side);
            if changes.is_empty() {
                continue;
            }
            let (authoritative, receiving) = match side {
                SyncSide::Source => (&target, &mut source),
                SyncSide::Target => (&source, &mut target),
            };
            let target_side = review.side(side);
            let key_count = review.input.keys.len();
            let sql = Statements::new_in(
                schema(side),
                &target_side.table,
                &receiving.columns,
                key_count,
            );
            // A selected deletion may release a unique key for a later insertion.
            for kind in [Change::Delete, Change::Update, Change::Insert] {
                execute_changes(
                    &tx,
                    &sql,
                    kind,
                    changes,
                    authoritative,
                    receiving,
                    key_count,
                    applied.get_mut(side),
                )
                .map_err(|error| format!("{} 적용 실패. {error}", side.label()))?;
            }
        }

        let mut reports = Reports::default();
        for (side, expected) in [(SyncSide::Source, &source), (SyncSide::Target, &target)] {
            let Some(path) = backup_files.get(side) else {
                continue;
            };
            let actual = snapshot(side)?;
            let hash = actual.digest();
            if hash != expected.digest() {
                let mismatch = actual.mismatched_rows(expected);
                return Err(format!(
                    "{}에 저장된 값이나 필터 범위가 예상과 다릅니다. 불일치 {mismatch}행.",
                    side.label()
                ));
            }
            *reports.get_mut(side) = Some(SqliteDataSyncReport {
                applied: *applied.get(side),
                verified_rows: actual.scoped_count(),
                sha256: hash.iter().map(|byte| format!("{byte:02x}")).collect(),
                backup_path: path.clone(),
                audit_warning: None,
            });
        }
        review.check_profiles(store)?;
        Ok(reports)
    })();
    let result = result.and_then(|reports| {
        tx.commit().map_err(db_error)?;
        Ok(reports)
    });
    result.map_err(|mut error: String| {
        for side in SyncSide::ALL {
            if let Some(path) = backup_files.get(side) {
                error.push_str(&format!(" {} 사전 백업 {path}", side.label()));
            }
        }
        error
    })
}

fn time_limit(db: &Connection) {
    let started = Instant::now();
    db.progress_handler(
        10_000,
        Some(move || started.elapsed() > Duration::from_secs(30)),
    );
}

fn execute_changes(
    db: &Connection,
    sql: &Statements,
    kind: Change,
    changes: &Changes,
    source: &Snapshot,
    target: &mut Snapshot,
    key_count: usize,
    applied: &mut Counts,
) -> Result<()> {
    let mut selected = changes
        .iter()
        .filter(|(_, change)| *change == kind)
        .peekable();
    if selected.peek().is_none() {
        return Ok(());
    }
    let statement = match kind {
        Change::Delete => &sql.delete,
        Change::Update => sql.update.as_ref().ok_or("수정할 열이 없습니다.")?,
        Change::Insert => &sql.insert,
        Change::OutsideScope => unreachable!("scoped differences only"),
    };
    let mut statement = db.prepare(statement).map_err(db_error)?;
    for (key, _) in selected {
        let before = db.total_changes();
        let source_row = source.rows.get(key);
        let target_row = target.rows.get(key);
        let bound = match kind {
            Change::Insert => source_row
                .expect("source-only row")
                .values
                .iter()
                .collect::<Vec<_>>(),
            Change::Update | Change::Delete => {
                let keys = &target_row.expect("target row").values[..key_count];
                let fields = source_row
                    .filter(|_| kind == Change::Update)
                    .into_iter()
                    .flat_map(|row| &row.values[key_count..]);
                fields
                    .chain(keys.iter().flat_map(|value| [value, value, value]))
                    .collect()
            }
            Change::OutsideScope => unreachable!(),
        };
        if statement
            .execute(params_from_iter(bound))
            .map_err(db_error)?
            != 1
            || db.total_changes() != before + 1
        {
            return Err(
                "선택한 행 이외에 연쇄 변경이 발생했거나 적용 행 수가 예상과 다릅니다.".into(),
            );
        }
        if kind == Change::Delete {
            target.rows.remove(key);
        } else {
            target
                .rows
                .insert(key.clone(), source_row.expect("source row").clone());
        }
        *applied.for_change(kind) += 1;
    }
    Ok(())
}

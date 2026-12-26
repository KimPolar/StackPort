//! Short-lived, preview-before-apply SQLite grid edit sessions.
//!
//! Only ordinary tables with stable non-NULL primary keys and without triggers
//! or generated columns are editable. Key/unique columns and large values
//! remain read-only. These restrictions avoid hidden cascading changes until a
//! full impact planner exists.

mod row;
pub use row::{
    InsertColumn, RowChange, RowChangeField, RowChangePreview, RowChangeResult, RowChangeSession,
    RowChangeValue, RowInsertField, RowPastePreview, RowPasteResult,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum RowBatchSource {
    Clipboard,
    File,
}

pub(crate) struct RowBatchLimits {
    pub rows: usize,
    pub bytes: usize,
    pub preview_rows: usize,
}

impl RowBatchSource {
    pub(crate) const MAX_COLUMNS: usize = 64;

    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::Clipboard => "붙여넣기",
            Self::File => "가져오기",
        }
    }

    pub(crate) fn limits(self) -> RowBatchLimits {
        match self {
            Self::Clipboard => RowBatchLimits {
                rows: 100,
                bytes: 256 * 1024,
                preview_rows: 100,
            },
            Self::File => RowBatchLimits {
                rows: 1000,
                bytes: 4 * 1024 * 1024,
                preview_rows: 25,
            },
        }
    }

    pub(crate) fn validate(self, rows: usize, columns: usize, bytes: usize) -> Result<()> {
        // 1,000 × 64 also stays within PostgreSQL's 65,535 parameters per statement.
        let limits = self.limits();
        let operation = self.name();
        if !(1..=limits.rows).contains(&rows) || !(1..=Self::MAX_COLUMNS).contains(&columns) {
            return Err(format!(
                "{operation} 범위는 1~{}행, 1~{}열입니다.",
                limits.rows, Self::MAX_COLUMNS
            ));
        }
        if bytes > limits.bytes {
            return Err(format!(
                "{operation} 값의 전체 크기를 {} KiB 이하로 줄이세요.",
                limits.bytes / 1024
            ));
        }
        Ok(())
    }
}

use super::quote_identifier as quote;
use super::{
    display_value, insert_audit, open_schema_db, AuditRecord, Cell, ObjectDetails, Profile, Result,
    Store,
};
use crate::edit_history::EditTrace;
use rusqlite::{
    params_from_iter,
    types::{Value, ValueRef},
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
use same_file::Handle;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::{Arc, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use uuid::Uuid;
use zeroize::Zeroize;

const SESSION_LIFETIME: Duration = Duration::from_secs(300);
const MAX_CHANGES: usize = 16;
const MAX_GRID_CHANGES: usize = 256;
const MAX_GRID_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;
const MAX_EDIT_BLOB_BYTES: usize = 8192;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EditKey {
    pub name: String,
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct EditInput {
    pub kind: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EditField {
    pub name: String,
    pub declared_type: String,
    pub current: Cell,
    pub editable: bool,
    pub blob_allowed: bool,
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EditSession {
    pub token: String,
    pub table: String,
    pub environment: String,
    pub keys: Vec<EditKey>,
    pub fields: Vec<EditField>,
    pub expires_seconds: u64,
    pub max_changes: usize,
}

#[derive(Debug, Serialize)]
pub struct EditPreview {
    pub column: String,
    pub before: Cell,
    pub after: Cell,
}

#[derive(Debug, Serialize)]
pub struct EditResult {
    pub actual: Cell,
    pub audit_warning: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditCellChange {
    pub column: String,
    pub input: EditInput,
}

#[derive(Debug, Serialize)]
pub struct EditRowPreview {
    pub approval: String,
    pub changes: Vec<EditPreview>,
}

#[derive(Debug, Serialize)]
pub struct SavedEditCell {
    pub column: String,
    pub actual: Cell,
}

#[derive(Debug, Serialize)]
pub struct EditRowResult {
    pub cells: Vec<SavedEditCell>,
    pub audit_warning: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EditGridRow {
    pub keys: Vec<EditKey>,
    pub fields: Vec<EditField>,
}

#[derive(Debug, Serialize)]
pub struct EditGridSession {
    pub token: String,
    pub environment: String,
    pub rows: Vec<EditGridRow>,
    pub expires_seconds: u64,
    pub max_changes: usize,
    pub max_total_changes: usize,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditGridChange {
    pub row: usize,
    pub cells: Vec<EditCellChange>,
}

#[derive(Debug, Serialize)]
pub struct EditGridPreviewRow {
    pub row: usize,
    pub changes: Vec<EditPreview>,
}

#[derive(Debug, Serialize)]
pub struct EditGridPreview {
    pub approval: String,
    pub rows: Vec<EditGridPreviewRow>,
}

#[derive(Debug, Serialize)]
pub struct SavedEditRow {
    pub row: usize,
    pub cells: Vec<SavedEditCell>,
}

#[derive(Debug, Serialize)]
pub struct EditGridResult {
    pub rows: Vec<SavedEditRow>,
    pub audit_warning: Option<String>,
}

struct FieldValue {
    name: String,
    value: Option<Value>,
    editable: bool,
    blob_allowed: bool,
}

struct Change {
    column: String,
    after: Value,
}

impl Drop for Change {
    fn drop(&mut self) {
        wipe_value(&mut self.after);
    }
}

struct ApprovedChanges {
    approval: Option<String>,
    rows: Vec<StagedRow>,
}

struct StagedRow {
    index: usize,
    cells: Vec<Change>,
}

struct PendingEdit {
    profile: Profile,
    table: String,
    identity: Handle,
    schema_version: i64,
    rows: Vec<PendingRow>,
    changes: Option<ApprovedChanges>,
    created: Instant,
}

struct PendingRow {
    keys: Vec<(String, Value)>,
    fingerprint: [u8; 32],
    fields: Vec<FieldValue>,
}

impl PendingEdit {
    fn multiple_rows(&self) -> bool {
        self.rows.len() > 1
    }
}

impl Drop for PendingRow {
    fn drop(&mut self) {
        for (_, value) in &mut self.keys {
            wipe_value(value);
        }
        for field in &mut self.fields {
            if let Some(value) = &mut field.value {
                wipe_value(value);
            }
        }
        self.fingerprint.zeroize();
    }
}

#[derive(Default)]
struct EditState {
    pending: HashMap<String, PendingEdit>,
    rows: HashMap<String, row::Plan>,
    reaper_started: bool,
}

impl EditState {
    fn expire(&mut self) {
        self.pending
            .retain(|_, plan| plan.created.elapsed() < SESSION_LIFETIME);
        self.rows
            .retain(|_, plan| plan.created.elapsed() < SESSION_LIFETIME);
    }
}

#[derive(Default)]
pub(crate) struct EditManager {
    state: Mutex<EditState>,
}

impl EditManager {
    fn lock(&self) -> Result<MutexGuard<'_, EditState>> {
        self.state
            .lock()
            .map_err(|_| "편집 세션 상태를 사용할 수 없습니다. 앱을 다시 시작하세요.".into())
    }

    fn active_state(self: &Arc<Self>) -> Result<MutexGuard<'_, EditState>> {
        let mut state = self.lock()?;
        state.expire();
        if !state.reaper_started {
            let weak = Arc::downgrade(self);
            std::thread::Builder::new()
                .name("stackport-edit-expiry".into())
                .spawn(move || loop {
                    std::thread::sleep(Duration::from_secs(30));
                    let Some(manager) = weak.upgrade() else {
                        break;
                    };
                    if let Ok(mut state) = manager.state.lock() {
                        state.expire();
                    };
                })
                .map_err(|e| format!("편집 세션 정리 작업을 시작할 수 없습니다: {e}"))?;
            state.reaper_started = true;
        }
        Ok(state)
    }
}

impl Store {
    /// Read a fresh row and hold an in-memory fingerprint; no database write
    /// or audit event is performed when beginning an edit.
    pub fn begin_cell_edit(
        &self,
        profile_id: &str,
        table: &str,
        keys: Vec<EditKey>,
    ) -> Result<EditSession> {
        let mut session = self.start_edit(profile_id, table, vec![keys])?;
        let row = session.rows.pop().expect("one row requested");
        Ok(EditSession {
            token: session.token,
            table: table.into(),
            environment: session.environment,
            keys: row.keys,
            fields: row.fields,
            expires_seconds: session.expires_seconds,
            max_changes: session.max_changes,
        })
    }

    pub fn begin_grid_edit(
        &self,
        profile_id: &str,
        table: &str,
        rows: Vec<Vec<EditKey>>,
    ) -> Result<EditGridSession> {
        if !(2..=super::PAGE_SIZE).contains(&rows.len()) {
            return Err(format!("편집할 행을 2~{}개 선택하세요.", super::PAGE_SIZE));
        }
        self.start_edit(profile_id, table, rows)
    }

    fn start_edit(
        &self,
        profile_id: &str,
        table: &str,
        rows: Vec<Vec<EditKey>>,
    ) -> Result<EditGridSession> {
        let profile = self.profile(profile_id)?;
        if !matches!(profile.environment.as_str(), "DEV" | "STAGING" | "PROD") {
            return Err("유효하지 않은 연결 환경입니다. 수정 전에 연결 설정을 확인하세요.".into());
        }
        let identity = file_handle(&profile.path)?;
        let metadata = file_handle(&self.path)?;
        if identity == metadata {
            return Err("StackPort 작업 공간 파일은 이 기능으로 편집할 수 없습니다.".into());
        }
        let db = open_schema_db(Path::new(&profile.path))?;
        ensure_identity(&identity, &profile.path)?;
        let schema_version = schema_version(&db)?;
        let details = editable_table(&db, table)?;
        let unique_columns: HashSet<&str> = details
            .indexes
            .iter()
            .filter(|index| index.unique)
            .flat_map(|index| {
                index
                    .columns
                    .iter()
                    .filter_map(|column| column.name.as_deref())
            })
            .collect();
        let multiple = rows.len() > 1;
        let mut snapshots = Vec::with_capacity(rows.len());
        let mut pending = Vec::with_capacity(rows.len());
        let mut seen = HashSet::with_capacity(rows.len());
        let mut snapshot_bytes = 0;
        for (index, keys) in rows.into_iter().enumerate() {
            let (row, plan) = prepare_edit_row(&db, table, &details, &unique_columns, keys)
                .map_err(|error| edit_row_error(multiple, index, error))?;
            if !seen.insert(plan.fingerprint) {
                return Err("같은 행을 한 번만 선택하세요.".into());
            }
            if multiple {
                snapshot_bytes += row
                    .fields
                    .iter()
                    .map(|field| {
                        field.name.len()
                            + field.declared_type.len()
                            + field.current.display.len()
                            + 128
                    })
                    .sum::<usize>();
                if snapshot_bytes > MAX_GRID_SNAPSHOT_BYTES {
                    return Err("선택한 행의 값이 너무 많습니다. 편집할 행 수를 줄이세요.".into());
                }
            }
            snapshots.push(row);
            pending.push(plan);
        }
        if !snapshots
            .iter()
            .flat_map(|row| &row.fields)
            .any(|field| field.editable)
        {
            return Err("이 행에는 현재 편집할 수 있는 열이 없습니다.".into());
        }
        let token = Uuid::new_v4().to_string();
        let session = EditGridSession {
            token: token.clone(),
            environment: profile.environment.clone(),
            rows: snapshots,
            expires_seconds: SESSION_LIFETIME.as_secs(),
            max_changes: MAX_CHANGES,
            max_total_changes: MAX_GRID_CHANGES,
        };
        self.edits.active_state()?.pending.insert(
            token,
            PendingEdit {
                profile,
                table: table.into(),
                identity,
                schema_version,
                rows: pending,
                changes: None,
                created: Instant::now(),
            },
        );
        Ok(session)
    }

    pub fn preview_cell_edit(
        &self,
        token: &str,
        column: &str,
        input: EditInput,
    ) -> Result<EditPreview> {
        self.stage_cell_changes(
            token,
            vec![EditCellChange {
                column: column.into(),
                input,
            }],
            None,
        )?
        .into_iter()
        .next()
        .ok_or_else(|| "미리 볼 변경이 없습니다.".into())
    }

    pub fn preview_row_edit(
        &self,
        token: &str,
        cells: Vec<EditCellChange>,
    ) -> Result<EditRowPreview> {
        let approval = Uuid::new_v4().to_string();
        let changes = self.stage_cell_changes(token, cells, Some(approval.clone()))?;
        Ok(EditRowPreview { approval, changes })
    }

    pub fn preview_grid_edit(
        &self,
        token: &str,
        changes: Vec<EditGridChange>,
    ) -> Result<EditGridPreview> {
        let approval = Uuid::new_v4().to_string();
        let rows = self.stage_grid_changes(token, changes, Some(approval.clone()), true)?;
        Ok(EditGridPreview { approval, rows })
    }

    fn stage_cell_changes(
        &self,
        token: &str,
        cells: Vec<EditCellChange>,
        approval: Option<String>,
    ) -> Result<Vec<EditPreview>> {
        self.stage_grid_changes(
            token,
            vec![EditGridChange { row: 0, cells }],
            approval,
            false,
        )?
        .pop()
        .map(|row| row.changes)
        .ok_or("미리 볼 변경이 없습니다.".into())
    }

    fn stage_grid_changes(
        &self,
        token: &str,
        changes: Vec<EditGridChange>,
        approval: Option<String>,
        multiple: bool,
    ) -> Result<Vec<EditGridPreviewRow>> {
        let mut state = self.edits.lock()?;
        let plan = state
            .pending
            .get_mut(token)
            .ok_or("편집 세션이 없거나 만료되었습니다. 행을 다시 선택하세요.")?;
        if plan.created.elapsed() >= SESSION_LIFETIME {
            state.pending.remove(token);
            return Err("편집 세션이 만료되었습니다. 행을 다시 선택하세요.".into());
        }
        if plan.multiple_rows() != multiple {
            return Err("선택한 편집 세션과 요청 범위가 일치하지 않습니다.".into());
        }
        // A failed or superseded preview must never leave an older approved
        // change available for application.
        plan.changes = None;
        if changes.is_empty() || changes.len() > plan.rows.len() {
            return Err("변경할 행을 확인하세요.".into());
        }
        if changes
            .iter()
            .map(|change| change.cells.len())
            .sum::<usize>()
            > MAX_GRID_CHANGES
        {
            return Err(format!(
                "한 번에 최대 {MAX_GRID_CHANGES}개 셀을 변경할 수 있습니다."
            ));
        }
        verify_profile(self, &plan.profile)?;
        ensure_identity(&plan.identity, &plan.profile.path)?;
        let db = open_schema_db(Path::new(&plan.profile.path))?;
        ensure_identity(&plan.identity, &plan.profile.path)?;
        if schema_version(&db)? != plan.schema_version {
            return Err("테이블 구조가 변경되었습니다. 행을 다시 선택하세요.".into());
        }
        let details = editable_table(&db, &plan.table)?;
        let mut seen = HashSet::with_capacity(changes.len());
        let mut previews = Vec::with_capacity(changes.len());
        let mut staged = Vec::with_capacity(changes.len());
        for EditGridChange { row, cells } in changes {
            let target = plan.rows.get(row).ok_or("선택한 범위에 없는 행입니다.")?;
            if !seen.insert(row) {
                return Err("같은 행을 한 번만 지정하세요.".into());
            }
            let (preview, changes) = preview_row_changes(&db, &plan.table, &details, target, cells)
                .map_err(|error| edit_row_error(multiple, row, error))?;
            if !changes.is_empty() {
                previews.push(EditGridPreviewRow {
                    row,
                    changes: preview,
                });
                staged.push(StagedRow {
                    index: row,
                    cells: changes,
                });
            }
        }
        if staged.is_empty() {
            return Err("변경할 값이 기존 값과 같습니다.".into());
        }
        plan.changes = Some(ApprovedChanges {
            approval,
            rows: staged,
        });
        Ok(previews)
    }

    /// Apply a previously previewed change once. PROD requires an additional
    /// exact confirmation, and the entire row is checked again under a lock.
    pub fn apply_cell_edit(
        &self,
        token: &str,
        production_confirmation: &str,
    ) -> Result<EditResult> {
        let report = self.apply_staged_cells(token, None, production_confirmation)?;
        let saved = report
            .cells
            .into_iter()
            .next()
            .ok_or("변경 결과를 확인할 수 없습니다.")?;
        Ok(EditResult {
            actual: saved.actual,
            audit_warning: report.audit_warning,
        })
    }

    pub fn apply_row_edit(
        &self,
        token: &str,
        approval: &str,
        production_confirmation: &str,
    ) -> Result<EditRowResult> {
        self.apply_staged_cells(token, Some(approval), production_confirmation)
    }

    fn apply_staged_cells(
        &self,
        token: &str,
        approval: Option<&str>,
        production_confirmation: &str,
    ) -> Result<EditRowResult> {
        let mut result = self.apply_staged_grid(token, approval, production_confirmation, false)?;
        let cells = result
            .rows
            .pop()
            .ok_or("변경 결과를 확인할 수 없습니다.")?
            .cells;
        Ok(EditRowResult {
            cells,
            audit_warning: result.audit_warning,
        })
    }

    pub fn apply_grid_edit(
        &self,
        token: &str,
        approval: &str,
        production_confirmation: &str,
    ) -> Result<EditGridResult> {
        self.apply_staged_grid(token, Some(approval), production_confirmation, true)
    }

    fn apply_staged_grid(
        &self,
        token: &str,
        approval: Option<&str>,
        production_confirmation: &str,
        multiple: bool,
    ) -> Result<EditGridResult> {
        let plan = {
            let mut state = self.edits.lock()?;
            let item = state
                .pending
                .get(token)
                .ok_or("편집 세션이 없거나 만료되었습니다. 행을 다시 선택하세요.")?;
            if item.created.elapsed() >= SESSION_LIFETIME {
                state.pending.remove(token);
                return Err("편집 세션이 만료되었습니다. 행을 다시 선택하세요.".into());
            }
            if item.multiple_rows() != multiple {
                return Err("선택한 편집 세션과 요청 범위가 일치하지 않습니다.".into());
            }
            if item.profile.environment == "PROD" && production_confirmation != "PROD" {
                return Err("운영 환경을 확인하려면 PROD를 입력하세요.".into());
            }
            if !item
                .changes
                .as_ref()
                .is_some_and(|staged| staged.approval.as_deref() == approval)
            {
                return Err("현재 변경 내용을 다시 미리보세요.".into());
            }
            state.pending.remove(token).expect("checked pending edit")
        };
        let correlation_id = Uuid::new_v4().to_string();
        let changes = &plan.changes.as_ref().expect("preview checked").rows;
        let (operation, target) = if multiple {
            ("sqlite.grid.update", plan.table.clone())
        } else if let [change] = changes[0].cells.as_slice() {
            (
                "sqlite.cell.update",
                format!("{} · {}", plan.table, change.column),
            )
        } else {
            ("sqlite.row.update", plan.table.clone())
        };
        let trace = self.trace_edit(
            "sqlite",
            &plan.profile.environment,
            &plan.profile.id,
            &plan.table,
            operation,
            changes.len(),
        );
        let audit = |outcome, affected_count| AuditRecord {
            correlation_id: &correlation_id,
            operation,
            project_id: Some(&plan.profile.project_id),
            profile_id: Some(&plan.profile.id),
            environment: Some(&plan.profile.environment),
            object_name: Some(&target),
            outcome,
            affected_count,
        };
        verify_profile(self, &plan.profile)
            .and_then(|_| insert_audit(&self.connect()?, audit("started", None)))
            .inspect_err(|error| trace.failed(error))?;
        let result = write_edit(&plan.profile, &plan.identity, &trace, changes.len(), |tx| {
            apply_changes(self, tx, &plan, changes, &trace)
        });
        let (result, outcome) = write_outcome(result);
        let audit_result = self.connect().and_then(|db| {
            insert_audit(
                &db,
                audit(outcome, result.as_ref().ok().map(|rows| rows.len() as i64)),
            )
        });
        match (result, audit_result) {
            (Ok(rows), Ok(())) => Ok(EditGridResult {
                rows,
                audit_warning: None,
            }),
            (Ok(rows), Err(_)) => Ok(EditGridResult {
                rows,
                audit_warning: Some(
                    "변경은 저장됐지만 완료 감사 기록을 저장하지 못했습니다.".into(),
                ),
            }),
            (Err(error), Ok(())) => Err(error),
            (Err(error), Err(_)) => Err(format!("{error} 완료 감사 기록도 저장하지 못했습니다.")),
        }
    }

    pub fn cancel_cell_edit(&self, token: &str) -> Result<()> {
        self.edits.lock()?.pending.remove(token);
        Ok(())
    }
}

fn edit_row_error(multiple: bool, row: usize, error: String) -> String {
    if multiple {
        format!("선택 목록의 {}번째 행 · {error}", row + 1)
    } else {
        error
    }
}

fn prepare_edit_row(
    db: &Connection,
    table: &str,
    details: &ObjectDetails,
    unique_columns: &HashSet<&str>,
    keys: Vec<EditKey>,
) -> Result<(EditGridRow, PendingRow)> {
    let parsed = validate_keys(details, &keys)?;
    let is_reference = |name: &str| {
        details
            .foreign_keys
            .iter()
            .any(|key| key.from_column.eq_ignore_ascii_case(name))
    };
    let snapshot = read_row_with_blobs(db, table, &parsed, &[], |name| {
        !unique_columns.contains(name) && !is_reference(name)
    })?;
    let mut fields = Vec::with_capacity(snapshot.fields.len());
    let mut plan_fields = Vec::with_capacity(snapshot.fields.len());
    for field in snapshot.fields {
        let column = details
            .columns
            .iter()
            .find(|column| column.name == field.name)
            .ok_or("조회된 열과 테이블 구조가 일치하지 않습니다.")?;
        let reason = if column.primary_key_position > 0 {
            Some("기본 키는 편집할 수 없습니다.")
        } else if unique_columns.contains(column.name.as_str()) {
            Some("고유 키에 속한 열은 편집할 수 없습니다.")
        } else if field.display.kind == "blob" && is_reference(&field.name) {
            Some("BLOB 외래 키는 편집할 수 없습니다.")
        } else if field.display.kind == "blob" && field.value.is_none() {
            Some("8 KiB를 초과하는 BLOB은 편집할 수 없습니다.")
        } else if field.value.is_none() {
            Some("유효하지 않은 문자 또는 긴 값은 편집할 수 없습니다.")
        } else {
            None
        };
        let editable = reason.is_none();
        let blob_allowed = editable && !is_reference(&field.name);
        fields.push(EditField {
            name: field.name.clone(),
            declared_type: column.declared_type.clone(),
            current: field.display,
            editable,
            blob_allowed,
            reason: reason.map(str::to_owned),
        });
        plan_fields.push(FieldValue {
            name: field.name,
            value: field.value,
            editable,
            blob_allowed,
        });
    }
    let plan = PendingRow {
        keys: parsed,
        fingerprint: snapshot.fingerprint,
        fields: plan_fields,
    };
    Ok((EditGridRow { keys, fields }, plan))
}

fn preview_row_changes(
    db: &Connection,
    table: &str,
    details: &ObjectDetails,
    row: &PendingRow,
    cells: Vec<EditCellChange>,
) -> Result<(Vec<EditPreview>, Vec<Change>)> {
    if cells.is_empty() || cells.len() > MAX_CHANGES {
        return Err(format!(
            "한 행에서 변경할 열을 1~{MAX_CHANGES}개 선택하세요."
        ));
    }
    let snapshot = read_row(db, table, &row.keys, &[])?;
    if snapshot.fingerprint != row.fingerprint {
        return Err("편집을 시작한 뒤 행이 변경되었습니다. 새로고침 후 다시 선택하세요.".into());
    }
    let mut seen = HashSet::with_capacity(cells.len());
    let mut previews = Vec::with_capacity(cells.len());
    let mut changes = Vec::with_capacity(cells.len());
    for EditCellChange { column, input } in cells {
        if !seen.insert(column.clone()) {
            return Err(format!("{column} 열이 중복되었습니다."));
        }
        let field = row
            .fields
            .iter()
            .find(|field| field.name == column && field.editable)
            .ok_or("선택한 열은 편집할 수 없습니다.")?;
        ensure_column_allowed(details, &column)?;
        let before = field.value.as_ref().ok_or("이 값은 편집할 수 없습니다.")?;
        let after = parse_cell_input(input, field.blob_allowed)
            .map_err(|error| format!("{column} · {error}"))?;
        if values_equal(before, &after) {
            continue;
        }
        let rendered = edit_value(&after);
        if rendered.truncated {
            return Err(format!(
                "{column} 열의 전체 값을 미리 볼 수 있도록 길이를 줄이세요."
            ));
        }
        previews.push(EditPreview {
            column: column.clone(),
            before: edit_value(before),
            after: rendered,
        });
        changes.push(Change { column, after });
    }
    Ok((previews, changes))
}

// Keep the trace at the transaction boundary. Rows returned by a statement
// are provisional until the entire batch has passed validation and committed.
enum WriteFailure {
    Failed(String),
    Unconfirmed(String),
}

impl From<String> for WriteFailure {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

fn write_outcome<T>(result: std::result::Result<T, WriteFailure>) -> (Result<T>, &'static str) {
    match result {
        Ok(value) => (Ok(value), "succeeded"),
        Err(WriteFailure::Failed(error)) => (Err(error), "failed"),
        Err(WriteFailure::Unconfirmed(error)) => (Err(error), "unknown"),
    }
}

fn write_edit<T>(
    profile: &Profile,
    identity: &Handle,
    trace: &EditTrace,
    rows: usize,
    write: impl FnOnce(&Transaction<'_>) -> Result<T>,
) -> std::result::Result<T, WriteFailure> {
    let mut db = ensure_identity(identity, &profile.path)
        .and_then(|_| open_edit_db(&profile.path))
        .inspect_err(|error| trace.failed(error))?;
    let tx = db
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(super::db_error)
        .inspect_err(|error| trace.failed(error))?;
    trace.begin();
    let result = match write(&tx) {
        Ok(result) => result,
        Err(error) => {
            // SQLite may already have aborted the transaction on a write error.
            if tx.is_autocommit() || tx.rollback().is_ok() {
                trace.rolled_back(&error);
                return Err(error.into());
            }
            trace.failed(&error);
            return Err(WriteFailure::Failed(
                "롤백을 확인하지 못했습니다. 재시도 전에 원본을 다시 조회하세요.".into(),
            ));
        }
    };
    trace.commit_started();
    if let Err(error) = tx.commit() {
        // On a deferred constraint violation rusqlite drops the failed
        // transaction with rollback. Confirm it closed before reporting that.
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation)
            && db.is_autocommit()
        {
            let message = format!(
                "제약조건 위반으로 전체 변경을 롤백했습니다. {}",
                super::db_error(error)
            );
            trace.rolled_back(&message);
            return Err(message.into());
        }
        trace.unknown();
        return Err(WriteFailure::Unconfirmed(format!(
            "커밋 결과를 확정하지 못했습니다. 재시도 전에 원본을 다시 조회하세요: {}",
            super::db_error(error)
        )));
    }
    trace.committed(rows);
    Ok(result)
}

fn apply_changes(
    store: &Store,
    tx: &Transaction<'_>,
    plan: &PendingEdit,
    changes: &[StagedRow],
    trace: &EditTrace,
) -> Result<Vec<SavedEditRow>> {
    ensure_identity(&plan.identity, &plan.profile.path)?;
    if schema_version(tx)? != plan.schema_version {
        return Err("테이블 구조가 변경되었습니다. 행을 다시 선택하세요.".into());
    }
    let details = editable_table(tx, &plan.table)?;
    let mut saved = Vec::with_capacity(changes.len());
    for change in changes {
        let row = &plan.rows[change.index];
        trace.row(change.index + 1);
        let cells =
            apply_row_changes(tx, &plan.table, &details, row, change, trace).map_err(|error| {
                if plan.multiple_rows() {
                    edit_row_error(
                        true,
                        change.index,
                        format!("{error} 전체 변경을 롤백했습니다."),
                    )
                } else {
                    error
                }
            })?;
        saved.push(SavedEditRow {
            row: change.index,
            cells,
        });
    }
    trace.row(0);
    ensure_identity(&plan.identity, &plan.profile.path)?;
    verify_profile(store, &plan.profile)?;
    Ok(saved)
}

fn apply_row_changes(
    db: &Connection,
    table: &str,
    details: &ObjectDetails,
    row: &PendingRow,
    staged: &StagedRow,
    trace: &EditTrace,
) -> Result<Vec<SavedEditCell>> {
    let changes = &staged.cells;
    for change in changes {
        ensure_column_allowed(details, &change.column)?;
    }
    let columns: Vec<_> = changes
        .iter()
        .map(|change| change.column.as_str())
        .collect();
    let before = read_row(db, table, &row.keys, &columns)?;
    if before.fingerprint != row.fingerprint {
        return Err("편집을 시작한 뒤 행이 변경되어 적용하지 않았습니다.".into());
    }
    let (predicate, keys) = key_predicate(&row.keys);
    let assignments = columns
        .iter()
        .map(|name| format!("{} = ?", quote(name)))
        .collect::<Vec<_>>()
        .join(", ");
    let values = changes
        .iter()
        .map(|change| &change.after)
        .chain(keys.iter());
    let sql = format!(
        "UPDATE OR ABORT main.{} SET {assignments} WHERE {predicate}",
        quote(table)
    );
    let total_before = db.total_changes();
    trace.statement(&sql, staged.index + 1, 1);
    let changed = db
        .execute(&sql, params_from_iter(values))
        .map_err(super::db_error)?;
    if changed != 1 || db.total_changes() != total_before + 1 {
        return Err("변경 대상이 한 행이 아니어서 적용하지 않았습니다.".into());
    }
    let after = read_row_with_blobs(db, table, &row.keys, &columns, |name| {
        columns.contains(&name)
    })?;
    if before.other_fingerprint != after.other_fingerprint {
        return Err("선택한 열 외의 값이 변경되어 롤백했습니다.".into());
    }
    let mut saved = Vec::with_capacity(changes.len());
    for change in changes {
        let actual = after
            .fields
            .iter()
            .find(|field| field.name == change.column)
            .and_then(|field| field.value.as_ref())
            .ok_or("변경 결과를 검증하지 못해 롤백했습니다.")?;
        if !values_equal(actual, &change.after) {
            return Err(format!(
                "SQLite가 {} 열의 값 형식을 변환해 롤백했습니다. 값의 형식을 확인하세요.",
                change.column
            ));
        }
        saved.push(SavedEditCell {
            column: change.column.clone(),
            actual: edit_value(actual),
        });
    }
    Ok(saved)
}

pub(super) fn open_edit_db(path: &str) -> Result<Connection> {
    let db = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(super::db_error)?;
    db.busy_timeout(Duration::from_secs(5))
        .map_err(super::db_error)?;
    db.pragma_update(None, "foreign_keys", true)
        .map_err(super::db_error)?;
    db.pragma_update(None, "trusted_schema", false)
        .map_err(super::db_error)?;
    Ok(db)
}

fn editable_table(db: &Connection, table: &str) -> Result<ObjectDetails> {
    let details = Store::describe_object_on(db, table)?;
    if crate::column_mask::ColumnMask::current().any(details.columns.iter().map(|c| c.name.as_str())) {
        return Err("마스킹한 열이 있는 테이블은 그리드에서 편집할 수 없습니다.".into());
    }
    if details.object.kind != "table" {
        return Err("테이블만 편집할 수 있습니다.".into());
    }
    let table_type: Option<String> = db
        .query_row(
            "SELECT type FROM pragma_table_list WHERE schema='main' AND name=?1",
            [table],
            |row| row.get(0),
        )
        .optional()
        .map_err(super::db_error)?;
    if table_type.as_deref() != Some("table") {
        return Err("가상 테이블과 내부 테이블은 아직 편집할 수 없습니다.".into());
    }
    let triggers: i64 = db
        .query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='trigger' AND tbl_name=?1",
            [table],
            |row| row.get(0),
        )
        .map_err(super::db_error)?;
    if triggers != 0 {
        return Err("트리거가 있는 테이블은 영향 분석을 지원할 때까지 편집할 수 없습니다.".into());
    }
    if details.columns.iter().any(|column| column.hidden != 0) {
        return Err("생성 열 또는 숨김 열이 있는 테이블은 아직 편집할 수 없습니다.".into());
    }
    if !details
        .columns
        .iter()
        .any(|column| column.primary_key_position > 0)
    {
        return Err("기본 키가 없는 테이블은 읽기 전용입니다.".into());
    }
    Ok(details)
}

fn ensure_column_allowed(details: &ObjectDetails, name: &str) -> Result<()> {
    let column = details
        .columns
        .iter()
        .find(|column| column.name == name)
        .ok_or("열을 찾을 수 없습니다.")?;
    if column.primary_key_position > 0
        || column.hidden != 0
        || details
            .indexes
            .iter()
            .filter(|index| index.unique)
            .any(|index| {
                index
                    .columns
                    .iter()
                    .any(|field| field.name.as_deref() == Some(name))
            })
    {
        return Err("기본 키, 고유 키 또는 생성 열은 편집할 수 없습니다.".into());
    }
    Ok(())
}

fn validate_keys(details: &ObjectDetails, input: &[EditKey]) -> Result<Vec<(String, Value)>> {
    let mut columns: Vec<_> = details
        .columns
        .iter()
        .filter(|column| column.primary_key_position > 0)
        .collect();
    columns.sort_by_key(|column| column.primary_key_position);
    if input.len() != columns.len() {
        return Err("기본 키 전체를 지정해야 합니다.".into());
    }
    columns
        .into_iter()
        .map(|column| {
            let matches: Vec<_> = input.iter().filter(|key| key.name == column.name).collect();
            if matches.len() != 1 {
                return Err("기본 키가 누락되었거나 중복되었습니다.".into());
            }
            let value = parse_input(EditInput {
                kind: matches[0].kind.clone(),
                value: matches[0].value.clone(),
            })?;
            if matches!(value, Value::Null | Value::Blob(_)) {
                return Err("NULL 또는 BLOB 기본 키는 아직 편집할 수 없습니다.".into());
            }
            Ok((column.name.clone(), value))
        })
        .collect()
}

// Only approved cell updates accept this representation. Keys, insert drafts
// and imports have separate type and size policies.
fn parse_cell_input(input: EditInput, blob_allowed: bool) -> Result<Value> {
    if input.kind != "blob" {
        return parse_input(input);
    }
    if !blob_allowed {
        return Err("이 열에는 BLOB을 입력할 수 없습니다.".into());
    }
    if input.value.len() > 2 * MAX_EDIT_BLOB_BYTES {
        return Err("BLOB은 8 KiB 이하로 입력하세요.".into());
    }
    crate::json_import::decode_hex(&input.value).map(Value::Blob)
}

fn edit_value(value: &Value) -> Cell {
    let Value::Blob(bytes) = value else {
        return display_value(ValueRef::from(value));
    };
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut display = String::with_capacity(2 * bytes.len());
    for byte in bytes {
        display.push(HEX[(byte >> 4) as usize] as char);
        display.push(HEX[(byte & 15) as usize] as char);
    }
    Cell {
        kind: "blob",
        display,
        truncated: false,
        lossy_text: false,
    }
}

fn parse_input(input: EditInput) -> Result<Value> {
    match input.kind.as_str() {
        "null" => Ok(Value::Null),
        "text" => Ok(Value::Text(input.value)),
        "integer" => input
            .value
            .trim()
            .parse::<i64>()
            .map(Value::Integer)
            .map_err(|_| "유효한 64비트 정수를 입력하세요.".into()),
        "real" => {
            let value = input
                .value
                .trim()
                .parse::<f64>()
                .map_err(|_| "유효한 실수를 입력하세요.")?;
            if !value.is_finite() {
                return Err("유한한 실수를 입력하세요.".into());
            }
            Ok(Value::Real(value))
        }
        _ => Err("지원하지 않는 값 형식입니다.".into()),
    }
}

struct SnapshotField {
    name: String,
    display: Cell,
    value: Option<Value>,
}
struct RowSnapshot {
    fingerprint: [u8; 32],
    other_fingerprint: [u8; 32],
    fields: Vec<SnapshotField>,
}

fn read_row(
    db: &Connection,
    table: &str,
    keys: &[(String, Value)],
    exclude: &[&str],
) -> Result<RowSnapshot> {
    read_row_with_blobs(db, table, keys, exclude, |_| false)
}

fn read_row_with_blobs(
    db: &Connection,
    table: &str,
    keys: &[(String, Value)],
    exclude: &[&str],
    include_blob: impl Fn(&str) -> bool,
) -> Result<RowSnapshot> {
    let (predicate, values) = key_predicate(keys);
    let sql = format!(
        "SELECT * FROM main.{} WHERE {predicate} LIMIT 2",
        quote(table)
    );
    let mut statement = db.prepare(&sql).map_err(super::db_error)?;
    let names: Vec<String> = statement
        .column_names()
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    let mut rows = statement
        .query(params_from_iter(values.iter()))
        .map_err(super::db_error)?;
    let row = rows
        .next()
        .map_err(super::db_error)?
        .ok_or("기본 키에 해당하는 행을 찾을 수 없습니다. 새로고침하세요.")?;
    let mut all = Sha256::new();
    let mut others = Sha256::new();
    let mut fields = Vec::with_capacity(names.len());
    let mut hex_bytes = 0;
    for (index, name) in names.iter().enumerate() {
        let value = row.get_ref(index).map_err(super::db_error)?;
        hash_value(&mut all, name, value);
        if !exclude.contains(&name.as_str()) {
            hash_value(&mut others, name, value);
        }
        let mut display = display_value(value);
        let owned = if let ValueRef::Blob(bytes) = value {
            if bytes.len() <= MAX_EDIT_BLOB_BYTES && include_blob(name) {
                hex_bytes += bytes.len() * 2;
                if hex_bytes > MAX_GRID_SNAPSHOT_BYTES {
                    return Err("행의 BLOB 미리보기가 4 MiB를 초과합니다.".into());
                }
                let blob = Value::Blob(bytes.to_vec());
                display = edit_value(&blob);
                Some(blob)
            } else {
                None
            }
        } else if display.truncated {
            None
        } else {
            owned_value(value)
        };
        fields.push(SnapshotField {
            name: name.clone(),
            display,
            value: owned,
        });
    }
    if rows.next().map_err(super::db_error)?.is_some() {
        return Err("기본 키가 한 행을 식별하지 못합니다. 변경할 수 없습니다.".into());
    }
    Ok(RowSnapshot {
        fingerprint: all.finalize().into(),
        other_fingerprint: others.finalize().into(),
        fields,
    })
}

fn hash_value(hash: &mut Sha256, name: &str, value: ValueRef<'_>) {
    hash.update((name.len() as u64).to_be_bytes());
    hash.update(name.as_bytes());
    match value {
        ValueRef::Null => hash.update([0]),
        ValueRef::Integer(value) => {
            hash.update([1]);
            hash.update(value.to_be_bytes());
        }
        ValueRef::Real(value) => {
            hash.update([2]);
            hash.update(value.to_bits().to_be_bytes());
        }
        ValueRef::Text(value) => {
            hash.update([3]);
            hash.update((value.len() as u64).to_be_bytes());
            hash.update(value);
        }
        ValueRef::Blob(value) => {
            hash.update([4]);
            hash.update((value.len() as u64).to_be_bytes());
            hash.update(value);
        }
    }
}

fn owned_value(value: ValueRef<'_>) -> Option<Value> {
    match value {
        ValueRef::Null => Some(Value::Null),
        ValueRef::Integer(value) => Some(Value::Integer(value)),
        ValueRef::Real(value) if value.is_finite() => Some(Value::Real(value)),
        ValueRef::Text(value) => std::str::from_utf8(value)
            .ok()
            .map(|text| Value::Text(text.to_owned())),
        _ => None,
    }
}

fn key_predicate(keys: &[(String, Value)]) -> (String, Vec<Value>) {
    let mut clauses = Vec::with_capacity(keys.len());
    let mut values = Vec::with_capacity(keys.len() * 2);
    for (name, value) in keys {
        clauses.push(format!(
            "typeof({}) = ? AND {} COLLATE BINARY IS ?",
            quote(name),
            quote(name)
        ));
        let kind = match value {
            Value::Integer(_) => "integer",
            Value::Real(_) => "real",
            Value::Text(_) => "text",
            Value::Null => "null",
            Value::Blob(_) => "blob",
        };
        values.push(Value::Text(kind.into()));
        values.push(value.clone());
    }
    (clauses.join(" AND "), values)
}

fn schema_version(db: &Connection) -> Result<i64> {
    db.pragma_query_value(None, "schema_version", |row| row.get(0))
        .map_err(super::db_error)
}
fn file_handle(path: impl AsRef<Path>) -> Result<Handle> {
    Handle::from_path(path).map_err(|e| format!("데이터베이스 파일을 확인할 수 없습니다: {e}"))
}
fn ensure_identity(expected: &Handle, path: &str) -> Result<()> {
    if &file_handle(path)? != expected {
        Err("데이터베이스 파일이 교체되어 변경을 중단했습니다.".into())
    } else {
        Ok(())
    }
}
fn verify_profile(store: &Store, profile: &Profile) -> Result<()> {
    let current = store.profile(&profile.id)?;
    if current.project_id != profile.project_id
        || current.path != profile.path
        || current.environment != profile.environment
    {
        return Err("연결 설정이 변경되어 편집을 중단했습니다.".into());
    }
    Ok(())
}
fn wipe_value(value: &mut Value) {
    match value {
        Value::Text(text) => text.zeroize(),
        Value::Blob(bytes) => bytes.zeroize(),
        _ => {}
    }
}

fn values_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Real(a), Value::Real(b)) => a.to_bits() == b.to_bits(),
        _ => left == right,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_commit_transport_errors_have_an_independent_audit_outcome() {
        let (error, outcome) = write_outcome::<()>(Err(WriteFailure::Unconfirmed(
            "commit not confirmed".into(),
        )));
        assert_eq!(outcome, "unknown");
        assert!(error.is_err());
        assert_eq!(
            write_outcome::<()>(Err("constraint".to_string().into())).1,
            "failed"
        );
        assert_eq!(write_outcome(Ok(())).1, "succeeded");
    }

    #[test]
    fn expired_edit_cannot_be_previewed_or_applied() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("source.sqlite");
        Connection::open(&source).unwrap().execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO items VALUES (1, 'old');").unwrap();
        let store = Store::open(directory.path().join("workspace.sqlite")).unwrap();
        let project = store.create_project("test").unwrap();
        let profile = store
            .create_sqlite_profile(&project.id, "db", source.to_str().unwrap(), "DEV")
            .unwrap();
        let session = store
            .begin_cell_edit(
                &profile.id,
                "items",
                vec![EditKey {
                    name: "id".into(),
                    kind: "integer".into(),
                    value: "1".into(),
                }],
            )
            .unwrap();
        {
            let mut state = store.edits.lock().unwrap();
            state.pending.get_mut(&session.token).unwrap().created =
                Instant::now() - SESSION_LIFETIME;
        }
        assert!(store
            .preview_cell_edit(
                &session.token,
                "value",
                EditInput {
                    kind: "text".into(),
                    value: "new".into()
                }
            )
            .is_err());
        assert!(store.apply_cell_edit(&session.token, "").is_err());
        assert_eq!(
            Connection::open(source)
                .unwrap()
                .query_row("SELECT value FROM items", [], |row| row.get::<_, String>(0))
                .unwrap(),
            "old"
        );
    }
}

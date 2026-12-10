import { useId, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { modelEntityLabel, modelTypeLimit, type ModelColumn, type ModelDocument } from "./schemaModel";

const pageSize = 30;
const operations = { names: "명명 규칙 적용", type: "자료형 설정", comment: "주석 설정", required: "필수로 설정", nullable: "NULL 허용" } as const;
const fields = { name: "열 이름", data_type: "자료형", required: "필수", comment: "주석" } as const;
type Operation = keyof typeof operations;
type Values = Pick<ModelColumn, keyof typeof fields>;
type Row = { key: string; entity: string; table: string; column: ModelColumn };
type Preview = { document: ModelDocument; naming: { table: string; name: string; messages: string[] }[]; warnings: string[] };

function changes(before: Values, after: Values) {
  return (Object.keys(fields) as (keyof Values)[]).filter(field => before[field] !== after[field]);
}

function display(value: string | boolean | undefined) {
  if (typeof value === "boolean") return value ? "필수" : "NULL 허용";
  return value || "—";
}

function BulkPages({ page, count, onPage }: { page: number; count: number; onPage: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(count / pageSize));
  if (pages === 1) return null;
  return <div className="model-bulk-pages" aria-label="페이지 이동" role="group">
    <button type="button" className="secondary small" disabled={page === 0} onClick={() => onPage(page - 1)}>이전</button>
    <span role="status">{page + 1} / {pages} 페이지</span>
    <button type="button" className="secondary small" disabled={page + 1 === pages} onClick={() => onPage(page + 1)}>다음</button>
  </div>;
}

export function ModelBulkEditDialog({ document, projectId, onApply, onClose }: {
  document: ModelDocument; projectId: string; onApply: (document: ModelDocument) => Promise<void>; onClose: () => void;
}) {
  const rows = useMemo(() => document.entities.flatMap(entity => entity.columns.map(column => ({
    key: `${entity.id}/${column.id}`, entity: entity.id, table: modelEntityLabel(entity), column,
  }))), [document]);
  const [edits, setEdits] = useState(new Map<string, Values>());
  const [selected, setSelected] = useState(new Set<string>());
  const [table, setTable] = useState("");
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const [reviewPage, setReviewPage] = useState(0);
  const [operation, setOperation] = useState<Operation>("names");
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reviewError, setReviewError] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const fieldId = useId();
  const pending = useRef(false);
  const search = query.trim().toLowerCase();
  const filtered = rows.filter(row => (!table || row.entity === table)
    && (!search || [row.table, row.column.name, edits.get(row.key)?.name].some(text => text?.toLowerCase().includes(search))));
  const currentPage = Math.min(page, Math.max(0, Math.ceil(filtered.length / pageSize) - 1));
  const visible = filtered.slice(currentPage * pageSize, (currentPage + 1) * pageSize);
  const allVisible = visible.length > 0 && visible.every(row => selected.has(row.key));

  function patch(rows: Row[], values: (row: Row, current: Values, index: number) => Values) {
    setEdits(previous => {
      const next = new Map(previous);
      rows.forEach((row, index) => {
        const edited = values(row, next.get(row.key) ?? row.column, index);
        if (changes(row.column, edited).length) next.set(row.key, edited);
        else next.delete(row.key);
      });
      return next;
    });
    setError("");
    setNotice("");
  }

  function select(rows: Row[], checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous);
      rows.forEach(row => { if (checked) next.add(row.key); else next.delete(row.key); });
      return next;
    });
  }

  async function act(action: () => Promise<void>, report: (error: string) => void = setError) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    report("");
    try { await action(); }
    catch (cause) { report(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  async function applyOperation() {
    const targets = rows.filter(row => selected.has(row.key));
    if (!targets.length) return;
    if (operation === "names") {
      const names = targets.map(row => edits.get(row.key)?.name ?? row.column.name);
      const proposed = await invoke<string[]>("propose_model_column_names", { projectId, names });
      patch(targets, (_, current, index) => ({ ...current, name: proposed[index] }));
      const changed = proposed.filter((name, index) => name !== names[index]).length;
      setNotice(changed ? `열 ${changed}개에 명명 규칙을 적용했습니다.` : "선택한 열에서 바뀐 이름이 없습니다.");
      return;
    }
    patch(targets, (_, current) => ({ ...current,
      ...(operation === "type" ? { data_type: value } : operation === "comment" ? { comment: value.trim() ? value : undefined }
        : { required: operation === "required" }),
    }));
  }

  function openReview() {
    void act(async () => {
      const updates = rows.flatMap(row => {
        const edit = edits.get(row.key);
        if (!edit) return [];
        const { name, data_type, required, comment } = edit;
        return [{ entity: row.entity, column: row.column.id, name, data_type, required, comment: comment ?? null }];
      });
      const result = await invoke<Preview>("preview_model_bulk_edit", { projectId, document, edits: updates });
      setReviewPage(0);
      setReviewError("");
      setPreview(result);
    });
  }

  const review = useMemo(() => {
    if (!preview) return [];
    const originals = new Map(rows.map(row => [row.key, row]));
    return preview.document.entities.flatMap(entity => entity.columns.flatMap(column => {
      const row = originals.get(`${entity.id}/${column.id}`);
      if (!row) return [];
      return changes(row.column, column).map(field => ({ row, column, field }));
    }));
  }, [preview, rows]);

  return <Dialog title="열 일괄 편집" className="model-bulk-dialog" busy={busy} onClose={onClose}>
    <div className="model-bulk-body">
      <div className="model-bulk-bar">
        <label className="field"><span id={`${fieldId}-table`}>테이블</span>
          <select aria-labelledby={`${fieldId}-table`} value={table} disabled={busy} onChange={event => { setTable(event.target.value); setPage(0); }}>
          <option value="">모든 테이블</option>
          {document.entities.filter(entity => entity.columns.length > 0).map(entity =>
            <option key={entity.id} value={entity.id}>{modelEntityLabel(entity)}</option>)}
        </select></label>
        <label className="field">열 검색<input type="search" value={query} disabled={busy}
          onChange={event => { setQuery(event.target.value); setPage(0); }} placeholder="테이블 또는 열 이름" /></label>
      </div>
      <div className="model-bulk-bar model-bulk-operations">
        <label className="field"><span id={`${fieldId}-operation`}>선택한 열에 적용</span>
          <select aria-labelledby={`${fieldId}-operation`} value={operation} disabled={busy}
          onChange={event => { setOperation(event.target.value as Operation); setValue(""); }}>
          {Object.entries(operations).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        {operation === "type" && <label className="field">일괄 자료형
          <input value={value} maxLength={modelTypeLimit(document.engine)} disabled={busy} onChange={event => setValue(event.target.value)} />
        </label>}
        {operation === "comment" && <label className="field">일괄 주석
          <textarea value={value} rows={1} maxLength={4096} disabled={busy} placeholder="비워 두면 주석을 지웁니다"
            onChange={event => setValue(event.target.value)} />
        </label>}
        <button type="button" className="secondary small" disabled={busy || !selected.size} onClick={() => void act(applyOperation)}>선택에 적용</button>
        <div className="model-bulk-selection"><span aria-live="polite">{selected.size}개 선택</span>
          {!!selected.size && <button type="button" className="secondary small" disabled={busy} onClick={() => setSelected(new Set())}>선택 해제</button>}
        </div>
      </div>
      {error && <p role="alert" className="form-error">{error}</p>}
      {notice && <p role="status" className="form-note">{notice}</p>}
      <div className="table-wrap model-bulk-grid">
        <table aria-label="편집할 모델 열">
          <thead><tr>
            <th scope="col"><input type="checkbox" aria-label="현재 페이지 전체 선택" checked={allVisible} disabled={busy || !visible.length}
              ref={input => { if (input) input.indeterminate = !allVisible && visible.some(row => selected.has(row.key)); }}
              onChange={event => select(visible, event.target.checked)} /></th>
            <th scope="col">테이블</th><th scope="col">열 이름</th><th scope="col">자료형</th><th scope="col">필수</th><th scope="col">주석</th>
          </tr></thead>
          <tbody>{visible.map(row => {
            const edited = edits.get(row.key);
            const column = edited ?? row.column;
            const label = `${row.table}.${row.column.name}`;
            return <tr key={row.key} data-changed={!!edited}>
              <td><input type="checkbox" aria-label={`${label} 선택`} checked={selected.has(row.key)} disabled={busy}
                onChange={event => select([row], event.target.checked)} /></td>
              <th scope="row">{row.table}{row.column.primary_key && <small>기본 키</small>}</th>
              <td><input aria-label={`${label} 열 이름`} value={column.name} maxLength={256} disabled={busy}
                onChange={event => { const name = event.target.value; patch([row], (_, current) => ({ ...current, name })); }} /></td>
              <td><input aria-label={`${label} 자료형`} value={column.data_type} maxLength={modelTypeLimit(document.engine)} disabled={busy}
                onChange={event => { const data_type = event.target.value; patch([row], (_, current) => ({ ...current, data_type })); }} /></td>
              <td><input type="checkbox" aria-label={`${label} 필수`} checked={column.required} disabled={busy}
                onChange={event => { const required = event.target.checked; patch([row], (_, current) => ({ ...current, required })); }} /></td>
              <td><textarea aria-label={`${label} 주석`} value={column.comment ?? ""} maxLength={4096} rows={1} disabled={busy}
                onChange={event => { const comment = event.target.value; patch([row], (_, current) => ({ ...current, comment: comment || undefined })); }} /></td>
            </tr>;
          })}</tbody>
        </table>
        {!filtered.length && <p className="form-note model-bulk-empty">조건에 맞는 열이 없습니다.</p>}
      </div>
      <BulkPages page={currentPage} count={filtered.length} onPage={setPage} />
      <footer className="dialog-actions model-bulk-footer">
        <span className="form-note" aria-live="polite">{edits.size}개 열 변경</span>
        <button type="button" className="primary" disabled={busy || !edits.size} onClick={openReview}>변경 미리보기</button>
      </footer>
    </div>
    {preview && <Dialog title="일괄 편집 검토" className="model-bulk-dialog model-bulk-review" busy={busy} onClose={() => setPreview(null)}>
      <div className="model-bulk-body">
        <p className="form-note">열 {new Set(review.map(item => item.row.key)).size}개의 변경을 모델 초안에 반영합니다.</p>
        {!!(preview.warnings.length || preview.naming.length) && <ul className="model-bulk-warnings" aria-label="검토할 사항">
          {preview.warnings.map(warning => <li key={warning}>{warning}</li>)}
          {preview.naming.map(issue => <li key={`${issue.table}/${issue.name}`}>{issue.table}.{issue.name} · {issue.messages.join(" · ")}</li>)}
        </ul>}
        {reviewError && <p className="form-error" role="alert">{reviewError}</p>}
        <div className="table-wrap model-bulk-grid">
          <table aria-label="열 변경 전후">
            <thead><tr><th scope="col">열</th><th scope="col">항목</th><th scope="col">변경 전</th><th scope="col">변경 후</th></tr></thead>
            <tbody>{review.slice(reviewPage * pageSize, (reviewPage + 1) * pageSize).map(({ row, column, field }) =>
              <tr key={`${row.key}/${field}`}><th scope="row">{row.table}.{row.column.name}</th><td>{fields[field]}</td>
                <td>{display(row.column[field])}</td><td>{display(column[field])}</td></tr>)}</tbody>
          </table>
        </div>
        <BulkPages page={reviewPage} count={review.length} onPage={setReviewPage} />
        <footer className="dialog-actions model-bulk-footer">
          <button type="button" className="secondary" disabled={busy} onClick={() => setPreview(null)}>편집으로 돌아가기</button>
          <button type="button" className="primary" disabled={busy} onClick={() => void act(() => onApply(preview.document), setReviewError)}>초안에 반영</button>
        </footer>
      </div>
    </Dialog>}
  </Dialog>;
}

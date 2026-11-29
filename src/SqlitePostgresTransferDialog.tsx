import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { TableQueryControls, emptyTableQueryClauses } from "./TableQueryControls";
import type { Cell } from "./sqlResults";
import "./schemaComparison.css";

export type SqlitePostgresTarget = {
  id: string; profileName: string; location: string; environment: string;
} & ({ object: number; table: string; tableName: string } | { schemaId: number; schema: string });
export type SqlitePostgresTransferResult = { rows: number; audit_warning: string | null; createdTable?: string };
type Profile = { id: string; name: string; project_name: string; environment: string };
type Object = { name: string; kind: "table" | "view" };
type SourceColumn = { name: string; declared_type: string; hidden: number; primary_key_position: number };
type TargetColumn = { name: string; declared_type: string; required: boolean; editable: boolean; auto_key: boolean; default_value: string | null };
type Session = { token: string; columns: TargetColumn[] };
type Issue = { row: number | null; column: string | null; message: string };
type Preview = {
  token?: string | null; table?: string; ddl?: string | null; source_ddl?: string[];
  row_count: number; issues: Issue[]; issue_count: number;
  mapping: { source: string; source_type: string; target: string; target_type: string }[];
  approved: { approval: string; columns: string[]; rows: (Cell | null)[][] } | null;
};
type Outcome = { status: "pasted"; result: SqlitePostgresTransferResult } | { status: "unknown" };
type NewColumn = { source: string; target: string; dataType: string; selected: boolean };
const types = [
  ["bigint", "bigint"], ["integer", "integer"], ["smallint", "smallint"], ["numeric", "numeric"],
  ["double_precision", "double precision"], ["real", "real"], ["text", "text"], ["bytea", "bytea"],
  ["boolean", "boolean"], ["date", "date"], ["json", "json"], ["uuid", "uuid"],
];

export function SqlitePostgresTransferDialog({ target, unavailable, onBusy, onClose, onApplied, onUnknown }: {
  target: SqlitePostgresTarget; unavailable: string; onBusy: (busy: boolean) => void; onClose: () => void;
  onApplied: (result: SqlitePostgresTransferResult) => void; onUnknown: () => void;
}) {
  const { id } = target;
  const object = "object" in target ? target.object : undefined;
  const tableName = "tableName" in target ? target.tableName : undefined;
  const targetSchema = "schemaId" in target ? target.schemaId : undefined;
  const creating = targetSchema !== undefined;
  const [session, setSession] = useState<Session | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profileId, setProfileId] = useState("");
  const [objects, setObjects] = useState<Object[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [columns, setColumns] = useState<SourceColumn[]>([]);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [newTable, setNewTable] = useState("");
  const [newColumns, setNewColumns] = useState<NewColumn[]>([]);
  const [copyKey, setCopyKey] = useState(false);
  const [scope, setScope] = useState(emptyTableQueryClauses);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(true);
  const [loadingObjects, setLoadingObjects] = useState(false);
  const [loadingColumns, setLoadingColumns] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [production, setProduction] = useState("");
  const [reviewFailed, setReviewFailed] = useState(false);
  const locked = useRef(false);
  const liveDialog = useRef(false);
  const createToken = useRef<string | null>(null);
  const needsProd = target.environment === "PROD";

  useEffect(() => {
    let live = true;
    liveDialog.current = true;
    let token: string | undefined;
    const opened = object === undefined ? Promise.resolve(null) : invoke<Session>("begin_postgres_row_change", { id, object, change: { kind: "transfer_sqlite" } }).then(value => {
      token = value.token;
      if (!live) void invoke("cancel_postgres_row_change", { id, token }).catch(() => {});
      return value;
    });
    void Promise.all([opened, invoke<Profile[]>("schema_comparison_connections")]).then(([value, available]) => {
      if (!live) return;
      setSession(value);
      setProfiles(available);
      setProfileId(available[0]?.id ?? "");
    }).catch(reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setOpening(false); });
    return () => {
      live = false;
      liveDialog.current = false;
      if (token) void invoke("cancel_postgres_row_change", { id, token }).catch(() => {});
      if (createToken.current) void invoke("cancel_postgres_row_change", { id, token: createToken.current }).catch(() => {});
    };
  }, [id, object]);

  useEffect(() => {
    if (!profileId) return;
    let live = true;
    setLoadingObjects(true);
    void invoke<Object[]>("list_objects", { profileId }).then(values => {
      if (!live) return;
      setObjects(values);
      setSource(values.find(item => item.name === tableName)?.name ?? values[0]?.name ?? null);
    }).catch(reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setLoadingObjects(false); });
    return () => { live = false; };
  }, [profileId, tableName]);

  useEffect(() => {
    if (!profileId || source === null || !session && !creating) return;
    let live = true;
    setLoadingColumns(true);
    void invoke<{ columns: SourceColumn[] }>("describe_object", { profileId, name: source }).then(info => {
      if (!live) return;
      const readable = info.columns.filter(column => column.hidden !== 1);
      setColumns(readable);
      const names = new Set(readable.map(column => column.name));
      if (creating) {
        setNewTable(source);
        setNewColumns(readable.map(column => ({ source: column.name, target: column.name, dataType: "", selected: true })));
        setCopyKey(readable.some(column => column.primary_key_position > 0));
      } else if (session) {
        setMapping(session.columns.map(column => column.editable && names.has(column.name) ? column.name : null));
      }
    }).catch(reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setLoadingColumns(false); });
    return () => { live = false; };
  }, [profileId, source, session, creating]);

  function invalidate() {
    setPreview(null); setError(""); setConfirmed(false); setProduction("");
    if (createToken.current) {
      void invoke("cancel_postgres_row_change", { id, token: createToken.current }).catch(() => {});
      createToken.current = null;
    }
  }

  function changeSource(value: string | null) {
    invalidate(); setColumns([]); setMapping([]); setNewColumns([]); setScope(emptyTableQueryClauses); setSource(value);
  }

  async function review() {
    if (locked.current || unavailable || source === null || !creating && (!session || reviewFailed)) return;
    locked.current = true;
    invalidate(); setReviewFailed(false); setBusy(true);
    try {
      const common = { profile_id: profileId, object: source, scope };
      if (creating) {
        const response = await invoke<Preview>("preview_sqlite_postgres_create_transfer", {
          id, input: { ...common, schema: targetSchema, table: newTable, copy_primary_key: copyKey,
            columns: newColumns.filter(column => column.selected).map(column => ({
              source: column.source, target: column.target, data_type: column.dataType || null,
            })) },
        });
        if (!liveDialog.current && response.token) {
          void invoke("cancel_postgres_row_change", { id, token: response.token }).catch(() => {});
          return;
        }
        createToken.current = response.token ?? null;
        setPreview(response);
      } else if (session) {
        const fields = mapping.flatMap((name, index) => name === null ? [] : [{ source: name, target: session.columns[index].name }]);
        setPreview(await invoke<Preview>("preview_sqlite_postgres_transfer", {
          id, token: session.token, input: { ...common, mapping: fields },
        }));
      }
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); locked.current = false; }
  }

  async function apply() {
    const token = session?.token ?? createToken.current;
    if (locked.current || unavailable || !token || !preview?.approved || reviewFailed || !confirmed || needsProd && production !== "PROD") return;
    locked.current = true;
    setBusy(true); onBusy(true); setError("");
    try {
      const outcome = await invoke<Outcome>("apply_postgres_row_paste", {
        id, token, approval: preview.approved.approval, confirmation: production,
      });
      if (outcome.status === "unknown") { onClose(); onUnknown(); }
      else onApplied({ ...outcome.result, createdTable: preview.table });
    } catch (reason) { setError(String(reason)); setReviewFailed(true); }
    finally { setBusy(false); locked.current = false; onBusy(false); }
  }

  const loading = opening || loadingObjects || loadingColumns;
  const selected = newColumns.filter(column => column.selected);
  const mapped = creating ? newTable.trim() && selected.length > 0 && selected.length <= 64 && selected.every(column => column.target.trim())
    : mapping.some(value => value !== null);
  const destination = "schema" in target ? target.schema + " 스키마" : target.table;

  function changeColumn(index: number, value: Partial<NewColumn>) {
    invalidate();
    setNewColumns(current => current.map((column, i) => i === index ? { ...column, ...value } : column));
  }

  return <Dialog title={creating ? "SQLite에서 새 테이블로 전송" : "SQLite 데이터 전송"} busy={busy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body data-compare-body">
      <p className="form-note">PostgreSQL 대상 <strong>{target.profileName} · {target.environment} · {destination}</strong> · {target.location}</p>
      {unavailable && <p className="form-error" role="alert">{unavailable}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {reviewFailed && <p className="form-note">{creating ? "다시 전송하려면 새 미리보기를 확인하세요." : "다시 전송하려면 이 창을 닫고 전송을 새로 시작하세요."}</p>}
      {(loading || busy) && <p role="status" className="form-note">{loading ? "연결과 열을 불러오는 중…" : "전송 작업을 확인하고 있습니다…"}</p>}
      {!loading && !profiles.length && !error && <p className="form-note">프로젝트에 SQLite 연결을 등록하세요.</p>}
      {!!profiles.length && <div className="data-transfer-source">
        <label className="field">SQLite 원본 연결<select value={profileId} disabled={busy || loading} onChange={event => {
          setObjects([]); changeSource(null); setProfileId(event.target.value);
        }}>
          {profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.project_name} / {profile.name} · {profile.environment}</option>)}
        </select></label>
        <label className="field">SQLite 테이블 또는 뷰<select value={source === null ? "" : String(objects.findIndex(item => item.name === source))}
          disabled={busy || loading || !objects.length} onChange={event => changeSource(objects[Number(event.target.value)]?.name ?? null)}>
          {!objects.length && <option value="">선택할 객체 없음</option>}
          {objects.map((item, index) => <option key={item.name} value={index}>{item.name || "(빈 이름)"}{item.kind === "view" ? " · 뷰" : ""}</option>)}
        </select></label>
      </div>}
      {(session || creating) && source !== null && !!columns.length && <>
        <TableQueryControls key={JSON.stringify([profileId, source])} columns={columns.map(column => column.name)}
          busy={busy || loading} target={{ engine: "sqlite", profile_id: profileId, object: source }}
          scope={{ label: "SQLite 행 범위", active: scope.filters.length }} apply={value => { invalidate(); setScope(value); }} />
        {creating && <>
          <label className="field">새 PostgreSQL 테이블 이름<input value={newTable} disabled={busy || loading}
            onChange={event => { invalidate(); setNewTable(event.target.value); }} /></label>
          {columns.some(column => column.primary_key_position > 0) && <label className="switch-option">
            <input type="checkbox" checked={copyKey} disabled={busy || loading}
              onChange={event => { invalidate(); setCopyKey(event.target.checked); }} />원본 기본 키 유지
          </label>}
          <div className="table-wrap data-transfer-table" role="region" tabIndex={0} aria-label="새 테이블 열 매핑">
            <table aria-label="새 PostgreSQL 테이블 열">
              <thead><tr><th scope="col">포함</th><th scope="col">SQLite 원본 열</th><th scope="col">PostgreSQL 열 이름</th><th scope="col">PostgreSQL 타입</th></tr></thead>
              <tbody>{newColumns.map((column, index) => <tr key={column.source}>
                <td><input type="checkbox" aria-label={column.source + " 포함"} checked={column.selected} disabled={busy || loading}
                  onChange={event => changeColumn(index, { selected: event.target.checked })} /></td>
                <th scope="row">{column.source}</th>
                <td><input aria-label={column.source + " 대상 열 이름"} value={column.target} disabled={busy || loading || !column.selected}
                  onChange={event => changeColumn(index, { target: event.target.value })} /></td>
                <td><select aria-label={column.source + " 대상 타입"} value={column.dataType} disabled={busy || loading || !column.selected}
                  onChange={event => changeColumn(index, { dataType: event.target.value })}>
                  <option value="">자동 선택</option>
                  {types.map(([value, name]) => <option key={value} value={value}>{name}</option>)}
                </select></td>
              </tr>)}</tbody>
            </table>
          </div>
          {selected.length > 64 && <p className="form-note">열을 최대 64개까지 선택하세요.</p>}
        </>}
        {session && <div className="table-wrap data-transfer-table" role="region" tabIndex={0} aria-label="열 매핑">
          <table aria-label="SQLite PostgreSQL 열 매핑">
            <thead><tr><th scope="col">PostgreSQL 대상 열</th><th scope="col">대상 타입</th><th scope="col">SQLite 원본 열</th></tr></thead>
            <tbody>{session.columns.map((column, index) => <tr key={column.name}>
              <th scope="row">{column.name}{column.required && <small className="subtle"> · 필수</small>}</th>
              <td>{column.declared_type}</td>
              <td>{column.editable ? <select aria-label={column.name + " 원본 열"} value={mapping[index] == null ? "" : String(columns.findIndex(item => item.name === mapping[index]))}
                disabled={busy || loading} onChange={event => {
                  const indexText = event.target.value;
                  invalidate();
                  setMapping(current => current.map((name, i) => i === index ? (indexText === "" ? null : columns[Number(indexText)].name) : name));
                }}>
                <option value="">{column.default_value ? "서버 기본값" : "열 제외"}</option>
                {columns.map((item, n) => <option value={n} key={item.name}>{item.name || "(빈 이름)"}{item.declared_type && " · " + item.declared_type}</option>)}
              </select> : <span className="form-note">{column.auto_key ? "서버에서 ID 생성" : "전송 미지원"}</span>}</td>
            </tr>)}</tbody>
          </table>
        </div>}
        <div className="dialog-actions">
          <button className="primary" type="button" disabled={Boolean(unavailable) || loading || busy || !mapped || reviewFailed && !creating} onClick={() => void review()}>전송 미리보기</button>
        </div>
      </>}
      {preview && <section className="data-compare-results" aria-label="전송 미리보기 결과">
        <p role="status">{preview.row_count.toLocaleString("ko-KR")}행 · {preview.mapping.length}개 열 · 문제 {preview.issue_count.toLocaleString("ko-KR")}건</p>
        {preview.ddl && <section className="schema-compare-details" aria-label="새 테이블 생성 구조">
          <pre aria-label="PostgreSQL 생성 SQL" tabIndex={0}>{preview.ddl}</pre>
        </section>}
        {!!preview.source_ddl?.length && <details className="schema-compare-details">
          <summary>수동 이전에 참고할 SQLite 원본 SQL</summary>
          <p className="form-note">외래 키, 추가 인덱스, UNIQUE·CHECK 제약, 기본값, 생성식, 트리거와 뷰 정의는 원본 SQL을 참고해 별도로 적용합니다.</p>
          <pre tabIndex={0} aria-label="SQLite 원본 SQL">{preview.source_ddl.join("\n\n")}</pre>
        </details>}
        {preview.issue_count > 0 && <div role="alert"><p>아래 값을 수정하거나 해당 열을 매핑에서 제외한 뒤 다시 확인하세요.</p>
          <ul>{preview.issues.map((issue, index) => <li key={index}>
            {[issue.row === null ? "" : issue.row + "행", issue.column, issue.message].filter(Boolean).join(" · ")}
          </li>)}</ul>
          {preview.issue_count > preview.issues.length && <p>처음 {preview.issues.length}건을 표시합니다.</p>}
        </div>}
        {preview.approved && <>
          <div className="table-wrap data-transfer-table" role="region" tabIndex={0} aria-label="변환 결과">
            <table aria-label="PostgreSQL 변환 값">
              <thead><tr>{preview.mapping.map(column => <th scope="col" key={column.target}>
                {column.source} → {column.target}<br /><small>{column.source_type || "동적 타입"} → {column.target_type}</small>
              </th>)}</tr></thead>
              <tbody>{preview.approved.rows.map((row, index) => <tr key={index}>{row.map((cell, position) => <td key={position}>
                {cell?.kind === "null" ? "NULL" : cell?.display === "" ? "(빈 문자열)" : cell?.display ?? "서버 기본값"}
              </td>)}</tr>)}</tbody>
            </table>
          </div>
          {preview.row_count > preview.approved.rows.length && <p className="form-note">처음 {preview.approved.rows.length}행을 표시합니다.</p>}
          <label className="switch-option"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
            {creating ? "생성할 구조와 추가할 행 수를 확인했습니다." : "대상과 매핑, 추가할 행 수를 확인했습니다."}</label>
          {needsProd && <label className="field">운영 환경 확인<input value={production} autoComplete="off" placeholder="PROD"
            disabled={busy} onChange={event => setProduction(event.target.value)} /></label>}
          <div className="dialog-actions"><button type="button" className="primary" disabled={Boolean(unavailable) || busy || reviewFailed || !confirmed || needsProd && production !== "PROD"}
            onClick={() => void apply()}>{creating ? "테이블을 만들고 전송" : "전송 적용"}</button></div>
        </>}
      </section>}
    </div>
  </Dialog>;
}

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { TableQueryControls, emptyTableQueryClauses } from "./TableQueryControls";
import type { Cell } from "./sqlResults";
import "./schemaComparison.css";

export type SqlitePostgresTarget = {
  id: string; object: number; table: string; tableName: string; profileName: string; location: string; environment: string;
};
export type SqlitePostgresTransferResult = { rows: number; audit_warning: string | null };
type Profile = { id: string; name: string; project_name: string; environment: string };
type Object = { name: string; kind: "table" | "view" };
type SourceColumn = { name: string; declared_type: string; hidden: number };
type TargetColumn = { name: string; declared_type: string; required: boolean; editable: boolean; auto_key: boolean; default_value: string | null };
type Session = { token: string; columns: TargetColumn[] };
type Issue = { row: number | null; column: string | null; message: string };
type Preview = {
  row_count: number; issues: Issue[]; issue_count: number;
  mapping: { source: string; source_type: string; target: string; target_type: string }[];
  approved: { approval: string; columns: string[]; rows: (Cell | null)[][] } | null;
};
type Outcome = { status: "pasted"; result: SqlitePostgresTransferResult } | { status: "unknown" };

export function SqlitePostgresTransferDialog({ target, unavailable, onBusy, onClose, onApplied, onUnknown }: {
  target: SqlitePostgresTarget; unavailable: string; onBusy: (busy: boolean) => void; onClose: () => void;
  onApplied: (result: SqlitePostgresTransferResult) => void; onUnknown: () => void;
}) {
  const { id, object } = target;
  const [session, setSession] = useState<Session | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profileId, setProfileId] = useState("");
  const [objects, setObjects] = useState<Object[]>([]);
  const [source, setSource] = useState<string | null>(null);
  const [columns, setColumns] = useState<SourceColumn[]>([]);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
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
  const needsProd = target.environment === "PROD";

  useEffect(() => {
    let live = true;
    let token: string | undefined;
    const opened = invoke<Session>("begin_postgres_row_change", { id, object, change: { kind: "transfer_sqlite" } }).then(value => {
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
      if (token) void invoke("cancel_postgres_row_change", { id, token }).catch(() => {});
    };
  }, [id, object]);

  useEffect(() => {
    if (!profileId) return;
    let live = true;
    setLoadingObjects(true);
    void invoke<Object[]>("list_objects", { profileId }).then(values => {
      if (!live) return;
      setObjects(values);
      setSource(values.find(item => item.name === target.tableName)?.name ?? values[0]?.name ?? null);
    }).catch(reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setLoadingObjects(false); });
    return () => { live = false; };
  }, [profileId, target.tableName]);

  useEffect(() => {
    if (!profileId || source === null || !session) return;
    let live = true;
    setLoadingColumns(true);
    void invoke<{ columns: SourceColumn[] }>("describe_object", { profileId, name: source }).then(info => {
      if (!live) return;
      const readable = info.columns.filter(column => column.hidden !== 1);
      setColumns(readable);
      const names = new Set(readable.map(column => column.name));
      setMapping(session.columns.map(column => column.editable && names.has(column.name) ? column.name : null));
    }).catch(reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setLoadingColumns(false); });
    return () => { live = false; };
  }, [profileId, source, session]);

  function invalidate() {
    setPreview(null); setError(""); setConfirmed(false); setProduction("");
  }

  function changeSource(value: string | null) {
    invalidate(); setColumns([]); setMapping([]); setScope(emptyTableQueryClauses); setSource(value);
  }

  async function review() {
    if (locked.current || unavailable || !session || source === null || reviewFailed) return;
    locked.current = true;
    invalidate(); setBusy(true);
    const fields = mapping.flatMap((name, index) => name === null ? [] : [{ source: name, target: session.columns[index].name }]);
    try {
      setPreview(await invoke<Preview>("preview_sqlite_postgres_transfer", {
        id, token: session.token, input: { profile_id: profileId, object: source, scope, mapping: fields },
      }));
    } catch (reason) { setError(String(reason)); }
    finally { setBusy(false); locked.current = false; }
  }

  async function apply() {
    if (locked.current || unavailable || !session || !preview?.approved || reviewFailed || !confirmed || needsProd && production !== "PROD") return;
    locked.current = true;
    setBusy(true); onBusy(true); setError("");
    try {
      const outcome = await invoke<Outcome>("apply_postgres_row_paste", {
        id, token: session.token, approval: preview.approved.approval, confirmation: production,
      });
      if (outcome.status === "unknown") { onClose(); onUnknown(); }
      else onApplied(outcome.result);
    } catch (reason) { setError(String(reason)); setReviewFailed(true); }
    finally { setBusy(false); locked.current = false; onBusy(false); }
  }

  const loading = opening || loadingObjects || loadingColumns;
  const mapped = mapping.some(value => value !== null);
  return <Dialog title="SQLite 데이터 전송" busy={busy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body data-compare-body">
      <p className="form-note">PostgreSQL 대상 <strong>{target.profileName} · {target.environment} · {target.table}</strong> · {target.location}</p>
      {unavailable && <p className="form-error" role="alert">{unavailable}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {reviewFailed && <p className="form-note">다시 전송하려면 이 창을 닫고 전송을 새로 시작하세요.</p>}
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
      {session && source !== null && !!columns.length && <>
        <TableQueryControls key={JSON.stringify([profileId, source])} columns={columns.map(column => column.name)}
          busy={busy || loading} target={{ engine: "sqlite", profile_id: profileId, object: source }}
          scope={{ label: "SQLite 행 범위", active: scope.filters.length }} apply={value => { invalidate(); setScope(value); }} />
        <div className="table-wrap data-transfer-table" role="region" tabIndex={0} aria-label="열 매핑">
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
        </div>
        <div className="dialog-actions">
          <button className="primary" type="button" disabled={Boolean(unavailable) || loading || busy || !mapped || reviewFailed} onClick={() => void review()}>전송 미리보기</button>
        </div>
      </>}
      {preview && <section className="data-compare-results" aria-label="전송 미리보기 결과">
        <p role="status">{preview.row_count.toLocaleString("ko-KR")}행 · {preview.mapping.length}개 열 · 문제 {preview.issue_count.toLocaleString("ko-KR")}건</p>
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
          <label className="switch-option"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />대상과 매핑, 추가할 행 수를 확인했습니다.</label>
          {needsProd && <label className="field">운영 환경 확인<input value={production} autoComplete="off" placeholder="PROD"
            disabled={busy} onChange={event => setProduction(event.target.value)} /></label>}
          <div className="dialog-actions"><button type="button" className="primary" disabled={Boolean(unavailable) || busy || reviewFailed || !confirmed || needsProd && production !== "PROD"}
            onClick={() => void apply()}>전송 적용</button></div>
        </>}
      </section>}
    </div>
  </Dialog>;
}

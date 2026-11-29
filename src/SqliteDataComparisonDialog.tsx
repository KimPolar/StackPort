import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowLeftRight } from "lucide-react";
import { Dialog } from "./Dialog";
import { emptyTableQueryClauses, TableQueryControls, type TableQueryClauses } from "./TableQueryControls";
import type { Cell } from "./sqlResults";
import "./schemaComparison.css";

type Profile = { id: string; name: string; environment: string; project_name: string };
type Column = { name: string; declared_type: string; primary_key_position: number };
type Table = { name: string; columns: Column[] };
type Side = { profile: string; tables: string[]; table: Table | null; filter: TableQueryClauses };
type SideName = "source" | "target";
type Sides<T = Side> = Record<SideName, T>;
type Write = "insert" | "update" | "delete";
type Change = Write | "outside_scope";
type Counts = Record<Change | "unchanged", number>;
type Selection = Record<Write, boolean>;
type Decision = "keep_source" | "keep_target" | "skip";
type Sample = {
  row_id: number; change: Change; source: Cell[] | null; target: Cell[] | null;
  source_in_scope: boolean; target_in_scope: boolean; changed_columns: number[];
};
type Comparison = {
  review_token: string | null; columns: string[]; key_count: number; source_rows: number; target_rows: number;
  counts: Counts; samples: Sample[]; difference_page_size: number;
  apply_unavailable: string | null; source_apply_unavailable: string | null;
};
type Preview = {
  approval: string; requires_production_confirmation: boolean;
  destinations: Sides<{ counts: Counts; sql: Record<Write, string | null> } | null>;
};
type Report = { applied: Counts; verified_rows: number; sha256: string; backup_path: string; audit_warning: string | null };

const sideNames: SideName[] = ["source", "target"];
const sideLabel: Sides<string> = { source: "기준", target: "대상" };
const operations: Write[] = ["insert", "update", "delete"];
const executionOrder: Write[] = ["delete", "update", "insert"];
const changes: Change[] = [...operations, "outside_scope"];
const labels: Record<Change, string> = { insert: "추가", update: "수정", delete: "삭제", outside_scope: "범위 충돌" };
const bidirectionalLabels: Record<Change, string> = { insert: "기준에만", update: "값 차이", delete: "대상에만", outside_scope: "범위 충돌" };
const emptySelection: Selection = { insert: false, update: false, delete: false };
const emptyBackups: Sides<string> = { source: "", target: "" };
const count = (value: number) => value.toLocaleString("ko-KR");
const displayName = (name: string) => name || "(빈 이름)";
const profileLabel = (profile: Profile) => profile.project_name + " / " + profile.name + " · " + profile.environment;
const workSummary = (values: Counts) => operations.map(kind => labels[kind] + " " + count(values[kind]) + "행").join(" · ");
const getTable = (profileId: string, table: string) => invoke<Table>("sqlite_data_table", { profileId, table });

async function loadSides(source: string, target: string, preferred?: string): Promise<Sides> {
  const [sourceTables, targetTables] = await Promise.all(
    [source, target].map(profileId => invoke<string[]>("sqlite_data_tables", { profileId })),
  );
  const sourceTable = preferred !== undefined && sourceTables.includes(preferred) ? preferred : sourceTables[0];
  const targetTable = sourceTable !== undefined && targetTables.includes(sourceTable) ? sourceTable : targetTables[0];
  const [left, right] = await Promise.all([
    sourceTable === undefined ? null : getTable(source, sourceTable),
    targetTable === undefined ? null : getTable(target, targetTable),
  ]);
  return {
    source: { profile: source, tables: sourceTables, table: left, filter: emptyTableQueryClauses },
    target: { profile: target, tables: targetTables, table: right, filter: emptyTableQueryClauses },
  };
}

function defaultKeys(sides: Sides): string[] {
  const primary = (table: Table | null) => (table?.columns ?? [])
    .filter(column => column.primary_key_position > 0)
    .sort((left, right) => left.primary_key_position - right.primary_key_position)
    .map(column => column.name);
  const source = primary(sides.source.table);
  const target = primary(sides.target.table);
  return source.length === target.length && source.every(name => target.includes(name)) ? source : [];
}

function DifferenceViewer({ data, disabled, bidirectional, decisions, onDecision }: {
  data: Comparison; disabled: boolean; bidirectional: boolean; decisions: Record<number, Decision>;
  onDecision: (row: number, choice: Decision | "") => void;
}) {
  const [kind, setKind] = useState<Change>(() => changes.find(change => data.counts[change] > 0) ?? "insert");
  const [index, setIndex] = useState(0);
  const [page, setPage] = useState<{ kind: Change; offset: number; rows: Sample[] } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const size = data.difference_page_size;
  const offset = index - index % size;
  const matching = offset === 0 ? data.samples.filter(sample => sample.change === kind) : page?.rows;
  const sample = matching?.[index - offset];
  const total = data.counts[kind];
  async function go(position: number) {
    if (!data.review_token || loading || disabled || !Number.isInteger(position) || position < 0 || position >= total) return;
    const nextOffset = position - position % size;
    setError("");
    if (nextOffset === 0 || (page?.kind === kind && page.offset === nextOffset)) {
      setIndex(position);
      return;
    }
    setLoading(true);
    try {
      const { rows } = await invoke<{ rows: Sample[] }>("sqlite_data_differences", {
        token: data.review_token, request: { change: kind, offset: nextOffset },
      });
      if (!rows[position - nextOffset]) throw new Error("비교 결과에 행이 없습니다. 다시 비교하세요.");
      setPage({ kind, offset: nextOffset, rows });
      setIndex(position);
    } catch (reason) { setError(String(reason)); }
    finally { setLoading(false); }
  }
  const cell = (value?: Cell) => value === undefined ? "—" : <>
    <code>{value.display || "''"}{value.truncated && "…"}</code> <small className="subtle">{value.kind}</small>
  </>;
  if (!sample) return null;
  const canWrite = kind !== "outside_scope" && (!data.apply_unavailable || (bidirectional && !data.source_apply_unavailable));
  return <section className="schema-compare-details data-compare-sample" aria-label="비교 행">
    <div className="data-compare-tools">
      <label className="field">행 차이 유형<select value={kind} disabled={disabled || loading} onChange={event => {
        setKind(event.target.value as Change); setIndex(0); setError("");
      }}>
        {changes.filter(change => data.counts[change] > 0).map(change =>
          <option key={change} value={change}>{(bidirectional ? bidirectionalLabels : labels)[change]} {count(data.counts[change])}행</option>)}
      </select></label>
      <div className="schema-compare-pages" role="group" aria-label="차이 행 탐색">
        <button type="button" className="secondary small" disabled={disabled || loading || index === 0} onClick={() => void go(index - 1)}>이전</button>
        <span role="status">{count(index + 1)} / {count(total)}행</span>
        <button type="button" className="secondary small" disabled={disabled || loading || index + 1 === total} onClick={() => void go(index + 1)}>다음</button>
      </div>
      {total > size && <form className="data-compare-jump" onSubmit={event => {
        event.preventDefault();
        void go(Number(new FormData(event.currentTarget).get("row")) - 1);
      }}>
        <label className="field">이동할 행<input key={kind + index} name="row" type="number" min={1} max={total}
          defaultValue={index + 1} disabled={disabled || loading} required /></label>
        <button type="submit" className="secondary small" disabled={disabled || loading}>이동</button>
      </form>}
    </div>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="table-wrap" role="region" tabIndex={0} aria-label="기준과 대상의 값">
      <table aria-label="행 값 비교">
        <thead><tr><th scope="col">열</th><th scope="col">기준{sample.source && !sample.source_in_scope ? " · 범위 밖" : ""}</th>
          <th scope="col">대상{sample.target && !sample.target_in_scope ? " · 범위 밖" : ""}</th></tr></thead>
        <tbody>{data.columns.map((name, column) => <tr key={name} className={sample.changed_columns.includes(column) ? "data-compare-changed" : undefined}>
          <th scope="row">{displayName(name)} {column < data.key_count && <span className="subtle">키</span>}
            {sample.changed_columns.includes(column) && <span className="sr-only"> 변경</span>}</th>
          <td>{cell(sample.source?.[column])}</td><td>{cell(sample.target?.[column])}</td>
        </tr>)}</tbody>
      </table>
    </div>
    {canWrite && <label className="field data-compare-decision">이 행의 처리
      <select value={decisions[sample.row_id] ?? ""} disabled={disabled || loading}
        onChange={event => onDecision(sample.row_id, event.target.value as Decision | "")}>
        <option value="">일괄 설정 따르기</option>
        {!data.apply_unavailable && <option value="keep_source">{
          kind === "delete" ? "대상에서 이 행 삭제" : kind === "insert" ? "대상에 이 행 추가" : "기준 값 유지 · 대상 수정"
        }</option>}
        {bidirectional && !data.source_apply_unavailable && <option value="keep_target">{
          kind === "insert" ? "기준에서 이 행 삭제" : kind === "delete" ? "기준에 이 행 추가" : "대상 값 유지 · 기준 수정"
        }</option>}
        <option value="skip">이 행 건너뛰기</option>
      </select>
    </label>}
  </section>;
}

export function SqliteDataComparisonDialog({ initial, initialTable, onClose, onBusy, onApplied }: {
  initial: string; initialTable?: string; onClose: () => void; onBusy: (busy: boolean) => void;
  onApplied: (target: string, table: string) => void;
}) {
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [sides, setSides] = useState<Sides | null>(null);
  const [keys, setKeys] = useState<string[]>([]);
  const [excluded, setExcluded] = useState<string[]>([]);
  const [filterGeneration, setFilterGeneration] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [result, setResult] = useState<Comparison | null>(null);
  const [review, setReview] = useState<Preview | null>(null);
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [bidirectional, setBidirectional] = useState(false);
  const [priority, setPriority] = useState<Decision>("skip");
  const [decisions, setDecisions] = useState<Record<number, Decision>>({});
  const [backups, setBackups] = useState<Sides<string>>(emptyBackups);
  const [production, setProduction] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [reports, setReports] = useState<Sides<Report | null> | null>(null);
  const pending = useRef(false);
  const scopeColumns = sides?.source.table?.columns.filter(column =>
    sides.target.table?.columns.some(target => target.name === column.name)) ?? [];
  const fields = scopeColumns.map(column => column.name).filter(name => !keys.includes(name) && !excluded.includes(name));
  const hasSelectedChange = operations.some(kind => selection[kind]) || Object.values(decisions).some(choice => choice !== "skip");
  const changedSides = review ? sideNames.filter(side => review.destinations[side]) : [];
  const needsBackup = changedSides.some(side => !backups[side].trim());

  useEffect(() => {
    let active = true;
    async function init() {
      try {
        const options = await invoke<Profile[]>("schema_comparison_connections");
        const source = options.find(option => option.id === initial) ?? options[0];
        const target = options.find(option => option.id !== source?.id);
        const setup = source && target ? await loadSides(source.id, target.id, initialTable) : null;
        if (!active) return;
        setProfiles(options);
        setSides(setup);
        if (setup) setKeys(defaultKeys(setup));
      } catch (reason) { if (active) setError(String(reason)); }
      finally { if (active) setBusy(false); }
    }
    void init();
    return () => { active = false; };
  }, [initial, initialTable]);

  const token = result?.review_token;
  useEffect(() => () => { if (token) void invoke("discard_sqlite_data_comparison", { token }).catch(() => {}); }, [token]);

  function clearResult() {
    setResult(null); setSelection(emptySelection); setPriority("skip"); setDecisions({}); setReports(null); setError("");
  }

  async function run(work: () => Promise<void>, writes = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true); setError("");
    if (writes) onBusy(true);
    try { await work(); }
    catch (reason) { setError(String(reason)); }
    finally {
      pending.current = false;
      setBusy(false);
      if (writes) onBusy(false);
    }
  }

  function updateSides(next: Sides) {
    clearResult();
    setSides(next); setKeys(defaultKeys(next)); setExcluded([]);
  }

  function chooseProfile(name: SideName, id: string) {
    if (!sides) return;
    void run(async () => {
      updateSides(await loadSides(
        name === "source" ? id : sides.source.profile, name === "target" ? id : sides.target.profile, sides.source.table?.name,
      ));
      setFilterGeneration(current => current + 1);
    });
  }

  function chooseTable(name: SideName, table: string) {
    if (!sides) return;
    void run(async () => {
      const side = sides[name];
      const metadata = await getTable(side.profile, table);
      updateSides({ ...sides, [name]: { ...side, table: metadata, filter: emptyTableQueryClauses } });
    });
  }

  function compare() {
    if (!sides?.source.table || !sides.target.table) return Promise.resolve(null);
    const request = (side: Side) => ({ profile_id: side.profile, table: side.table?.name, filter: side.filter });
    return invoke<Comparison>("compare_sqlite_data", { input: {
      source: request(sides.source), target: request(sides.target), keys, columns: fields,
    } });
  }

  function setDecision(row: number, choice: Decision | "") {
    setDecisions(current => {
      const next = { ...current };
      if (choice) next[row] = choice;
      else delete next[row];
      return next;
    });
  }

  function prepareReview() {
    if (!token || !hasSelectedChange) return;
    void run(async () => {
      const preview = await invoke<Preview>("preview_sqlite_data_sync", { token, input: {
        bidirectional, priority, selection,
        rows: Object.entries(decisions).map(([row, decision]) => ({ row_id: Number(row), decision })),
      } });
      setConfirmed(false); setProduction(""); setReview(preview);
    });
  }

  function chooseBackup(side: SideName) {
    void run(async () => {
      const folder = await invoke<string | null>("choose_backup_directory");
      if (folder) {
        const separator = /[\\/]$/.test(folder) ? "" : folder.includes("\\") ? "\\" : "/";
        const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
        setBackups(current => ({ ...current, [side]: folder + separator + "StackPort-before-sync-" + side + "-" + stamp + ".sqlite" }));
      }
    }, true);
  }

  function apply() {
    if (!sides || !review || !token || !confirmed || needsBackup
      || (review.requires_production_confirmation && production !== "PROD")) return;
    void run(async () => {
      try {
        const saved = await invoke<Sides<Report | null>>("apply_reviewed_sqlite_data_sync", {
          token, approval: review.approval, backups, confirmed, production,
        });
        setReports(saved);
        for (const side of changedSides) {
          const { profile, table } = sides[side];
          if (table) onApplied(profile, table.name);
        }
      } finally {
        setResult(null); setSelection(emptySelection); setPriority("skip"); setDecisions({}); setReview(null); setBackups(emptyBackups);
      }
      setResult(await compare());
    }, true);
  }

  const picker = (name: SideName, label: string, side: Side, other: Side) => <div className="data-compare-side">
    <label className="field">{label} 연결<select value={side.profile} disabled={busy} onChange={event => chooseProfile(name, event.target.value)}>
      {profiles.map(profile => <option key={profile.id} value={profile.id} disabled={other.profile === profile.id}>{profileLabel(profile)}</option>)}
    </select></label>
    <label className="field">{label} 테이블<select value={side.table?.name ?? ""} disabled={busy || !side.tables.length} onChange={event => chooseTable(name, event.target.value)}>
      {side.tables.length ? side.tables.map(table => <option key={table} value={table}>{displayName(table)}</option>)
        : <option value="">일반 테이블 없음</option>}
    </select></label>
  </div>;
  const scope = (name: SideName, label: string, side: Side) => side.table && <TableQueryControls
    key={JSON.stringify([name, side.profile, side.table.name, filterGeneration])}
    columns={side.table.columns.map(column => column.name)} busy={busy}
    target={{ engine: "sqlite", profile_id: side.profile, object: side.table.name }}
    scope={{ label, active: side.filter.filters.length }} apply={filter => {
      if (sides) { clearResult(); setSides({ ...sides, [name]: { ...side, filter } }); }
    }} />;
  return <Dialog title="SQLite 데이터 비교" busy={busy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body data-compare-body">
      {busy && <p role="status" className="form-note">{review ? "대상 작업을 확인하고 있습니다…" : "SQLite 데이터를 읽고 있습니다…"}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {reports && sideNames.map(side => {
        const report = reports[side];
        return report && <div key={side} className="success-banner" role="status">
          <strong>{workSummary(report.applied)} · {sideLabel[side]} 범위 {count(report.verified_rows)}행 검증</strong>
          <span>사전 백업 {report.backup_path}</span>
          <span>{sideLabel[side]} 비교 범위 SHA-256 <code>{report.sha256}</code></span>
          {report.audit_warning && <span>{report.audit_warning}</span>}
        </div>;
      })}
      {review && result && sides ? <form className="schema-sync-review" onSubmit={event => { event.preventDefault(); apply(); }}>
        <h3>변경 확인</h3>
        {changedSides.map(side => {
          const destination = review.destinations[side]!;
          const profile = profiles.find(profile => profile.id === sides[side].profile);
          const input = "data-sync-backup-" + side;
          return <section key={side} className="data-compare-destination" aria-label={sideLabel[side] + " 변경"}>
            <h4>{sideLabel[side]} · {profile && profileLabel(profile)} · {displayName(sides[side].table?.name ?? "")}</h4>
            <p>{workSummary(destination.counts)}</p>
            <div className="field">
              <label htmlFor={input}>{sideLabel[side]} 사전 백업 경로</label>
              <div className="file-input"><input id={input} required disabled={busy} value={backups[side]}
                onChange={event => setBackups({ ...backups, [side]: event.target.value })} placeholder="새 .sqlite 파일의 절대 경로" />
                <button type="button" className="secondary" disabled={busy} onClick={() => chooseBackup(side)}>폴더 선택</button>
              </div>
            </div>
          </section>;
        })}
        <pre tabIndex={0} aria-label={(changedSides.length === 2 ? "양쪽" : sideLabel[changedSides[0]]) + " 변경 SQL"}>{[
          ...(changedSides.length === 2 ? ["ATTACH DATABASE ? AS sync_peer"] : []),
          "BEGIN IMMEDIATE", ...changedSides.flatMap(side => {
            const destination = review.destinations[side]!;
            return executionOrder.filter(kind => destination.counts[kind]).map(kind => destination.sql[kind]);
          }), "COMMIT",
        ].join(";\n\n") + ";"}</pre>
        <p className="form-note">물음표에 검토한 행의 값을 전달합니다. 새 행에서 제외한 열은 받는 테이블의 기본값을 사용합니다.</p>
        <label className="switch-option"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
          {changedSides.length === 1 && changedSides[0] === "target" ? "대상 연결과 변경 건수를 확인했습니다." : "변경할 연결과 건수를 확인했습니다."}</label>
        {review.requires_production_confirmation && <label className="field">운영 환경 확인
          <input placeholder="PROD" required autoComplete="off" disabled={busy} value={production} onChange={event => setProduction(event.target.value)} /></label>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => setReview(null)}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={busy || !confirmed || needsBackup
            || (review.requires_production_confirmation && production !== "PROD")}>백업 후 동기화</button>
        </div>
      </form> : <>
        {!busy && !error && !sides && <p role="status" className="form-note">서로 다른 SQLite 연결을 두 개 이상 등록하세요.</p>}
        {sides && <>
          <div className="data-compare-pair">
            {picker("source", "기준", sides.source, sides.target)}
            <button type="button" aria-label="기준과 대상 바꾸기" title="기준과 대상 바꾸기" className="icon-button" disabled={busy}
              onClick={() => updateSides({ source: { ...sides.target, filter: emptyTableQueryClauses },
                target: { ...sides.source, filter: emptyTableQueryClauses } })}><ArrowLeftRight size={17} aria-hidden /></button>
            {picker("target", "대상", sides.target, sides.source)}
          </div>
          {!!scopeColumns.length && <div className="data-compare-scope">
            <fieldset className="data-compare-columns" disabled={busy}><legend>행 식별 키</legend>
              <div className="data-compare-column-list">{scopeColumns.map(column => <label key={column.name}>
                <input type="checkbox" checked={keys.includes(column.name)} disabled={keys.length >= 8 && !keys.includes(column.name)} onChange={event => {
                  clearResult();
                  const checked = event.target.checked;
                  setKeys(current => checked ? [...current, column.name] : current.filter(name => name !== column.name));
                }} />{displayName(column.name)}{column.primary_key_position > 0 && <small className="subtle">PK</small>}
              </label>)}</div>
            </fieldset>
            <fieldset className="data-compare-columns" disabled={busy}><legend>비교할 값 열</legend>
              <div className="data-compare-column-list">{scopeColumns.filter(column => !keys.includes(column.name)).map(column => <label key={column.name}>
                <input type="checkbox" checked={!excluded.includes(column.name)} onChange={event => {
                  clearResult();
                  const checked = event.target.checked;
                  setExcluded(current => checked ? current.filter(name => name !== column.name) : [...current, column.name]);
                }} />{displayName(column.name)}
              </label>)}</div>
              {keys.length + fields.length > 64 && <p className="form-note">키를 포함해 최대 64개 열을 선택하세요.</p>}
            </fieldset>
          </div>}
          {sides.source.table && sides.target.table && !scopeColumns.length && <p className="form-note">두 테이블에 이름이 같은 일반 열이 필요합니다.</p>}
          {scope("source", "기준 행 범위", sides.source)}
          {scope("target", "대상 행 범위", sides.target)}
          <div className="dialog-actions">
            <button type="button" className="primary" disabled={busy || !keys.length || keys.length + fields.length > 64}
              onClick={() => { clearResult(); void run(async () => setResult(await compare())); }}>행 비교 실행</button>
          </div>
        </>}
        {result && <section aria-label="데이터 비교 결과" className="data-compare-results">
          <p className="form-note" role="status">기준 {count(result.source_rows)}행 · 대상 {count(result.target_rows)}행 · 일치 {count(result.counts.unchanged)}행</p>
          <p className="form-note">{changes.map(kind =>
            (bidirectional ? bidirectionalLabels : labels)[kind] + " " + count(result.counts[kind]) + "행").join(" · ")}</p>
          {result.counts.outside_scope > 0 && <p className="form-note">반대쪽 범위 밖에 같은 키가 있는 행은 변경에서 제외합니다.</p>}
          {result.apply_unavailable && <p className="form-note">{result.apply_unavailable}</p>}
          {token && result.counts.insert + result.counts.update + result.counts.delete > 0 &&
            <label className="field data-compare-mode">동기화 방향<select value={bidirectional ? "both" : "target"}
              disabled={busy || Boolean(result.source_apply_unavailable && result.apply_unavailable)}
              onChange={event => {
                setBidirectional(event.target.value === "both"); setSelection(emptySelection);
                setPriority("skip"); setDecisions({}); setError("");
              }}>
              <option value="target">기준 → 대상</option><option value="both">양방향</option>
            </select></label>}
          {bidirectional && result.source_apply_unavailable && <p className="form-note">{result.source_apply_unavailable}</p>}
          <DifferenceViewer key={token ?? JSON.stringify(result.counts)} data={result} disabled={busy}
            bidirectional={bidirectional} decisions={decisions} onDecision={setDecision} />
          {token && (!result.apply_unavailable || (bidirectional && !result.source_apply_unavailable)) &&
            result.counts.insert + result.counts.update + result.counts.delete > 0 && <div className="data-compare-apply">
            {bidirectional ? <fieldset className="data-compare-columns" disabled={busy}><legend>양방향 일괄 설정</legend>
              <div className="data-compare-column-list"><label>
                <input type="checkbox" checked={selection.insert} disabled={Boolean(result.source_apply_unavailable || result.apply_unavailable)
                  || !(result.counts.insert + result.counts.delete)}
                  onChange={event => setSelection({ ...selection, insert: event.target.checked })} />누락 행을 반대쪽에 추가
              </label>
              <label>같은 키의 값이 다를 때
                <select value={priority} disabled={!result.counts.update} onChange={event => {
                  const choice = event.target.value as Decision;
                  setPriority(choice); setSelection({ ...selection, update: choice !== "skip" });
                }}>
                  <option value="skip">행별 선택</option>
                  <option value="keep_source" disabled={Boolean(result.apply_unavailable)}>기준 우선</option>
                  <option value="keep_target" disabled={Boolean(result.source_apply_unavailable)}>대상 우선</option>
                </select>
              </label></div>
            </fieldset> : <fieldset className="data-compare-columns" disabled={busy}><legend>대상에 적용할 변경</legend>
              <div className="data-compare-column-list">{operations.map(kind => <label key={kind}>
                <input type="checkbox" checked={selection[kind]} disabled={!result.counts[kind]}
                  onChange={event => setSelection({ ...selection, [kind]: event.target.checked })} />
                {labels[kind]} {count(result.counts[kind])}행
              </label>)}</div>
            </fieldset>}
            {Object.keys(decisions).length > 0 && <span className="form-note">행별 선택 {count(Object.keys(decisions).length)}건 우선</span>}
            <button type="button" className="secondary" disabled={busy || !hasSelectedChange} onClick={prepareReview}>변경 검토</button>
          </div>}
        </section>}
      </>}
    </div>
  </Dialog>;
}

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
type Sides = Record<SideName, Side>;
type Write = "insert" | "update" | "delete";
type Change = Write | "outside_scope";
type Counts = Record<Change | "unchanged", number>;
type Selection = Record<Write, boolean>;
type Sample = {
  change: Change; source: Cell[] | null; target: Cell[] | null;
  source_in_scope: boolean; target_in_scope: boolean; changed_columns: number[];
};
type Comparison = {
  token: string | null; columns: string[]; key_count: number; source_rows: number; target_rows: number;
  counts: Counts; samples: Sample[]; sql: Record<Write, string | null>;
  apply_unavailable: string | null; requires_production_confirmation: boolean;
};
type Report = { applied: Counts; verified_rows: number; sha256: string; backup_path: string; audit_warning: string | null };

const operations: Write[] = ["insert", "update", "delete"];
const executionOrder: Write[] = ["delete", "update", "insert"];
const changes: Change[] = [...operations, "outside_scope"];
const labels: Record<Change, string> = { insert: "추가", update: "수정", delete: "삭제", outside_scope: "범위 충돌" };
const emptySelection: Selection = { insert: false, update: false, delete: false };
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

function SampleViewer({ data }: { data: Comparison }) {
  const [kind, setKind] = useState<Change>(() => changes.find(change => data.counts[change] > 0) ?? "insert");
  const [index, setIndex] = useState(0);
  const matching = data.samples.filter(sample => sample.change === kind);
  const sample = matching[index];
  const cell = (value?: Cell) => value === undefined ? "—" : <>
    <code>{value.display || "''"}{value.truncated && "…"}</code> <small className="subtle">{value.kind}</small>
  </>;
  if (!sample) return null;
  return <section className="schema-compare-details data-compare-sample" aria-label="비교 표본">
    <div className="data-compare-tools">
      <label className="field">행 차이 표본<select value={kind} onChange={event => { setKind(event.target.value as Change); setIndex(0); }}>
        {changes.filter(change => data.counts[change] > 0).map(change =>
          <option key={change} value={change}>{labels[change]} {count(data.counts[change])}행</option>)}
      </select></label>
      <div className="schema-compare-pages" role="group" aria-label="표본 탐색">
        <button type="button" className="secondary small" disabled={index === 0} onClick={() => setIndex(index - 1)}>이전</button>
        <span role="status">{index + 1} / {matching.length}개 표본</span>
        <button type="button" className="secondary small" disabled={index + 1 === matching.length} onClick={() => setIndex(index + 1)}>다음</button>
      </div>
    </div>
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
  const [review, setReview] = useState(false);
  const [selection, setSelection] = useState<Selection>(emptySelection);
  const [backup, setBackup] = useState("");
  const [production, setProduction] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [report, setReport] = useState<Report | null>(null);
  const pending = useRef(false);
  const scopeColumns = sides?.source.table?.columns.filter(column =>
    sides.target.table?.columns.some(target => target.name === column.name)) ?? [];
  const fields = scopeColumns.map(column => column.name).filter(name => !keys.includes(name) && !excluded.includes(name));
  const selectedWrites = operations.filter(kind => selection[kind]);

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

  const token = result?.token;
  useEffect(() => () => { if (token) void invoke("discard_sqlite_data_comparison", { token }).catch(() => {}); }, [token]);

  function clearResult() {
    setResult(null); setSelection(emptySelection); setReport(null); setError("");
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

  function chooseBackup() {
    void run(async () => {
      const folder = await invoke<string | null>("choose_backup_directory");
      if (folder) {
        const separator = /[\\/]$/.test(folder) ? "" : folder.includes("\\") ? "\\" : "/";
        const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
        setBackup(folder + separator + "StackPort-before-sync-" + stamp + ".sqlite");
      }
    }, true);
  }

  function apply() {
    if (!sides?.target.table || !token || !confirmed || !selectedWrites.length || !backup.trim()
      || (result?.requires_production_confirmation && production !== "PROD")) return;
    const { profile, table } = sides.target;
    void run(async () => {
      try {
        const saved = await invoke<Report>("apply_sqlite_data_sync", { token, selection, backup, confirmed, production });
        setReport(saved);
      } finally {
        setResult(null); setSelection(emptySelection); setReview(false);
      }
      onApplied(profile, table.name);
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
  const target = profiles.find(profile => profile.id === sides?.target.profile);

  return <Dialog title="SQLite 데이터 비교" busy={busy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body data-compare-body">
      {busy && <p role="status" className="form-note">{review ? "대상 작업을 확인하고 있습니다…" : "SQLite 데이터를 읽고 있습니다…"}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {report && <div className="success-banner" role="status">
        <strong>{workSummary(report.applied)} · 대상 범위 {count(report.verified_rows)}행 검증</strong>
        <span>사전 백업 {report.backup_path}</span>
        <span>대상 비교 범위 SHA-256 <code>{report.sha256}</code></span>
        {report.audit_warning && <span>{report.audit_warning}</span>}
      </div>}
      {review && result && sides && target ? <form className="schema-sync-review" onSubmit={event => { event.preventDefault(); apply(); }}>
        <h3>대상 변경 확인</h3>
        <p><strong>{profileLabel(target)} · {displayName(sides.target.table?.name ?? "")}</strong></p>
        <p>{selectedWrites.map(kind => labels[kind] + " " + count(result.counts[kind]) + "행").join(" · ")}</p>
        <pre tabIndex={0} aria-label="대상 변경 SQL">{["BEGIN IMMEDIATE", ...executionOrder.filter(kind =>
          selection[kind]).map(kind => result.sql[kind]), "COMMIT"].join(";\n\n") + ";"}</pre>
        <p className="form-note">물음표는 비교한 행의 값을 바인딩하는 자리입니다. 추가할 행에서 제외한 열은 대상의 기본값을 사용합니다.</p>
        <div className="field"><label htmlFor="data-sync-backup">대상 사전 백업 경로</label>
          <div className="file-input"><input id="data-sync-backup" required disabled={busy} value={backup}
            onChange={event => setBackup(event.target.value)} placeholder="새 .sqlite 파일의 절대 경로" />
          <button type="button" className="secondary" disabled={busy} onClick={chooseBackup}>폴더 선택</button></div>
        </div>
        <label className="switch-option"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />
          대상 연결과 변경 건수를 확인했습니다.</label>
        {result.requires_production_confirmation && <label className="field">운영 환경 확인
          <input placeholder="PROD" required autoComplete="off" disabled={busy} value={production} onChange={event => setProduction(event.target.value)} /></label>}
        <div className="dialog-actions">
          <button type="button" className="secondary" disabled={busy} onClick={() => setReview(false)}>비교로 돌아가기</button>
          <button type="submit" className="primary" disabled={busy || !confirmed || !backup.trim()
            || (result.requires_production_confirmation && production !== "PROD")}>백업 후 동기화</button>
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
          <p className="form-note">{workSummary(result.counts)} · 범위 충돌 {count(result.counts.outside_scope)}행</p>
          {result.counts.outside_scope > 0 && <p className="form-note">반대쪽 범위 밖에 같은 키가 있는 행은 변경에서 제외합니다.</p>}
          {result.apply_unavailable && <p className="form-note">{result.apply_unavailable}</p>}
          <SampleViewer key={token ?? JSON.stringify(result.counts)} data={result} />
          {token && <div className="data-compare-apply">
            <fieldset className="data-compare-columns" disabled={busy}><legend>대상에 적용할 변경</legend>
              <div className="data-compare-column-list">{operations.map(kind => <label key={kind}>
                <input type="checkbox" checked={selection[kind]} disabled={!result.counts[kind]}
                  onChange={event => setSelection({ ...selection, [kind]: event.target.checked })} />
                {labels[kind]} {count(result.counts[kind])}행
              </label>)}</div>
            </fieldset>
            <button type="button" className="secondary" disabled={busy || !selectedWrites.length} onClick={() => {
              setConfirmed(false); setProduction(""); setReview(true);
            }}>변경 검토</button>
          </div>}
        </section>}
      </>}
    </div>
  </Dialog>;
}

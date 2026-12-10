import { useId, useRef, useState } from "react";
import { Dialog } from "./Dialog";
import { analysisCategories, type AnalysisCategory, type AnalysisLocation, type DiagramFinding } from "./diagramAnalysis";

export type ForeignKeyCheck = {
  table: string; violations: { row_id: string | null; parent: string; key_id: number }[];
  limited: boolean; timed_out: boolean;
};

const categories = Object.keys(analysisCategories) as AnalysisCategory[];
const pageSize = 16;
type Section = AnalysisCategory | "data";

export function DiagramAnalysisDialog({ title, findings, tables, current, scopeNote, checkRows, onLocate, onClose }: {
  title: string; findings: DiagramFinding[]; tables: AnalysisLocation[]; current: string;
  scopeNote?: string; checkRows?: (table: string) => Promise<ForeignKeyCheck>; onLocate: (table: string) => void; onClose: () => void;
}) {
  const selectId = useId();
  const [section, setSection] = useState<Section>(categories.find(category => findings.some(item => item.category === category)) ?? "reference");
  const [table, setTable] = useState(current);
  const [query, setQuery] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [page, setPage] = useState(0);
  const [report, setReport] = useState<ForeignKeyCheck | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const needle = query.trim().toLowerCase();
  const shown = findings.filter(item => item.category === section
    && (!selectedOnly || item.tables.some(table => table.id === current))
    && (!needle || `${item.title} ${item.detail} ${item.tables.map(table => table.label).join(" ")}`.toLowerCase().includes(needle)));
  const pages = Math.max(1, Math.ceil(shown.length / pageSize));
  const checkedTable = tables.find(item => report?.table === item.id);

  async function runCheck() {
    if (!checkRows || pending.current || !tables.some(item => item.id === table)) return;
    pending.current = true;
    setBusy(true);
    setError("");
    setReport(null);
    try { setReport(await checkRows(table)); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="스키마 분석" className="diagram-analysis-dialog" onClose={onClose} busy={busy}>
    <div className="diagram-analysis-content">
      <p className="form-note diagram-analysis-title"><strong>{title}</strong>{scopeNote && ` · ${scopeNote}`}</p>
      <div className="diagram-analysis-sections" role="group" aria-label="분석 항목">
        {categories.map(category => <button key={category} type="button" className="secondary small" disabled={busy} aria-pressed={section === category}
          onClick={() => { setSection(category); setPage(0); }}>
          {analysisCategories[category]} <span>{findings.filter(item => item.category === category).length}</span>
        </button>)}
        {checkRows && <button type="button" className="secondary small" aria-pressed={section === "data"} disabled={busy}
          onClick={() => setSection("data")}>외래 키 데이터 검사</button>}
      </div>
      {section === "data" ? <>
        <div className="diagram-analysis-filters">
          <label className="field"><span id={selectId}>검사할 테이블</span>
            <select aria-labelledby={selectId} value={table} disabled={busy} onChange={event => {
              setTable(event.target.value); setReport(null); setError("");
            }}>{tables.map(table => <option key={table.id} value={table.id}>{table.label}</option>)}</select>
          </label>
          <button type="button" className="primary small" disabled={busy} onClick={() => void runCheck()}>
            {busy ? "검사 중…" : "외래 키 검사 실행"}
          </button>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {report && <>
          <p className="form-note" role="status">{checkedTable?.label ?? report.table} · 외래 키 위반 {report.violations.length}건
            {report.limited && " · 처음 100건 표시"}{report.timed_out && " · 시간 제한까지 확인한 결과"}</p>
          {!!report.violations.length && <div className="table-wrap diagram-analysis-results">
            <table aria-label="외래 키 위반 행"><thead><tr><th scope="col">행 ID</th><th scope="col">참조 대상</th><th scope="col">외래 키 번호</th></tr></thead>
              <tbody>{report.violations.map((row, index) => <tr key={index}>
                <td>{row.row_id ?? "없음"}</td><td>{row.parent}</td><td>{row.key_id}</td>
              </tr>)}</tbody>
            </table>
          </div>}
        </>}
      </> : <>
        <div className="diagram-analysis-filters">
          <label className="field">분석 결과 검색<input type="search" value={query} placeholder="테이블, 열 또는 제약 이름"
            onChange={event => { setQuery(event.target.value); setPage(0); }} /></label>
          <label className="files-check"><input type="checkbox" checked={selectedOnly} onChange={event => {
            setSelectedOnly(event.target.checked); setPage(0);
          }} /> 선택한 테이블만</label>
        </div>
        <p className="form-note diagram-analysis-count" role="status">{shown.length}건</p>
        {shown.length === 0 ? <p className="diagram-analysis-empty">표시할 분석 결과가 없습니다.</p> :
          <ul className="diagram-analysis-findings" aria-label="분석 결과">
            {shown.slice(page * pageSize, (page + 1) * pageSize).map(item => <li key={item.id}>
              <div><strong>{item.title}</strong>{item.detail !== item.title && <p>{item.detail}</p>}</div>
              <div className="diagram-analysis-locations">{item.tables.slice(0, 4).map(table => <button key={table.id} type="button" className="secondary small"
                aria-label={`${table.label} 관계도에서 보기`} onClick={() => onLocate(table.id)}>{table.label}</button>)}
                {item.tables.length > 4 && <details><summary>나머지 {item.tables.length - 4}개</summary>
                  {item.tables.slice(4).map(table => <button key={table.id} type="button" className="secondary small"
                    aria-label={`${table.label} 관계도에서 보기`} onClick={() => onLocate(table.id)}>{table.label}</button>)}
                </details>}
              </div>
            </li>)}
          </ul>}
        {pages > 1 && <div className="erd-pagination diagram-analysis-pages">
          <button className="secondary small" type="button" disabled={page === 0} onClick={() => setPage(page - 1)}>이전</button>
          <span>{page + 1} / {pages}</span>
          <button className="secondary small" type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>다음</button>
        </div>}
      </>}
    </div>
  </Dialog>;
}

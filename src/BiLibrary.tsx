import { useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { notifyProjectItemChange } from "./useProjectItems";
import { ArrowRight, ChartNoAxesCombined, RefreshCw, Search, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { kinds, rollups } from "./BiInspector";
import type { DashboardSummary, SavedDashboard } from "./biStorage";
import { useNativeRead } from "./usePostgresRead";
import "./biLibrary.css";

type Props = {
  projectId: string; projectName: string; mode: "apply" | "open"; initialId?: string;
  close: () => void; choose: (dashboard: SavedDashboard) => Promise<void>; deleted?: (id: string) => void;
};

function sourceName(source: DashboardSummary["source"]) {
  if (source.kind === "sqlite_object") return "SQLite · " + source.object;
  if (source.kind === "sqlite_template") return "SQLite · SQL 템플릿 v" + source.template_revision;
  return "결과 표에서 사용";
}

function ChartPreview({ layout }: Pick<SavedDashboard, "layout">) {
  const charts = layout.charts.map((chart, i) => <li key={i}>
    <span style={{ backgroundColor: chart.color }} />
    <strong>{chart.title.trim() || kinds[chart.kind]}</strong>
    <span>{chart.title.trim() && kinds[chart.kind] + " · "}{rollups[chart.rollup]}</span>
  </li>);
  if (!layout.pages?.length) return <ol>{charts}</ol>;
  let offset = 0;
  return <>
    <p>페이지 {layout.pages.length}개 · 차트 {charts.length}개</p>
    {layout.pages.map(({ name, count }, i) => {
      const items = charts.slice(offset, offset + count);
      offset += count;
      return <details key={name} open={i === 0}>
        <summary><strong>{name}</strong> · 차트 {count}개</summary>
        <ol>{items}</ol>
      </details>;
    })}
  </>;
}

export function BiLibrary({ projectId, projectName, mode, close, choose, deleted, initialId }: Props) {
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const [picked, pick] = useState<{ id: string; revision?: number } | null>(initialId ? { id: initialId } : null);
  const [confirm, setConfirm] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const cancel = useRef<HTMLButtonElement>(null);
  const args = useMemo(() => ({ projectId }), [projectId]);
  const catalog = useNativeRead<DashboardSummary[]>("list_dashboards", args, reload);
  const terms = query.normalize().toLowerCase().trim().split(/\s+/);
  const matches = catalog.data?.filter(item => terms.every(term => item.name.normalize().toLowerCase().includes(term))) ?? [];
  const missing = initialId && picked?.id === initialId && !query && catalog.data && !catalog.data.some(item => item.id === initialId);
  const current = missing ? undefined : matches.find(item => item.id === picked?.id) ?? matches[0];
  const id = current?.id;
  const revision = current && (picked?.id === id ? picked?.revision ?? current.revision : current.revision);
  const request = useMemo(() => id ? { projectId, id, revision } : null, [projectId, id, revision]);
  const detail = useNativeRead<SavedDashboard>("read_dashboard", request, reload);
  const entry = detail.data;
  const stale = entry && entry.latest_revision !== current?.revision;
  const problem = error || catalog.error || detail.error || (missing && "링크의 대시보드를 찾을 수 없습니다.")
    || (stale && "다른 곳에서 저장한 버전이 있습니다. 목록을 새로고침하세요.");
  const apply = mode === "apply";
  const linked = entry && entry.source.kind !== "result";

  function select(id: string, revision?: number) {
    pick({ id, revision });
    setError("");
  }
  function refresh() {
    setError("");
    pick(id ? { id } : null);
    setReload(n => n + 1);
  }
  async function act(remove: boolean) {
    if (!entry || pending || stale) return;
    setPending(true);
    setError("");
    try {
      if (!remove) return await choose(entry);
      await invoke("delete_dashboard", { projectId, id: entry.id, revision: entry.latest_revision });
      notifyProjectItemChange("dashboard");
      deleted?.(entry.id);
      refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPending(false);
      setConfirm(false);
    }
  }

  return <Dialog title="저장한 대시보드" className="bi-library" busy={pending} onClose={close}>
    <div className="bil-project">
      <strong title={projectName}>{projectName}</strong>
      <span>{catalog.data && catalog.data.length + "개"}</span>
      <button type="button" className="icon-button" aria-label="목록 새로고침" title="목록 새로고침"
        disabled={pending || catalog.loading} onClick={refresh}><RefreshCw size={15} /></button>
    </div>
    {problem && <div className="bil-error" role="alert">{problem}</div>}
    {catalog.loading && <p role="status" className="bil-message">대시보드 목록을 불러오는 중…</p>}
    {catalog.data?.length === 0 && <div className="bil-empty">
      <ChartNoAxesCombined size={28} aria-hidden />
      <div><h3>저장한 대시보드가 없습니다</h3><p>결과 표에서 대시보드를 열고 차트를 구성한 뒤 저장하세요.</p></div>
    </div>}
    {!!catalog.data?.length && <div className="bil-browser">
      <section className="bil-catalog" aria-label="대시보드 선택">
        <label><Search size={15} aria-hidden />
          <input type="search" aria-label="대시보드 검색" placeholder="이름 검색" disabled={pending} value={query}
            onChange={event => { setQuery(event.target.value); setError(""); }} /></label>
        {(current || missing) && <select aria-label="대시보드 목록" disabled={pending} value={id ?? ""} onChange={event => select(event.target.value)}>
          {missing && <option disabled value="">다른 대시보드 선택</option>}
          {matches.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select>}
        <div className="bil-items" key={query}>
          {matches.map(item => <button type="button" key={item.id} aria-pressed={id === item.id} aria-label={item.name}
            title={item.name} disabled={pending} onClick={() => select(item.id)}>
            <strong>{item.name}</strong><span>v{item.revision} · 차트 {item.chart_count}개</span>
          </button>)}
        </div>
      </section>
      <section className="bil-detail" aria-label="대시보드 미리보기" key={id}>
        {!current && !missing && <p role="status">검색 결과가 없습니다.</p>}
        {current && <div className="bil-version">
          <h3>{entry?.name ?? current.name}</h3>
          <select aria-label="버전 이력" value={revision} disabled={pending}
            onChange={event => select(current.id, Number(event.target.value))}>
            {Array.from({ length: current.revision }, (_, i) => current.revision - i).map((v, i) =>
              <option key={v} value={v}>v{v}{!i && " · 최신"}</option>)}
          </select>
        </div>}
        {detail.loading && <p role="status">차트 구성을 불러오는 중…</p>}
        {entry && <>
          <p>{sourceName(entry.source)} · {new Date(entry.updated_at).toLocaleString("ko-KR")} 저장</p>
          <ChartPreview key={entry.revision} layout={entry.layout} />
          <p>공통 필터 열 {entry.layout.filter_columns.length}개 · 필터 값은 저장하지 않습니다.</p>
          {!!entry.layout.controls?.length && <p>{entry.layout.controls.map(({ name, mode }) =>
            [name, mode === "date" ? "날짜 범위" : mode === "number" ? "숫자 범위" : "값 선택"].filter(Boolean).join(" · ")).join(", ")}</p>}
          {!!entry.layout.fields?.length && <p>계산 필드 {entry.layout.fields.length}개 · {entry.layout.fields.map(field => field.name).join(", ")}</p>}
          <p>{apply ? "현재 결과에 적용하면 편집 중인 페이지와 차트 구성이 교체되고 필터 값이 지워집니다. 쿼리를 다시 실행하지 않습니다."
            : linked ? "여기서는 차트 구성만 볼 수 있습니다. 값을 조회하려면 현재 Windows 계정에 SQLite 파일 읽기 권한이 필요합니다."
            : "결과 표에서 대시보드를 열고 이 구성을 현재 결과에 적용하세요."}</p>
        </>}
      </section>
    </div>}
    <div className="bil-footer">
      {current && <button type="button" className="secondary small" disabled={pending || !entry || !!stale}
        onClick={() => setConfirm(true)}><Trash2 size={14} aria-hidden /> 대시보드 삭제</button>}
      {(catalog.error || detail.error || stale) ? <button type="button" className="secondary small" onClick={refresh}>다시 시도</button>
        : current && <button type="button" className="primary small" disabled={pending || !entry || (!apply && !linked)}
          onClick={() => void act(false)}>{apply ? "현재 결과에 적용" : "원본 확인"}<ArrowRight size={14} aria-hidden /></button>}
    </div>
    {confirm && current && entry && <Dialog title="대시보드 삭제" role="alertdialog" className="bil-confirm" busy={pending}
      initialFocus={cancel} onClose={() => setConfirm(false)}>
      <p>‘{current.name}’의 모든 버전({entry.latest_revision}개)을 삭제합니다. 삭제한 대시보드는 복구할 수 없습니다.</p>
      <div className="bil-footer">
        <button type="button" className="secondary small" ref={cancel} disabled={pending} onClick={() => setConfirm(false)}>취소</button>
        <button type="button" className="danger" disabled={pending} onClick={() => void act(true)}>모든 버전 삭제</button>
      </div>
    </Dialog>}
  </Dialog>;
}

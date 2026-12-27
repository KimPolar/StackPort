import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { notifyProjectItemChange } from "./useProjectItems";
import { Dialog } from "./Dialog";
import { makeLayout, type BiPage } from "./biLayout";
import type { ChartSpec } from "./BiInspector";
import type { CalculatedField } from "./biFields";
import type { BiSource, FilterControl } from "./biData";
import { sameSource, type BiProject, type DashboardSource, type SavedDashboard } from "./biStorage";
import type { SqlTemplateSummary } from "./sqlTemplateMetadata";

type Choice = { ref: DashboardSource; label: string };
const detached: Choice = { ref: { kind: "result" }, label: "결과 표에서 구성만 적용" };

async function choices(projectId: string, source: BiSource): Promise<Choice[]> {
  if (source.linked) {
    const ref = source.linked.initial.saved.source;
    return [{ ref, label: source.title }, detached];
  }
  if (!source.sqlite) return [detached];
  const { profileId, query } = source.sqlite;
  if (query.kind === "table") {
    const { object, filters, sort } = query.request;
    if (filters.length || sort.length) return [detached];
    return [{ ref: { kind: "sqlite_object", profile_id: profileId, object }, label: "SQLite · " + object }, detached];
  }
  const templates = await invoke<SqlTemplateSummary[]>("dashboard_templates", { projectId, sql: query.sql });
  return [...templates.map((item): Choice => ({
    ref: { kind: "sqlite_template", profile_id: profileId, template_id: item.id, template_revision: item.revision },
    label: "SQL 템플릿 · " + (item.folder ? item.folder + " / " : "") + item.name,
  })), detached];
}

export function BiSave({ source, columns, charts, pages, fields, filterColumns, controls, project, current, close, complete }: {
  source: BiSource; columns: string[]; charts: ChartSpec[]; filterColumns: number[]; project: BiProject;
  fields: CalculatedField[]; controls: FilterControl[]; pages?: BiPage[];
  current?: SavedDashboard; close: () => void; complete: (value: SavedDashboard) => void;
}) {
  const [name, setName] = useState(current?.name ?? "");
  const [copy, setCopy] = useState(!current || current.latest_revision >= 100);
  const [items, setItems] = useState<Choice[]>([]);
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [warning, setWarning] = useState("");
  const focus = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    let live = true;
    void choices(project.id, source).then(list => {
      if (!live) return;
      const match = current && list.findIndex(item => sameSource(item.ref, current.source));
      if (match !== undefined && match >= 0) setIndex(match);
      setItems(list);
    }).catch(() => {
      if (!live) return;
      setItems([detached]);
      setWarning("SQL 템플릿을 확인할 수 없어 차트 구성만 저장할 수 있습니다.");
    });
    return () => { live = false; };
  }, [project, source, current]);
  const selected = items[index]?.ref;
  const changed = current && !copy && selected && !sameSource(current.source, selected);
  const ready = !!selected && !!name.trim() && !busy;
  async function save() {
    if (pending.current || !ready) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const layout = await makeLayout(columns, charts, filterColumns, fields, controls, pages);
      const input = { name: name.trim(), id: copy ? null : current!.id, revision: copy ? null : current!.latest_revision,
        source: selected, layout };
      complete(await invoke<SavedDashboard>("save_dashboard", { projectId: project.id, input }));
      notifyProjectItemChange("dashboard");
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally { pending.current = false; setBusy(false); }
  }
  return <Dialog title="대시보드 저장" className="bi-save" initialFocus={focus} busy={busy} onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <p className="bi-save-project">{project.name}{!!pages?.length && " · 페이지 " + pages.length + "개"} · 차트 {charts.length}개 · 공통 필터 열 {filterColumns.length}개
        {!!fields.length && " · 계산 필드 " + fields.length + "개"}</p>
      {current && <label className="field">저장 방식
        <select disabled={busy} value={copy ? "copy" : "revision"} onChange={event => {
          const duplicate = event.target.value === "copy";
          setCopy(duplicate);
          setName(duplicate ? "" : current.name);
          setError("");
        }}>
          <option value="revision" disabled={current.latest_revision >= 100}>
            {current.latest_revision >= 100 ? "버전 100개에 도달했습니다" : "기존 대시보드에 v" + (current.latest_revision + 1) + " 추가"}
          </option>
          <option value="copy">새 대시보드로 저장</option>
        </select>
      </label>}
      <label className="field">대시보드 이름
        <input ref={focus} value={name} maxLength={100} required disabled={busy} autoComplete="off"
          placeholder="예) 지역별 매출" onChange={event => { setName(event.target.value); setError(""); }} />
      </label>
      <label className="field">다시 열 때
        <select value={index} disabled={busy || !items.length} onChange={event => { setIndex(Number(event.target.value)); setError(""); }}>
          {!items.length && <option>원본 확인 중…</option>}
          {items.map((item, i) => <option value={i} key={i}>{item.label}</option>)}
        </select>
      </label>
      {changed && <p className="bi-save-warning">이번 버전은 이전과 다른 원본 설정으로 저장됩니다.</p>}
      {warning && <p className="bi-save-warning">{warning}</p>}
      <p className="form-note">{selected?.kind === "result"
        ? "같은 열을 포함한 결과 표에서 불러오세요. 원본을 연결하려면 필터와 정렬이 없는 SQLite 테이블·뷰 또는 저장된 SQL 템플릿을 사용하세요."
        : "다시 열 때마다 여는 사람의 Windows 계정으로 SQLite 파일을 읽습니다. 선택한 행과 페이지 대신 전체 결과를 조회합니다."}</p>
      <p className="form-note">조회 데이터, SQL 원문, 매개변수와 필터 값은 저장하지 않습니다. {!!pages?.length && "페이지 이름, "}필터 이름, 차트 제목과 단위에 민감한 정보를 입력하지 마세요.</p>
      {!!pages?.length && <p className="form-note">페이지 이름과 순서, 각 페이지의 차트 배치를 저장합니다.</p>}
      {!!controls.length && <p className="form-note">공통 필터의 이름과 입력 방식은 저장됩니다. 다시 열 때 값과 범위를 선택하세요.</p>}
      {!!fields.length && <p className="form-note">계산 규칙에는 필드 이름과 숫자 상수, 조건에 따라 표시할 문구가 저장됩니다.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary small" disabled={busy} onClick={close}>취소</button>
        <button type="submit" className="primary small" disabled={!ready}>저장</button>
      </div>
    </form>
  </Dialog>;
}

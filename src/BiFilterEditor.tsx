import { useEffect, useMemo, useState } from "react";
import { Plus, X } from "lucide-react";
import { columnName, filterIndices, optionsFor, type BiSnapshot, type FilterControl, type Parameter } from "./biData";
import { rangeDomain, rangeFilter, rangePosition, type RangeKind } from "./biRange";
import "./biFilterEditor.css";

type Props = {
  data: BiSnapshot; column: number; filters: Parameter[]; controls: FilterControl[];
  choose: (column: number) => void; add: (filter: Parameter, control: FilterControl) => void; close: () => void;
};
const number = (n: number) => n.toLocaleString("ko-KR");

function RangeEnd({ kind, side, values, value, change }: {
  kind: RangeKind; side: "lower" | "upper"; values: string[]; value: string;
  change: (value: string, invalid: boolean) => void;
}) {
  const date = kind === "date";
  const lower = side === "lower";
  const label = date ? lower ? "시작일" : "종료일" : lower ? "최솟값" : "최댓값";
  const index = rangePosition(values, kind, value, side);
  const placeholder = values.length ? values[lower ? 0 : values.length - 1] : "제한 없음";
  return <div className="bi-bound">
    <label>{label}
      <input aria-label={label} type={date ? "date" : "text"} value={value} maxLength={2048}
        placeholder={placeholder} autoComplete="off" spellCheck={false}
        onChange={event => change(event.target.value, event.target.validity.badInput)} />
    </label>
    <input type="range" aria-label={label + " 슬라이더"} aria-valuetext={values[index] ?? "값 없음"}
      min={0} max={Math.max(0, values.length - 1)} step={1} value={index} disabled={values.length < 2}
      onChange={event => change(values[event.target.valueAsNumber], false)} />
  </div>;
}

export function BiFilterEditor({ data, column, filters, controls, choose, add, close }: Props) {
  const control = controls.find(item => item.column === column);
  const current = filters.find(item => item.column === column && item.axis === undefined);
  const [mode, setMode] = useState<FilterControl["mode"]>(control?.mode ?? "value");
  const [name, setName] = useState(control?.name ?? "");
  const [lower, setLower] = useState(current?.range?.lower ?? "");
  const [upper, setUpper] = useState(current?.range?.upper ?? "");
  const [invalid, setInvalid] = useState({ lower: false, upper: false });
  const [term, setTerm] = useState("");
  const initial = current && !current.accepts ? current.values : [];
  const [picked, setPicked] = useState(initial.length > 1 ? initial : []);
  const [key, setKey] = useState<string | null>(initial.length === 1 ? initial[0].key : null);
  const { options, limited } = useMemo(() => mode === "value"
    ? optionsFor(data, column, term) : { options: [], limited: false }, [data, column, term, mode]);
  const index = key === null ? 0 : options.findIndex(option => option.key === key);
  const selected = options[index];
  // Hold the identity, not the row index, across automatic dataset refreshes.
  useEffect(() => {
    if (key === null && selected) setKey(selected.key);
  }, [key, selected]);
  const domain = useMemo(() => mode !== "value" ? rangeDomain(data, column, mode) : null, [data, column, mode]);
  const base = useMemo(() => {
    const others = filters.filter(item => item !== current);
    return others.length ? { columns: data.columns, rows: filterIndices(data, others).map(i => data.rows[i]) } : data;
  }, [data, filters, current]);
  const draft = useMemo(() => {
    if (mode === "value") {
      const values = picked.length ? picked : selected ? [selected] : [];
      return { filter: values.length ? { column, values } : null, error: "" };
    }
    if (invalid.lower || invalid.upper) return { filter: null, error: "올바른 날짜를 입력하세요." };
    if (!domain?.valid) return { filter: null, error: mode === "date"
      ? "이 열에는 사용할 수 있는 날짜가 없습니다." : "숫자 열을 선택하거나 계산 필드에서 숫자로 변환하세요." };
    if (!lower.trim() && !upper.trim()) return { filter: null, error: "" };
    try { return { filter: rangeFilter(column, mode, lower, upper), error: "" }; }
    catch (cause) { return { filter: null, error: (cause as Error).message }; }
  }, [mode, column, picked, selected, invalid, lower, upper, domain]);
  const matches = useMemo(() => draft.filter ? filterIndices(base, [draft.filter]).length : null, [base, draft]);
  const custom = name.trim();
  const error = custom && controls.some(item => item.column !== column && item.name === custom)
    ? "이미 사용 중인 필터 이름입니다." : draft.error;
  const ready = !!draft.filter && !error;
  const hint = mode === "value" ? picked.length ? "목록에 추가한 값 중 하나와 일치하는 행을 표시합니다."
    : limited ? "검색 결과 중 첫 200개를 표시합니다." : "여러 값을 고르려면 각 값을 목록에 추가하세요."
    : mode === "date" ? "원본에 적힌 날짜로 비교합니다. 시작일과 종료일을 포함합니다."
    : "양 끝값을 포함합니다. 한쪽을 비우면 그 방향은 제한하지 않습니다.";

  function apply() {
    if (draft.filter && ready) add(draft.filter, { column, mode, name: custom });
  }
  return <div className="bi-filter-editor" role="group" aria-label="공통 필터 설정"
    onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      if (event.key === "Enter" && event.target instanceof HTMLInputElement &&
          ["text", "search"].includes(event.target.type)) { event.preventDefault(); apply(); }
    }}>
    <div className="bi-filter-fields">
      <div className="bi-filter-source">
        <label>필터 열
          <select aria-label="필터 열" value={column} onChange={event => choose(Number(event.target.value))}>
            {data.columns.map((_, i) => <option key={i} value={i}>{columnName(data, i)}</option>)}
          </select>
        </label>
        <label>필터 방식
          <select aria-label="필터 방식" value={mode} onChange={event => {
            setMode(event.target.value as FilterControl["mode"]);
            setLower(""); setUpper(""); setInvalid({ lower: false, upper: false });
          }}>
            <option value="value">값 선택</option>
            <option value="number">숫자 범위</option>
            <option value="date">날짜 범위</option>
          </select>
        </label>
        <label>필터 이름
          <input type="text" value={name} onChange={event => setName(event.target.value)} autoComplete="off"
            aria-label="필터 이름" placeholder="선택 사항" maxLength={48} />
        </label>
      </div>
      {mode === "value" ? <div className="bi-filter-options">
        <label>값 검색
          <input type="search" aria-label="필터 값 검색" placeholder="검색어 입력" maxLength={160}
            value={term} onChange={event => { setTerm(event.target.value); setKey(null); }} />
        </label>
        <label>필터 값
          <select aria-label="필터 값" disabled={!options.length} value={index} onChange={event => setKey(options[Number(event.target.value)].key)}>
            {index < 0 && options.length > 0 && <option disabled value={-1}>값을 다시 선택하세요</option>}
            {options.length ? options.map((option, i) => <option key={option.key} value={i}>{option.label}</option>) : <option>결과 없음</option>}
          </select>
        </label>
        <button type="button" className="secondary small" disabled={!selected || picked.some(it => it.key === selected.key)}
          onClick={() => setPicked([...picked, selected])}><Plus size={14} aria-hidden /> 목록에 추가</button>
      </div> : <div className="bi-filter-bounds">
        <RangeEnd kind={mode} side="lower" value={lower} values={domain!.values}
          change={(value, bad) => { setLower(value); setInvalid({ ...invalid, lower: bad }); }} />
        <RangeEnd kind={mode} side="upper" value={upper} values={domain!.values}
          change={(value, bad) => { setUpper(value); setInvalid({ ...invalid, upper: bad }); }} />
      </div>}
    </div>
    {mode === "value" && !!picked.length && <div className="bi-picked" role="group" aria-label="선택한 필터 값">
      {picked.map(item => <button className="bi-chip" key={item.key} type="button" title={item.label}
        onClick={() => {
          if (picked.length === 1) setKey("");
          setPicked(picked.filter(value => value.key !== item.key));
        }}>
        <span>{item.label}</span><X size={12} aria-label="제외" />
      </button>)}
    </div>}
    <div className="bi-filter-foot">
      <div className="bi-filter-description">
        {error ? <span role="alert">{error}</span> : <>
          {matches !== null && <strong role="status">적용 시 {number(matches)}행</strong>}
          <span>{hint}</span>
          {domain && domain.valid < data.rows.length && <span>비교 불가 {number(data.rows.length - domain.valid)}행 제외</span>}
        </>}
      </div>
      <div className="bi-actions">
        <button type="button" className="secondary small" onClick={close}>취소</button>
        <button type="button" className="primary small" disabled={!ready} onClick={apply}>적용</button>
      </div>
    </div>
  </div>;
}

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import { calculateFields } from "./biCalculate";
import { columnName, type BiSnapshot } from "./biData";
import { arithmetic, checkChartTypes, checkFieldNames, comparison, fieldKinds, formats, inputs, mapFields, maxFields, numericField,
  periods, type CalculatedField, type Operand } from "./biFields";
import type { StatCell } from "./gridStatistics";
import type { ChartSpec } from "./BiInspector";
import "./biFieldEditor.css";

type Props = {
  charts: ChartSpec[];
  data: BiSnapshot; sourceCount: number; fields: CalculatedField[]; masks: string[];
  usage: (column: number) => string; update: (next: CalculatedField[]) => void;
  remove: (index: number) => void; close: () => void;
};
const rollups = { sum: "합계", mean: "평균", min: "최솟값", max: "최댓값", count: "값 개수", distinct: "고유값 수" };
const target = { column: "다른 열", literal: "숫자 상수" };

function createField(kind: CalculatedField["kind"], name: string, column: number, second?: number): CalculatedField {
  switch (kind) {
    case "date": return { kind, name, column, part: "month" };
    case "convert": return { kind, name, column, format: "number" };
    case "window": return { kind, name, column, rollup: "sum", partition: null };
    case "condition": return { kind, name, column, op: "gte", operand: { literal: "0" }, yes: "해당", no: "기타" };
    case "math": return { kind, name, column, op: "multiply", operand: second === undefined ? { literal: "1" } : { column: second } };
  }
}

function select<T extends string>(label: string, value: T, options: Record<T, string>, change: (next: T) => void) {
  return <label>{label}<select value={value} onChange={event => change(event.target.value as T)}>
    {(Object.keys(options) as T[]).map(key => <option key={key} value={key}>{options[key]}</option>)}
  </select></label>;
}

function description(field: CalculatedField) {
  switch (field.kind) {
    case "condition": return "두 숫자를 비교해 문구를 표시합니다. NULL은 그대로 유지합니다.";
    case "date": return "YYYY-MM-DD 또는 날짜와 시간이 있는 값에서 원본에 적힌 날짜를 사용합니다.";
    case "window": return "필터 적용 전 그룹별 결과를 각 행에 반복합니다. NULL은 제외합니다. 같은 합계를 중복해서 더하지 않도록 주의하세요.";
    case "convert": return field.format === "number" ? "숫자 형식의 텍스트를 변환합니다. 쉼표와 단위가 있으면 계산에서 제외합니다."
      : "숫자를 텍스트로 변환하면 그룹 이름이나 필터 값으로 사용할 수 있습니다.";
    case "math": return field.op === "divide" ? "소수점 아래 12자리까지 반올림합니다. 0으로 나누는 행은 계산에서 제외합니다."
      : "숫자 열끼리 계산하거나 숫자 상수를 적용합니다. 텍스트로 저장된 숫자는 먼저 형식을 변환하세요.";
  }
}

function value(cell: StatCell) {
  if (cell.kind === "null") return <em>NULL</em>;
  if (cell.kind === "unavailable" || cell.value === undefined) return <em>계산 불가</em>;
  if (cell.kind === "number" && cell.rounded) return "≈" + cell.value;
  return cell.value || <em>빈 문자열</em>;
}

function Preview({ data, field }: { data: BiSnapshot; field: CalculatedField }) {
  const result = useMemo(() => calculateFields(data, [field]), [data, field]);
  const { missing, rounded, nulls } = result.stats[0];
  const columns = Array.from(new Set(inputs(field)));
  const numeric = numericField(field);
  return <section className="bif-preview" aria-label="계산 미리보기">
    <div><strong>미리보기</strong>
      <span>{numeric ? "숫자" : "텍스트"} · 필터 전 {data.rows.length.toLocaleString("ko-KR")}행
        {!!nulls && " · NULL " + nulls + "개"}{!!rounded && " · 반올림 " + rounded + "개"}
        {!!missing && <b> · 계산 불가 {missing}개</b>}</span></div>
    {!data.rows.length ? <p>미리 볼 행이 없습니다.</p> :
      <table aria-label="계산 예시"><thead><tr>
        {columns.map(column => <th key={column} title={columnName(data, column)}>{columnName(data, column)}</th>)}
        <th title={field.name}>{field.name || "결과"}</th>
      </tr></thead><tbody>
        {result.data.rows.slice(0, 4).map((row, i) => <tr key={i}>
          {columns.map(column => <td key={column} title={row[column].value}>{value(row[column])}</td>)}
          <td title={row.at(-1)?.value}>{value(row.at(-1)!)}</td>
        </tr>)}
      </tbody></table>}
  </section>;
}

export function BiFieldEditor({ data, sourceCount, fields, masks, charts, usage, update, remove, close }: Props) {
  const [index, setIndex] = useState(Math.max(0, fields.length - 1));
  const editing = index < fields.length;
  const available = sourceCount + index;
  const numbers = useMemo(() => data.columns.flatMap((_, i) => data.rows.some(row => row[i].kind === "number") ? [i] : []), [data]);
  function fresh() {
    const [first, second] = numbers;
    return createField(first === undefined ? "convert" : "math", "", first ?? 0, second);
  }
  const [field, setField] = useState(() => fields[index] ?? fresh());
  const [submitted, setSubmitted] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = active.current;
    if (!button) return;
    const bringIntoView = () => button.scrollIntoView({ block: "nearest", inline: "nearest" });
    const observer = new ResizeObserver(bringIntoView);
    observer.observe(button.parentElement!);
    return () => observer.disconnect();
  }, [index]);
  const used = editing ? usage(available) : "";
  const next = fields.slice();
  next[index] = field;
  let problem = "";
  let validated: CalculatedField[] = [];
  try {
    checkFieldNames(next, data.columns.slice(0, sourceCount), masks);
    validated = mapFields(next, sourceCount, n => n);
    checkChartTypes(charts, validated, sourceCount);
  } catch (reason) { problem = (reason as Error).message; }

  function choose(i: number) {
    if (index === i) return;
    setIndex(i);
    setSubmitted(false);
    setField(fields[i] ?? fresh());
    input.current?.focus();
  }
  function column(label: string, selected: number | null, change: (value: number) => void, all = false) {
    return <label>{label}<select value={selected ?? -1} onChange={event => change(Number(event.target.value))}>
      {all && <option value={-1}>전체 행</option>}
      {data.columns.slice(0, available).map((_, i) => <option key={i} value={i}>{columnName(data, i)}</option>)}
    </select></label>;
  }
  function operandOptions(draft: Extract<CalculatedField, { kind: "condition" | "math" }>) {
    const { operand } = draft;
    const set = (operand: Operand) => setField({ ...draft, operand });
    return <>
      {draft.kind === "math" ? select("연산자", draft.op, arithmetic, op => setField({ ...draft, op }))
        : select("연산자", draft.op, comparison, op => setField({ ...draft, op }))}
      {select(draft.kind === "math" ? "계산 대상" : "비교 대상", "column" in operand ? "column" : "literal", target,
        kind => set(kind === "column" ? { column: numbers.find(i => i !== draft.column && i < available) ?? draft.column } : { literal: "" }))}
      {"column" in operand ? column("대상 열", operand.column, column => set({ column })) :
        <label>숫자 상수<input value={operand.literal} inputMode="decimal" maxLength={64} placeholder="예) 100"
          onChange={event => set({ literal: event.target.value })} /></label>}
      {draft.kind === "condition" && <>
        <label>참일 때<input value={draft.yes} maxLength={48} onChange={event => setField({ ...draft, yes: event.target.value })} /></label>
        <label>거짓일 때<input value={draft.no} maxLength={48} onChange={event => setField({ ...draft, no: event.target.value })} /></label>
      </>}
    </>;
  }
  return <Dialog title="계산 필드" className="bi-field-editor" busy={false} onClose={close} initialFocus={input}>
    <form onSubmit={event => { event.preventDefault(); setSubmitted(true); if (!problem) update(validated); }}>
      <div className="bif-body">
        {!!fields.length && <nav aria-label="계산 필드 목록">
          <button className="secondary small" type="button" aria-pressed={!editing} disabled={fields.length >= maxFields}
            onClick={() => choose(fields.length)}><Plus size={14} aria-hidden /> 필드 추가</button>
          <div>{fields.map((item, i) => <button type="button" key={i} aria-label={item.name} title={item.name}
            aria-pressed={index === i} ref={index === i ? active : undefined} onClick={() => choose(i)}>
            <strong>{item.name}</strong><small>{fieldKinds[item.kind]}</small>
          </button>)}</div>
        </nav>}
        <div className="bif-main">
          <div className="bif-controls">
            <label>필드 이름<input ref={input} autoComplete="off" value={field.name} maxLength={48} placeholder="예) 주문 금액"
              onChange={event => setField({ ...field, name: event.target.value })} /></label>
            {select("계산 유형", field.kind, fieldKinds, kind => {
              const first = ["math", "condition", "window"].includes(kind) && !numbers.includes(field.column)
                ? numbers.find(i => i < available) ?? field.column : field.column;
              setField(createField(kind, field.name, first, numbers.find(i => i < available && i !== first)));
            })}
            {column("기준 열", field.column, column => setField({ ...field, column }))}
            {(field.kind === "math" || field.kind === "condition") && operandOptions(field)}
            {field.kind === "date" && select("날짜 단위", field.part, periods, part => setField({ ...field, part }))}
            {field.kind === "convert" && select("변환 형식", field.format, formats, format => setField({ ...field, format }))}
            {field.kind === "window" && <>
              {select("집계 방식", field.rollup, rollups, rollup => setField({ ...field, rollup }))}
              {column("묶을 열", field.partition, i => setField({ ...field, partition: i < 0 ? null : i }), true)}
            </>}
          </div>
          <p className="bif-guide">{description(field)}</p>
          {problem && (submitted || field.name) && <p role="alert" className="form-error">{problem}</p>}
          <Preview data={data} field={field} />
        </div>
      </div>
      <footer>
        {editing && <button type="button" className="secondary small" disabled={!!used} onClick={() => remove(index)}>
          <Trash2 size={14} aria-hidden /> 삭제</button>}
        <span>{used || "대시보드당 최대 " + maxFields + "개"}</span>
        <button type="button" className="secondary small" onClick={close}>취소</button>
        <button type="submit" className="primary small">{editing ? "수정" : "추가"}</button>
      </footer>
    </form>
  </Dialog>;
}

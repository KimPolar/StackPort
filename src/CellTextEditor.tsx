import { useId, useState } from "react";
import { CalendarDays, Braces, Check, Minimize2, ListTree } from "lucide-react";
import { formatCellJson } from "./cellJson";
import { calendarParts, calendarValue, cellTool } from "./cellCalendar";
import "./cellTextEditor.css";

type Props = {
  type: string; label: string; value: string; onChange: (next: string) => void;
  ariaLabel?: string; maxLength?: number; mysql?: boolean; insert?: boolean;
};

export function CellTextEditor({ type, label, ariaLabel, value, onChange, maxLength, mysql, insert }: Props) {
  const input = useId();
  const [tool, setTool] = useState(() => cellTool(type));
  const [result, setResult] = useState<{ value: string; message: string; invalid: boolean }>();
  const parts = tool === "date" ? calendarParts(value, type) : null;
  const unique = ariaLabel ? ariaLabel + " " : "";

  function change(next: string) {
    setResult(undefined);
    onChange(next);
  }
  function format(mode: "pretty" | "compact" | "check") {
    try {
      const next = formatCellJson(value, mode, mysql ? 65536 : 4 * 4096);
      if (mode !== "check" && !mysql && Array.from(next).length > 4096)
        throw new Error("변경하면 4,096자를 넘습니다. 내용을 줄여 주세요.");
      if (next !== value) onChange(next);
      setResult({ value: next, invalid: false, message: mode === "check" ? "올바른 JSON입니다." :
        next === value ? "이미 선택한 형식입니다." : "JSON 서식을 변경했습니다." });
    } catch (error) {
      setResult({ value, invalid: true, message: error instanceof Error ? error.message : String(error) });
    }
  }
  function choose(next: "json" | "date") {
    setTool(tool === next ? "plain" : next);
    setResult(undefined);
  }
  function pick(next: { date: string } | { time: string }) {
    if (!parts) return;
    const output = calendarValue(parts, next);
    if (output !== null) change(output);
  }

  return <div className="field cell-text">
    <div className="cell-text-label">
      <label htmlFor={input}>{label}</label>
      <div className="cell-text-tools">
        <button type="button" aria-pressed={tool === "json"} title="JSON 검사와 서식"
          onClick={() => choose("json")}><Braces size={13} aria-hidden />JSON</button>
        <button type="button" aria-pressed={tool === "date"} title="날짜와 시간 선택"
          onClick={() => choose("date")}><CalendarDays size={13} aria-hidden />날짜</button>
      </div>
    </div>
    <textarea className="edit-value" id={input} aria-label={ariaLabel} value={value} maxLength={maxLength}
      rows={tool === "json" ? 5 : insert ? 2 : 3} spellCheck={false}
      onChange={event => change(event.target.value)} />
    {tool === "json" && <>
      <div className="cell-text-tools cell-json-actions">
        <button type="button" aria-label="JSON 검사" onClick={() => format("check")}><Check size={14} aria-hidden />검사</button>
        <button type="button" aria-label="JSON 들여쓰기" onClick={() => format("pretty")}><ListTree size={14} aria-hidden />들여쓰기</button>
        <button type="button" aria-label="JSON 한 줄로" onClick={() => format("compact")}><Minimize2 size={13} aria-hidden />한 줄로</button>
      </div>
      {result?.value === value && <span className="cell-text-result" role={result.invalid ? "alert" : "status"}>{result.message}</span>}
    </>}
    {tool === "date" && (parts ? <div className="cell-date">
      {parts.date !== null && <input type="date" aria-label={unique + "날짜 선택"} value={parts.date}
        min="0001-01-01" max="9999-12-31" onChange={event => pick({ date: event.target.value })} />}
      {parts.time !== null && <input type="time" aria-label={unique + "시간 선택"} value={parts.time} step={1}
        disabled={parts.date === ""} onChange={event => pick({ time: event.target.value })} />}
      {(parts.fraction || parts.zone) && <small>소수 초와 시간대는 입력한 값을 유지합니다.</small>}
    </div> : <span className="cell-text-result" role="status">날짜를 YYYY-MM-DD 형식으로 입력하거나 값을 비우세요. 시간은 HH:MM:SS 형식입니다.</span>)}
  </div>;
}

import { useState } from "react";
import { Replace } from "lucide-react";
import { replaceColumn } from "./gridReplace";
import "./gridDraftReplace.css";

export function GridDraftReplace({ column, values, disabled, onApply }: {
  column: string; values: (string | null)[]; disabled: boolean;
  onApply: (changes: Map<number, string>) => boolean;
}) {
  const [find, setFind] = useState("");
  const [next, setNext] = useState("");
  const [notice, setNotice] = useState("");
  const { changes, matches, error } = replaceColumn(values, find, next);
  const eligible = values.filter(value => value !== null).length;
  function apply() {
    if (disabled || !changes.size || !onApply(changes)) return;
    setNotice(`${changes.size}개 셀의 초안을 바꿨습니다. 변경 내용을 미리 확인하세요.`);
    setFind("");
    setNext("");
  }
  return <details className="grid-draft-replace">
    <summary><Replace size={14} aria-hidden /> 찾기 및 바꾸기</summary>
    <div>
      <p className="form-note"><strong>{column}</strong> 열 · 문자열 {eligible}개 · 대소문자 구분
        {eligible > 0 ? " · 바꿀 문자열을 비우면 일치한 부분을 지웁니다." : " · 편집할 수 있는 문자열이 없습니다."}</p>
      <div className="grid-draft-inputs" onKeyDown={event => {
        // Enter must not submit the containing edit form with a partial replacement.
        if (event.key === "Enter" && !event.nativeEvent.isComposing) event.preventDefault();
      }}>
        <label className="field">찾을 문자열<input aria-label="찾을 문자열" autoComplete="off" disabled={disabled || !eligible}
          value={find} maxLength={512} onChange={event => { setFind(event.target.value); setNotice(""); }} /></label>
        <label className="field">바꿀 문자열<input aria-label="바꿀 문자열" autoComplete="off" disabled={disabled || !eligible}
          value={next} maxLength={4096} onChange={event => { setNext(event.target.value); setNotice(""); }} /></label>
      </div>
      <div className="grid-draft-action">
        {error ? <span role="alert">{error}</span> : <span role="status">{notice ||
          (find ? next === find ? "기존 문자열과 같습니다." : matches ? `${changes.size}개 셀 · ${matches}곳 일치` : "일치 없음" : "")}</span>}
        <button type="button" className="secondary small" disabled={disabled || !changes.size} onClick={apply}>초안에 반영</button>
      </div>
    </div>
  </details>;
}

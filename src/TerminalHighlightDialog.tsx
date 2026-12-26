import { useId, useRef, useState, type FormEvent } from "react";
import { CaseSensitive, Plus, Trash2 } from "lucide-react";
import { Dialog } from "./Dialog";
import {
  highlightColors, noHighlights, patternLimit, ruleLimit, saveTerminalHighlights, validHighlightPattern,
  type HighlightRule, type TerminalHighlightSettings,
} from "./terminalHighlightSettings";
import "./terminalReview.css";

export function TerminalHighlightDialog({ settings, onApply, onClose }: {
  settings: TerminalHighlightSettings;
  onApply: (next: TerminalHighlightSettings) => void;
  onClose: () => void;
}) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState(settings);
  const [error, setError] = useState("");
  const [invalid, setInvalid] = useState<number | null>(null);
  const { errors, warnings, rules } = draft;

  function change(patch: Partial<TerminalHighlightSettings>) {
    setDraft({ ...draft, ...patch });
    setInvalid(null);
    setError("");
  }
  function update(index: number, patch: Partial<HighlightRule>) {
    change({ rules: rules.map((rule, i) => i === index ? { ...rule, ...patch } : rule) });
  }
  function focusRule(index: number) {
    requestAnimationFrame(() => form.current?.querySelector<HTMLInputElement>('[name="pattern-' + index + '"]')?.focus());
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    const index = rules.findIndex(rule => !validHighlightPattern(rule.pattern));
    if (index !== -1) {
      setInvalid(index);
      setError((index + 1) + (rules[index].pattern ? "번째 정규식의 문법을 확인하세요." : "번째 정규식을 입력하거나 규칙을 삭제하세요."));
      focusRule(index);
      return;
    }
    if (!saveTerminalHighlights(draft)) { setError("강조 설정을 저장할 수 없습니다."); return; }
    onApply(draft);
  }

  return <Dialog title="터미널 출력 강조" className="terminal-review-dialog terminal-highlight-dialog"
    busy={false} onClose={onClose}>
    <form ref={form} autoComplete="off" onSubmit={submit}>
      <div className="terminal-review-body">
        <div className="terminal-highlight-presets">
          <label><input type="checkbox" checked={errors} onChange={e => change({ errors: e.target.checked })} />
            오류 <code data-color="red">ERROR</code></label>
          <label><input type="checkbox" checked={warnings} onChange={e => change({ warnings: e.target.checked })} />
            경고 <code data-color="amber">WARN</code></label>
        </div>
        <div className="terminal-highlight-heading">
          <h3>정규식 규칙 <span>{rules.length} / {ruleLimit}</span></h3>
          <button type="button" className="secondary small" disabled={rules.length >= ruleLimit} onClick={() => {
            change({ rules: [...rules, { pattern: "", color: "blue", ignoreCase: true }] });
            focusRule(rules.length);
          }}><Plus size={14} aria-hidden /> 규칙 추가</button>
        </div>
        {rules.map(({ pattern, color, ignoreCase }, index) => <div className="terminal-highlight-rule" key={index}>
          <div className="terminal-highlight-expression">
            <input type="text" name={"pattern-" + index} aria-label={"정규식 " + (index + 1)} value={pattern}
              aria-invalid={index === invalid} aria-describedby={index === invalid ? id : undefined}
              maxLength={patternLimit} autoCapitalize="off" spellCheck={false} placeholder="TIMEOUT|연결 실패"
              onChange={e => update(index, { pattern: e.target.value })} />
            <button type="button" aria-label={"대소문자 구분 " + (index + 1)} aria-pressed={!ignoreCase} title="대소문자 구분"
              onClick={() => update(index, { ignoreCase: !ignoreCase })}><CaseSensitive size={17} aria-hidden /></button>
          </div>
          <div className="terminal-highlight-color" data-color={color}>
            <select aria-label={"강조 색상 " + (index + 1)} value={color}
              onChange={e => update(index, { color: e.target.value as HighlightRule["color"] })}>
              {Object.entries(highlightColors).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
            </select>
          </div>
          <button type="button" className="icon-button" title="규칙 삭제" aria-label={"규칙 삭제 " + (index + 1)}
            onClick={() => change({ rules: rules.filter((_, i) => i !== index) })}><Trash2 size={15} aria-hidden /></button>
        </div>)}
        <p>{rules.length ? "겹치는 부분은 위쪽 규칙의 색으로 표시합니다." : "자주 찾는 단어나 패턴에 색을 지정할 수 있습니다."}</p>
        {error && <p role="alert" className="form-error" id={id}>{error}</p>}
      </div>
      <footer>
        <button type="button" className="secondary small" onClick={() => change(noHighlights)}>초기화</button>
        <button type="button" className="secondary small" onClick={onClose}>취소</button>
        <button type="submit" className="primary small">모든 탭에 적용</button>
      </footer>
    </form>
  </Dialog>;
}

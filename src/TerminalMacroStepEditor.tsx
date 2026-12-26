import { useRef } from "react";
import { ArrowDown, ArrowUp, Keyboard, Plus, Trash2 } from "lucide-react";
import type { MacroInput, MacroStep } from "./terminalMacros";

export const macroShellNames = { powershell: "PowerShell", cmd: "CMD", posix: "POSIX 셸" };
export const blankMacroCommand = (): MacroStep => ({ kind: "command", text: "", waitFor: "", timeoutSeconds: 10 });

export function TerminalMacroStepEditor({ input, skipped, onChange }: {
  input: MacroInput;
  skipped: number;
  onChange: (next: MacroInput) => void;
}) {
  const { steps } = input;
  const list = useRef<HTMLOListElement>(null);
  function update(index: number, value: MacroStep) {
    onChange({ ...input, steps: steps.map((step, i) => i === index ? value : step) });
  }
  function focusStep(index: number) {
    requestAnimationFrame(() => list.current?.children[index]?.querySelector<HTMLElement>("input,select")?.focus());
  }
  function move(index: number, offset: number) {
    const next = [...steps];
    [next[index], next[index + offset]] = [next[index + offset], next[index]];
    onChange({ ...input, steps: next });
    focusStep(index + offset);
  }
  function append(step: MacroStep) {
    onChange({ ...input, steps: [...steps, step] });
    focusStep(steps.length);
  }

  return <>
    {skipped > 0 && <p className="macro-caution" role="status">기록에서 제외한 입력이 {skipped}개 있습니다. 저장할 단계를 확인하세요.</p>}
    <div className="macro-identity">
      <label>매크로 이름
        <input autoFocus autoComplete="off" value={input.name} onChange={event => onChange({ ...input, name: event.target.value })} />
      </label>
      <label>셸 종류
        <select value={input.shell} onChange={event => onChange({ ...input, shell: event.target.value as MacroInput["shell"] })}>
          {Object.entries(macroShellNames).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
      </label>
    </div>
    <details className="macro-hint">
      <summary>변수와 대기 문구 사용법</summary>
      <p>한 줄씩 Enter와 함께 보냅니다. 변수는 <code>{"echo {{이름}} {{개수=20}}"}</code>처럼 독립된 인자로 넣으세요.</p>
      <p>대기 문구는 명령을 제외한 새 출력에서 대소문자를 구분해 찾습니다. 새 프롬프트가 돌아와야 다음 단계를 보냅니다.</p>
    </details>
    <ol className="macro-edit-steps" aria-label="매크로 단계 편집" ref={list}>
      {steps.map((step, index) => {
        const name = (index + 1) + "단계";
        return <li key={index}>
          <div className="macro-edit-actions">
            <strong>{name} · {step.kind === "command" ? "명령" : "단축키"}</strong>
            <button type="button" className="icon-button" title="위로 이동" aria-label={name + " 위로 이동"}
              disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={14} aria-hidden /></button>
            <button type="button" className="icon-button" title="아래로 이동" aria-label={name + " 아래로 이동"}
              disabled={index === steps.length - 1} onClick={() => move(index, 1)}><ArrowDown size={14} aria-hidden /></button>
            <button type="button" className="icon-button macro-delete" title="단계 삭제" aria-label={name + " 삭제"}
              onClick={() => onChange({ ...input, steps: steps.filter((_, i) => i !== index) })}><Trash2 size={14} aria-hidden /></button>
          </div>
          <div className="macro-edit-row">
            {step.kind === "command" ? <>
              <input className="macro-command-input" value={step.text} autoComplete="off" spellCheck={false} autoCapitalize="off"
                aria-label={name + " 명령"} placeholder="명령 입력" onChange={event => update(index, { ...step, text: event.target.value })} />
              <label>대기 문구
                <input value={step.waitFor} aria-label={name + " 대기 문구"} autoComplete="off" spellCheck={false}
                  placeholder="선택 사항" onChange={event => update(index, { ...step, waitFor: event.target.value })} />
              </label>
            </> : <select aria-label={name + " 단축키"} value={step.key}
              onChange={event => update(index, { ...step, key: event.target.value as typeof step.key })}>
              <option>Ctrl+L</option><option>Ctrl+C</option>
            </select>}
            <label>제한 시간(초)
              <input type="number" min={1} max={300} aria-label={name + " 제한 시간"} value={step.timeoutSeconds || ""}
                onChange={event => update(index, { ...step, timeoutSeconds: Number(event.target.value) })} />
            </label>
          </div>
        </li>;
      })}
    </ol>
    <div className="macro-append">
      <button type="button" className="secondary small" disabled={steps.length >= 256} onClick={() => append(blankMacroCommand())}>
        <Plus size={14} aria-hidden />명령 추가
      </button>
      <button type="button" className="secondary small" disabled={steps.length >= 256}
        onClick={() => append({ kind: "key", key: "Ctrl+L", timeoutSeconds: 10 })}>
        <Keyboard size={14} aria-hidden />단축키 추가
      </button>
      <span>{steps.length} / 256단계</span>
    </div>
  </>;
}

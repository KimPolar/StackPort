import { useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp, RotateCcw } from "lucide-react";
import { workspaceTools } from "./WorkspaceNavigation";
import type { PresentationPreset } from "./WorkspaceProfile";
import { defaultToolPreferences, moveTool, toggleTool, type ToolPreferences } from "./toolPreferences";
import "./toolPreferencesPanel.css";

export function ToolPreferencesPanel({ value, preset, onChange }: {
  preset: PresentationPreset;
  value: ToolPreferences;
  onChange: (value: ToolPreferences) => boolean;
}) {
  const id = useId();
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState("");
  const movedButton = useRef<HTMLButtonElement | null>(null);
  const tools = value.order.map(key => workspaceTools.find(tool => tool.id === key)!);
  const visible = tools.length - value.hidden.length;

  function apply(next: ToolPreferences, message = "") {
    setError(!onChange(next));
    setNotice(message);
  }

  // At either end of the list the pressed arrow becomes disabled.
  useLayoutEffect(() => {
    const button = movedButton.current;
    if (!button) return;
    movedButton.current = null;
    const target = button.disabled ? button.parentElement?.querySelector<HTMLButtonElement>("button:enabled") : button;
    target?.focus();
    target?.scrollIntoView({ block: "nearest" });
  }, [value.order]);

  return <div className="tool-preferences">
    <div className="field tool-startup">
      <label htmlFor={id + "-startup"}>시작 도구</label>
      <select id={id + "-startup"} value={value.startup} disabled={preset.startup !== null} aria-describedby={id + "-hint"}
        onChange={event => apply({ ...value, startup: event.target.value as ToolPreferences["startup"] })}>
        <option value="restore">이전 화면 복원</option>
        {tools.map(tool => <option key={tool.id} value={tool.id}>{tool.label}</option>)}
      </select>
      <p id={id + "-hint"}>{value.startup === "restore"
        ? "앱을 다시 열면 마지막 화면 배치를 복원합니다."
        : "다음 실행 시 첫 칸에 선택한 도구가 열립니다."} 서버에는 자동 접속하지 않습니다.</p>
      {(preset.startup !== null || preset.hidden !== null) && <p>
        조직에서 {[preset.startup !== null && "시작 도구", preset.hidden !== null && "표시할 도구"].filter(Boolean).join(" 및 ")}를 지정했습니다.
      </p>}
    </div>
    <div className="tool-order-heading">
      <h3 id={id + "-heading"}>도구 모음</h3>
      <span>{tools.length}개 중 {visible}개 표시</span>
    </div>
    <ol aria-labelledby={id + "-heading"} aria-describedby={id + "-help"}>
      {tools.map(({ id: key, label, Icon }, index) => {
        const shown = !value.hidden.includes(key);
        const lastVisible = shown && visible === 1;
        return <li key={key} data-shown={shown}>
          <label title={lastVisible ? "도구를 하나 이상 표시해야 합니다." : undefined}>
            <input type="checkbox" aria-label={label + " 표시"} checked={shown} disabled={lastVisible || preset.hidden !== null}
              onChange={() => apply(toggleTool(value, key))} />
            <Icon size={16} aria-hidden />{label}
          </label>
          {!shown && <span>더보기</span>}
          {[-1, 1].map(offset => {
            const position = index + offset;
            const name = label + (offset < 0 ? " 위로 이동" : " 아래로 이동");
            const Arrow = offset < 0 ? ChevronUp : ChevronDown;
            return <button key={offset} type="button" className="icon-button" aria-label={name} title={name}
              disabled={position < 0 || position >= tools.length} onClick={event => {
                movedButton.current = event.currentTarget;
                apply(moveTool(value, key, offset), `${label}, 전체 ${tools.length}개 중 ${position + 1}번째로 이동했습니다.`);
              }}>
              <Arrow size={17} aria-hidden />
            </button>;
          })}
        </li>;
      })}
    </ol>
    <p id={id + "-help"}>도구 모음에서 숨긴 도구는 더보기에서 열 수 있습니다. 실행 중인 세션은 유지됩니다.</p>
    <div className="tool-order-footer">
      {error && <p role="alert" className="form-error">작업 도구 설정을 저장하지 못했습니다. 변경 사항은 현재 창에만 적용됩니다.</p>}
      <button type="button" className="secondary small" onClick={() => apply(defaultToolPreferences, "작업 도구 기본값을 복원했습니다.")}>
        <RotateCcw size={13} aria-hidden />작업 도구 기본값 복원
      </button>
    </div>
    <span className="sr-only" role="status">{notice}</span>
  </div>;
}

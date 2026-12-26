import { useId, useState, type FormEvent } from "react";
import { Info, RotateCcw, SquareTerminal } from "lucide-react";
import { TerminalPreview } from "./AppearanceDialog";
import { Dialog } from "./Dialog";
import type { ColorScheme } from "./appearance";
import { effectiveTerminalAppearance, type SshTerminalOverrides } from "./sshTerminalSettings";
import type { TerminalAppearance } from "./terminalAppearance";
import "./sshTerminalSettings.css";

const sizes = Array.from({ length: 19 }, (_, i) => [10 + i, `${10 + i}px`] as const);
const heights = Array.from({ length: 9 }, (_, i) => [(10 + i) / 10, ((10 + i) / 10).toFixed(1)] as const);
const toggles = [[true, "켜짐"], [false, "꺼짐"]] as const;

export function SshTerminalSettingsDialog({ profileName, defaults, initial, colorScheme, onSave, onClose }: {
  profileName: string;
  defaults: TerminalAppearance;
  initial: SshTerminalOverrides;
  colorScheme: ColorScheme;
  onSave: (value: SshTerminalOverrides) => boolean;
  onClose: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(initial);
  const [saveError, setSaveError] = useState(false);
  const [invalidRows, setInvalidRows] = useState(false);

  function change<K extends keyof SshTerminalOverrides>(key: K, value: SshTerminalOverrides[K] | undefined) {
    const next = { ...draft };
    if (value === undefined) delete next[key];
    else next[key] = value;
    setDraft(next);
    setSaveError(false);
  }

  function picker<K extends Exclude<keyof SshTerminalOverrides, "scrollback">>(
    key: K, label: string, choices: readonly (readonly [SshTerminalOverrides[K], string])[],
  ) {
    const base: SshTerminalOverrides = defaults;
    const inherited = key === "encoding" ? "UTF-8" : choices.find(([value]) => value === base[key])?.[1];
    return <label className="field">{label}
      <select value={String(draft[key] ?? "")} aria-describedby={key === "encoding" ? id + "-encoding" : undefined}
        onChange={event => change(key, choices.find(([value]) => String(value) === event.currentTarget.value)?.[0])}>
        <option value="">기본값 · {inherited}</option>
        {choices.map(([value, name]) => <option key={String(value)} value={String(value)}>{name}</option>)}
      </select>
    </label>;
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (invalidRows) return;
    if (onSave(draft)) onClose();
    else setSaveError(true);
  }

  return <Dialog title="SSH 세션 설정" className="ssh-terminal-settings" busy={false} onClose={onClose} describedBy={id + "-target"}>
    <form onSubmit={save}>
      <div className="ssh-terminal-options">
        <div className="ssh-terminal-target" id={id + "-target"}>
          <SquareTerminal size={16} aria-hidden /><strong>{profileName}</strong>
          <span>이 연결에서만 바꿀 항목을 선택하세요.</span>
        </div>
        <TerminalPreview terminal={effectiveTerminalAppearance(defaults, draft)} colorScheme={colorScheme} />
        <div className="ssh-terminal-pickers">
          {picker("palette", "색상표", [["auto", "앱 테마 따르기"], ["paper", "페이퍼"], ["forest", "포레스트"],
            ["midnight", "미드나이트"], ["contrast", "고대비"]])}
          {picker("font", "글꼴", [["consolas", "Consolas"], ["cascadia", "Cascadia Code"], ["courier", "Courier New"], ["system", "시스템 고정폭"]])}
        </div>
        <div className="ssh-terminal-pickers ssh-terminal-metrics">
          {picker("fontSize", "글자 크기", sizes)}
          {picker("lineHeight", "줄 높이", heights)}
          {picker("cursorStyle", "커서 모양", [["block", "블록"], ["bar", "세로줄"], ["underline", "밑줄"]])}
          {picker("cursorBlink", "커서 깜박임", toggles)}
          {picker("visualBell", "시각적 알림", toggles)}
          {picker("ligatures", "합자 사용", toggles)}
        </div>
        <div className="ssh-terminal-pickers ssh-terminal-session">
          {picker("encoding", "인코딩", [["windows-949", "한국어 · Windows-949"], ["windows-1252", "서유럽어 · Windows-1252"]])}
          <div className="field">
            <label htmlFor={id + "-rows"}>스크롤백 줄 수</label>
            <input id={id + "-rows"} type="number" min={100} max={100000} step={1} value={draft.scrollback ?? ""}
              placeholder={`기본값 · ${defaults.scrollback.toLocaleString("ko-KR")}`} aria-invalid={invalidRows}
              aria-describedby={invalidRows ? id + "-range" : id + "-history"} onChange={event => {
                const input = event.currentTarget;
                setInvalidRows(!input.validity.valid);
                change("scrollback", input.value === "" ? undefined : input.valueAsNumber);
              }} />
            {invalidRows && <p className="form-error" id={id + "-range"} role="alert">100~100,000 사이의 정수를 입력하세요.</p>}
          </div>
        </div>
        <div className="ssh-terminal-note">
          <Info size={14} aria-hidden />
          <div>
            <p id={id + "-encoding"}>인코딩은 새 내장 SSH 세션(SSH + SFTP, 프로필 암호, 경유 연결)에만 적용됩니다. Windows OpenSSH는 기존 인코딩을 유지합니다.</p>
            <p id={id + "-history"}>스크롤백은 새 탭부터 적용됩니다. 비워 두면 기본값({defaults.scrollback.toLocaleString("ko-KR")}줄)을 따릅니다.</p>
          </div>
        </div>
      </div>
      <div className="ssh-terminal-footer">
        {saveError && <p className="form-error" role="alert">SSH 세션 설정을 저장하지 못했습니다. 다시 시도하세요.</p>}
        <button type="button" className="secondary small" onClick={() => {
          setDraft({}); setInvalidRows(false); setSaveError(false);
        }}><RotateCcw size={13} aria-hidden />기본값 사용</button>
        <button type="button" className="secondary" onClick={onClose}>취소</button>
        <button type="submit" className="primary" disabled={invalidRows}>저장</button>
      </div>
    </form>
  </Dialog>;
}

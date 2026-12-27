import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FolderOpen, Keyboard, Layers3, PanelsTopLeft, RotateCcw, ShieldCheck, SlidersHorizontal, SquareTerminal } from "lucide-react";
import { ProfileSettings, type PresentationPreset, type WorkspaceProfile } from "./WorkspaceProfile";
import { ToolPreferencesPanel } from "./ToolPreferencesPanel";
import type { ToolPreferences } from "./toolPreferences";
import { ColumnMaskPanel } from "./ColumnMaskPanel";
import { Dialog } from "./Dialog";
import type { ColorScheme, ThemePreference, WorkspaceDensity } from "./appearance";
import { defaultTerminalAppearance, terminalFontFamily, terminalPalette, type TerminalAppearance } from "./terminalAppearance";
import { defaultTerminalInput, pasteDelay, pasteDelays, type TerminalInputSettings } from "./terminalInput";
import { readTerminalOutputDirectory, saveTerminalOutputDirectory } from "./terminalOutputPath";
import "./appearanceDialog.css";

const sections = [
  { key: "general", name: "일반", Icon: SlidersHorizontal },
  { key: "terminal", name: "터미널", Icon: SquareTerminal },
  { key: "input", name: "입력", Icon: Keyboard },
  { key: "mask", name: "열 마스킹", Icon: ShieldCheck },
  { key: "tools", name: "작업 도구", Icon: PanelsTopLeft },
  { key: "profile", name: "프로필", Icon: Layers3 },
] as const;
type Section = typeof sections[number]["key"];

export function AppearanceDialog({ initialSection, theme, density, colorScheme, terminal, inputSettings, onInputSettings, onTheme, onDensity, onTerminal, onClose, onShortcuts, tools, onTools, profile, preset }: {
  initialSection: Section;
  profile: WorkspaceProfile;
  preset: PresentationPreset;
  tools: ToolPreferences;
  onTools: (value: ToolPreferences) => boolean;
  theme: ThemePreference;
  density: WorkspaceDensity;
  colorScheme: ColorScheme;
  terminal: TerminalAppearance;
  inputSettings: TerminalInputSettings;
  onInputSettings: (value: TerminalInputSettings) => boolean;
  onTheme: (value: ThemePreference) => boolean;
  onDensity: (value: WorkspaceDensity) => boolean;
  onTerminal?: (value: TerminalAppearance) => boolean;
  onClose: () => void;
  onShortcuts: () => void;
}) {
  const id = useId();
  const initialTab = useRef<HTMLButtonElement>(null);
  const [section, setSection] = useState(initialSection);
  const [themeError, setThemeError] = useState(false);
  const [densityError, setDensityError] = useState(false);
  const [terminalError, setTerminalError] = useState(false);
  const [inputError, setInputError] = useState(false);
  const [directory, setDirectory] = useState(readTerminalOutputDirectory);
  const [choosing, setChoosing] = useState(false);
  const [savingMask, setSavingMask] = useState(false);
  const [dirtyMask, setDirtyMask] = useState(false);
  const [discardMask, setDiscardMask] = useState(false);
  const [directoryError, setDirectoryError] = useState("");
  const folderField = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const field = folderField.current;
    if (field && section === "terminal") field.scrollLeft = field.scrollWidth;
  }, [directory, section]);

  function moveTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next: Section;
    switch (event.key) {
      case "Home": next = "general"; break;
      case "End": next = sections[sections.length - 1].key; break;
      case "ArrowLeft":
      case "ArrowRight": {
        const current = sections.findIndex(item => item.key === section);
        const offset = event.key === "ArrowLeft" ? -1 : 1;
        next = sections[(current + offset + sections.length) % sections.length].key;
        break;
      }
      default: return;
    }
    event.preventDefault();
    setSection(next);
    document.getElementById(id + "-tab-" + next)?.focus();
  }

  function change(values: Partial<TerminalAppearance>) {
    if (onTerminal) setTerminalError(!onTerminal({ ...terminal, ...values }));
  }

  function changeInput(values: Partial<TerminalInputSettings>) {
    setInputError(!onInputSettings({ ...inputSettings, ...values }));
  }

  function changeDirectory(folder: string) {
    if (!saveTerminalOutputDirectory(folder)) {
      setDirectoryError("기본 폴더를 변경하지 못했습니다. 이전 설정을 유지합니다.");
      return;
    }
    setDirectory(folder);
    setDirectoryError("");
  }

  async function chooseDirectory() {
    setDirectoryError("");
    setChoosing(true);
    try {
      const folder = await invoke<string | null>("choose_result_export_directory");
      if (folder) changeDirectory(folder);
    } catch {
      setDirectoryError("폴더 선택 창을 열 수 없습니다. 다시 시도하세요.");
    } finally {
      setChoosing(false);
    }
  }

  function closeSettings() {
    if (!dirtyMask) return onClose();
    setSection("mask");
    setDiscardMask(true);
  }

  return <Dialog title="화면 설정" className="appearance-dialog" initialFocus={initialTab}
    busy={choosing || savingMask} interceptEscape={dirtyMask} onClose={closeSettings}>
    {onTerminal && <div className="appearance-tabs" role="tablist" aria-label="화면 설정 항목" onKeyDown={moveTab}>
      {sections.map(({ key, name, Icon }) => <button key={key} type="button" role="tab" id={id + "-tab-" + key}
        ref={key === initialSection ? initialTab : undefined} aria-controls={id + "-" + key} aria-selected={section === key}
        tabIndex={section === key ? 0 : -1} onClick={() => setSection(key)}>
        <Icon size={15} aria-hidden />{name}
      </button>)}
    </div>}
    <div className="appearance-panel appearance-general" role={onTerminal ? "tabpanel" : undefined} id={id + "-general"}
      aria-labelledby={onTerminal ? id + "-tab-general" : undefined} hidden={section !== "general"}>
      <div className="field">
        <div><label htmlFor={id + "-theme"}>테마</label>
          <p>현재 {colorScheme === "light" ? "라이트" : "다크"} 테마를 사용합니다.</p></div>
        <select id={id + "-theme"} value={theme} onChange={event => setThemeError(!onTheme(event.target.value as ThemePreference))}>
          <option value="system">시스템 설정 따르기</option>
          <option value="light">라이트</option>
          <option value="dark">다크</option>
        </select>
        {themeError && <p className="form-error" role="alert">테마를 저장할 수 없어 현재 창에만 적용됩니다.</p>}
      </div>
      <div className="field">
        <div><label htmlFor={id + "-density"}>화면 밀도</label>
          <p>목록과 표의 행 간격을 조정합니다.</p></div>
        <select id={id + "-density"} value={density} onChange={event => setDensityError(!onDensity(event.target.value as WorkspaceDensity))}>
          <option value="default">기본</option>
          <option value="compact">컴팩트</option>
        </select>
        {densityError && <p className="form-error" role="alert">화면 밀도를 저장할 수 없어 현재 창에만 적용됩니다.</p>}
      </div>
      <div className="field">
        <div><strong>키보드 단축키</strong><p>기능별 단축키를 찾고 변경합니다.</p></div>
        <button type="button" className="secondary small" aria-haspopup="dialog" onClick={onShortcuts}>
          <Keyboard size={15} aria-hidden /> 단축키 설정
        </button>
      </div>
    </div>
    {onTerminal && <div className="appearance-panel appearance-terminal" role="tabpanel" id={id + "-terminal"}
      aria-labelledby={id + "-tab-terminal"} hidden={section !== "terminal"}>
      <TerminalPreview terminal={terminal} colorScheme={colorScheme} />
      <div className="appearance-pickers">
        <label className="field">색상표
          <select value={terminal.palette} onChange={event => change({ palette: event.target.value as TerminalAppearance["palette"] })}>
            <option value="auto">앱 테마 따르기</option>
            <option value="paper">페이퍼</option>
            <option value="forest">포레스트</option>
            <option value="midnight">미드나이트</option>
            <option value="contrast">고대비</option>
          </select>
        </label>
        <label className="field">글꼴
          <select value={terminal.font} onChange={event => change({ font: event.target.value as TerminalAppearance["font"] })}>
            <option value="consolas">Consolas</option>
            <option value="cascadia">Cascadia Code</option>
            <option value="courier">Courier New</option>
            <option value="system">시스템 고정폭</option>
          </select>
        </label>
      </div>
      <div className="appearance-metrics">
        <NumericSetting label="글자 크기" unit="px" min={10} max={28} value={terminal.fontSize} onChange={fontSize => change({ fontSize })} />
        <NumericSetting label="줄 높이" min={1} max={1.8} step={0.1} value={terminal.lineHeight} onChange={lineHeight => change({ lineHeight })} />
        <label className="field">커서 모양
          <select value={terminal.cursorStyle} onChange={event => change({ cursorStyle: event.target.value as TerminalAppearance["cursorStyle"] })}>
            <option value="block">블록</option>
            <option value="bar">세로줄</option>
            <option value="underline">밑줄</option>
          </select>
        </label>
      </div>
      <div className="appearance-checks">
        <label><input type="checkbox" checked={terminal.cursorBlink}
          onChange={event => change({ cursorBlink: event.target.checked })} />커서 깜박임</label>
        <label><input type="checkbox" checked={terminal.visualBell}
          onChange={event => change({ visualBell: event.target.checked })} />시각적 알림</label>
        <label title="지원하는 글꼴에서 기호 조합을 한 글자처럼 표시합니다."><input type="checkbox" checked={terminal.ligatures}
          onChange={event => change({ ligatures: event.target.checked })} />합자 사용</label>
      </div>
      <NumericSetting label="스크롤백 줄 수" hint="새 터미널 탭에만 적용됩니다." min={100} max={100000}
        value={terminal.scrollback} onChange={scrollback => change({ scrollback })} />
      <div className="field appearance-output-directory">
        <label htmlFor={id + "-output-directory"}>출력 파일 기본 폴더</label>
        <div>
          <input ref={folderField} id={id + "-output-directory"} value={directory} title={directory} readOnly
            placeholder="저장할 때마다 선택" aria-describedby={id + "-directory-hint"} />
          <button type="button" className="secondary small" disabled={choosing} onClick={() => void chooseDirectory()}>
            <FolderOpen size={14} aria-hidden />폴더 선택
          </button>
          {directory && <button type="button" className="secondary small" disabled={choosing}
            onClick={() => changeDirectory("")}>해제</button>}
        </div>
        <p id={id + "-directory-hint"}>출력과 로그를 저장할 때 이 폴더를 제안합니다. 자동으로 저장하지 않습니다.</p>
        {directoryError && <p className="form-error" role="alert">{directoryError}</p>}
      </div>
    </div>}
    {onTerminal && <div className="appearance-panel appearance-input" role="tabpanel" id={id + "-input"}
      aria-labelledby={id + "-tab-input"} hidden={section !== "input"}>
      <h3>터미널 클립보드</h3>
      <div className="input-shortcuts">
        <span>선택 영역 복사 <kbd>Ctrl+Shift+C</kbd></span>
        <span>붙여넣기 <kbd>Ctrl+Shift+V</kbd></span>
      </div>
      <label><input type="checkbox" checked={inputSettings.copyOnSelect}
        onChange={event => changeInput({ copyOnSelect: event.target.checked })} />마우스로 선택하면 자동 복사</label>
      <p>선택한 내용이 시스템 클립보드를 덮어씁니다.</p>
      <label><input type="checkbox" checked={inputSettings.rightClickPaste}
        onChange={event => changeInput({ rightClickPaste: event.target.checked })} />우클릭으로 붙여넣기</label>
      <p>마우스 입력을 받는 프로그램에서는 우클릭을 그대로 전달합니다.</p>
      <h3>붙여넣기 보호</h3>
      <div className="appearance-pickers">
        <label className="field">붙여넣기 확인
          <select value={inputSettings.confirmEveryPaste ? "always" : "risk"}
            onChange={event => changeInput({ confirmEveryPaste: event.target.value === "always" })}>
            <option value="risk">위험을 감지할 때</option>
            <option value="always">항상 확인</option>
          </select>
        </label>
        <label className="field">확인 후 입력 지연
          <select value={inputSettings.pasteDelay}
            onChange={event => changeInput({ pasteDelay: pasteDelay(Number(event.target.value)) })}>
            {pasteDelays.map(seconds => <option key={seconds} value={seconds}>{seconds ? seconds + "초" : "즉시"}</option>)}
          </select>
        </label>
      </div>
      <p className="paste-policy-hint">운영 환경, 여러 줄, 제어 문자, 비밀값으로 보이는 내용은 항상 확인합니다.</p>
      <h3>터미널 키 매핑</h3>
      <div className="appearance-pickers">
        <label className="field">Backspace
          <select value={inputSettings.backspace} onChange={event => changeInput({ backspace: event.target.value === "bs" ? "bs" : "default" })}>
            <option value="default">기본 · DEL (^?)</option><option value="bs">BS (^H)</option>
          </select>
        </label>
        <label className="field">Delete
          <select value={inputSettings.deleteKey} onChange={event => changeInput({ deleteKey: event.target.value === "del" ? "del" : "default" })}>
            <option value="default">기본 · ESC [3~</option><option value="del">DEL (^?)</option>
          </select>
        </label>
      </div>
      <label className="field">Home / End
        <select value={inputSettings.homeEnd} onChange={event => changeInput({ homeEnd: event.target.value as TerminalInputSettings["homeEnd"] })}>
          <option value="default">기본 · 터미널 모드 따르기</option>
          <option value="tilde">ESC [1~ / ESC [4~</option><option value="readline">Ctrl+A / Ctrl+E</option>
        </select>
      </label>
    </div>}
    {onTerminal && <ColumnMaskPanel id={id} visible={section === "mask"} busy={savingMask} setBusy={setSavingMask}
      onDirty={setDirtyMask} discard={discardMask} onResume={() => setDiscardMask(false)} onDiscard={onClose} />}
    {onTerminal && <div className="appearance-panel" role="tabpanel" id={id + "-tools"}
      aria-labelledby={id + "-tab-tools"} hidden={section !== "tools"}>
      <ToolPreferencesPanel value={tools} onChange={onTools} preset={preset} />
    </div>}
    {onTerminal && <div className="appearance-panel" role="tabpanel" id={id + "-profile"}
      aria-labelledby={id + "-tab-profile"} hidden={section !== "profile"}>
      <ProfileSettings profile={profile} />
    </div>}
    {section === "input" && <div className="appearance-footer">
      {inputError
        ? <p className="form-error" role="alert">입력 설정을 저장할 수 없어 현재 창에만 적용됩니다.</p>
        : <p>열린 터미널에도 바로 적용됩니다.</p>}
      <button type="button" className="secondary small" onClick={() => changeInput(defaultTerminalInput)}>
        <RotateCcw size={13} aria-hidden />입력 기본값 복원
      </button>
    </div>}
    {section === "terminal" && <div className="appearance-footer">
      {terminalError
        ? <p className="form-error" role="alert">터미널 설정을 저장할 수 없어 현재 창에만 적용됩니다.</p>
        : <p>변경한 설정은 바로 저장됩니다.</p>}
      <button type="button" className="secondary small" disabled={choosing}
        onClick={() => { change(defaultTerminalAppearance); changeDirectory(""); }}>
        <RotateCcw size={13} aria-hidden />터미널 기본값 복원
      </button>
    </div>}
  </Dialog>;
}

function NumericSetting({ label, unit, hint, min, max, step = 1, value, onChange }: {
  label: string; unit?: string; hint?: string; min: number; max: number; step?: number; value: number;
  onChange: (value: number) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const [invalid, setInvalid] = useState(false);
  return <div className={hint ? "field appearance-history" : "field"}>
    <div><label htmlFor={id}>{label}</label>{unit && <span className="appearance-unit">{unit}</span>}
      {hint && <p id={id + "-hint"}>{hint}</p>}</div>
    <input type="number" id={id} min={min} max={max} step={step} value={draft ?? value}
      aria-invalid={invalid} aria-describedby={invalid ? id + "-range" : hint ? id + "-hint" : undefined}
      onChange={event => {
        const input = event.currentTarget;
        const valid = input.validity.valid && Number.isFinite(input.valueAsNumber);
        setDraft(input.value);
        setInvalid(!valid);
        if (valid) onChange(input.valueAsNumber);
      }}
      onBlur={() => { setDraft(null); setInvalid(false); }} />
    {invalid && <p className="form-error" id={id + "-range"} role="alert">
      {min.toLocaleString("ko-KR")}~{max.toLocaleString("ko-KR")} {step === 1 ? "사이의 정수" : `사이, ${step} 단위`}
    </p>}
  </div>;
}

export function TerminalPreview({ terminal, colorScheme }: { terminal: TerminalAppearance; colorScheme: ColorScheme }) {
  const colors = terminalPalette(terminal.palette, colorScheme);
  const prompt = <><span style={{ color: colors.brightBlue }}>~/app</span> <span style={{ color: colors.brightGreen }}>$</span> </>;
  return <div className="appearance-preview" role="region" aria-label="터미널 미리보기" style={{
    backgroundColor: colors.background, color: colors.foreground, fontFamily: terminalFontFamily(terminal.font),
    fontSize: terminal.fontSize, lineHeight: terminal.lineHeight, fontVariantLigatures: terminal.ligatures ? "common-ligatures contextual" : "none",
  }}>
    <div>{prompt}ls -l</div>
    <div><span style={{ color: colors.brightCyan }}>logs</span>{" -> "}<span style={{ backgroundColor: colors.selectionBackground }}>/var/log</span></div>
    <div>{prompt}<span className="appearance-cursor" aria-hidden data-shape={terminal.cursorStyle}
      data-blink={terminal.cursorBlink} style={{ backgroundColor: colors.cursor }} /></div>
    <span className="appearance-swatches" aria-hidden>
      {[colors.red, colors.yellow, colors.green, colors.cyan, colors.blue, colors.magenta].map(color =>
        <span key={color} style={{ backgroundColor: color }} />)}
    </span>
  </div>;
}

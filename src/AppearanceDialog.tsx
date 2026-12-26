import { useId, useRef, useState, type KeyboardEvent } from "react";
import { RotateCcw, SlidersHorizontal, SquareTerminal } from "lucide-react";
import { Dialog } from "./Dialog";
import type { ColorScheme, ThemePreference, WorkspaceDensity } from "./appearance";
import { defaultTerminalAppearance, terminalFontFamily, terminalPalette, type TerminalAppearance } from "./terminalAppearance";
import "./appearanceDialog.css";

const sections = [
  { key: "general", name: "일반", Icon: SlidersHorizontal },
  { key: "terminal", name: "터미널", Icon: SquareTerminal },
] as const;
type Section = typeof sections[number]["key"];

export function AppearanceDialog({ initialSection, theme, density, colorScheme, terminal, onTheme, onDensity, onTerminal, onClose }: {
  initialSection: Section;
  theme: ThemePreference;
  density: WorkspaceDensity;
  colorScheme: ColorScheme;
  terminal: TerminalAppearance;
  onTheme: (value: ThemePreference) => boolean;
  onDensity: (value: WorkspaceDensity) => boolean;
  onTerminal?: (value: TerminalAppearance) => boolean;
  onClose: () => void;
}) {
  const id = useId();
  const initialTab = useRef<HTMLButtonElement>(null);
  const [section, setSection] = useState(initialSection);
  const [themeError, setThemeError] = useState(false);
  const [densityError, setDensityError] = useState(false);
  const [terminalError, setTerminalError] = useState(false);

  function moveTab(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    let next: Section;
    switch (event.key) {
      case "Home": next = "general"; break;
      case "End": next = "terminal"; break;
      case "ArrowLeft":
      case "ArrowRight": next = section === "general" ? "terminal" : "general"; break;
      default: return;
    }
    event.preventDefault();
    setSection(next);
    document.getElementById(id + "-tab-" + next)?.focus();
  }

  function change(values: Partial<TerminalAppearance>) {
    if (onTerminal) setTerminalError(!onTerminal({ ...terminal, ...values }));
  }

  return <Dialog title="화면 설정" className="appearance-dialog" initialFocus={initialTab} busy={false} onClose={onClose}>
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
    </div>}
    {section === "terminal" && <div className="appearance-footer">
      {terminalError
        ? <p className="form-error" role="alert">터미널 설정을 저장할 수 없어 현재 창에만 적용됩니다.</p>
        : <p>변경한 설정은 바로 저장됩니다.</p>}
      <button type="button" className="secondary small" onClick={() => change(defaultTerminalAppearance)}>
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

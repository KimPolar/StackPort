import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ChevronDown, Columns2, Grid2X2, Rows2, Square } from "lucide-react";
import type { GridRatios } from "./terminalLayout";
import "./terminalGrid.css";

const layouts = {
  single: { label: "한 화면", icon: Square, minimum: 1 },
  side: { label: "좌우 분할", icon: Columns2, minimum: 2 },
  stack: { label: "상하 분할", icon: Rows2, minimum: 2 },
  grid: { label: "2×2 분할", icon: Grid2X2, minimum: 3 },
};
export type GridMode = keyof typeof layouts;

export function TerminalGridControls({ mode, count, onChange }: {
  mode: GridMode;
  count: number;
  onChange: (mode: GridMode) => void;
}) {
  const { label, icon: Icon } = layouts[mode];
  const title = count < 2 ? "터미널을 두 개 이상 열면 분할할 수 있습니다." : "터미널 배치 · " + label;
  return <label className="terminal-grid-picker" data-split={mode !== "single"} title={title}>
    <Icon size={15} aria-hidden /><span aria-hidden>{label}</span><ChevronDown size={12} aria-hidden />
    <select aria-label="터미널 배치" value={mode} disabled={count < 2} onChange={event => onChange(event.target.value as GridMode)}>
      {Object.entries(layouts).map(([key, item]) =>
        <option key={key} value={key} disabled={count < item.minimum}>{item.label}</option>)}
    </select>
  </label>;
}

const gap = 8;
const minimumWidth = 220;
const minimumHeight = 130;
const minimumPercent = (size: number, minimum: number) =>
  Math.min(50, Math.max(20, Math.ceil(minimum * 100 / Math.max(1, size - gap))));
const clamp = (value: number, min: number) => Math.max(min, Math.min(100 - min, Math.round(value)));
const tracks = (value: number) => `minmax(0, ${value}fr) ${gap}px minmax(0, ${100 - value}fr)`;

export function TerminalGrid({ mode, count, ratios, onResize, children }: {
  mode: GridMode;
  count: number;
  ratios: GridRatios;
  onResize: (ratios: GridRatios) => void;
  children: ReactNode;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const [limits, setLimits] = useState({ x: 20, y: 20 });
  const columns = mode === "side" || mode === "grid";
  const rows = mode === "stack" || mode === "grid";

  // Temporarily clamp the layout in small workspaces, keeping the user's ratios for later.
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element || mode === "single") return;
    const measure = () => {
      const x = minimumPercent(element.clientWidth, minimumWidth);
      const y = minimumPercent(element.clientHeight, minimumHeight);
      setLimits(prev => prev.x === x && prev.y === y ? prev : { x, y });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [mode]);

  const x = clamp(ratios.width, limits.x);
  const y = clamp(ratios.height, limits.y);
  const setWidth = (width: number) => onResize({ ...ratios, width });
  const setHeight = (height: number) => onResize({ ...ratios, height });
  return <div className="terminal-grid" data-layout={mode} data-count={count}>
    <div className="terminal-grid-surface" ref={surface} style={{
      minWidth: columns ? 2 * minimumWidth + gap : 0,
      minHeight: rows ? 2 * minimumHeight + gap : 0,
      gridTemplateColumns: columns ? tracks(x) : "minmax(0, 1fr)",
      gridTemplateRows: rows ? tracks(y) : "minmax(0, 1fr)",
    }}>
      {children}
      {columns && <GridDivider vertical value={x} min={limits.x} onResize={setWidth} />}
      {mode === "grid" && count === 4 && <GridDivider vertical mirror value={x} min={limits.x} onResize={setWidth} />}
      {rows && <GridDivider vertical={false} value={y} min={limits.y} onResize={setHeight} />}
    </div>
  </div>;
}

function GridDivider({ vertical, mirror, value, min, onResize }: {
  vertical: boolean; mirror?: boolean; value: number; min: number; onResize: (value: number) => void;
}) {
  const name = vertical ? "터미널 열 너비" : "터미널 행 높이";
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    switch (event.key) {
      case vertical ? "ArrowLeft" : "ArrowUp": onResize(clamp(value - 5, min)); break;
      case vertical ? "ArrowRight" : "ArrowDown": onResize(clamp(value + 5, min)); break;
      case "Home": onResize(min); break;
      case "End": onResize(100 - min); break;
      default: return;
    }
    event.preventDefault();
  }

  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    const offset = vertical ? event.clientX - rect.left : event.clientY - rect.top;
    const size = vertical ? rect.width : rect.height;
    if (size > gap) onResize(clamp((offset - gap / 2) * 100 / (size - gap), min));
  }

  // Both rows share one column width and one keyboard control.
  return <div className="terminal-grid-divider" role="separator" tabIndex={mirror ? undefined : 0} aria-hidden={mirror}
    aria-orientation={vertical ? "vertical" : "horizontal"} aria-label={name} title={name + " · 두 번 클릭하면 균등 분할"}
    aria-valuemin={min} aria-valuemax={100 - min} aria-valuenow={value} aria-valuetext={value + "%"}
    onPointerDown={event => { if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId); }}
    onPointerMove={onPointerMove} onKeyDown={onKeyDown} onDoubleClick={() => onResize(50)} />;
}

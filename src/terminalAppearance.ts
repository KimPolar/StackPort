const storageKey = "stackport.terminal.appearance.v1";

const fontFamilies = {
  consolas: 'Consolas, "Cascadia Code", monospace',
  cascadia: '"Cascadia Code", "Cascadia Mono", Consolas, monospace',
  courier: '"Courier New", Courier, monospace',
  system: "ui-monospace, monospace",
};

// Paper and forest mirror the terminal tokens in theme.css without requiring a mounted terminal.
const palettes = {
  paper: {
    background: "#fcfefc", foreground: "#243c32", cursor: "#1a755c", selectionBackground: "#c5e7d9",
    black: "#223630", red: "#993e36", green: "#176747", yellow: "#805b13",
    blue: "#225e9a", magenta: "#7a407c", cyan: "#0f6470", white: "#3f5850",
    brightBlack: "#536c62", brightRed: "#a9312b", brightGreen: "#155f35", brightYellow: "#855214",
    brightBlue: "#244e9e", brightMagenta: "#843486", brightCyan: "#087179", brightWhite: "#2d453c",
  },
  forest: {
    background: "#172523", foreground: "#e4f1e9", cursor: "#a4e5c7", selectionBackground: "#477763",
    // Match xterm's default ANSI colors in the preview as well as the terminal.
    black: "#2e3436", red: "#cc0000", green: "#4e9a06", yellow: "#c4a000",
    blue: "#3465a4", magenta: "#75507b", cyan: "#06989a", white: "#d3d7cf",
    brightBlack: "#555753", brightRed: "#ef2929", brightGreen: "#8ae234", brightYellow: "#fce94f",
    brightBlue: "#729fcf", brightMagenta: "#ad7fa8", brightCyan: "#34e2e2", brightWhite: "#eeeeec",
  },
  midnight: {
    background: "#121b2a", foreground: "#dce6f5", cursor: "#8bbfff", selectionBackground: "#355177",
    black: "#374358", red: "#f28d93", green: "#86d4ae", yellow: "#e2bd7c",
    blue: "#80aff2", magenta: "#c3a3eb", cyan: "#73cdd9", white: "#c7d3e5",
    brightBlack: "#8697b2", brightRed: "#ffacac", brightGreen: "#adebc8", brightYellow: "#ffdb96",
    brightBlue: "#accfff", brightMagenta: "#e1c5ff", brightCyan: "#a2ecf6", brightWhite: "#f2f6ff",
  },
  contrast: {
    background: "#000000", foreground: "#ffffff", cursor: "#ffff00", selectionBackground: "#004ea8",
    black: "#808080", red: "#ff7575", green: "#5cff79", yellow: "#ffe65c",
    blue: "#75afff", magenta: "#ff87ff", cyan: "#52f6ff", white: "#ebebeb",
    brightBlack: "#bcbcbc", brightRed: "#ffaaaa", brightGreen: "#aaffaa", brightYellow: "#ffff77",
    brightBlue: "#aaceff", brightMagenta: "#ffaaff", brightCyan: "#aaffff", brightWhite: "#ffffff",
  },
};

export type TerminalAppearance = {
  palette: "auto" | keyof typeof palettes;
  font: keyof typeof fontFamilies;
  fontSize: number;
  lineHeight: number;
  cursorStyle: "block" | "bar" | "underline";
  cursorBlink: boolean;
  scrollback: number;
  visualBell: boolean;
  ligatures: boolean;
};

export const defaultTerminalAppearance: TerminalAppearance = Object.freeze({
  palette: "auto", font: "consolas", fontSize: 14, lineHeight: 1,
  cursorStyle: "block", cursorBlink: false, scrollback: 10_000, visualBell: true, ligatures: false,
});

export function terminalFontFamily(font: TerminalAppearance["font"]): string {
  return fontFamilies[font];
}

export function displayOptions(appearance: TerminalAppearance, theme: ReturnType<typeof terminalPalette>) {
  const { font, fontSize, lineHeight, cursorStyle, cursorBlink } = appearance;
  return { fontFamily: terminalFontFamily(font), fontSize, lineHeight, cursorStyle, cursorBlink,
    theme: { ...theme, selectionForeground: theme.foreground } };
}

// xterm expects UTF-16 offsets into a run of cells, not display column numbers.
// Join only operators. The terminal retains the original characters for input and copying.
export function terminalLigatureRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(/<=>|===|!==|-->|<--|=>|->|<-|==|!=|<=|>=|&&|\|\||::|\?\?|\?\.|\.\.\./g)) {
    ranges.push([match.index, match.index + match[0].length]);
  }
  return ranges;
}

export function terminalPalette(palette: TerminalAppearance["palette"], scheme: "light" | "dark") {
  const colors = palette === "auto" ? (scheme === "light" ? palettes.paper : palettes.forest) : palettes[palette];
  return { ...colors, cursorAccent: colors.background };
}

function bounded(value: unknown, fallback: number, min: number, max: number, scale = 1): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)) * scale) / scale;
}

function normalize(value: unknown): TerminalAppearance {
  const defaults = defaultTerminalAppearance;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ...defaults };
  const { palette, font, fontSize, lineHeight, cursorStyle, cursorBlink, scrollback, visualBell, ligatures } =
    value as Partial<TerminalAppearance>;
  return {
    palette: palette === "auto" || (typeof palette === "string" && Object.hasOwn(palettes, palette)) ? palette : defaults.palette,
    font: typeof font === "string" && Object.hasOwn(fontFamilies, font) ? font : defaults.font,
    fontSize: bounded(fontSize, defaults.fontSize, 10, 28),
    lineHeight: bounded(lineHeight, defaults.lineHeight, 1, 1.8, 10),
    cursorStyle: cursorStyle === "block" || cursorStyle === "bar" || cursorStyle === "underline" ? cursorStyle : defaults.cursorStyle,
    cursorBlink: typeof cursorBlink === "boolean" ? cursorBlink : defaults.cursorBlink,
    scrollback: bounded(scrollback, defaults.scrollback, 100, 100_000),
    visualBell: typeof visualBell === "boolean" ? visualBell : defaults.visualBell,
    ligatures: typeof ligatures === "boolean" ? ligatures : defaults.ligatures,
  };
}

export function readTerminalAppearance(): TerminalAppearance {
  try {
    return normalize(JSON.parse(localStorage.getItem(storageKey) ?? "null"));
  } catch {
    return { ...defaultTerminalAppearance };
  }
}

export function saveTerminalAppearance(value: TerminalAppearance): boolean {
  try {
    localStorage.setItem(storageKey, JSON.stringify(normalize(value)));
    return true;
  } catch {
    return false;
  }
}

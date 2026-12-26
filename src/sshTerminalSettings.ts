import type { TerminalAppearance } from "./terminalAppearance";

export type SshTerminalEncoding = "windows-949" | "windows-1252";
export type SshTerminalOverrides = Partial<TerminalAppearance> & { encoding?: SshTerminalEncoding };
export type SshTerminalIdentity = { projectId: string; profileId: string };

function storageKey({ projectId, profileId }: SshTerminalIdentity): string {
  if (typeof projectId !== "string" || typeof profileId !== "string" || !projectId || !profileId) {
    throw new TypeError("Missing SSH terminal identity");
  }
  return `stackport.ssh.terminal.v1:${JSON.stringify([projectId, profileId])}`;
}

// Absent or invalid fields inherit future global changes, even when the current
// global value happens to equal a user's explicit selection.
function normalizeOverrides(value: unknown): SshTerminalOverrides {
  const result: SshTerminalOverrides = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  const field = (key: keyof SshTerminalOverrides): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
  const palette = field("palette");
  if (palette === "auto" || palette === "paper" || palette === "forest" || palette === "midnight" || palette === "contrast") {
    result.palette = palette;
  }
  const font = field("font");
  if (font === "consolas" || font === "cascadia" || font === "courier" || font === "system") result.font = font;
  const cursor = field("cursorStyle");
  if (cursor === "block" || cursor === "bar" || cursor === "underline") result.cursorStyle = cursor;
  const encoding = field("encoding");
  if (encoding === "windows-949" || encoding === "windows-1252") result.encoding = encoding;
  for (const key of ["cursorBlink", "visualBell", "ligatures"] as const) {
    const flag = field(key);
    if (typeof flag === "boolean") result[key] = flag;
  }
  for (const [key, min, max, scale] of [
    ["fontSize", 10, 28, 1], ["lineHeight", 1, 1.8, 10], ["scrollback", 100, 100_000, 1],
  ] as const) {
    const number = field(key);
    if (typeof number === "number" && Number.isFinite(number)) {
      result[key] = Math.round(Math.min(max, Math.max(min, number)) * scale) / scale;
    }
  }
  return result;
}

export function readSshTerminalOverrides(identity: SshTerminalIdentity): SshTerminalOverrides {
  try {
    return normalizeOverrides(JSON.parse(localStorage.getItem(storageKey(identity)) ?? "null"));
  } catch {
    return {};
  }
}

export function saveSshTerminalOverrides(identity: SshTerminalIdentity, value: SshTerminalOverrides): boolean {
  try {
    const key = storageKey(identity);
    const overrides = normalizeOverrides(value);
    if (Object.keys(overrides).length) localStorage.setItem(key, JSON.stringify(overrides));
    else localStorage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function effectiveTerminalAppearance(defaults: TerminalAppearance, overrides: SshTerminalOverrides): TerminalAppearance {
  const { encoding: _encoding, ...appearance } = normalizeOverrides(overrides);
  return { ...defaults, ...appearance };
}

// Each SSH session needs its own decoder to retain a partial Korean character between chunks.
export function createSshOutputDecoder(encoding: SshTerminalEncoding): TextDecoder {
  return new TextDecoder(encoding === "windows-949" ? "euc-kr" : "windows-1252");
}

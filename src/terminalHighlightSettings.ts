export const highlightColors = {
  blue: "파랑", green: "초록", purple: "보라", red: "빨강", amber: "노랑",
};
export type HighlightRule = {
  pattern: string;
  color: keyof typeof highlightColors;
  ignoreCase: boolean;
};
export type TerminalHighlightSettings = {
  errors: boolean;
  warnings: boolean;
  rules: HighlightRule[];
};
export const noHighlights: TerminalHighlightSettings = { errors: false, warnings: false, rules: [] };
export const ruleLimit = 8;
export const patternLimit = 256;
const key = "stackport.terminal.highlights.v1";

export function validHighlightPattern(pattern: string) {
  if (!pattern || pattern.length > patternLimit || /[\p{Cc}\p{Bidi_Control}\p{Cs}\u2028\u2029]/u.test(pattern)) return false;
  // Only check syntax here. Matching terminal output must stay in the worker.
  try { new RegExp(pattern, "u"); return true; }
  catch { return false; }
}

function parse(input: unknown): TerminalHighlightSettings | null {
  if (!input || typeof input !== "object") return null;
  const { errors, warnings, rules } = input as Partial<TerminalHighlightSettings>;
  if (typeof errors !== "boolean" || typeof warnings !== "boolean" ||
      !Array.isArray(rules) || rules.length > ruleLimit) return null;
  const normalized: HighlightRule[] = [];
  for (const rule of rules) {
    if (!rule || typeof rule.pattern !== "string" || !validHighlightPattern(rule.pattern) ||
        typeof rule.color !== "string" || !Object.hasOwn(highlightColors, rule.color) ||
        typeof rule.ignoreCase !== "boolean") return null;
    normalized.push({ pattern: rule.pattern, color: rule.color, ignoreCase: rule.ignoreCase });
  }
  return { errors, warnings, rules: normalized };
}

export function readTerminalHighlights(): TerminalHighlightSettings {
  try { return parse(JSON.parse(localStorage.getItem(key) ?? "null")) ?? noHighlights; }
  catch { return noHighlights; }
}

export function saveTerminalHighlights(settings: TerminalHighlightSettings): boolean {
  const checked = parse(settings);
  if (!checked) return false;
  try {
    if (!checked.errors && !checked.warnings && !checked.rules.length) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(checked));
    return true;
  } catch { return false; }
}

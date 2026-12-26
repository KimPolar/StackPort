import type { TerminalHighlightSettings } from "./terminalHighlightSettings";

export type HighlightRequest = { settings: TerminalHighlightSettings; lines: string[] };
export type Highlight = {
  line: number;
  start: number;
  end: number;
  color: TerminalHighlightSettings["rules"][number]["color"];
};
export type HighlightReply = { matches: Highlight[] } | { error: string };

function findHighlights({ settings, lines }: HighlightRequest): Highlight[] {
  const rules = settings.rules.map(({ pattern, color, ignoreCase }) => ({
    expression: new RegExp(pattern, ignoreCase ? "giu" : "gu"), color,
  }));
  if (settings.errors) rules.push({
    expression: /\b(?:ERROR|FATAL|FAIL(?:ED|URE)?|EXCEPTION)\b|오류|실패|예외/giu, color: "red",
  });
  if (settings.warnings) rules.push({ expression: /\bWARN(?:ING)?\b|경고|주의/giu, color: "amber" });

  const matches: Highlight[] = [];
  for (const [line, text] of lines.entries()) {
    // Paint in reverse priority so earlier custom rules win. Coalesce adjacent
    // matches before passing offsets to the renderer, even for patterns like ".".
    const colors = new Array<Highlight["color"] | undefined>(text.length);
    for (let index = rules.length - 1; index >= 0; index--) {
      const { expression, color } = rules[index];
      for (const match of text.matchAll(expression)) {
        if (match[0].length) colors.fill(color, match.index, match.index + match[0].length);
      }
    }
    for (let start = 0; start < colors.length;) {
      const color = colors[start];
      let end = start + 1;
      while (end < colors.length && colors[end] === color) end++;
      if (color) matches.push({ line, start, end, color });
      if (matches.length >= 500) return matches;
      start = end;
    }
  }
  return matches;
}

self.addEventListener("message", (event: MessageEvent<HighlightRequest>) => {
  try {
    self.postMessage({ matches: findHighlights(event.data) } satisfies HighlightReply);
  } catch {
    self.postMessage({ error: "터미널 강조 규칙을 확인하세요." } satisfies HighlightReply);
  } finally {
    // Don't retain a terminal line in the worker's legacy RegExp statics.
    /(?:)/.test("");
  }
});

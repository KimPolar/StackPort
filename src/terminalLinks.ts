import type { IDisposable, ILink, Terminal } from "@xterm/xterm";
import { readTerminalBufferLine } from "./terminalBufferLine";

// Show the same canonical destination that the external browser would parse,
// including the real host for OSC 8 links whose caption can be arbitrary text.
export function safeTerminalUrl(raw: string): string | null {
  try {
    if (raw.length > 4096 || /[\s\\<>"\x60]/u.test(raw)) return null;
    const authority = /^https?:\/\/([^/?#]+)/i.exec(raw)?.[1];
    if (!authority || /[@%]/.test(authority)) return null;
    if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u.test(decodeURIComponent(raw))) return null;
    const url = new URL(raw);
    if (!/^[a-z0-9._:\[\]-]+$/i.test(url.hostname) || url.username || url.password || url.href.length > 4096) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  } finally {
    // OSC targets and copied URLs can contain sensitive query values.
    /(?:)/.test("");
  }
}

// Drop enclosing prose punctuation while retaining balanced path parentheses
// and the closing bracket of an IPv6 host.
function trimLink(text: string) {
  const excess = new Map([["(", ")"], ["[", "]"], ["{", "}"]].map(([open, close]) =>
    [close, text.split(close).length - text.split(open).length] as const));
  let end = text.length;
  while (end > 0) {
    const last = text[end - 1];
    const count = excess.get(last) ?? 0;
    if (count > 0) excess.set(last, count - 1);
    else if (!/[.,!?;:'\x60‘’“”。、，！？；：）】」』]/u.test(last)) break;
    end--;
  }
  return text.slice(0, end);
}

export function attachTerminalLinks(terminal: Terminal, onReview: (url: string) => void): IDisposable {
  let disposed = false;
  function activate(event: MouseEvent, text: string) {
    if (disposed || event.button !== 0 || terminal.hasSelection()) return;
    const url = safeTerminalUrl(text);
    if (url) onReview(url);
  }

  const previous = terminal.options.linkHandler;
  const handler = { activate, allowNonHttpProtocols: false };
  terminal.options.linkHandler = handler;
  const provider = terminal.registerLinkProvider({
    provideLinks(y, callback) {
      const line = readTerminalBufferLine(terminal.buffer.active, y - 1, terminal.cols);
      if (!line) return callback(undefined);
      const links: ILink[] = [];
      for (const match of line.text.matchAll(/(?<![\w+./@:\\-])https?:\/\/[^\s<>"]+/gi)) {
        const text = trimLink(match[0]);
        if (!safeTerminalUrl(text)) continue;
        const cells = line.ranges(match.index, match.index + text.length);
        if (!cells.some(cell => cell.row === y - 1)) continue;
        const first = cells[0];
        const last = cells[cells.length - 1];
        links.push({
          text, activate,
          range: {
            start: { x: first.x + 1, y: first.row + 1 },
            end: { x: last.x + last.width, y: last.row + 1 },
          },
        });
      }
      callback(links.length ? links : undefined);
    },
  });
  return {
    dispose() {
      disposed = true;
      provider.dispose();
      if (terminal.options.linkHandler === handler) terminal.options.linkHandler = previous;
    },
  };
}

import type { IBuffer, Terminal } from "@xterm/xterm";
import type { BroadcastPort } from "./terminalBroadcast";
import { MacroPlaybackError, type MacroPort, type MacroStep } from "./terminalMacros";

// Only complete output rows between the submitted command and the new prompt.
// Wrapped continuations of either prompt cannot satisfy a wait condition.
export function inspectMacroOutput(buffer: IBuffer, marker: number, waitFor: string) {
  const last = buffer.baseY + buffer.cursorY;
  let end = last;
  while (end > marker && buffer.getLine(end)?.isWrapped) end--;
  if (end <= marker) return { advanced: false, matched: false, failed: false };
  let matched = !waitFor;
  let failed = false;
  let line = "";
  let echo = true;
  try {
    for (let row = marker + 1; row < end; row++) {
      const current = buffer.getLine(row);
      if (!current || (echo && current.isWrapped)) continue;
      echo = false;
      const wrapped = buffer.getLine(row + 1)?.isWrapped;
      // Keep a bounded tail for wait text and shell diagnostics across wraps.
      const chunk = line + current.translateToString(!wrapped);
      if (waitFor && chunk.includes(waitFor)) matched = true;
      if (/^(?:(?:bash|sh|zsh|cmd|powershell)(?:: [^\r\n]{0,256})?: (?:command not found|not found|permission denied)|[^:\r\n]{1,128}: command not found|'.+' is not recognized as an internal or external command|'.+'은\(는\) 내부 또는 외부 명령|.* : (?:The term '.+' is not recognized|'.+' 용어가 .*인식되지 않습니다))/i.test(chunk)) failed = true;
      line = wrapped ? chunk.slice(-Math.max(512, waitFor.length)) : "";
    }
    return { advanced: true, matched, failed };
  } finally {
    /(?:)/.test("");
  }
}

const stopped = "매크로 재생을 중단했습니다.";
const expired = "시간 초과로 중단했습니다. 프롬프트와 대기 문구를 확인하세요.";
const changed = "터미널이 변경되어 재생을 중단했습니다.";

export function createMacroPort(
  terminal: Terminal, input: BroadcastPort, active: () => boolean,
): MacroPort {
  function play(step: MacroStep, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) throw new MacroPlaybackError(stopped);
      if (!active()) throw new MacroPlaybackError(changed);
      const reason = input.check();
      if (reason) throw new MacroPlaybackError(reason);
      const marker = terminal.registerMarker(0);
      if (!marker) throw new MacroPlaybackError("현재 입력 줄을 확인할 수 없습니다.");
      const buffer = terminal.buffer.active;
      const started = performance.now();
      const timeout = step.timeoutSeconds * 1000;
      let settled = false;
      let sent = false;
      let parsed = false;
      let status: number | null = null;
      const cancel = () => finish(stopped);
      const changedScreen = () => finish(changed);
      const subscriptions = [
        terminal.onWriteParsed(() => { parsed = true; }),
        terminal.onResize(changedScreen),
        terminal.buffer.onBufferChange(changedScreen),
        terminal.onKey(changedScreen),
        terminal.parser.registerOscHandler(133, data => {
          if (/^D;\d{1,10}(?:;|$)/.test(data)) status = Number(data.split(";")[1]);
          return false;
        }),
      ];

      function finish(error?: string) {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        marker.dispose();
        for (const listener of subscriptions) listener.dispose();
        signal.removeEventListener("abort", cancel);
        if (error) reject(new MacroPlaybackError(error));
        else resolve();
      }

      function check() {
        if (signal.aborted) return finish(stopped);
        if (performance.now() - started >= timeout) return finish(expired);
        if (!active() || terminal.buffer.active !== buffer || buffer.type !== "normal" ||
            terminal.modes.mouseTrackingMode !== "none") return finish(changed);
        if (status !== null && status !== 0) return finish("셸에서 오류 종료 코드 " + status + "을 받았습니다.");
        if (!sent || !parsed || input.check() !== null) return;
        parsed = false;
        // Ctrl+L can clear the marker itself, but still needs a fresh prompt.
        if (step.kind === "key") return finish();
        if (marker.isDisposed) return finish("명령을 보낸 줄을 확인할 수 없어 중단했습니다.");
        const output = inspectMacroOutput(buffer, marker.line, step.waitFor);
        if (output.failed) return finish("셸 오류를 감지해 중단했습니다.");
        if (output.advanced && output.matched) finish();
      }

      // Check only after xterm has parsed a write and the native input queue is
      // idle. Notifications such as BEL cannot unlock the input queue.
      const timer = setInterval(() => {
        try { check(); } catch { finish(changed); }
      }, 50);
      signal.addEventListener("abort", cancel, { once: true });
      const value = step.kind === "command" ? step.text + "\r" : step.key === "Ctrl+C" ? "\x03" : "\x0c";
      input.send(value).then(() => { sent = true; }, () => finish("입력 전송을 확인하지 못했습니다."));
    });
  }
  return { canEncode: input.canEncode, play };
}

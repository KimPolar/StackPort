import { privilegedEndpoint } from "./terminalBroadcast";
import { redactHistoryCommand } from "./terminalHistory";
import { renderSnippet, snippetParameters, validateSnippet } from "./terminalSnippets";

export type MacroTarget = {
  id: string;
  shell: "cmd" | "powershell" | "posix";
  label: string;
  endpoint: string;
  environment: string | null;
  encoding: string;
  privileged: boolean;
  available: boolean;
};
export type MacroStep =
  | { kind: "command"; text: string; waitFor: string; timeoutSeconds: number }
  | { kind: "key"; key: "Ctrl+C" | "Ctrl+L"; timeoutSeconds: number };
export type MacroInput = { name: string; shell: MacroTarget["shell"]; steps: MacroStep[] };
export type TerminalMacro = MacroInput & { id: string; revision: number };
export type MacroDraft = { input: MacroInput; skipped: number };
export type MacroPlan = { target: MacroTarget; macro: TerminalMacro; steps: MacroStep[]; required: "" | "ADMIN" | "PROD" };
export type MacroLog = { index: number; status: "running" | "done" | "failed" | "stopped"; elapsedMs: number; message: string };
type Parameter = { name: string; defaultValue?: string };

function safeLine(value: string) {
  if (typeof value !== "string" || !redactHistoryCommand(value, false)) {
    throw new Error("민감한 값, 첫 공백, 여러 줄 또는 4,095바이트를 넘는 내용은 사용할 수 없습니다.");
  }
}

export function macroParameters(input: MacroInput): Parameter[] {
  const names = new Map<string, Parameter>();
  for (const step of input.steps) {
    if (step.kind !== "command") continue;
    for (const param of snippetParameters(step.text)) {
      if (param.sensitive) throw new Error("매크로에는 암호나 토큰 변수를 넣을 수 없습니다.");
      if (names.has(param.name) && names.get(param.name)?.defaultValue !== param.defaultValue) {
        throw new Error("모든 단계에서 같은 변수에는 같은 기본값을 지정하세요.");
      }
      names.set(param.name, param);
    }
  }
  return [...names.values()];
}

function checkStep(step: MacroStep): MacroStep {
  const { timeoutSeconds } = step;
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
    throw new Error("제한 시간은 1~300초의 정수로 지정하세요.");
  }
  if (step.kind === "key" && (step.key === "Ctrl+C" || step.key === "Ctrl+L")) {
    return { kind: "key", key: step.key, timeoutSeconds };
  }
  if (step.kind !== "command") throw new Error("지원하지 않는 매크로 동작입니다.");
  safeLine(step.text);
  if (typeof step.waitFor !== "string") throw new Error("기다릴 문구를 확인하세요.");
  if (step.waitFor && (new TextEncoder().encode(step.waitFor).length > 4095 ||
      /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u.test(step.waitFor) ||
      !redactHistoryCommand(step.waitFor.trimStart() || "x", false))) {
    /(?:)/.test("");
    throw new Error("기다릴 문구에 민감한 값이나 제어 문자를 넣을 수 없습니다.");
  }
  return { kind: "command", text: step.text, waitFor: step.waitFor, timeoutSeconds };
}

export function validateMacro(input: MacroInput): MacroInput {
  if (input.shell !== "cmd" && input.shell !== "powershell" && input.shell !== "posix") {
    throw new Error("매크로를 실행할 셸을 선택하세요.");
  }
  const name = input.name.trim();
  if (!name || [...name].length > 80) throw new Error("매크로 이름을 1~80자로 입력하세요.");
  safeLine(name);
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > 256) {
    throw new Error("매크로 하나에 1~256단계를 지정하세요.");
  }
  const steps = Array.from(input.steps, (step, index) => {
    try {
      const checked = checkStep(step);
      if (checked.kind === "command") validateSnippet({ name, shell: input.shell, body: checked.text });
      return checked;
    } catch (error) {
      throw new Error((index + 1) + "단계 · " + (error instanceof Error ? error.message : "입력 내용을 확인하세요."));
    }
  });
  const checked = { name, shell: input.shell, steps };
  macroParameters(checked);
  return checked;
}

// Only accept already displayed, submitted commands. Never turn literal text
// entered by the user into a parameter when recording a shell session.
export function recordedCommand(text: string, sensitive: boolean): MacroStep | null {
  if (!redactHistoryCommand(text, sensitive)) return null;
  try {
    if (snippetParameters(text).length) return null;
    return { kind: "command", text: Array.from(text).join(""), waitFor: "", timeoutSeconds: 10 };
  } catch { return null; }
}

const reviewed = new WeakSet<MacroPlan>();

export function prepareMacro(macro: TerminalMacro, target: MacroTarget, values: Readonly<Record<string, string>>): MacroPlan {
  if (!macro.id || !Number.isSafeInteger(macro.revision) || macro.revision < 1) throw new Error("저장된 매크로를 선택하세요.");
  const checked = validateMacro(macro);
  if (!target.id || !target.available || target.shell !== checked.shell) {
    throw new Error("매크로와 같은 셸을 사용하는 열린 탭을 선택하세요.");
  }
  const steps = checked.steps.map(step => {
    if (step.kind === "key") return Object.freeze(step);
    const text = renderSnippet({ name: checked.name, shell: checked.shell, body: step.text }, values, target.shell);
    safeLine(text);
    return Object.freeze({ ...step, text });
  });
  const required = target.environment === "PROD" ? "PROD"
    : target.privileged || privilegedEndpoint(target.endpoint) ? "ADMIN" : "";
  for (const step of checked.steps) Object.freeze(step);
  Object.freeze(checked.steps);
  Object.freeze(steps);
  const plan: MacroPlan = Object.freeze({
    target: Object.freeze({ ...target }), steps, required,
    macro: Object.freeze({ ...checked, id: macro.id, revision: macro.revision }),
  });
  reviewed.add(plan);
  return plan;
}

export type MacroPort = {
  canEncode?: (text: string) => Promise<boolean>;
  play: (step: MacroStep, signal: AbortSignal) => Promise<void>;
};

export async function playMacro(
  plan: MacroPlan, confirmation: string, signal: AbortSignal, log: (entry: MacroLog) => void,
  getTarget: () => MacroTarget | undefined, getPort: () => MacroPort | undefined,
  current: (macro: TerminalMacro) => Promise<boolean>,
) {
  if (!reviewed.delete(plan) || confirmation !== plan.required) throw new Error("대상과 실행 내용을 다시 검토하세요.");
  const port = getPort();
  function check() {
    if (signal.aborted) throw new Error("재생을 중단했습니다.");
    const now = getTarget();
    const target = plan.target;
    if (!now?.available || !port || getPort() !== port || now.id !== target.id ||
        now.label !== target.label || now.endpoint !== target.endpoint || now.shell !== target.shell ||
        now.privileged !== target.privileged || now.environment !== target.environment || now.encoding !== target.encoding) {
      throw new Error("재생 대상이 바뀌었거나 닫혔습니다.");
    }
  }

  check();
  if (!port) throw new Error("터미널을 사용할 수 없습니다.");
  if (plan.target.encoding !== "UTF-8") {
    for (const step of plan.steps) {
      check();
      if (step.kind !== "command") continue;
      let supported = false;
      try { supported = await port.canEncode?.(step.text + "\r") === true; }
      catch { throw new Error("이 탭의 인코딩을 확인할 수 없어 재생하지 않았습니다."); }
      if (!supported) {
        throw new Error("이 탭의 인코딩으로 표현할 수 없는 단계가 있어 재생하지 않았습니다.");
      }
    }
  }
  for (const [index, step] of plan.steps.entries()) {
    const start = performance.now();
    const report = (status: MacroLog["status"], message: string) => log({
      index, status, elapsedMs: Math.round(performance.now() - start), message,
    });
    try {
      check();
      if (!await current(plan.macro)) throw new MacroPlaybackError("저장된 매크로가 변경되었거나 삭제되었습니다.");
      check();
      report("running", "프롬프트 확인 중");
      await port.play(step, signal);
      check();
      report("done", "새 프롬프트 확인");
    } catch (reason) {
      const message = signal.aborted ? "재생을 중단했습니다."
        : reason instanceof MacroPlaybackError ? reason.message : "단계를 완료할 수 없습니다. 대상과 저장된 매크로를 확인하세요.";
      report(signal.aborted ? "stopped" : "failed", message);
      throw new Error(message);
    }
  }
}

// Only messages selected by the local player are suitable for its log.
export class MacroPlaybackError extends Error {}

import { redactHistoryCommand } from "./terminalHistory";

export type BroadcastTarget = {
  id: string;
  label: string;
  endpoint: string;
  environment: string | null;
  encoding: string;
  privileged: boolean;
  available: boolean;
  nativeSsh?: boolean;
};

export type BroadcastPlan = {
  targets: readonly BroadcastTarget[];
  text: string;
  submit: boolean;
  production: boolean;
  privileged: boolean;
};

export type BroadcastPort = {
  check: () => string | null;
  canEncode?: (value: string) => Promise<boolean>;
  send: (value: string) => Promise<void>;
};
export type BroadcastResult = { id: string; status: "sent" | "failed" | "skipped"; message: string };

// Do not retain reviewed commands after the dialog discards them.
const reviewed = new WeakSet<BroadcastPlan>();

export function privilegedEndpoint(endpoint: string): boolean {
  return /^(?:[^@\\/\s:]+\\)?(?:root|administrator)@[^@\s]+$/i.test(endpoint.trim());
}

function indexTargets(targets: readonly BroadcastTarget[]) {
  const index = new Map<string, BroadcastTarget | null>();
  for (const target of targets) index.set(target.id, index.has(target.id) ? null : target);
  return index;
}

function validateText(text: string) {
  try {
    if (typeof text !== "string" || !text.trim()) throw new Error("전송할 내용을 입력하세요.");
    if (text.length > 4095 || new TextEncoder().encode(text).byteLength > 4095) {
      throw new Error("입력은 UTF-8 기준 4,095바이트 이내로 줄여 주세요.");
    }
    // A leading space is a history opt-out, not a way to bypass the credential check.
    const checked = redactHistoryCommand(text.trimStart(), false);
    if (/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u.test(text) || checked === undefined) {
      throw new Error("줄바꿈과 제어 문자가 없는 한 줄만 전송할 수 있습니다.");
    }
    // History masks SQL literals, including the standalone SELECT 1 connection probe.
    if (checked === null && !/^select +1 *;?$/i.test(text.trim())) {
      throw new Error("비밀값이나 민감한 데이터가 의심되는 명령은 동시 전송할 수 없습니다.");
    }
  } finally {
    /(?:)/.test("");
  }
}

export function prepareBroadcast(
  targets: readonly BroadcastTarget[], ids: readonly string[], text: string, submit: boolean,
): BroadcastPlan {
  if (ids.length < 2) throw new Error("입력할 터미널을 2개 이상 선택하세요.");
  if (new Set(ids).size !== ids.length) throw new Error("같은 터미널이 두 번 선택되었습니다.");
  if (typeof submit !== "boolean") throw new Error("Enter 전송 여부를 확인하세요.");
  const byId = indexTargets(targets);
  const selected = Array.from(ids, id => {
    const target = byId.get(id);
    if (typeof id !== "string" || !id.trim() || !target) throw new Error("선택한 터미널을 식별할 수 없습니다. 대상을 다시 선택하세요.");
    if (!target.available) throw new Error("종료되었거나 입력할 수 없는 터미널이 선택되었습니다.");
    const { label, endpoint, environment, encoding, privileged, available } = target;
    return Object.freeze({ id, label, endpoint, environment, encoding, privileged, available });
  });
  validateText(text);
  const plan = Object.freeze({
    targets: Object.freeze(selected), text, submit,
    production: selected.some(target => target.environment?.trim().toUpperCase() === "PROD"),
    privileged: selected.some(target => target.privileged || privilegedEndpoint(target.endpoint)),
  });
  reviewed.add(plan);
  return plan;
}

const unavailable = "종료되었거나 현재 입력할 수 없는 터미널입니다.";
const checkFailed = "터미널 입력 상태를 확인할 수 없습니다.";

function checkTarget(
  target: BroadcastTarget, current: BroadcastTarget | null | undefined, port: BroadcastPort | undefined, command: string,
): string | null {
  if (!current?.available || !port || typeof port.send !== "function") return unavailable;
  if (current.label !== target.label || current.endpoint !== target.endpoint || current.environment !== target.environment ||
      current.encoding !== target.encoding || current.privileged !== target.privileged) {
    return "검토 후 대상 정보가 변경되었습니다. 다시 확인하세요.";
  }
  try {
    // Only the port's user-facing status is suitable for display, never a thrown IPC error.
    const reason = port.check();
    if (reason === null) return null;
    if (typeof reason === "string" && reason.length <= 160 && !reason.includes(command) && /[가-힣]/.test(reason) &&
        !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(reason)) return reason;
  } catch {
    return checkFailed;
  } finally {
    /(?:)/.test("");
  }
  return checkFailed;
}

export async function sendBroadcast(
  plan: BroadcastPlan, live: readonly BroadcastTarget[], ports: ReadonlyMap<string, BroadcastPort>, confirmation: string,
): Promise<BroadcastResult[]> {
  const skipAll = (message: string): BroadcastResult[] => plan.targets.map(({ id }) => ({ id, status: "skipped", message }));
  const required = plan.production ? "PROD" : plan.privileged ? "ADMIN" : "";
  if (confirmation !== required) return skipAll("확인 문구가 일치하지 않습니다.");
  // Consume the exact reviewed snapshot before callbacks or awaits, including failed preflights.
  if (!reviewed.delete(plan)) return skipAll("전송 대상을 다시 검토하세요.");
  const value = plan.submit ? plan.text + "\r" : plan.text;
  // Check lossless conversion before dispatch, then re-read live ports and
  // prompts after the IPC round trip. UTF-8 needs no additional conversion.
  const codecs = new Map<string, (text: string) => Promise<boolean>>();
  for (const target of plan.targets) {
    if (target.encoding === "UTF-8" || codecs.has(target.encoding)) continue;
    const port = ports.get(target.id);
    if (port?.canEncode) codecs.set(target.encoding, port.canEncode);
  }
  const compatible = new Map<string, boolean | null>();
  if (codecs.size) await Promise.all([...codecs].map(async ([encoding, check]) => {
    try { compatible.set(encoding, await check(value)); }
    catch { compatible.set(encoding, null); }
  }));
  const current = indexTargets(live);
  const checks = plan.targets.map(target => {
    const port = ports.get(target.id);
    let reason = checkTarget(target, current.get(target.id), port, plan.text.trim());
    if (!reason && target.encoding !== "UTF-8" && !compatible.get(target.encoding)) {
      reason = compatible.get(target.encoding) === false
        ? "이 탭의 인코딩으로 표현할 수 없는 문자가 있습니다. 입력 내용을 수정하세요."
        : "이 탭의 인코딩을 확인할 수 없습니다.";
    }
    return { id: target.id, port, reason };
  });
  if (checks.some(check => check.reason !== null)) {
    return checks.map(({ id, reason }) => ({
      id, status: "skipped", message: reason ?? "다른 대상이 준비되지 않아 전체 전송을 취소했습니다.",
    }));
  }
  return Promise.all(checks.map(async ({ id, port }): Promise<BroadcastResult> => {
    try {
      await port!.send(value);
      return { id, status: "sent", message: "입력을 전송했습니다." };
    } catch {
      return { id, status: "failed", message: "입력 전송을 확인하지 못했습니다. 터미널을 확인하세요." };
    }
  }));
}

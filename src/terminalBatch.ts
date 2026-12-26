import { prepareBroadcast, type BroadcastPlan, type BroadcastTarget } from "./terminalBroadcast";

export type SshBatchResult = {
  id: string;
  code: number | null;
  elapsed_ms: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error: string | null;
};

export type SshBatchPlan = BroadcastPlan & { timeoutSeconds: number };

const reviewed = new WeakSet<SshBatchPlan>();

export function prepareSshBatch(
  targets: readonly BroadcastTarget[], ids: readonly string[], text: string, timeoutSeconds: number,
): SshBatchPlan {
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 300) {
    throw new Error("제한 시간은 1초부터 300초까지 정수로 입력하세요.");
  }
  if (ids.length > 32) throw new Error("한 번에 SSH 탭을 32개까지 선택할 수 있습니다.");
  // Share redaction rules, one-line validation and target snapshots. A review
  // for exec must never be consumable as interactive input, or vice versa.
  const checked = prepareBroadcast(targets.filter(t => t.nativeSsh), ids, text, false);
  const plan = Object.freeze({ ...checked, timeoutSeconds });
  reviewed.add(plan);
  return plan;
}

export function takeBatchRequest(
  plan: SshBatchPlan, live: readonly BroadcastTarget[], confirmation: string, runId: string,
) {
  const required = plan.production ? "PROD" : plan.privileged ? "ADMIN" : "";
  if (confirmation !== required) throw new Error("확인 문구가 일치하지 않습니다.");
  if (!reviewed.delete(plan)) throw new Error("명령을 다시 검토하세요.");
  const targets = plan.targets.map(({ id, endpoint, environment, encoding, label, privileged }) => {
    const matches = live.filter(item => item.id === id);
    const current = matches[0];
    if (matches.length !== 1 || !current.available || !current.nativeSsh || current.endpoint !== endpoint
        || current.environment !== environment || current.encoding !== encoding || current.label !== label
        || current.privileged !== privileged) {
      throw new Error("검토한 SSH 탭이 닫혔거나 변경되었습니다. 실행 대상을 다시 확인하세요.");
    }
    return { id, endpoint, environment, encoding: encoding.toLowerCase() };
  });
  return { run_id: runId, targets, command: plan.text, timeout_seconds: plan.timeoutSeconds, confirmation };
}

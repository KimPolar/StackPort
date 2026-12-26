import { redactHistoryCommand } from "./terminalHistory";

export type StartupPlan = Readonly<{
  shell: "cmd" | "powershell";
  command: string;
  keepTab: boolean;
}>;

const reviewed = new WeakSet<StartupPlan>();

// Only the review dialog holds the command. Tabs, workspace snapshots and the
// recent list retain the shell type, never the text or the authorization.
export function prepareStartup({ shell, command, keepTab }: StartupPlan): StartupPlan {
  if ((shell !== "cmd" && shell !== "powershell") || typeof keepTab !== "boolean") {
    throw new Error("로컬 셸과 종료 후 탭 유지 여부를 확인하세요.");
  }
  const checked = typeof command === "string" ? redactHistoryCommand(command, false) : undefined;
  if (checked === null) throw new Error("암호나 토큰 등 민감한 정보가 포함된 명령은 시작 명령으로 사용할 수 없습니다.");
  if (!checked) throw new Error("첫 공백과 제어 문자 없이 4,095바이트 이내의 명령을 한 줄로 입력하세요.");
  const plan = Object.freeze({ shell, command: checked, keepTab });
  reviewed.add(plan);
  return plan;
}

export function takeStartup(plan: StartupPlan) {
  if (!reviewed.delete(plan)) throw new Error("시작 명령을 다시 검토하세요.");
  return { shell: plan.shell, command: plan.command, rows: 24, cols: 80 };
}

// Native code independently checks the process job before releasing a session.
export function canCloseStartup(
  policy: "keep" | "closeOnSuccess" | undefined, pinned: boolean,
  exit: { code: number | null; error: string | null }, outputFailed: boolean,
) {
  return policy === "closeOnSuccess" && !pinned && !outputFailed && exit.code === 0 && exit.error === null;
}

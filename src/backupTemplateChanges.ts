import type { BackupBatchTemplate, BatchPrefix } from "./BackupBatchTemplateDialog";

export type TemplateChange = { kind: "added" | "removed" | "changed"; title: string; detail: string };
type Plan = BackupBatchTemplate["definition"]["items"][number];

function membership(kind: "added" | "removed", plan: Plan): TemplateChange {
  return { kind, title: plan.profile_name, detail: [plan.project_name, plan.engine, plan.environment].join(" · ") };
}

function prefixChanged(a?: BatchPrefix, b?: BatchPrefix) {
  if (!a || !b) return !!a !== !!b;
  switch (a.source) {
    case "literal": return b.source !== a.source || a.value !== b.value;
    case "variable": return b.source !== a.source || a.name !== b.name;
    case "previous_run": return b.source !== a.source || a.profile_id !== b.profile_id;
  }
}

function referenceNames(ids: string[], plans: Map<string, Plan>) {
  const names = ids.map(id => plans.get(id)?.profile_name).filter(Boolean).slice(0, 2);
  if (!names.length) return ids.length + "개";
  const remaining = ids.length - names.length;
  return names.join(", ") + (remaining ? " 외 " + remaining + "개" : "");
}

export function backupTemplateChanges(before: BackupBatchTemplate, after: BackupBatchTemplate): TemplateChange[] {
  const a = before.definition;
  const b = after.definition;
  const changes: TemplateChange[] = [];
  function setting(title: string, from: string, to: string) {
    if (from !== to) changes.push({ kind: "changed", title, detail: from + " → " + to });
  }
  setting("템플릿 이름", a.name, b.name);
  setting("검토 상태", before.reviewed ? "검토 완료" : "검토 대기", after.reviewed ? "검토 완료" : "검토 대기");
  setting("동시 실행 한도", (a.max_parallelism ?? 1) + "개", (b.max_parallelism ?? 1) + "개");
  setting("계획의 재시도 설정", a.retry_failed_steps ? "사용" : "사용 안 함", b.retry_failed_steps ? "사용" : "사용 안 함");

  // Compare the stored values, but only include variable names in the preview.
  const previous = a.variables ?? {};
  const current = b.variables ?? {};
  const keys = new Set([...Object.keys(previous), ...Object.keys(current)]);
  const names: Record<TemplateChange["kind"], string[]> = { removed: [], added: [], changed: [] };
  for (const name of [...keys].sort()) {
    if (!Object.hasOwn(current, name)) names.removed.push(name);
    else if (!Object.hasOwn(previous, name)) names.added.push(name);
    else if (previous[name] !== current[name]) names.changed.push(name);
  }
  for (const kind of ["removed", "added", "changed"] as const) {
    if (names[kind].length) changes.push({ kind, title: "배치 일반 변수", detail: names[kind].join(", ") });
  }

  const oldPlans = new Map(a.items.map(plan => [plan.profile_id, plan]));
  const newPlans = new Map(b.items.map(plan => [plan.profile_id, plan]));
  function dependencyChanges(label: string, from: string[] = [], to: string[] = []) {
    const removed = from.filter(id => !to.includes(id));
    const added = to.filter(id => !from.includes(id));
    const details = [
      removed.length && "해제 " + referenceNames(removed, oldPlans),
      added.length && "추가 " + referenceNames(added, newPlans),
    ].filter(Boolean);
    return details.length ? label + " " + details.join(", ") : "";
  }
  for (const plan of a.items) {
    if (!newPlans.has(plan.profile_id)) changes.push(membership("removed", plan));
  }
  // Inserting or removing a plan shifts positions without reordering existing plans.
  const common = a.items.filter(plan => newPlans.has(plan.profile_id));
  const reordered: string[] = [];
  const retained = b.items.filter(plan => oldPlans.has(plan.profile_id));
  for (const [index, plan] of retained.entries()) {
    if (plan.profile_id === common[index].profile_id) continue;
    const from = a.items.findIndex(item => item.profile_id === plan.profile_id) + 1;
    const to = b.items.indexOf(plan) + 1;
    if (from !== to) reordered.push(plan.profile_name + " " + from + " → " + to);
  }
  if (reordered.length) changes.push({ kind: "changed", title: "계획 순서", detail: reordered.join(", ") });

  for (const plan of b.items) {
    const old = oldPlans.get(plan.profile_id);
    if (!old) {
      changes.push(membership("added", plan));
      continue;
    }
    const details = [
      old.profile_name !== plan.profile_name && "이전 이름 " + old.profile_name,
      old.project_name !== plan.project_name && "프로젝트 " + old.project_name + " → " + plan.project_name,
      old.engine !== plan.engine && old.engine + " → " + plan.engine,
      old.environment !== plan.environment && old.environment + " → " + plan.environment,
      old.revision !== plan.revision && "계획 v" + old.revision + " → v" + plan.revision,
      dependencyChanges("성공 조건", old.depends_on, plan.depends_on),
      dependencyChanges("실패 조건", old.on_failure_of, plan.on_failure_of),
      prefixChanged(old.prefix, plan.prefix) && "파일 이름 접두어 변경",
    ].filter(Boolean);
    if (details.length) changes.push({ kind: "changed", title: plan.profile_name, detail: details.join(" · ") });
  }
  return changes;
}

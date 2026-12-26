export type SshGroupStep = { id: string; after?: string };
type ProfileIdentity = { id: string; revision: number };

function groupIdentity(projectId: string, profiles: readonly ProfileIdentity[]) {
  if (typeof projectId !== "string" || !projectId.trim() || !Array.isArray(profiles) || profiles.length < 2) return null;
  const revisions = new Map<string, number>();
  for (const profile of profiles) {
    if (!profile || !Object.hasOwn(profile, "id") || !Object.hasOwn(profile, "revision")) return null;
    const { id, revision } = profile;
    if (typeof id !== "string" || !id.trim() || revisions.has(id) || !Number.isSafeInteger(revision) || revision < 1) return null;
    revisions.set(id, revision);
  }
  const key = `stackport.ssh.group.v1:${JSON.stringify([projectId, [...revisions.keys()].sort()])}`;
  return { key, revisions };
}

// Requiring each dependency to precede its step also rules out self-links and cycles.
function checkedSteps(value: unknown, storedRevisions?: ReadonlyMap<string, number>): SshGroupStep[] | null {
  if (!Array.isArray(value) || (storedRevisions && value.length !== storedRevisions.size)) return null;
  const steps: SshGroupStep[] = [];
  const seen = new Set<string>();
  for (const step of value) {
    if (!step || typeof step !== "object" || Array.isArray(step) || !Object.hasOwn(step, "id")) return null;
    const { id, after } = step;
    if (typeof id !== "string" || !id.trim() || seen.has(id)) return null;
    if (after !== undefined && (!Object.hasOwn(step, "after") || !seen.has(after))) return null;
    if (storedRevisions && (!Object.hasOwn(step, "revision") || !storedRevisions.has(id) || storedRevisions.get(id) !== step.revision)) {
      return null;
    }
    steps.push(after === undefined ? { id } : { id, after });
    seen.add(id);
  }
  return steps;
}

export function readSshGroupPlan(projectId: string, profiles: readonly ProfileIdentity[]): SshGroupStep[] | null {
  try {
    const group = groupIdentity(projectId, profiles);
    if (!group) return null;
    return checkedSteps(JSON.parse(localStorage.getItem(group.key) ?? "null"), group.revisions);
  } catch {
    return null;
  }
}

export function saveSshGroupPlan(
  projectId: string, profiles: readonly ProfileIdentity[], plan: readonly SshGroupStep[] | null,
): boolean {
  try {
    const group = groupIdentity(projectId, profiles);
    if (!group) return false;
    if (plan === null) {
      localStorage.removeItem(group.key);
      return true;
    }
    const steps = checkedSteps(plan);
    if (!steps || steps.length !== group.revisions.size || steps.some(step => !group.revisions.has(step.id))) return false;
    const saved = steps.map(({ id, after }) => ({ id, revision: group.revisions.get(id), after }));
    localStorage.setItem(group.key, JSON.stringify(saved));
    return true;
  } catch {
    return false;
  }
}

export function moveSshGroupStep(plan: readonly SshGroupStep[], index: number, offset: -1 | 1): SshGroupStep[] | null {
  if (!Number.isInteger(index) || index < 0 || index >= plan.length || (offset !== -1 && offset !== 1)) return null;
  const target = index + offset;
  if (target < 0 || target >= plan.length) return null;
  const moved = [...plan];
  [moved[index], moved[target]] = [moved[target], moved[index]];
  return checkedSteps(moved);
}

export function missingSshPrerequisite(plan: readonly SshGroupStep[], outcomes: readonly string[]): boolean {
  const after = plan[outcomes.length]?.after;
  if (after === undefined) return false;
  const index = plan.findIndex(step => step.id === after);
  return index < 0 || index >= outcomes.length || outcomes[index] !== "opened";
}

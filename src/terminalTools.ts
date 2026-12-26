import type { ToolSelection } from "./localTerminal";

export type ToolDependency = { id: string; requirement: string };
export type ToolRelease = {
  id: string; version: string; sha256: string; bytes: number; dependencies: ToolDependency[]; folder: string;
};
export type ToolCatalog = {
  catalog: { active: ToolRelease[]; previous: ToolRelease[] };
  revision: string; cleanupPending: number; directory: string;
};
export type ToolCandidate = { path: string; bytes: number; sha256: string; suggestedVersion: string | null };

export function suggestedToolId(file: string) {
  const name = file.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, "").toLowerCase();
  return name && /^[a-z][a-z0-9_-]{0,47}$/.test(name) ? name : "";
}

// This is just the user's preview. Rust checks the graph and the reviewed
// revision again under the catalog lock before starting the shell.
export function selectedTools(available: ToolCatalog, selection?: ToolSelection) {
  if (!selection || available.revision !== selection.revision) return [];
  const active = new Map(available.catalog.active.map(item => [item.id, item]));
  const ids = new Set(selection.ids);
  for (const id of ids) {
    const tool = active.get(id);
    if (!tool) return [];
    for (const dependency of tool.dependencies) ids.add(dependency.id);
  }
  return [...ids];
}

export function checksumMatches(candidate: ToolCandidate, checksum: string) {
  return !checksum.trim() || checksum.trim().toLowerCase() === candidate.sha256;
}

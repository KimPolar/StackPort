import type { Directory } from "./fileBrowse";

type Folder = { name: string; location: string; hidden: boolean };
type Branch = { folders: Folder[]; truncated: boolean };
export type FolderOutline = { root: Folder; branches: Map<string, Branch> };
export type FolderRow = Folder & { level: number; parent: string | null; expanded: boolean; empty: boolean; truncated: boolean };

const names = new Intl.Collator("ko-KR", { numeric: true });
const maxRows = 4096;
const maxDepth = 32;

// Keep opaque locations intact, and never retain the files or metadata of another directory.
function branch(directory: Directory): Branch {
  const folders: Folder[] = [];
  const seen = new Set<string>([directory.location]);
  for (const { name, location, hidden, kind, name_is_lossy } of directory.entries) {
    if (kind !== "directory" || !location || name_is_lossy || seen.has(location)) continue;
    seen.add(location);
    folders.push({ name, location, hidden });
  }
  return { folders: folders.sort((a, b) => names.compare(a.name, b.name)), truncated: directory.truncated };
}

export function startOutline(directory: Directory): FolderOutline {
  const root = { name: directory.path, location: directory.location, hidden: false };
  return { root, branches: new Map([[root.location, branch(directory)]]) };
}

export function folderRows(tree: FolderOutline, hidden: boolean): FolderRow[] {
  const rows: FolderRow[] = [];
  const seen = new Set<string>();
  function visit(folder: Folder, level: number, parent: string | null) {
    if (seen.has(folder.location) || (!hidden && folder.hidden)) return;
    seen.add(folder.location);
    const node = tree.branches.get(folder.location);
    const row = { ...folder, level, parent, expanded: !!node, empty: false, truncated: node?.truncated ?? false };
    rows.push(row);
    const index = rows.length;
    if (node) {
      for (const child of node.folders) visit(child, level + 1, folder.location);
      row.empty = rows.length === index && !node.truncated;
    }
  }
  visit(tree.root, 1, null);
  return rows;
}

function prune(tree: FolderOutline): FolderOutline {
  const reachable = new Set(folderRows(tree, true).map(row => row.location));
  for (const key of tree.branches.keys()) if (!reachable.has(key)) tree.branches.delete(key);
  return tree;
}

export function collapseBranch(tree: FolderOutline, location: string): FolderOutline {
  const branches = new Map(tree.branches);
  branches.delete(location);
  return prune({ ...tree, branches });
}

export function expandBranch(tree: FolderOutline, location: string, directory: Directory): FolderOutline {
  if (location !== directory.location) throw new Error("폴더 경로가 바뀌었습니다. 상위 폴더를 다시 열어 주세요.");
  const row = folderRows(tree, true).find(item => item.location === location);
  if (!row) return tree;
  if (row.level >= maxDepth) throw new Error("폴더 이름을 선택해 이 위치에서 계속 탐색하세요.");
  const next = prune({ ...tree, branches: new Map(tree.branches).set(location, branch(directory)) });
  if (folderRows(next, true).length > maxRows) throw new Error("다른 가지를 접거나 이 폴더를 열어 계속 탐색하세요.");
  return next;
}

// Navigation uses freshly listed contents. Keep siblings when the destination is in the tree.
export function syncOutline(tree: FolderOutline, directory: Directory): FolderOutline {
  const rows = folderRows(tree, true);
  if (rows.some(row => row.location === directory.location)) {
    try { return expandBranch(tree, directory.location, directory); }
    catch { return startOutline(directory); }
  }
  const next = startOutline(directory);
  const siblings = next.branches.get(directory.location)?.folders ?? [];
  if (siblings.some(folder => folder.location === tree.root.location) &&
      rows.length + siblings.length <= maxRows &&
      rows.every(row => row.level < maxDepth)) {
    return { ...next, branches: new Map([...tree.branches, ...next.branches]) };
  }
  return next;
}

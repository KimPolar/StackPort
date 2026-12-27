import type { Directory, DirectoryLocation } from "./fileBrowse";
import type { SftpListedItem } from "./SftpNameDialog";

export type SftpPairIds = { left: string; right: string };
type Session = { id: string; terminalId?: string; directory: Directory | null };
export type RemoteFolder = DirectoryLocation & { id: string; label: string; endpoint: string; environment?: string };
export type PairCopy = { from: RemoteFolder; to: RemoteFolder; item: SftpListedItem };
export type PairQueue = {
  kind: "copy";
  from: RemoteFolder;
  to: RemoteFolder;
  sourceIdentity: string;
  files: SftpListedItem[];
  folder?: Pick<SftpListedItem, "location" | "name">;
};
type Pair = { left: Session; right: Session };

export function pairScope(pair: Pair | null) {
  if (!pair?.left.directory || !pair.right.directory) return null;
  return JSON.stringify(["sftp", pair.left.id, pair.left.directory.location, pair.right.id, pair.right.directory.location]);
}

export function copyDestination(queue: PairQueue): DirectoryLocation {
  const { to, folder } = queue;
  return folder ? { path: to.path.replace(/\/$/, "") + "/" + folder.name, location: folder.location } : to;
}

export function initialPair(sessions: Session[], current?: string): SftpPairIds | null {
  const right = sessions.find(session => session.id === current) ?? sessions.at(-1);
  const left = sessions.find(session => session.id !== right?.id);
  return left && right ? { left: left.id, right: right.id } : null;
}

// A disappearing SSH tab must never silently replace either end of a copy.
export function resolvePair<T extends Session>(sessions: T[], ids: SftpPairIds | null) {
  if (!ids || ids.left === ids.right) return null;
  const left = sessions.find(session => session.id === ids.left);
  const right = sessions.find(session => session.id === ids.right);
  return left && right ? { left, right } : null;
}

export function canCopyBetween(pair: Pair | null, copy: PairCopy | PairQueue) {
  if (!pair || copy.from.id === copy.to.id) return false;
  const [source, target] = pair.left.id === copy.from.id ? [pair.left, pair.right] : [pair.right, pair.left];
  if (source.id !== copy.from.id || target.id !== copy.to.id || !source.directory || !target.directory
    || source.directory.location !== copy.from.location || target.directory.location !== copy.to.location) return false;
  const folder = "folder" in copy ? copy.folder : undefined;
  if (folder && !target.directory.entries.some(entry => entry.kind === "directory" && !entry.name_is_lossy
    && entry.name === folder.name && entry.location === folder.location)) return false;
  const files = "files" in copy ? copy.files : [copy.item];
  if (!files.length || new Set(files.map(item => item.location)).size !== files.length) return false;
  const entries = new Map(source.directory.entries.map(entry => [entry.location, entry]));
  return files.every(item => {
    const entry = entries.get(item.location);
    return entry && !entry.name_is_lossy && entry.kind === "file" && item.kind === "file"
      && entry.name === item.name && entry.modified === item.modified && entry.size === item.size;
  });
}

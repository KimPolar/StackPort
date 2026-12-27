import type { Directory, DirectoryLocation } from "./fileBrowse";
import type { SftpListedItem } from "./SftpNameDialog";

export type SftpPairIds = { left: string; right: string };
type Session = { id: string; terminalId?: string; directory: Directory | null };
export type RemoteFolder = DirectoryLocation & { id: string; label: string; endpoint: string; environment?: string };
export type PairCopy = { from: RemoteFolder; to: RemoteFolder; item: SftpListedItem };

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

export function canCopyBetween(pair: { left: Session; right: Session } | null, copy: PairCopy) {
  if (!pair || copy.from.id === copy.to.id) return false;
  const [source, target] = pair.left.id === copy.from.id ? [pair.left, pair.right] : [pair.right, pair.left];
  return source.id === copy.from.id && target.id === copy.to.id
    && source.directory?.location === copy.from.location && target.directory?.location === copy.to.location
    && source.directory.entries.some(entry => entry.location === copy.item.location && !entry.name_is_lossy
      && entry.kind === "file" && entry.name === copy.item.name
      && entry.modified === copy.item.modified && entry.size === copy.item.size);
}

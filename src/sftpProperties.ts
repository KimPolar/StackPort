import type { Directory, Entry } from "./fileBrowse";

export type SftpProperties = {
  entry: Entry;
  path: string;
  path_is_lossy: boolean;
  accessed: number | null;
  link_target: string | null;
  link_error: string | null;
};

// LSTAT is a new snapshot. Never carry over old size, permissions or unknown-type flags.
export function replaceSftpEntry(current: Directory | null, parent: string, location: string, entry: Entry): Directory | null {
  if (current?.location !== parent || !location || entry.location !== location) return current;
  const index = current.entries.findIndex(item => item.location === location);
  if (index < 0 || current.entries[index].name !== entry.name) return current;
  const entries = current.entries.slice();
  entries[index] = entry;
  return { ...current, entries };
}

export function unixPermissions(mode: number) {
  const chars = [..."rwxrwxrwx"].map((value, index) => mode & (0o400 >> index) ? value : "-");
  if (mode & 0o4000) chars[2] = mode & 0o100 ? "s" : "S";
  if (mode & 0o2000) chars[5] = mode & 0o010 ? "s" : "S";
  if (mode & 0o1000) chars[8] = mode & 0o001 ? "t" : "T";
  return chars.join("");
}

export function sftpPropertyType(entry: Entry) {
  if (entry.kind === "directory") return "폴더";
  if (entry.kind === "file") return "일반 파일";
  if (entry.kind === "symlink") return "심볼릭 링크";
  return entry.type_unknown ? "유형 미확인" : "특수 파일";
}

export type Entry = {
  name: string;
  name_is_lossy: boolean;
  kind: "directory" | "file" | "symlink" | "other";
  type_unknown?: boolean;
  location: string | null;
  size: string | null;
  modified: number | null;
  mode: number | null;
  uid: number | null;
  gid: number | null;
  hidden: boolean;
};

export type DirectoryLocation = { path: string; location: string };
export type Directory = DirectoryLocation & { parent: string | null; entries: Entry[]; truncated: boolean };
export type BrowsePath = { kind: "text" | "token"; value: string };

export function isLocalFilename(name: string) {
  return name.length > 0 && name.length <= 255 && !/[<>:"/\\|?*\p{Cc}]/u.test(name) && !/[ .]$/.test(name)
    && !/^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/i.test(name.split(".")[0].trimEnd());
}

export function suggestedMergedFilename(name: string) {
  const dot = name.lastIndexOf(".");
  const suggested = dot > 0 ? name.slice(0, dot) + ".merged" + name.slice(dot) : name + ".merged";
  return isLocalFilename(name) && isLocalFilename(suggested) ? suggested : "병합 결과.txt";
}

export function displayFilePath(path: string) {
  if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
  return path.startsWith("\\\\?\\") ? path.slice(4) : path;
}

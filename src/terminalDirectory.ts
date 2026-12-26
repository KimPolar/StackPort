import type { SshOpenRequest, SshProfile } from "./ssh-profile-types";

export type TerminalOpenRequest = SshOpenRequest | { localDirectory: string; sequence: number };

export type TerminalDirectory =
  | { kind: "local"; path: string }
  | { kind: "ssh"; path: string; profileId?: string; revision?: number; terminalId: string };

export type SshEndpoint = Pick<SshProfile, "host" | "port" | "username">;
export type TerminalFiles = { terminalId: string; endpoint: string; tabNumber: number } & (
  { profile: SshProfile; target?: never; route: SshProfile[] }
  | { profile?: never; target: SshEndpoint; route: [] }
);

export type TerminalFileTabs = {
  active: TerminalFiles | null;
  liveIds: ReadonlySet<string>;
  tabIds?: ReadonlySet<string>;
  recoveries?: readonly { from: string; to: string }[];
};

// Only UI choices follow a new SSH session. File handles, paths and pending
// operations remain bound to the original terminal and SFTP session.
export function recoveredTerminalId(id: string, recoveries: TerminalFileTabs["recoveries"]): string {
  if (!recoveries) return id;
  for (let i = 0; i < recoveries.length; i++) {
    const next = recoveries.find(item => item.from === id);
    if (!next) break;
    id = next.to;
  }
  return id;
}

// Prepare one POSIX shell argument for an empty prompt. Leave Enter to the user.
export function sshDirectoryCommand(path: string): string | null {
  if (path.length > 4_096 || !path.startsWith("/") || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029\ufffd]/u.test(path)) {
    return null;
  }
  const command = "cd '" + path.replaceAll("'", "'\\''") + "'";
  return new TextEncoder().encode(command).byteLength <= 4_095 ? command : null;
}

// undefined means the sequence is unrelated. A null path clears the current directory.
export function terminalDirectoryFromOsc(data: string, localAuthority: string | null): string | null | undefined {
  if (data.length > 16_384) return;
  const uri = /^file:\/\/([\w.-]*)(\/[^?#]*)$/i.exec(data);
  if (!uri || (localAuthority && uri[1] !== localAuthority)) return;
  let path: string;
  try {
    path = decodeURIComponent(uri[2]);
  } catch {
    return;
  }
  if (path.length > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(path)) return;
  if (!localAuthority) return path;
  if (path === "/") return null;
  if (!/^\/[a-z]:\//i.test(path) || /[<>:"|?*\\]/.test(path.slice(4))) return;
  return path.slice(1).replaceAll("/", "\\");
}

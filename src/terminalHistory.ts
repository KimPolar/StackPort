export type HistoryEntry = { id: number; time: number; session: string; command: string | null };
export type HistoryScope = { enabled: boolean; entries: readonly HistoryEntry[] };

type HistoryLaunch =
  | { kind: "local"; shell: "powershell" | "cmd" }
  | { kind: "configured"; shell: string }
  | { kind: "saved_ssh" | "routed_ssh"; projectId: string; profileId: string; revision: number }
  | { kind: "direct_ssh" };

export function historyScopeKey(launch: HistoryLaunch, session: string): string {
  if (launch.kind === "local") return JSON.stringify(["local", launch.shell]);
  if (launch.kind === "configured") return JSON.stringify(["configured", launch.shell, session]);
  if (launch.kind === "direct_ssh") return JSON.stringify(["direct", session]);
  return JSON.stringify(["ssh", launch.projectId, launch.profileId, launch.revision]);
}

const utf8 = new TextEncoder();
const maxCommandBytes = 4095;
const maxPerScope = 100;
const maxEntries = 500;

// History keeps a copy, so err on the side of withholding the entire command.
// Patterns are predicates only. Never keep a match, an excerpt or a digest.
const sensitivePatterns = [
  /password|passwd|passphrase|secret|token|credential|authorization|bearer|cookie|session[_-]?id|rediscli_auth/i,
  /(?:api|private|access|signing|encryption|auth)[ _-]?key|비밀|암호|패스워드|비번|토큰|(?:인증|개인|api|보안|액세스|접근)[ _-]?(?:키|번호)/i,
  /(?:^|[^a-z0-9])(?:pwd|pw|pass|auth|jwt|otp|pin|signature|sig|sas|uid|user +id|accountkey|sharedaccesskey)["'\\ ]*[:=]/i,
  /(?:^|[ "'|;&])(?:--?(?:pass|pw|pwd|auth|jwt|otp|pin|key|user|proxy-user|cert|headers?|cookie|data(?:-[a-z]+)?|form|body)|\/pass)(?:[:= ]|$)/i,
  /\b(?:sshpass|cmdkey|sqlplus|securestring|convertto-securestring|pscredential)\b|\b(?:docker|podman|az) +login\b|\b(?:gh|gcloud) +auth\b|\bnet +(?:user|use)\b/i,
  /\b(?:identified +by|set +password|vault +write|aws +configure +set)\b|(?:^|[ ;|&])auth +\S|\bdb\.auth *\(/i,
  /:\/\/[^\s/?#]*@|:\/\/[^\s#]*\?\S|jdbc:oracle:thin:[^@\s]+@|(?:^| )-u *["']?[^\s:]+:\S/i,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File-|(?:^|[^a-z0-9])(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk[-_]|AKIA|ASIA|AIza|ya29\.)[a-z0-9_-]{6,}/i,
  /eyJ[\w-]+\.[\w-]+\.[\w-]+|(?:^|[^\da-f])[\da-f]{32,128}(?:$|[^\da-f])/i,
  /(?:^|[^\w+/-])(?=[\w+/-]{28})(?=[\w+/-]*[A-Z])(?=[\w+/-]*[a-z])[\w+/-]*\d/,
  // SQL can also be embedded in a shell argument.
  /\b(?:insert|replace|merge) +(?:or +\w+ +)?into\b|\bdelete +from\b|\bvalues *\(|\bupdate +\S+ +set\b/i,
];

// Keep short switches scoped to their utility. In particular, unzip -p writes
// to stdout, ssh -p selects a port, and sudo -s does not read a password.
function usesPasswordSwitch(command: string): boolean {
  if (!/\b(?:unzip|zip|7z(?:a|r|zs?)?|sudo)\b/i.test(command)) return false;
  const redirected = /[|<]/.test(command);
  for (const segment of command.split(/[;|&()]/)) {
    let zip = false, sevenZip = false, sudo = false;
    for (const raw of segment.split(/\s+/)) {
      const word = raw.replace(/^["']+|["']+$/g, "");
      if (zip && /^-[a-zA-Z0-9]*P/.test(word)) return true;
      if (sevenZip && /^-p/i.test(word)) return true;
      if (sudo && (/^-[a-zA-Z]*S/.test(word) || word === "--stdin")) return true;
      if (!redirected && !word.startsWith("-")) sudo = false;
      const program = word.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, "");
      if (program === "zip" || program === "unzip") zip = true;
      if (program === "7z" || program === "7za" || program === "7zr" || program === "7zz" || program === "7zzs") sevenZip = true;
      if (program === "sudo") sudo = true;
    }
  }
  return false;
}

function containsSensitiveData(command: string): boolean {
  if (sensitivePatterns.some(pattern => pattern.test(command))) return true;
  if (/\b(?:select|insert|update|replace|merge|delete|alter|where|having|call|exec(?:ute)?|copy)[ (]/i.test(command)
    && /['"\x60]|\$\$|\b(?:true|false|null|\d)/i.test(command)) return true;
  if (/\b(?:redis-cli|valkey-cli)\b/i.test(command)
    && /\b(?:[hmz]?set|setex|[lr]push|[sz]add|publish|eval)\b/i.test(command)) return true;
  // Short options are command-specific. For example, ssh -p specifies a port.
  if (/\b(?:mysql\w*|mariadb\w*|mongo\w*|sqlcmd|redis-cli|valkey-cli|pg_dump|psql|expdp|impdp)\b/i.test(command)
    && /(?:^| )-[pPauU]/.test(command)) return true;
  if (/\b(?:curl|wget|httpie)\b/i.test(command) && /(?:^| )-[uUHdFb]/.test(command)) return true;
  return usesPasswordSwitch(command);
}

export function redactHistoryCommand(command: string, sensitive: boolean): string | null | undefined {
  try {
    if (!command || command.length > maxCommandBytes || /^\s|[\p{Cc}\p{Cs}\p{Cf}\u2028\u2029\ufffd]/u.test(command)
      || utf8.encode(command).byteLength > maxCommandBytes) return undefined;
    return sensitive || containsSensitiveData(command) ? null : command;
  } finally {
    // A successful RegExp.test can otherwise leave the full input in legacy RegExp statics.
    /(?:)/.test("");
  }
}

export function filterHistory(
  entries: readonly HistoryEntry[], query: string, filter: "all" | "session" | "reusable" | "masked", session: string,
): readonly HistoryEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle && filter === "all") return entries;
  return entries.filter(entry => {
    if (filter === "session" && entry.session !== session) return false;
    if (filter === "reusable" && entry.command === null) return false;
    if (filter === "masked" && entry.command !== null) return false;
    return !needle || (entry.command !== null && entry.command.toLowerCase().includes(needle));
  });
}

const emptyScope: HistoryScope = Object.freeze({ enabled: false, entries: Object.freeze([]) });

// One instance per window. Stable immutable snapshots are suitable for useSyncExternalStore.
export class TerminalHistoryStore {
  private readonly scopes = new Map<string, HistoryScope>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;
  private count = 0;

  get(key: string): HistoryScope {
    return this.scopes.get(key) ?? emptyScope;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private replace(key: string, enabled: boolean, entries: readonly HistoryEntry[]) {
    this.count += entries.length - this.get(key).entries.length;
    if (!enabled && !entries.length) this.scopes.delete(key);
    else this.scopes.set(key, Object.freeze({ enabled, entries: Object.freeze(entries) }));
  }

  private notify() {
    for (const listener of [...this.listeners]) listener();
  }

  setEnabled(key: string, enabled: boolean): void {
    const scope = this.get(key);
    if (scope.enabled === enabled) return;
    this.replace(key, enabled, scope.entries);
    this.notify();
  }

  record(key: string, session: string, command: string, sensitive: boolean): void {
    const scope = this.get(key);
    if (!scope.enabled) return;
    const text = redactHistoryCommand(command, sensitive);
    if (text === undefined) return;
    // Detach accepted substrings from their source lines, including the shell prompt.
    const entry = Object.freeze({
      id: this.nextId++, time: Date.now(), session, command: text === null ? null : Array.from(text).join(""),
    });
    this.replace(key, true, [entry, ...scope.entries.slice(0, maxPerScope - 1)]);
    if (this.count > maxEntries) {
      // Only the last entry of each scope can be oldest. Use insertion order even if the clock moves.
      let oldestKey = key;
      let oldestId = entry.id;
      for (const [candidate, snapshot] of this.scopes) {
        const last = snapshot.entries.at(-1);
        if (last && last.id < oldestId) {
          oldestKey = candidate;
          oldestId = last.id;
        }
      }
      const oldest = this.get(oldestKey);
      this.replace(oldestKey, oldest.enabled, oldest.entries.slice(0, -1));
    }
    this.notify();
  }

  remove(key: string, id: number): void {
    const scope = this.get(key);
    const entries = scope.entries.filter(entry => entry.id !== id);
    if (entries.length === scope.entries.length) return;
    this.replace(key, scope.enabled, entries);
    this.notify();
  }

  clear(key: string): void {
    const scope = this.get(key);
    if (!scope.entries.length) return;
    this.replace(key, scope.enabled, []);
    this.notify();
  }

  forget(key: string): void {
    if (!this.scopes.has(key)) return;
    this.replace(key, false, []);
    this.notify();
  }
}

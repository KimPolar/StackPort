import { addSqlHistoryEntry, prepareSqlHistoryText, type SqlHistoryEntry, type SqlHistoryLanguage,
  type SqlHistoryOutcome, type SqlHistoryScope, type SqlHistoryText, type StartSqlHistory } from "./sqlHistory";

export type HistoryMode = "off" | "masked" | "source";
export type HistoryMinutes = 0 | 15 | 60;
export type HistoryPolicy = { mode: HistoryMode; minutes: HistoryMinutes };

type Pending = {
  profileId: string; startedAt: number; tick: number; scope: SqlHistoryScope;
  language: SqlHistoryLanguage; allowSource: boolean; text: SqlHistoryText;
};
const defaultPolicy: HistoryPolicy = { mode: "masked", minutes: 0 };
const withoutSource = { sql: null, withheld: "masked_only" } as const;

// Keep the in-flight policy with the submission. Turning capture back on must
// never recover a discarded request, even if it completes after the change.
export class SqlHistorySession {
  private sequence = 0;
  private readonly pending = new Map<number, Pending>();
  private readonly policies = new Map<string, HistoryPolicy>();
  private readonly listeners = new Set<() => void>();
  private state = { entries: [] as SqlHistoryEntry[], nextExpiry: Infinity };

  snapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  policy(profileId: string) {
    return this.policies.get(profileId) ?? defaultPolicy;
  }

  private expiry({ profileId, startedAt }: Pick<Pending, "profileId" | "startedAt">) {
    const { minutes } = this.policy(profileId);
    return minutes ? startedAt + minutes * 60_000 : Infinity;
  }

  private publish(entries: SqlHistoryEntry[], now = Date.now()) {
    let nextExpiry = Infinity;
    const keep = (entry: Pick<Pending, "profileId" | "startedAt">) => {
      const cutoff = this.expiry(entry);
      if (cutoff <= now) return false;
      nextExpiry = Math.min(nextExpiry, cutoff);
      return true;
    };
    for (const [id, request] of this.pending) if (!keep(request)) this.pending.delete(id);
    this.state = { entries: entries.filter(keep), nextExpiry };
    for (const listener of this.listeners) listener();
  }

  expire = () => {
    if (this.state.nextExpiry <= Date.now()) this.publish(this.state.entries);
  };

  configure(profileId: string, next: HistoryPolicy) {
    this.expire();
    this.policies.set(profileId, next);
    if (next.mode !== "source") {
      for (const [id, request] of this.pending) {
        if (request.profileId !== profileId) continue;
        if (next.mode === "off") this.pending.delete(id);
        else {
          request.allowSource = false;
          if (request.text.sql !== null) request.text = { ...request.text, ...withoutSource };
        }
      }
    }
    this.publish(this.state.entries.map(entry => next.mode !== "source" && entry.profileId === profileId && entry.sql !== null
      ? { ...entry, ...withoutSource } : entry));
  }

  clear(ids: Set<string>, forgetPolicy = false) {
    for (const [id, request] of this.pending) if (ids.has(request.profileId)) this.pending.delete(id);
    if (forgetPolicy) for (const id of ids) this.policies.delete(id);
    this.publish(this.state.entries.filter(entry => !ids.has(entry.profileId)));
  }

  remove(profileId: string, id: number) {
    this.publish(this.state.entries.filter(item => item.profileId !== profileId || item.id !== id));
  }

  start(profileId: string, language: SqlHistoryLanguage, scope: SqlHistoryScope, sql?: string): ReturnType<StartSqlHistory> {
    this.expire();
    const { mode } = this.policy(profileId);
    if (mode === "off") return () => {};
    const id = ++this.sequence;
    const allowSource = mode === "source";
    const request = { profileId, language, scope, startedAt: Date.now(), tick: performance.now(), allowSource,
      text: prepareSqlHistoryText(sql, language, allowSource) };
    this.pending.set(id, request);
    if (this.expiry(request) < this.state.nextExpiry) this.publish(this.state.entries);
    // The completion handler holds only a numeric ID and this session.
    return this.finish.bind(this, id);
  }

  private finish(id: number, outcome: SqlHistoryOutcome | null, resolvedSql?: string) {
    const request = this.pending.get(id);
    if (!request) return;
    this.pending.delete(id);
    if (!outcome || this.expiry(request) <= Date.now()) {
      if (this.state.nextExpiry !== Infinity) this.publish(this.state.entries);
      return;
    }
    const { profileId, startedAt, scope, language, allowSource, tick } = request;
    const elapsedMs = outcome.elapsedMs ?? Math.round(performance.now() - tick);
    const text = resolvedSql === undefined ? request.text : prepareSqlHistoryText(resolvedSql, language, allowSource);
    this.publish(addSqlHistoryEntry(this.state.entries, { id, profileId, startedAt, scope, ...text, outcome: { ...outcome, elapsedMs } }));
  }
}

import type { BiSnapshot } from "./biData";
import type { QueryMetrics } from "./sqlResults";

export type DatasetMetrics = QueryMetrics & { dataset_bytes?: number };
export type Trigger = "open" | "manual" | "auto";
export type Outcome = "completed" | "cancelled" | "discarded" | "timed_out" | "failed";
export type Attempt = {
  at: number; trigger: Trigger; status: Outcome; duration: number; metrics?: DatasetMetrics;
};
export type Reading = { data: BiSnapshot; measured: number; attempt?: Attempt };

export function remember(history: Attempt[], attempt: Attempt) {
  return [attempt, ...history.slice(0, 7)];
}

export function classifyReply(status: "completed" | "parameters_required" | "cancelled" | "timed_out",
  aborted: boolean): Outcome {
  if (status === "cancelled" || status === "timed_out") return status;
  if (aborted) return "discarded";
  return status === "completed" ? "completed" : "failed";
}

export const interruption = {
  cancelled: "SQLite에서 조회 중단을 확인했습니다.",
  timed_out: "전체 조회 제한 시간 10초를 초과했습니다.",
  discarded: "중단을 요청해 새 결과를 적용하지 않았습니다.",
  unknown: "중단을 요청했지만 완료 여부를 확인할 수 없습니다.",
};

// Copies and query results belong to this open dashboard only. Never key a
// shared cache by SQL, parameter values, profile names or saved layouts.
export type Results = {
  current: Reading;
  cached?: Reading;
  ttl: number;
  reused: boolean;
  stale: boolean;
};
export type Clock = { wall: number; tick: number };
export const clock = (): Clock => ({ wall: Date.now(), tick: performance.now() });

export function age(reading: Reading, now: Clock) {
  const elapsed = now.wall - reading.data.captured;
  const ticks = now.tick - reading.measured;
  // Sleep can pause the monotonic clock. A backwards jump is never a
  // reason to extend a cache entry past its original expiration.
  return elapsed < 0 || ticks < 0 ? Infinity : Math.max(elapsed, ticks);
}

export function deadlines(result: Results, interval: number, now: Clock) {
  const { current, ttl, cached, stale } = result;
  const full = current.data.scope === "dataset";
  const validity = full && ttl ? ttl : 300;
  const threshold = full && interval ? Math.min(validity, interval + 10) : validity;
  return {
    current: stale ? Infinity : threshold * 1000 - age(current, now),
    cached: cached ? ttl * 1000 - age(cached, now) : Infinity,
  };
}

export function expire(result: Results, interval: number, now: Clock) {
  const remaining = deadlines(result, interval, now);
  if (remaining.current > 0 && remaining.cached > 0) return result;
  const stale = result.stale || remaining.current <= 0;
  return { ...result, stale,
    cached: remaining.cached <= 0 || (stale && result.cached === result.current) ? undefined : result.cached };
}

export function cacheLifetime(result: Results, seconds: number, interval: number, now: Clock): Results {
  const ttl = [60, 300, 900].includes(seconds) ? seconds : 0;
  const checked = expire(result, interval, now);
  const entry = checked.current.data.scope === "dataset"
    ? checked.stale ? undefined : checked.current
    : checked.cached;
  return expire({ ...checked, ttl, cached: ttl ? entry : undefined }, interval, now);
}

export function showReading(current: Reading, previous?: Results | null): Results {
  const ttl = previous?.ttl ?? 0;
  const cached = current.data.scope === "dataset"
    ? ttl ? current : undefined
    : previous?.cached;
  return { current, cached, ttl, reused: false, stale: false };
}

export function reuse(result: Results, now: Clock): Results {
  const valid = expire(result, 0, now);
  if (!valid.cached || valid.current.data.scope === "dataset") return valid;
  return { ...valid, current: valid.cached, reused: true, stale: false };
}

// All charts and refresh triggers in an open dashboard have the same
// immutable source. A new mount owns a separate flight, even for the same SQL.
export class DatasetFlight {
  private active?: { controller: AbortController; promise: Promise<void> };

  get busy() { return !!this.active; }
  owns(signal: AbortSignal) { return this.active?.controller.signal === signal; }

  run(execute: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.active) return this.active.promise;
    const controller = new AbortController();
    const promise = Promise.resolve().then(() => execute(controller.signal)).finally(() => {
      if (this.owns(controller.signal)) this.active = undefined;
    });
    this.active = { controller, promise };
    return promise;
  }

  cancel() { this.active?.controller.abort(); }
  dispose() { this.cancel(); this.active = undefined; }
}

export async function preparedRead<T>(signal: AbortSignal, prepare: () => Promise<string>,
  cancel: (token: string) => Promise<unknown>, read: (token: string) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  const token = await prepare();
  const stop = () => { void cancel(token).catch(() => {}); };
  // The native registry releases prepared tokens when the reader claims
  // them, including tokens cancelled while preparation was pending.
  if (signal.aborted) await cancel(token).catch(() => {});
  else signal.addEventListener("abort", stop, { once: true });
  try { return await read(token); }
  finally { signal.removeEventListener("abort", stop); }
}

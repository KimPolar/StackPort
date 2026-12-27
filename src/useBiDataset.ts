import { useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readMasks, runDashboard, sameSource, type DatasetReply, type SavedDashboard } from "./biStorage";
import { projectedSource, snapshot, type BiSource } from "./biData";
import { age, cacheLifetime, classifyReply, clock, DatasetFlight, deadlines, expire, preparedRead,
  remember, reuse, showReading, type Attempt, type Outcome, type Reading, type Results, type Trigger } from "./biRefresh";

export function useBiDataset(source: BiSource, paused: boolean, opening?: Reading) {
  const [names, setNames] = useState<string[] | null>(source.linked?.masks ?? null);
  const [results, setResults] = useState<Results | null>(() => opening ? showReading(opening) : null);
  const [history, setHistory] = useState<Attempt[]>(() => opening?.attempt ? [opening.attempt] : []);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [interval, setInterval] = useState(0);
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [flight] = useState(() => new DatasetFlight());
  const [linked, setLinked] = useState(source.linked?.request);
  const copied = useRef<{ captured: number; measured: number } | null>(null);
  const current = results?.current;
  const data = current?.data;

  function savedVersion(saved: SavedDashboard) {
    if (linked && source.linked && sameSource(saved.source, source.linked.initial.saved.source)) {
      setLinked({ ...linked, id: saved.id, revision: saved.revision });
    }
  }

  useEffect(() => {
    let mounted = true;
    setError("");
    if (!source.linked) void readMasks().then(masks => {
      if (!mounted) return;
      const data = snapshot(source, source.selected?.size ? "selected" : "page", masks);
      const measured = performance.now();
      copied.current = { captured: data.captured, measured };
      setNames(masks);
      setResults(showReading({ data, measured }));
    }).catch(reason => {
      if (mounted) setError(reason instanceof Error ? reason.message : "열 마스킹 설정을 확인할 수 없습니다.");
    });
    return () => {
      mounted = false;
      flight.dispose();
      copied.current = null;
    };
  }, [source, retry, flight]);

  // Re-check deadlines even when auto-refresh is paused. The clock may have
  // advanced while the window was hidden or Windows was asleep.
  useEffect(() => {
    if (!results) return;
    let timer: number | undefined;
    function check() {
      window.clearTimeout(timer);
      const now = clock();
      const remaining = deadlines(results!, interval, now);
      const wait = Math.min(remaining.current, remaining.cached);
      if (wait <= 0) setResults(old => old && expire(old, interval, now));
      else if (Number.isFinite(wait)) timer = window.setTimeout(check, Math.ceil(wait));
    }
    check();
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [results, interval]);

  function choosePage(selected: boolean) {
    if (!names || flight.busy || !copied.current || source.linked) return;
    const next = snapshot(source, selected ? "selected" : "page", names);
    // Switching between selections of the original grid is not a refresh.
    next.captured = copied.current.captured;
    const reading = { data: next, measured: copied.current.measured };
    const now = clock();
    setInterval(0);
    setError("");
    setResults(old => expire(showReading(reading, old), 0, now));
  }

  function setLifetime(seconds: number) {
    if (!source.sqlite || source.linked || flight.busy) return;
    const now = clock();
    setResults(old => old && cacheLifetime(old, seconds, interval, now));
  }

  function restoreCache() {
    if (!source.sqlite || source.linked || flight.busy || paused) return;
    const now = clock();
    setResults(old => old && reuse(old, now));
  }

  function refresh(trigger: Trigger = "manual") {
    if ((!source.sqlite && !linked) || !names || !data || paused) return;
    setBusy(true);
    return flight.run(async signal => {
      const start = performance.now();
      let status: Outcome = "failed";
      try {
        const reply = await preparedRead(signal, () => invoke<string>("prepare_query"),
          token => invoke("cancel_query", { token }),
          token => linked ? runDashboard(token, linked) : invoke<DatasetReply>("read_sqlite_dataset", {
            token, profileId: source.sqlite!.profileId, query: source.sqlite!.query,
          }));
        if (!flight.owns(signal)) return;
        status = classifyReply(reply.status, signal.aborted);
        if (status === "cancelled") throw new Error("SQLite에서 조회 중단을 확인했습니다.");
        if (status === "timed_out") throw new Error("전체 조회 제한 시간 10초를 초과했습니다.");
        if (status === "discarded") throw new Error("중단을 요청해 새 결과를 적용하지 않았습니다.");
        if (reply.status !== "completed") throw new Error("매개변수를 다시 입력하려면 대시보드를 다시 여세요.");
        const next = snapshot(projectedSource(source, reply.result), "dataset", names);
        if (next.columns.length !== data.columns.length || next.columns.some((column, i) => column !== data.columns[i])) {
          throw new Error("분석할 열이 변경되었습니다. 그리드에서 다시 조회하세요.");
        }
        const measured = performance.now();
        const attempt = { at: next.captured, trigger, status, duration: Math.round(measured - start), metrics: reply.result.metrics };
        setResults(old => showReading({ data: next, measured, attempt }, old));
        setHistory(old => remember(old, attempt));
        setError("");
      } catch (reason) {
        if (!flight.owns(signal)) return;
        const attempt: Attempt = { at: Date.now(), trigger, status: status === "completed" ? "failed" : status,
          duration: Math.round(performance.now() - start) };
        setHistory(old => remember(old, attempt));
        setResults(old => old && { ...old, cached: undefined, stale: old.stale || old.current.data.scope === "dataset" });
        setError(signal.aborted && status === "failed" ? "중단을 요청했지만 완료 여부를 확인할 수 없습니다."
          : String(reason instanceof Error ? reason.message : reason));
        setInterval(0);
      } finally {
        if (flight.owns(signal)) {
          setCancelling(false);
          setBusy(false);
        }
      }
    });
  }

  const automatic = useEffectEvent(() => {
    if (interval && !document.hidden && data?.scope === "dataset") void refresh("auto");
  });
  useEffect(() => {
    if (!interval || paused || busy || !current || current.data.scope !== "dataset") return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (document.hidden) return;
      const delay = interval * 1000 - age(current, clock());
      timer = window.setTimeout(automatic, Math.max(0, Math.ceil(delay)));
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [interval, current, busy, paused]);

  return { data, results, masks: names ?? [], busy, cancelling, error, interval, history, duration: current?.attempt?.duration ?? 0,
    setInterval, choosePage, refresh, savedVersion, setLifetime, restoreCache,
    cancel() { if (flight.busy) { setCancelling(true); flight.cancel(); } }, retry() { setRetry(n => n + 1); } };
}

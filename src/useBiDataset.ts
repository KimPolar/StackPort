import { useEffect, useEffectEvent, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { readMasks, runDashboard, sameSource, type DatasetReply, type SavedDashboard } from "./biStorage";
import { projectedSource, snapshot, type BiSnapshot, type BiSource } from "./biData";

type Request = { token?: string; cancelled: boolean };

function stop(job: Request) {
  job.cancelled = true;
  if (job.token) void invoke("cancel_query", { token: job.token }).catch(() => {});
}

export function useBiDataset(source: BiSource, paused: boolean) {
  const [names, setNames] = useState<string[] | null>(source.linked?.masks ?? null);
  const [data, setData] = useState<BiSnapshot | null>(source.linked?.data ?? null);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState("");
  const [interval, setInterval] = useState(0);
  const [busy, setBusy] = useState(false);
  const [duration, setDuration] = useState(source.linked?.duration ?? 0);
  const request = useRef<Request | null>(null);
  const [linked, setLinked] = useState(source.linked?.request);

  // Saving a copy must detach refreshes from the old dashboard's lifetime.
  // Applying another layout alone never authorizes a new data source.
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
      setNames(masks);
      setData(snapshot(source, source.selected?.size ? "selected" : "page", masks));
    }).catch(reason => {
      if (mounted) setError(reason instanceof Error ? reason.message : "열 마스킹 설정을 확인할 수 없습니다.");
    });
    return () => {
      mounted = false;
      if (request.current) stop(request.current);
      request.current = null;
    };
  }, [source, retry]);

  function choosePage(selected: boolean) {
    if (!names || request.current) return;
    setInterval(0);
    setError("");
    setData(snapshot(source, selected ? "selected" : "page", names));
  }

  async function refresh() {
    if ((!source.sqlite && !source.linked) || !names || !data || request.current || paused) return;
    const job: Request = { cancelled: false };
    request.current = job;
    setBusy(true);
    const start = performance.now();
    try {
      job.token = await invoke<string>("prepare_query");
      // The prepared token must still be claimed if the user cancelled while preparing.
      if (job.cancelled) await invoke("cancel_query", { token: job.token });
      const reply = linked ? await runDashboard(job.token, linked)
        : await invoke<DatasetReply>("read_sqlite_dataset", {
          token: job.token, profileId: source.sqlite!.profileId, query: source.sqlite!.query,
        });
      if (request.current !== job) return;
      if (job.cancelled || reply.status === "cancelled") throw new Error("전체 조회를 중단했습니다.");
      if (reply.status === "parameters_required") throw new Error("매개변수를 다시 입력하려면 대시보드를 다시 여세요.");
      if (reply.status !== "completed") throw new Error("전체 조회 제한 시간 10초를 초과했습니다.");
      const next = snapshot(projectedSource(source, reply.result), "dataset", names);
      if (next.columns.length !== data.columns.length || next.columns.some((column, i) => column !== data.columns[i])) {
        throw new Error("분석할 열이 변경되었습니다. 그리드에서 다시 조회하세요.");
      }
      setData(next);
      setDuration(Math.round(performance.now() - start));
      setError("");
    } catch (reason) {
      if (request.current === job) {
        setError(String(reason instanceof Error ? reason.message : reason));
        setInterval(0);
      }
    } finally {
      if (request.current === job) {
        request.current = null;
        setBusy(false);
      }
    }
  }

  const automatic = useEffectEvent(() => { if (!document.hidden) void refresh(); });
  useEffect(() => {
    if (!interval || paused || busy || data?.scope !== "dataset") return;
    const timer = window.setInterval(automatic, interval * 1000);
    return () => window.clearInterval(timer);
  }, [interval, data, busy, paused]);

  return { data, masks: names ?? [], busy, error, interval, duration, setInterval, choosePage, refresh, savedVersion,
    cancel() { if (request.current) stop(request.current); }, retry() { setRetry(n => n + 1); } };
}

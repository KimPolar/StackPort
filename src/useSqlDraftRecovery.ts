import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isSqlDraftDirty, sqlTabTitle, type SqlDocument, type SqlTabSet } from "./SqlTabs";

export type SqlRecoveryDraft = {
  id: string; project_id: string; profile_id: string; project_name: string; profile_name: string;
  title: string; document: SqlDocument;
};
type SqlRecoveryRecord = { supported: boolean; revision: number; enabled: boolean; drafts: SqlRecoveryDraft[] };
type SqlRecoveryWrite = { status: "saved" | "conflict"; revision: number };
type RecoveryPayload = { enabled: boolean; drafts: SqlRecoveryDraft[] };

export function useSqlDraftRecovery(desktop: boolean, groups: Record<string, SqlTabSet>) {
  const [owner] = useState(() => desktop ? crypto.randomUUID() : "");
  const [supported, setSupported] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [pending, setPending] = useState<SqlRecoveryDraft[]>([]);
  const [error, setError] = useState("");
  const opened = useMemo(() => new Set(Object.values(groups).flatMap(group => group.tabs.flatMap(tab =>
    tab.recoverySourceId ? [tab.recoverySourceId] : []))), [groups]);
  const live = useMemo(() => enabled ? Object.values(groups).flatMap(group => group.tabs.filter(isSqlDraftDirty).map(tab => ({
    id: tab.recoverySourceId ?? `${owner}/${tab.id}`, project_id: tab.projectId, profile_id: tab.profileId,
    project_name: tab.projectName, profile_name: tab.profileName, title: tab.recoveryTitle ?? sqlTabTitle(tab), document: tab.document,
  }))) : [], [enabled, groups, owner]);
  const current = useRef({ enabled, pending, live, opened });
  current.current = { enabled, pending, live, opened };
  const revision = useRef<number | null>(null);
  const saved = useRef("");
  const blocked = useRef("");
  const closing = useRef<"keep" | "discard" | null>(null);
  const inFlight = useRef<Promise<void> | null>(null);

  const adopt = useCallback((record: SqlRecoveryRecord) => {
    revision.current = record.supported ? record.revision : null;
    blocked.current = "";
    saved.current = JSON.stringify({ enabled: record.enabled, drafts: record.drafts });
    setSupported(record.supported);
    setEnabled(record.enabled);
    setPending(record.drafts.filter(item => !item.id.startsWith(`${owner}/`)));
    setError("");
  }, [owner]);

  useEffect(() => {
    if (!desktop) return;
    let ready = true;
    void invoke<SqlRecoveryRecord>("get_sql_recovery").then(record => { if (ready) adopt(record); })
      .catch(cause => { if (ready) setError(String(cause)); });
    return () => { ready = false; };
  }, [desktop, adopt]);

  const flush = useCallback(() => {
    if (inFlight.current) return inFlight.current;
    if (revision.current === null) return Promise.resolve();
    async function save() {
      for (;;) {
        const { enabled, pending, live, opened } = current.current;
        const active = closing.current === "discard" ? [] : live;
        const exclude = closing.current === "discard" ? opened : new Set(active.map(item => item.id));
        const value: RecoveryPayload = { enabled, drafts: [...pending.filter(item => !exclude.has(item.id)), ...active] };
        const key = JSON.stringify(value);
        if (key === saved.current) return;
        if (blocked.current) throw new Error(blocked.current);
        const result = await invoke<SqlRecoveryWrite>("save_sql_recovery", { expectedRevision: revision.current, ...value });
        if (result.status === "conflict") throw new Error("다른 창에서 SQL 복구 목록을 저장했습니다. 복구 창에서 다시 불러오세요.");
        revision.current = result.revision;
        saved.current = key;
      }
    }
    inFlight.current = save().catch(cause => {
      blocked.current = cause instanceof Error ? cause.message : String(cause);
      setError(blocked.current);
      throw new Error(blocked.current);
    }).finally(() => { inFlight.current = null; });
    return inFlight.current;
  }, []);

  useEffect(() => {
    if (!supported || blocked.current) return;
    const timer = window.setTimeout(() => void flush().catch(() => {}), 600);
    return () => window.clearTimeout(timer);
  }, [supported, enabled, pending, live, flush]);

  const close = useCallback((keep: boolean) => {
    closing.current = keep ? "keep" : "discard";
    return flush();
  }, [flush]);
  const cancelClose = useCallback(() => { closing.current = null; }, []);

  async function reload() {
    await inFlight.current?.catch(() => {});
    try { adopt(await invoke<SqlRecoveryRecord>("get_sql_recovery")); }
    catch (cause) { setError(String(cause)); }
  }

  function remove(id: string) {
    setPending(items => items.filter(item => item.id !== id));
  }

  return { supported, enabled, setEnabled, pending: pending.filter(item => !opened.has(item.id)), error, reload, remove, close, cancelClose };
}

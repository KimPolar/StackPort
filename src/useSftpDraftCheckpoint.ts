import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type SftpRecoveryRef = { id: string; stamp: string };
export type SftpRecoverySource = {
  target: string;
  path: string;
  parent: string;
  location: string;
  endpoint: number[];
  digest: number[];
  line_ending: "lf" | "crlf";
  bom: boolean;
};
export type SftpRecoveryContent = { source: SftpRecoverySource; text: string };
export type SftpRecoveryStatus = { supported: boolean; enabled: boolean; count: number };
export type SftpRecoveryEntry = SftpRecoveryRef & { target: string; path: string; saved_at: number };

export const emptySftpRecoveryStatus: SftpRecoveryStatus = { supported: false, enabled: false, count: 0 };

export function discardSftpRecovery(entry: SftpRecoveryRef) {
  return invoke<boolean>("discard_sftp_recovery", { id: entry.id, stamp: entry.stamp });
}

export function useSftpDraftCheckpoint(id: string | undefined, source: SftpRecoverySource | undefined,
  text: string, baseline: string | undefined, restoredText: string | undefined, enabled: boolean) {
  const [error, setError] = useState("");
  const saved = useRef<{ text: string; stamp: string } | null>(null);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const closing = useRef(false);

  const schedule = useCallback(<T,>(operation: () => Promise<T>) => {
    const next = queue.current.then(operation);
    queue.current = next.catch(() => {});
    return next;
  }, []);

  const remove = useCallback(async () => {
    if (id && saved.current) {
      await discardSftpRecovery({ id, stamp: saved.current.stamp });
      saved.current = null;
    }
  }, [id]);

  const write = useCallback(async (value: string, force = false) => {
    if (!id || !source) return false;
    if (!force && saved.current?.text === value) return true;
    const stamp = await invoke<string | null>("save_sftp_recovery", { id, content: { source, text: value } });
    if (!stamp) return false;
    saved.current = { text: value, stamp };
    return true;
  }, [id, source]);

  useEffect(() => {
    if (!enabled || !id || !source) return;
    let active = true;
    const timeout = window.setTimeout(() => {
      void schedule(async () => {
        if (!active || closing.current) return;
        try {
          if (text === baseline || text === restoredText) await remove();
          else if (!await write(text)) throw new Error("SFTP 초안 자동 복구 설정이 꺼졌습니다.");
          if (active) setError("");
        } catch (cause) {
          if (active) setError(String(cause));
        }
      });
    }, 600);
    return () => { active = false; window.clearTimeout(timeout); };
  }, [id, source, text, baseline, restoredText, enabled, remove, schedule, write]);

  function finish(keep: boolean, restored?: SftpRecoveryRef) {
    closing.current = true;
    return schedule(async () => {
      if (keep) {
        if (!await write(text, true)) throw new Error("SFTP 초안을 자동 보관할 수 없습니다. 로컬에 초안을 저장하세요.");
      } else {
        await remove();
      }
      if (restored) await discardSftpRecovery(restored);
    }).catch(cause => {
      closing.current = false;
      throw cause;
    });
  }

  return { error, finish };
}

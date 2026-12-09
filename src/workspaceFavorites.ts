import { invoke } from "@tauri-apps/api/core";
import { createContext, useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import type { BackupPlanEngine } from "./backupPlanTarget";
import type { FolderEngine } from "./DatabaseFolderDialog";
import type { RelationalEngine } from "./catalogPalette";
import type { QueryPresetShortcut } from "./tableQueryShortcuts";
import type { FileEncoding } from "./structuredFilePreview";

export type FavoriteScope = "personal" | "project";
export const favoriteScopeNames: Record<FavoriteScope, string> = { personal: "개인", project: "프로젝트" };
export type PostgresFavorite = { kind: "postgres_object"; profile_id: string; schema_name: string; object_name: string };
export type NetworkObjectFavorite = { profile_id: string; schema_name: string; object_name: string } &
  ({ kind: "mysql_object" | "mongodb_object" } | { kind: "native_relational_object"; engine: RelationalEngine });
export type TaskFavoriteTarget = { kind: "backup_plan"; profile_id: string } | { kind: "backup_batch_template"; template_id: string };
export type TaskFavoriteDetails = { name: string; engine: BackupPlanEngine | null; revision?: number };
export type SqlScriptFavorite = { kind: "sql_script"; script_id: string };
export type SqlScriptFavoriteDetails = { name: string; profile_id: string; profile_name: string;
  engine: "sqlite" | "postgres" | "mysql" | RelationalEngine };
export type FavoriteTarget = { kind: FolderEngine | "ssh"; profile_id: string }
  | { kind: "sqlite_object"; profile_id: string; object_name: string } | PostgresFavorite | NetworkObjectFavorite
  | { kind: "database_folder"; folder_id: string } | { kind: "sql_template"; template_id: string }
  | { kind: "query_preset"; preset_id: string } | SqlScriptFavorite | TaskFavoriteTarget;
type Favorite = { scope: FavoriteScope; target: FavoriteTarget; detail?: TaskFavoriteDetails; query_preset?: QueryPresetShortcut;
  sql_script?: SqlScriptFavoriteDetails };
type Snapshot = { projectId: string; items: Favorite[] };

export function favoriteKey(target: FavoriteTarget) {
  if (target.kind === "database_folder") return JSON.stringify([target.kind, target.folder_id]);
  if ("template_id" in target) return JSON.stringify([target.kind, target.template_id]);
  if (target.kind === "query_preset") return JSON.stringify([target.kind, target.preset_id]);
  if (target.kind === "sql_script") return JSON.stringify([target.kind, target.script_id]);
  return JSON.stringify([target.kind, target.profile_id, "schema_name" in target ? target.schema_name : "",
    "object_name" in target ? target.object_name : ""]);
}

export function workspaceTargetCommandId(target: FavoriteTarget) {
  return `target:${favoriteKey(target)}`;
}

export function useWorkspaceFavorites(projectId: string, desktop: boolean, onTemplateChanged: () => void) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [error, setError] = useState<{ projectId: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const generation = useRef(0);
  const active = useRef(projectId);
  active.current = projectId;

  const refresh = useCallback(async () => {
    if (!desktop || !projectId || active.current !== projectId) return;
    const ticket = ++generation.current;
    try {
      const items = await invoke<Favorite[]>("list_workspace_favorites", { projectId });
      if (active.current === projectId && ticket === generation.current) {
        setSnapshot({ projectId, items });
        setError(null);
      }
    } catch (reason) {
      if (active.current === projectId && ticket === generation.current) setError({ projectId, message: String(reason) });
    }
  }, [desktop, projectId]);

  useEffect(() => {
    setSnapshot(null);
    setError(null);
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { generation.current++; window.removeEventListener("focus", refresh); };
  }, [refresh]);

  async function mutate(operation: () => Promise<void>) {
    if (pending.current || !desktop || !projectId || snapshot?.projectId !== projectId) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
      await refresh();
    } catch (reason) {
      if (active.current === projectId) setError({ projectId, message: String(reason) });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function change(scope: FavoriteScope, target: FavoriteTarget, present: boolean, sessionId?: string) {
    return mutate(async () => {
      await invoke("set_workspace_favorite", { projectId, scope, target, present, sessionId });
      if (target.kind === "sql_template" && scope === "project") onTemplateChanged();
    });
  }

  function pinSqlScript(scope: FavoriteScope, profileId: string, path: string, encoding: FileEncoding) {
    return mutate(() => invoke("pin_sql_script", { projectId, profileId, path, encoding, scope }));
  }

  return {
    items: snapshot?.projectId === projectId ? snapshot.items : [],
    ready: snapshot?.projectId === projectId,
    error: error?.projectId === projectId ? error.message : "",
    busy, refresh, change, pinSqlScript,
  };
}

export type WorkspaceFavorites = ReturnType<typeof useWorkspaceFavorites>;
export const WorkspaceFavoriteContext = createContext<{ projectId: string; scope: FavoriteScope; favorites: WorkspaceFavorites } | null>(null);

export function useOpenNetworkFavorite<T>({ target, sessionId, onOpen, onError, onHandled }: {
  target: NetworkObjectFavorite | null; sessionId: string | undefined;
  onOpen: (database: string, object: T) => void; onError: (error: string) => void;
  onHandled: (target: NetworkObjectFavorite, opened?: boolean) => void;
}) {
  const opened = useEffectEvent(onOpen);
  const failed = useEffectEvent(onError);
  const handled = useEffectEvent(onHandled);
  useEffect(() => {
    if (!target || !sessionId) return;
    let live = true;
    const namespace = target.kind === "native_relational_object" ? { schema: target.schema_name } : { database: target.schema_name };
    const command = target.kind === "native_relational_object" ? `${target.engine}_resolve_catalog_object`
      : target.kind === "mysql_object" ? "resolve_mysql_catalog_object" : "resolve_mongo_catalog_collection";
    void invoke<T>(command, { id: sessionId, profileId: target.profile_id, ...namespace, name: target.object_name })
      .then(object => {
        if (!live) return;
        opened(target.schema_name, object);
        handled(target, true);
      })
      .catch(reason => {
        if (!live) return;
        failed(String(reason));
        handled(target);
      });
    return () => { live = false; };
  }, [target, sessionId]);
}

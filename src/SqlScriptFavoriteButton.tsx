import { useContext, useMemo } from "react";
import { Star } from "lucide-react";
import type { SqlDraft } from "./SqlTabs";
import { useNativeRead } from "./usePostgresRead";
import { favoriteScopeNames, WorkspaceFavoriteContext } from "./workspaceFavorites";

export function SqlScriptFavoriteButton({ draft }: { draft: SqlDraft }) {
  const context = useContext(WorkspaceFavoriteContext);
  const { savedPath: path, projectId, profileId } = draft;
  const name = path.split(/[/\\]/).at(-1);
  const items = context?.favorites.items;
  const matches = items?.flatMap(item => item.target.kind === "sql_script" &&
    item.sql_script?.profile_id === profileId && item.sql_script.name === name ? [item.target.script_id] : []).join(",");
  const args = useMemo(() => matches && path && projectId === context?.projectId ? { projectId, profileId, path } : null,
    [matches, context?.projectId, projectId, profileId, path]);
  const reference = useNativeRead<string | null>("sql_script_favorite_id", args);
  if (!path || !context || context.projectId !== projectId) return null;
  const { scope, favorites } = context;
  const id = reference.data;
  const pressed = !!id && favorites.items.some(item => item.scope === scope && item.target.kind === "sql_script" && item.target.script_id === id);
  const label = favoriteScopeNames[scope] + " 즐겨찾기";
  return <>
    <button type="button" className="secondary small" disabled={!favorites.ready || favorites.busy || (!!args && reference.loading)}
      aria-label={`${name} ${label}`} aria-pressed={pressed}
      onClick={() => pressed && id ? void favorites.change(scope, { kind: "sql_script", script_id: id }, false)
        : void favorites.pinSqlScript(scope, profileId, path, draft.document.encoding)}>
      <Star size={14} fill={pressed ? "currentColor" : "none"} aria-hidden /> {label}
    </button>
    {(favorites.error || reference.error) && <p className="form-error" role="alert">{favorites.error || reference.error}</p>}
  </>;
}

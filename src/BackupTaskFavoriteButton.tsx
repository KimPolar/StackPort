import { useContext } from "react";
import { Star } from "lucide-react";
import { favoriteKey, favoriteScopeNames, WorkspaceFavoriteContext, type TaskFavoriteTarget } from "./workspaceFavorites";

export function BackupTaskFavoriteButton({ target, name, projectId }: { target: TaskFavoriteTarget; name: string; projectId?: string }) {
  const context = useContext(WorkspaceFavoriteContext);
  if (!context?.projectId || (projectId && projectId !== context.projectId)) return null;
  const { scope, favorites } = context;
  const pressed = favorites.items.some(item => item.scope === scope && favoriteKey(item.target) === favoriteKey(target));
  const label = `${favoriteScopeNames[scope]} 즐겨찾기`;
  return <>
    <button type="button" className="secondary small" disabled={!favorites.ready || favorites.busy} aria-pressed={pressed}
      aria-label={`${name} ${label}`} onClick={() => void favorites.change(scope, target, !pressed)}>
      <Star size={14} fill={pressed ? "currentColor" : "none"} aria-hidden /> {label}
    </button>
    {favorites.error && <p className="form-error" role="alert">{favorites.error}</p>}
  </>;
}

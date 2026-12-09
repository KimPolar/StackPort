import { Star } from "lucide-react";
import { favoriteKey, favoriteScopeNames, type FavoriteScope, type NetworkObjectFavorite, type WorkspaceFavorites } from "./workspaceFavorites";
import { WorkspaceGroupButton } from "./WorkspaceGroups";

export function ObjectFavoriteButton({ target, sessionId, scope, favorites }: {
  target: NetworkObjectFavorite; sessionId: string; scope: FavoriteScope; favorites: WorkspaceFavorites;
}) {
  const pressed = favorites.items.some(item => item.scope === scope && favoriteKey(item.target) === favoriteKey(target));
  const name = `${target.schema_name}.${target.object_name}`;
  const label = `${name} ${favoriteScopeNames[scope]} 즐겨찾기`;
  return <><button type="button" className="icon-button" aria-label={label} title={label} aria-pressed={pressed}
    disabled={!favorites.ready || favorites.busy} onClick={() => void favorites.change(scope, target, !pressed, sessionId)}>
    <Star size={15} fill={pressed ? "currentColor" : "none"} aria-hidden />
  </button><WorkspaceGroupButton target={target} name={name} sessionId={sessionId} /></>;
}

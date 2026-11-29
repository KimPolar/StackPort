import { createContext } from "react";
import type { TableQueryTarget } from "./TableQueryPresetsDialog";

export type QueryPresetShortcut = {
  id: string;
  name: string;
  profile_name: string;
  target: TableQueryTarget;
  revision: number;
};

export const QueryPresetRequestContext = createContext<{
  shortcut: QueryPresetShortcut;
  handled: () => void;
} | null>(null);

export function queryPresetDescription({ profile_name, target }: QueryPresetShortcut) {
  const object = target.engine === "sqlite" ? target.object : `${target.schema}.${target.object}`;
  return `${profile_name} · ${object}`;
}

export function matchesQueryPresetTarget(left: TableQueryTarget, right: TableQueryTarget) {
  if (left.engine !== right.engine || left.profile_id !== right.profile_id || left.object !== right.object) return false;
  if (left.engine === "sqlite" || right.engine === "sqlite") return true;
  return left.revision === right.revision && left.schema === right.schema;
}

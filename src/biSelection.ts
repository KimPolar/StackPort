export type ChartSelection = { id: number; keys: Set<string>; anchor: string };

export function selectPoint(
  current: ChartSelection | null, id: number, ordered: readonly string[], key: string,
  additive: boolean, extend: boolean,
): ChartSelection | null {
  const end = ordered.indexOf(key);
  const previous = current?.id === id ? current : null;
  if (end < 0 && !previous) return current;

  // A refresh can reorder groups or remove some of the selected points.
  const visible = new Set(ordered);
  const keys = new Set<string>();
  previous?.keys.forEach(item => { if (visible.has(item)) keys.add(item); });
  const anchor = previous && keys.has(previous.anchor) ? previous.anchor : undefined;
  if (end < 0 || (additive && !extend && keys.delete(key))) {
    if (!keys.size) return null;
    return { id, keys, anchor: anchor !== undefined && keys.has(anchor) ? anchor : [...keys].at(-1)! };
  }
  if (extend) {
    const start = anchor === undefined ? end : ordered.indexOf(anchor);
    if (!additive) keys.clear();
    for (let i = Math.min(start, end); i <= Math.max(start, end); i++) keys.add(ordered[i]);
    return { id, keys, anchor: anchor ?? key };
  }
  if (!additive) {
    if (keys.size === 1 && keys.has(key)) return null;
    keys.clear();
  }
  keys.add(key);
  return { id, keys, anchor: key };
}

type PinnedTab = { id: string; pinned: boolean };

export function movePinnedTab<T extends PinnedTab>(tabs: T[], id: string, destination: string) {
  const from = tabs.findIndex(item => item.id === id);
  const to = tabs.findIndex(item => item.id === destination);
  if (from < 0 || to < 0 || from === to || tabs[from].pinned !== tabs[to].pinned) return tabs;
  const next = [...tabs];
  const [tab] = next.splice(from, 1);
  next.splice(to, 0, tab);
  return next;
}

export function togglePinnedTab<T extends PinnedTab>(tabs: T[], id: string) {
  const tab = tabs.find(item => item.id === id);
  if (!tab) return tabs;
  const remaining = tabs.filter(item => item.id !== id);
  const firstUnpinned = remaining.findIndex(item => !item.pinned);
  remaining.splice(firstUnpinned < 0 ? remaining.length : firstUnpinned, 0, { ...tab, pinned: !tab.pinned });
  return remaining;
}

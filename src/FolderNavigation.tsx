import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, Folder, FolderOpen } from "lucide-react";
import { displayFilePath } from "./fileBrowse";
import { folderRows, type FolderOutline, type FolderRow } from "./folderOutline";
import "./folder-navigation.css";

export type BranchStatus = { location: string; error?: string };

function RootPath({ name }: { name: string }) {
  const last = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\"));
  if (last <= 0 || last === name.length - 1) return <span className="folder-navigation-name" title={name}>{name}</span>;
  return <span className="folder-navigation-name folder-navigation-root" title={name}>
    <span>{name.slice(0, last)}</span><span>{name.slice(last)}</span>
  </span>;
}

export function FolderNavigation({ label, outline, current, hidden, busy, status, onToggle, onOpen, onDismiss }: {
  label: string; outline: FolderOutline; current: string; hidden: boolean; busy: boolean; status: BranchStatus | null;
  onToggle: (row: FolderRow) => void; onOpen: (location: string) => void; onDismiss: () => void;
}) {
  const tree = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(current);
  const rows = useMemo(() => folderRows(outline, hidden), [outline, hidden]);
  const tabStop = rows.find(row => row.location === focused) ?? rows.find(row => row.location === current) ?? rows[0];

  useLayoutEffect(() => {
    setFocused(current);
    const container = tree.current;
    const selected = container?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!container || !selected) return;
    const area = container.getBoundingClientRect();
    const item = selected.getBoundingClientRect();
    if (item.top < area.top) container.scrollTop += item.top - area.top;
    if (item.bottom > area.bottom) container.scrollTop += item.bottom - area.bottom;
  }, [current]);

  function focus(index: number) {
    const item = tree.current?.querySelectorAll<HTMLElement>('[role="treeitem"]')[index];
    item?.focus({ preventScroll: true });
    item?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  function keyDown(event: KeyboardEvent, row: FolderRow, index: number) {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    switch (event.key) {
      case "Home": focus(0); break;
      case "End": focus(rows.length - 1); break;
      case "ArrowUp": focus(index - 1); break;
      case "ArrowDown": focus(index + 1); break;
      case "ArrowLeft":
        if (row.expanded) onToggle(row);
        else if (row.parent) focus(rows.findIndex(item => item.location === row.parent));
        break;
      case "ArrowRight":
        if (!row.expanded) onToggle(row);
        else if (rows[index + 1]?.parent === row.location) focus(index + 1);
        break;
      case "Enter": onOpen(row.location); break;
      case " ": onToggle(row); break;
      case "Escape": onDismiss(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <div ref={tree} className="folder-navigation" role="tree" aria-label={label}
    onDragOver={event => { event.stopPropagation(); event.preventDefault(); event.dataTransfer.dropEffect = "none"; }}
    onDrop={event => { event.stopPropagation(); event.preventDefault(); }}>
    {rows.map((row, index) => {
      const selected = current === row.location;
      const name = row.parent === null ? displayFilePath(row.name) : row.name;
      const request = status?.location === row.location ? status : null;
      const Chevron = row.expanded ? ChevronDown : ChevronRight;
      const Icon = row.expanded || selected ? FolderOpen : Folder;
      return <div key={row.location} role="none" style={{ paddingInlineStart: Math.min(row.level - 1, 9) * 14 }}>
        <div role="treeitem" aria-label={name} aria-level={row.level} aria-selected={selected}
          aria-expanded={row.expanded} aria-disabled={busy} tabIndex={row === tabStop ? 0 : -1}
          onFocus={() => setFocused(row.location)} onKeyDown={event => keyDown(event, row, index)}
          onClick={() => onOpen(row.location)}>
          <span data-disclosure="" aria-hidden title={row.expanded ? "접기" : "펼치기"}
            onClick={event => { event.stopPropagation(); onToggle(row); }}><Chevron size={14} /></span>
          <Icon size={14} aria-hidden />
          {row.parent === null ? <RootPath name={name} /> : <span className="folder-navigation-name" title={name}>{name}</span>}
        </div>
        {request && <p role={request.error ? "alert" : "status"}>{request.error ?? "읽는 중…"}</p>}
        {row.empty && <p>하위 폴더 없음</p>}
        {row.truncated && <p>목록 일부만 표시됩니다.</p>}
      </div>;
    })}
  </div>;
}

import { useId, useRef, useState, type KeyboardEvent } from "react";
import { Keyboard, Pencil, RotateCcw, Search, X } from "lucide-react";
import { Dialog } from "./Dialog";
import { shortcutReference, type ShortcutGuide } from "./shortcutReference";
import {
  actionIds, defaultShortcuts, shortcutActions, shortcutKeys, shortcutMatches, shortcutProblem,
  type ShortcutAction, type ShortcutMap,
} from "./workspaceShortcuts";
import "./keyboardShortcuts.css";

type Row = ShortcutGuide & { action?: ShortcutAction };

export function KeyboardShortcutsDialog({ bindings, desktop, onSave, onClose }: {
  bindings: ShortcutMap; desktop: boolean; onSave: (value: ShortcutMap) => boolean; onClose: () => void;
}) {
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const statusId = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [draft, setDraft] = useState(bindings);
  const [editing, setEditing] = useState<ShortcutAction | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const rows: Row[] = [
    ...actionIds.map(action => ({ ...shortcutActions[action], action, keys: draft[action] })),
    ...shortcutReference,
  ];
  const groups = new Map<string, Row[]>();
  const choices = new Set<string>();
  let count = 0;
  let editable = 0;
  for (const row of rows) {
    if (row.desktop && !desktop) continue;
    choices.add(row.group);
    if (filter === "editable" && !row.action) continue;
    if (filter === "changed" && (!row.action || draft[row.action] === defaultShortcuts[row.action])) continue;
    if (!["all", "editable", "changed", row.group].includes(filter)) continue;
    if (!shortcutMatches(query, row.title, row.group, row.keys || "미지정", row.context, row.keywords,
        row.action ? defaultShortcuts[row.action] : undefined)) continue;
    if (!groups.has(row.group)) groups.set(row.group, []);
    groups.get(row.group)!.push(row);
    if (row.action) editable++;
    count++;
  }

  function endCapture() {
    setEditing(null);
    setError("");
    setNotice("");
  }
  function assign(id: ShortcutAction, keys: string) {
    const problem = shortcutProblem(draft, id, keys);
    if (problem) { setError(problem); return; }
    setDraft(current => ({ ...current, [id]: keys }));
    endCapture();
    setNotice(shortcutActions[id].title + (keys ? " · " + keys + " 지정" : " · 단축키 해제"));
  }
  function capture(event: KeyboardEvent<HTMLButtonElement>, id: ShortcutAction) {
    if (editing !== id || event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && !event.ctrlKey && !event.metaKey) return;
    const keys = shortcutKeys(event.nativeEvent);
    event.preventDefault();
    event.stopPropagation();
    if (!keys || event.repeat) return;
    if (keys === "Escape") { endCapture(); return; }
    if (event.metaKey) { setError("Windows 키 대신 Ctrl 키를 사용하세요."); return; }
    assign(id, keys);
  }
  function scrollToStart() {
    endCapture();
    if (list.current) list.current.scrollTop = 0;
  }
  function save() {
    if (!onSave(draft)) setError("단축키를 저장하지 못했습니다. 기존 설정을 유지합니다.");
  }
  const dirty = actionIds.some(id => draft[id] !== bindings[id]);
  const custom = actionIds.some(id => draft[id] !== defaultShortcuts[id]);
  return <Dialog title="키보드 단축키" className="shortcut-dialog" busy={false} initialFocus={search}
    interceptEscape onClose={editing ? endCapture : onClose}>
    <div className="shortcut-filter">
      <label><Search size={16} aria-hidden />
        <input ref={search} type="search" autoComplete="off" spellCheck={false} aria-label="단축키 검색"
          value={query} placeholder="기능 이름 또는 키 조합 검색" onChange={event => {
            setQuery(event.currentTarget.value); scrollToStart();
          }} />
      </label>
      <select aria-label="단축키 범위" value={filter} onChange={event => {
        setFilter(event.currentTarget.value); scrollToStart();
      }}>
        <option value="all">전체 항목</option>
        <option value="editable">변경 가능</option>
        <option value="changed">변경한 항목</option>
        <optgroup label="기능별">{Array.from(choices, group => <option key={group}>{group}</option>)}</optgroup>
      </select>
    </div>
    <div className="shortcut-list" ref={list}>
      {!count && <div className="shortcut-empty">
        <Keyboard size={26} aria-hidden />
        <strong>{!query && filter === "changed" ? "변경한 단축키가 없습니다." : "일치하는 단축키가 없습니다."}</strong>
        <button type="button" className="secondary small" onClick={() => {
          setQuery(""); setFilter("all"); scrollToStart(); search.current?.focus();
        }}>전체 보기</button>
      </div>}
      {Array.from(groups, ([group, items]) => <section key={group} aria-label={group}>
        <h3>{group}<span>{items.length}</span></h3>
        <ul>{items.map(({ title, keys, context, action }) => {
          const recording = action === editing;
          const changed = action && defaultShortcuts[action] !== keys;
          const label = title.endsWith("단축키") ? title : title + " 단축키";
          return <li key={title} data-editing={recording || undefined}>
            <div className="shortcut-description">
              <strong>{title}</strong>
              <span>{context}</span>
            </div>
            {action ? <div className="shortcut-buttons">
              <button type="button" className="shortcut-bind" aria-label={label + " 변경"}
                aria-pressed={recording} aria-describedby={recording ? statusId : undefined}
                aria-description={keys || "미지정"} title={recording ? "입력 취소" : "새 키 조합 입력"}
                onClick={() => { endCapture(); if (!recording) setEditing(action); }}
                onBlur={() => { if (recording) endCapture(); }}
                onKeyDown={event => capture(event, action)}>
                {recording ? <><Keyboard size={14} aria-hidden /> 키 입력 대기</> :
                  <>{keys ? <kbd>{keys}</kbd> : <span>미지정</span>}<Pencil size={12} aria-hidden /></>}
              </button>
              <button type="button" className="icon-button" title="단축키 해제" aria-label={label + " 해제"}
                disabled={!keys} onClick={() => assign(action, "")}><X size={14} aria-hidden /></button>
              <button type="button" className="icon-button" title={"기본값 복원 · " + (defaultShortcuts[action] || "미지정")}
                aria-label={title + " 기본값 복원"} disabled={!changed} onClick={() => assign(action, defaultShortcuts[action])}>
                <RotateCcw size={14} aria-hidden />
              </button>
            </div> : <kbd className="shortcut-fixed">{keys}</kbd>}
          </li>;
        })}</ul>
      </section>)}
    </div>
    <div id={statusId} className="shortcut-status">
      {error ? <span role="alert">{error}</span> : <span role="status">{editing
        ? "새 키 조합을 누르세요. Esc로 입력을 취소합니다."
        : notice || (count + "개 항목" + (editable ? " · " + editable + "개 변경 가능" : count ? " · 고정 단축키" : ""))}</span>}
    </div>
    <div className="shortcut-footer">
      <button type="button" className="secondary small" disabled={!custom} onClick={() => {
        endCapture(); setDraft(defaultShortcuts); setNotice("저장하면 모든 단축키가 기본값으로 돌아갑니다.");
      }}><RotateCcw size={14} aria-hidden /> 전체 초기화</button>
      <button type="button" className="secondary" onClick={onClose}>취소</button>
      <button type="button" className="primary" disabled={!dirty} onClick={save}>저장</button>
    </div>
  </Dialog>;
}

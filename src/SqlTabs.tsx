import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { FileCode2, FileDown, FolderOpen, History, Plus, X } from "lucide-react";
import { CodeTextarea } from "./CodeTextarea";
import { useTabCycle } from "./ShortcutContext";
import type { EditorLanguage } from "./editorSyntax";
import { SqlScriptFavoriteButton } from "./SqlScriptFavoriteButton";
import { fileEncodings, type FileEncoding } from "./structuredFilePreview";
import type { StartSqlHistory } from "./sqlHistory";
import type { ResumeSqlTabSet } from "./WorkspaceResume";

export type SqlDocument = { text: string; line_ending: "lf" | "crlf"; bom: boolean; encoding: FileEncoding };
export type SqlTarget = { profileId: string; projectId: string; projectName: string; profileName: string };
export type SqlDraft = SqlTarget & {
  id: string;
  number: number;
  document: SqlDocument;
  savedText: string;
  savedPath: string;
  templateName?: string;
  awaitingFile?: boolean;
  recoveryTitle?: string;
  recoverySourceId?: string;
};
export type SqlTabSet = { tabs: SqlDraft[]; activeId: string; nextNumber: number };
export type SqlEditorState = {
  tabs: SqlTabSet;
  revealRequest?: number;
  select: (id: string) => void;
  add: (text?: string, templateName?: string) => void;
  close: (draft: SqlDraft) => void;
  edit: (id: string, text: string) => void;
  openFile: () => void;
  reopenFile: (draft: SqlDraft) => void;
  saveFile: (draft: SqlDraft) => void;
  openTemplates: (editor: HTMLTextAreaElement | null) => void;
  openHistory: () => void;
  startHistory: StartSqlHistory;
};
export type SqlTabEditor = {
  tabId: string;
  text: string;
  onTextChange: (text: string) => void;
  reportBusy: (tabId: string, busy: boolean) => void;
  startHistory: StartSqlHistory;
};

export const emptySqlDocument: SqlDocument = { text: "", line_ending: "lf", bom: false, encoding: "utf-8" };
export const emptySqlTabs: SqlTabSet = { tabs: [], activeId: "", nextNumber: 1 };
export const sqlTabTextLimit = 1024 * 1024;
export const sqlTabId = (profileId: string, number: number) => `${profileId}-${number}`;

export function addSqlTab(group: SqlTabSet, target: SqlTarget, document = emptySqlDocument,
  { path = "", templateName }: { path?: string; templateName?: string } = {}): SqlTabSet {
  const number = group.nextNumber;
  const draft = {
    ...target, id: sqlTabId(target.profileId, number), number,
    document, savedText: document.text, savedPath: path, templateName,
  };
  return { tabs: [...group.tabs, draft], activeId: draft.id, nextNumber: number + 1 };
}

export const sqlTabTitle = (draft: SqlDraft) => draft.savedPath.split(/[/\\]/).at(-1) ||
  (draft.recoveryTitle ? `복구 · ${draft.recoveryTitle}` : draft.templateName || `SQL ${draft.number}`);
export const isSqlDraftDirty = (draft: SqlDraft) => Boolean(draft.recoveryTitle) || draft.document.text !== draft.savedText;
export const sqlTabButtonId = (id: string) => `sql-tab-${id}`;
export const sqlTabPanelId = (id: string) => `sql-panel-${id}`;
export const sqlDocumentEditorId = (id: string) => `sql-document-${id}`;

export function saveSqlTabSets(groups: Record<string, SqlTabSet>): ResumeSqlTabSet[] | null {
  const saved = Object.values(groups).flatMap(group => {
    const files = group.tabs.filter(tab => tab.savedPath);
    const first = files[0];
    if (!first) return [];
    return [{
      project_id: first.projectId, profile_id: first.profileId, project_name: first.projectName, profile_name: first.profileName,
      active_number: files.find(tab => tab.id === group.activeId)?.number ?? files.at(-1)?.number ?? first.number,
      tabs: files.map(({ number, savedPath: path, document: { encoding } }) => ({ number, path, encoding })),
    }];
  });
  return saved.length ? saved : null;
}

export function restoreSqlTabSets(saved: ResumeSqlTabSet[] | null): Record<string, SqlTabSet> {
  return Object.fromEntries((saved ?? []).map(group => {
    const target = { projectId: group.project_id, profileId: group.profile_id, projectName: group.project_name, profileName: group.profile_name };
    const tabs = group.tabs.map(({ number, path, encoding }) => ({
      ...target, id: sqlTabId(target.profileId, number), number, document: { ...emptySqlDocument, encoding },
      savedText: "", savedPath: path, awaitingFile: true,
    }));
    return [target.profileId, {
      tabs, activeId: (tabs.find(tab => tab.number === group.active_number) ?? tabs.at(-1))?.id ?? "",
      nextNumber: tabs.reduce((next, tab) => Math.max(next, tab.number + 1), 1),
    }];
  }));
}

export function SqlFileResumePane({ draft, onReopen }: { draft: SqlDraft; onReopen: () => void }) {
  return <div className="sql-file-resume">
    <strong>{sqlTabTitle(draft)}</strong>
    <span>{draft.savedPath}</span>
    <button type="button" className="primary small" aria-haspopup="dialog" onClick={onReopen}>
      <FolderOpen size={14} aria-hidden /> 파일 다시 열기
    </button>
  </div>;
}

export function useSqlScriptReveal(request: number | undefined, editorId: string, reveal: () => void) {
  const revealEditor = useEffectEvent(reveal);
  useEffect(() => {
    if (request === undefined) return;
    revealEditor();
    const frame = requestAnimationFrame(() => document.getElementById(editorId)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [request, editorId]);
}

export function useSqlTabCycle(group: SqlTabSet, select: (id: string) => void, busy: boolean, sqlite = false) {
  return useTabCycle(group.tabs, group.activeId, (draft, target) => {
    const editor = target instanceof HTMLTextAreaElement && !draft.awaitingFile;
    select(draft.id);
    requestAnimationFrame(() => {
      if (document.querySelector("dialog[open]")) return;
      const next = editor ? document.getElementById(sqlite ? "sql-editor" : sqlDocumentEditorId(draft.id)) : null;
      (next ?? document.getElementById(sqlTabButtonId(draft.id)))?.focus();
    });
  }, busy);
}

export function SqlTabStrip({ group, onSelect, onNew, onClose, closeDisabledFor, busy = false }: {
  group: SqlTabSet;
  onSelect: (id: string) => void;
  onNew: () => void;
  onClose: (draft: SqlDraft) => void;
  closeDisabledFor?: string;
  busy?: boolean;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (busy) return;
    const { tabs } = group;
    if (event.key === "Delete") {
      event.preventDefault();
      if (tabs[index].id !== closeDisabledFor) onClose(tabs[index]);
      return;
    }
    const destination = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (destination < 0) return;
    event.preventDefault();
    const id = tabs[destination].id;
    onSelect(id);
    document.getElementById(sqlTabButtonId(id))?.focus();
  }

  return <div className="sql-tab-strip">
    {group.tabs.length > 0 && <div className="sql-tabs" role="tablist" aria-label="SQL 문서">
      {group.tabs.map((draft, index) => {
        const selected = draft.id === group.activeId;
        const dirty = isSqlDraftDirty(draft);
        const title = sqlTabTitle(draft);
        const format = draft.savedPath && !draft.awaitingFile && [fileEncodings[draft.document.encoding], draft.document.line_ending.toUpperCase(),
          draft.document.bom && "BOM"].filter(Boolean).join(" · ");
        return <div className="sql-tab" data-active={selected} key={draft.id}>
          <button type="button" role="tab" id={sqlTabButtonId(draft.id)} aria-label={title}
            aria-controls={sqlTabPanelId(draft.id)} aria-selected={selected} tabIndex={selected ? 0 : -1}
            disabled={busy && !selected}
            aria-description={[dirty && "저장하지 않은 변경", draft.awaitingFile && "파일을 다시 열 수 있음", format, draft.savedPath].filter(Boolean).join(" · ") || undefined}
            title={format ? [draft.savedPath, format].join("\n") : title} onClick={() => onSelect(draft.id)} onKeyDown={event => onKeyDown(event, index)}>
            <FileCode2 size={14} aria-hidden /><span>{title}</span>{dirty && <span className="sql-tab-dirty" aria-hidden />}
          </button>
          <button type="button" className="sql-tab-close" aria-label={`${title} 탭 닫기`} tabIndex={selected ? 0 : -1} disabled={busy || draft.id === closeDisabledFor}
            onClick={() => onClose(draft)}><X size={13} aria-hidden /></button>
        </div>;
      })}
    </div>}
    <button type="button" id="new-sql-tab" className="secondary small sql-tab-new" aria-label="새 SQL 탭" disabled={busy}
      onClick={onNew}><Plus size={14} aria-hidden /> 새 탭</button>
  </div>;
}

export function useSqlTabBusy({ tabId, reportBusy }: SqlTabEditor, busy: boolean) {
  useLayoutEffect(() => { reportBusy(tabId, busy); }, [tabId, reportBusy, busy]);
}

export function SqlWorkspaceTabs({ editor: { tabs, select, add, close, edit, openFile, reopenFile, saveFile, openTemplates, openHistory, startHistory }, render }: {
  editor: SqlEditorState;
  render: (tab: SqlTabEditor) => ReactNode;
}) {
  const [busyTab, setBusyTab] = useState<string | null>(null);
  const reportBusy = useCallback((id: string, busy: boolean) => {
    setBusyTab(current => busy ? id : current === id ? null : current);
  }, []);
  const draft = tabs.tabs.find(item => item.id === tabs.activeId);
  const busy = busyTab !== null;
  const cycle = useSqlTabCycle(tabs, select, busy);
  return <div className="sql-workspace-documents" onKeyDownCapture={cycle} onKeyDown={event => {
    if (!draft || event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s" ||
      !(event.target instanceof HTMLTextAreaElement) || event.target.id !== sqlDocumentEditorId(draft.id)) return;
    event.preventDefault();
    if (!busy) saveFile(draft);
  }}>
    <SqlTabStrip group={tabs} onSelect={select} onNew={() => add()} onClose={close} busy={busy} />
    <div className="sql-file-actions">
      <button type="button" className="secondary small" disabled={busy} onClick={openFile}><FolderOpen size={14} aria-hidden /> SQL 파일 열기</button>
      <button type="button" className="secondary small" title="Ctrl+S" disabled={busy || !draft || draft.awaitingFile}
        onClick={() => draft && saveFile(draft)}><FileDown size={14} aria-hidden /> SQL 파일로 저장</button>
      {draft && !draft.awaitingFile && <SqlScriptFavoriteButton draft={draft} />}
      <button type="button" className="secondary small" disabled={busy} onClick={() => {
        const input = draft && document.getElementById(sqlDocumentEditorId(draft.id));
        openTemplates(input instanceof HTMLTextAreaElement ? input : null);
      }}><FileCode2 size={14} aria-hidden /> SQL 템플릿</button>
      <button type="button" className="secondary small" id={"sql-history-" + tabs.activeId} disabled={busy} onClick={openHistory}><History size={14} aria-hidden /> 최근 SQL</button>
    </div>
    {!draft && <p className="sql-tabs-empty">새 SQL 탭을 만들거나 파일을 여세요.</p>}
    {tabs.tabs.map(item => <div key={item.id} role="tabpanel" id={sqlTabPanelId(item.id)}
      aria-labelledby={sqlTabButtonId(item.id)} hidden={item.id !== tabs.activeId}>
      {item.awaitingFile ? <SqlFileResumePane draft={item} onReopen={() => reopenFile(item)} />
        : render({ tabId: item.id, text: item.document.text, onTextChange: text => edit(item.id, text), reportBusy, startHistory })}
    </div>)}
  </div>;
}

export function OfflineSqlWorkspace({ editor, language }: { editor: SqlEditorState; language: EditorLanguage }) {
  return <section className="results-card offline-sql-workspace" aria-label="오프라인 SQL 편집기">
    <p className="form-note">SQL을 실행하려면 데이터베이스에 연결하세요.</p>
    <SqlWorkspaceTabs editor={editor} render={tab => <OfflineSqlEditor tab={tab} language={language} />} />
  </section>;
}

function OfflineSqlEditor({ tab, language }: { tab: SqlTabEditor; language: EditorLanguage }) {
  const input = useRef<HTMLTextAreaElement>(null);
  return <CodeTextarea editorRef={input} id={sqlDocumentEditorId(tab.tabId)} value={tab.text} language={language}
    aria-label="SQL 쿼리" spellCheck={false} maxLength={sqlTabTextLimit} footer={null}
    onChange={event => tab.onTextChange(event.target.value)} />;
}

export function CloseSqlTabDialog({ draft, onCancel, onDiscard, onSave }: {
  draft: SqlDraft;
  onCancel: () => void;
  onDiscard: () => void;
  onSave: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className="dialog" role="alertdialog" aria-labelledby="sql-tab-close-title"
    aria-describedby="sql-tab-close-description" onClose={onCancel}>
    <div className="dialog-heading">
      <h2 id="sql-tab-close-title">SQL 탭 닫기</h2>
      <button type="button" className="icon-button" aria-label="닫기" onClick={() => dialog.current?.close()}><X size={18} aria-hidden /></button>
    </div>
    <div className="workspace-exit-body">
      <p className="confirm-copy" id="sql-tab-close-description"><strong>{sqlTabTitle(draft)}</strong>에 저장하지 않은 변경이 있습니다.</p>
      <div className="dialog-actions">
        <button type="button" autoFocus className="secondary" onClick={() => dialog.current?.close()}>계속 편집</button>
        <button type="button" className="primary" onClick={onSave}>파일로 저장 후 닫기</button>
        <button type="button" className="danger" onClick={onDiscard}>변경 버리고 닫기</button>
      </div>
    </div>
  </dialog>;
}

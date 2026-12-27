import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowUpRight, History, Search, Table2, X, type LucideIcon } from "lucide-react";
import { matchesWorkspaceSearch, normalizeWorkspaceSearch, workspaceSearchTerms } from "./workspaceSearch";
import { auditOperationNames, auditOutcomeNames, auditSearchTerms, type AuditLocation, type AuditSearchHit } from "./auditSearch";
import { catalogDatabase, catalogPageObjects, catalogSearchRequest, type CatalogObject, type CatalogPage, type CatalogSource } from "./catalogPalette";
import { PostgresPager } from "./PostgresPager";
import { useNativeRead } from "./usePostgresRead";

export type WorkspaceCommand = {
  id: string;
  title: string;
  group: string;
  detail?: string;
  keywords?: string;
  Icon: LucideIcon;
  run: () => void;
};

const resultLimit = 50;

export function CommandPalette({ commands, recent, templateCatalog, queryPresetCatalog, modelCatalog, auditSearch, catalogSearch, onClose, onRun }: {
  commands: WorkspaceCommand[];
  recent: string[];
  templateCatalog?: { loading: boolean; error: string };
  queryPresetCatalog?: { loading: boolean; error: string };
  modelCatalog?: { loading: boolean; error: string };
  auditSearch?: { projectId: string | null; open: (location: AuditLocation) => void };
  catalogSearch?: { source: CatalogSource; name: string; environment: string; open: (object: CatalogObject) => void };
  onClose: () => void;
  onRun: (command: WorkspaceCommand) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLLIElement>(null);
  const [query, setQuery] = useState("");
  const [activeId, setActiveId] = useState<string | null>(null);
  const [requestedCatalog, setRequestedCatalog] = useState<{ source: CatalogSource; term: string; page: number; cursors: string[] } | null>(null);
  const catalogQuery = requestedCatalog && requestedCatalog.source === catalogSearch?.source ? requestedCatalog : null;
  const catalogRequest = useMemo(() => catalogQuery && catalogSearchRequest(catalogQuery.source, catalogQuery.term,
    catalogQuery.page, catalogQuery.cursors[catalogQuery.page] ?? "0"), [catalogQuery]);
  const catalog = useNativeRead<CatalogPage>(catalogRequest?.command ?? "", catalogRequest?.args ?? null);
  const scan = catalog.data && "keys" in catalog.data ? catalog.data : null;
  const nextCursor = scan && catalogQuery && scan.cursor !== "0" && scan.cursor !== catalogQuery.cursors[catalogQuery.page] ? scan.cursor : null;
  const nextCatalogPage = catalog.data && ("has_next" in catalog.data ? catalog.data.has_next : Boolean(nextCursor));
  const catalogEngine = catalogSearch?.source.engine;
  const catalogLabel = catalogEngine === "redis" ? "키" : catalogEngine === "mongo" ? "컬렉션과 뷰" : "테이블과 뷰";
  const catalogTerm = catalogEngine === "redis" ? query : query.trim();
  const auditProject = auditSearch?.projectId;
  const auditRequest = useMemo(() => {
    if (auditProject === undefined) return null;
    const terms = auditSearchTerms(query);
    return terms ? { projectId: auditProject, terms } : null;
  }, [auditProject, query]);
  const [readyRequest, setReadyRequest] = useState<typeof auditRequest>(null);
  useEffect(() => {
    if (!auditRequest) return;
    const timer = window.setTimeout(() => setReadyRequest(auditRequest), 200);
    return () => window.clearTimeout(timer);
  }, [auditRequest]);
  const audit = useNativeRead<AuditSearchHit[]>("search_audit_events", !catalogQuery && readyRequest === auditRequest ? readyRequest : null);
  const searchingAudit = Boolean(auditRequest && (readyRequest !== auditRequest || audit.loading));

  const needle = normalizeWorkspaceSearch(query.trim());
  const terms = workspaceSearchTerms(query);
  const ranked = catalogQuery ? [] : commands.flatMap(command => {
    if (!matchesWorkspaceSearch(terms, command.title, command.group, command.detail, command.keywords)) return [];
    const title = normalizeWorkspaceSearch(command.title);
    const match = !needle ? 0 : title === needle ? 3 : title.startsWith(needle) ? 2 : title.includes(needle) ? 1 : 0;
    const recentIndex = recent.indexOf(command.id);
    return [{ command, match, recency: recentIndex >= 0 ? recent.length - recentIndex : 0 }];
  }).sort((left, right) => right.match - left.match || right.recency - left.recency);
  if (auditSearch) for (const event of audit.data ?? []) ranked.push({
    match: 0, recency: 0,
    command: {
      id: `audit:${event.id}`, title: auditOperationNames[event.operation] ?? event.operation, group: "감사 기록", Icon: History,
      detail: [auditOutcomeNames[event.outcome] ?? event.outcome, event.environment, event.workspace_wide ? "작업 공간" : "프로젝트",
        new Date(event.occurred_at).toLocaleString("ko-KR")].filter(Boolean).join(" · "),
      run: () => auditSearch.open({ id: event.id, sequence: event.sequence }),
    },
  });
  if (catalogSearch && catalogQuery && catalog.data) for (const object of catalogPageObjects(catalog.data, catalogQuery.source)) ranked.push({
    match: 0, recency: 0,
    command: {
      id: `catalog:${catalogQuery.source.id}:${object.id}`, title: object.name, group: object.label, Icon: Table2,
      detail: `${object.schema} · ${catalogSearch.name}`, run: () => catalogSearch.open(object),
    },
  });
  const results = catalogQuery ? ranked : ranked.slice(0, resultLimit);
  const activeIndex = Math.max(0, results.findIndex(result => result.command.id === activeId));
  const activeCommand = results[activeIndex]?.command;

  useEffect(() => {
    dialog.current?.showModal();
    input.current?.focus();
  }, []);

  useEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [activeCommand?.id, activeIndex]);

  function run(command: WorkspaceCommand) {
    dialog.current?.close();
    if (catalogQuery?.source.engine === "redis") {
      onClose();
      command.run();
    } else onRun(command);
  }

  function selectCatalogPage(request: NonNullable<typeof requestedCatalog>) {
    setRequestedCatalog(request);
    setActiveId(null);
    input.current?.focus();
  }

  function moveCatalogPage(page: number) {
    if (!catalogQuery) return;
    const cursors = page > catalogQuery.page && nextCursor
      ? [...catalogQuery.cursors.slice(0, page), nextCursor] : catalogQuery.cursors;
    selectCatalogPage({ ...catalogQuery, page, cursors });
  }

  function navigate(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || !results.length) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const offset = event.key === "ArrowDown" ? 1 : -1;
      setActiveId(results[(activeIndex + offset + results.length) % results.length].command.id);
    } else if (event.key === "Enter" && activeCommand) {
      event.preventDefault();
      run(activeCommand);
    }
  }

  return <dialog ref={dialog} className="dialog command-palette" aria-labelledby="command-palette-title" onClose={onClose}>
    <div className="dialog-heading">
      <h2 id="command-palette-title">명령 팔레트</h2>
      <button type="button" className="icon-button" aria-label="명령 팔레트 닫기" onClick={() => dialog.current?.close()}><X size={18} aria-hidden /></button>
    </div>
    <div className="command-search">
      <Search size={16} aria-hidden />
      <input ref={input} role="combobox" aria-label="명령 검색" aria-controls="command-results" aria-expanded="true"
        aria-autocomplete="list" aria-activedescendant={activeCommand ? `command-option-${activeIndex}` : undefined}
        placeholder="도구, 연결, DB 객체, SQL 템플릿, 기록 검색" autoComplete="off" spellCheck={false}
        value={query} onChange={event => { setQuery(event.target.value); setRequestedCatalog(null); setActiveId(null); }} onKeyDown={navigate} />
    </div>
    {catalogSearch && catalogTerm && <div className="command-group command-catalog">
      <span>{[catalogSearch.name, catalogDatabase(catalogSearch.source), catalogSearch.environment].filter(Boolean).join(" · ")}</span>
      <button type="button" className="secondary small" disabled={catalog.loading}
        onClick={() => selectCatalogPage({ source: catalogSearch.source, term: catalogTerm, page: 0, cursors: ["0"] })}>
        {catalogEngine === "redis" ? "연결에서 키 검색" : "연결에서 객체 검색"}
      </button>
    </div>}
    {results.length > 0 && <div className="command-group">
      <span>{catalogQuery ? catalogLabel : !needle && results[0].recency > 0 ? "최근 명령부터 표시" : needle ? "검색 결과" : "사용 가능한 명령"}</span>
      <span role="status">{ranked.length > results.length ? `${ranked.length}개 중 ${results.length}개` : `${ranked.length}개`}</span>
    </div>}
    <ul id="command-results" className="command-results" role="listbox" aria-label="검색 결과" aria-busy={catalog.loading}>
      {results.map(({ command }, index) => <li key={command.id} id={`command-option-${index}`} role="option"
        ref={index === activeIndex ? activeOption : undefined} aria-selected={index === activeIndex}
        className="command-option" onMouseDown={event => event.preventDefault()} onClick={() => run(command)}>
        <command.Icon size={16} aria-hidden />
        <div><strong>{command.title}</strong>{command.detail && <small>{command.detail}</small>}</div>
        <span>{command.group}</span>
        {index === activeIndex && <ArrowUpRight className="command-return" size={14} aria-hidden />}
      </li>)}
    </ul>
    {catalogQuery && catalog.data && <PostgresPager label={catalogEngine === "redis" ? "키" : "객체"}
      page={catalogQuery.page} next={Boolean(nextCatalogPage)} change={moveCatalogPage} />}
    {catalog.error && <p className="command-empty" role="alert">연결에서 객체를 검색하지 못했습니다. {catalog.error}</p>}
    {!catalogQuery && templateCatalog?.error && <p className="command-empty" role="alert">SQL 템플릿을 불러오지 못했습니다. {templateCatalog.error}</p>}
    {!catalogQuery && queryPresetCatalog?.error && <p className="command-empty" role="alert">저장된 조회 조건을 불러오지 못했습니다. {queryPresetCatalog.error}</p>}
    {!catalogQuery && modelCatalog?.error && <p className="command-empty" role="alert">데이터 모델 목록을 불러오지 못했습니다.</p>}
    {audit.error && <p className="command-empty" role="alert">감사 기록을 검색하지 못했습니다. {audit.error}</p>}
    {!results.length && !catalog.error && <p className="command-empty" role="status">{catalogQuery
      ? catalog.loading ? "연결에서 검색하는 중…" : catalogEngine === "redis"
        ? nextCursor ? "이 페이지에 일치하는 키가 없습니다. 다음 페이지를 검색할 수 있습니다." : "이 페이지에 일치하는 키가 없습니다."
        : catalogEngine === "mongo" ? "일치하는 컬렉션이나 뷰가 없습니다." : "일치하는 테이블이나 뷰가 없습니다."
      : templateCatalog?.loading || queryPresetCatalog?.loading ? "저장한 쿼리를 불러오는 중…"
      : modelCatalog?.loading ? "데이터 모델을 불러오는 중…"
        : searchingAudit ? "감사 기록을 검색하는 중…" : "일치하는 명령이 없습니다. 다른 검색어를 입력해 보세요."}</p>}
    <div className="command-hints"><span><kbd>↑</kbd> <kbd>↓</kbd> 이동</span><span><kbd>Enter</kbd> 열기</span><span><kbd>Esc</kbd> 닫기</span></div>
  </dialog>;
}

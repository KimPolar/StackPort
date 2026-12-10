import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { relationalObjectLabels, type RelationalCatalogObject } from "./catalogPalette";
import { Dialog } from "./Dialog";
import { PostgresPager } from "./PostgresPager";
import { useNativeRead } from "./usePostgresRead";

export type ObjectSearchField = "name" | "column" | "comment" | "definition";
type ObjectHit = Pick<RelationalCatalogObject, "schema" | "name" | "kind">;
type SearchInput = { schema: string | null; field: ObjectSearchField; kind: ObjectHit["kind"] | null; term: string; page: number };

export function RelationalObjectSearchDialog<T extends ObjectHit>({
  id, title, command, overallScope, currentScope, fixedScope, materializedViews, commentLabel, definition, onOpen, onClose,
}: {
  id: string;
  title: string;
  command: string;
  overallScope: string;
  currentScope?: { name: string; label: string };
  fixedScope?: boolean;
  materializedViews?: boolean;
  commentLabel?: string;
  definition?: { label: string; viewsOnly?: boolean };
  onOpen: (object: T, field: ObjectSearchField) => void;
  onClose: () => void;
}) {
  const [scope, setScope] = useState("");
  const [field, setField] = useState<ObjectSearchField>("name");
  const [kind, setKind] = useState<ObjectHit["kind"] | "">("");
  const [term, setTerm] = useState("");
  const [input, setInput] = useState<SearchInput | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const errorId = useId();
  const args = useMemo(() => input && { id, input }, [id, input]);
  const results = useNativeRead<{ items: T[]; has_next: boolean; incomplete?: boolean }>(command, args);
  const needsTerm = field !== "name" || !kind;

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (results.loading || (needsTerm && !term.trim())) return;
    setInput({ schema: scope || null, field, kind: kind || null, term: term.trim(), page: 0 });
  }

  return <Dialog title={title} className="postgres-search-dialog" onClose={onClose} busy={false} initialFocus={searchInput}>
    <form onSubmit={search} aria-describedby={results.error ? errorId : undefined}>
      {fixedScope ? <p className="form-note">{overallScope}</p> : <label className="field">검색 범위<select value={scope} onChange={event => setScope(event.target.value)}>
        <option value="">{overallScope}</option>
        {currentScope && <option value={currentScope.name}>{currentScope.label}</option>}
      </select></label>}
      <div className="postgres-search-fields">
        <label className="field">검색 기준<select value={field} onChange={event => {
          const next = event.target.value as ObjectSearchField;
          setField(next);
          if (next === "definition" && definition?.viewsOnly && kind === "table") setKind("");
        }}>
          <option value="name">객체 이름</option>
          <option value="column">열 이름</option>
          {commentLabel && <option value="comment">{commentLabel}</option>}
          {definition && <option value="definition">{definition.label}</option>}
        </select></label>
        <label className="field">객체 종류<select value={kind} onChange={event => setKind(event.target.value as typeof kind)}>
          <option value="">모든 종류</option>
          {!(field === "definition" && definition?.viewsOnly) && <option value="table">{relationalObjectLabels.table}</option>}
          <option value="view">{relationalObjectLabels.view}</option>
          {materializedViews && <option value="materialized_view">{relationalObjectLabels.materialized_view}</option>}
        </select></label>
      </div>
      <div className="postgres-search-fields postgres-search-submit">
        <label className="field">검색어<input ref={searchInput} type="search" value={term} required={needsTerm} pattern=".*\S.*"
          maxLength={128} onChange={event => setTerm(event.target.value)} /></label>
        <button type="submit" className="primary" disabled={results.loading}>검색</button>
      </div>
    </form>
    <div className="postgres-object-results" aria-busy={results.loading}>
      {results.loading ? <p className="result-empty" role="status">조회 중…</p> :
        results.error && <p className="form-error mysql-table-note" role="alert" id={errorId}>{results.error}</p>}
      {results.data && input && <>
        {results.data.incomplete && <p className="form-note" role="status">{input.field === "column"
          ? "열 정보를 읽을 수 없는 객체가 있습니다." : "주석을 읽을 수 없는 SQL 정의가 있습니다."}</p>}
        {results.data.items.length ? <ul aria-label="일치하는 객체">
          {results.data.items.map(item => <li key={JSON.stringify([item.schema, item.name, item.kind])}>
            <button type="button" className="secondary" onClick={() => onOpen(item, input.field)}>
              <strong>{item.schema}.{item.name}</strong>
              <small>{relationalObjectLabels[item.kind]}</small>
            </button>
          </li>)}
        </ul> : <p className="form-note" role="status">검색 조건에 맞는 객체가 없습니다.</p>}
      </>}
      {input && !results.loading && <PostgresPager label="검색 결과" page={input.page} next={results.data?.has_next ?? false}
        change={page => setInput({ ...input, page })} />}
    </div>
  </Dialog>;
}

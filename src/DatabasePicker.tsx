import { useRef, useState, type KeyboardEvent } from "react";
import {
  ChevronRight, Database, Layers, HardDrive, KeyRound, Leaf, Link2, Search, Server,
  Snowflake, Table2, X, type LucideIcon,
} from "lucide-react";
import { Dialog } from "./Dialog";
import { databaseEngineLabels } from "./databaseCatalog";
import { folderEngines } from "./DatabaseFolderDialog";
import { defaultPorts } from "./quickConnect";
import { matchesWorkspaceSearch, workspaceSearchTerms } from "./workspaceSearch";
import "./databasePicker.css";

type Engine = keyof typeof folderEngines;
type Descriptor = { Icon: LucideIcon; detail: string; aliases: string };
const engines = {
  sqlite: { Icon: HardDrive, detail: "로컬 파일", aliases: "file sqlite3 에스큐라이트 에스큐엘라이트" },
  postgres: { Icon: Database, detail: "서버", aliases: "pg 포스트그레스 포스트그레SQL 포스트그레에스큐엘" },
  mysql: { Icon: Table2, detail: "서버", aliases: "마이에스큐엘 마이SQL 마리아디비 마리아DB" },
  sqlServer: { Icon: Server, detail: "서버", aliases: "Microsoft MSSQL 엠에스에스큐엘 SQL서버" },
  oracle: { Icon: Layers, detail: "TCPS", aliases: "오라클 SID TCP 1521" },
  snowflake: { Icon: Snowflake, detail: "클라우드 계정", aliases: "스노우플레이크 스노플레이크" },
  mongo: { Icon: Leaf, detail: "연결 URI", aliases: "몽고디비 몽고DB document 문서 mongodb+srv" },
  redis: { Icon: KeyRound, detail: "키·값 저장소", aliases: "레디스 key value rediss" },
} satisfies Record<Engine, Descriptor>;

export function databaseChoices(desktop: boolean, actions: Record<Engine, () => void>) {
  return (Object.keys(engines) as Engine[]).filter(key => desktop || key === "sqlite" || key === "postgres").map(key => {
    const { Icon, aliases, detail } = engines[key];
    const name = key === "oracle" ? "Oracle Database" : databaseEngineLabels[folderEngines[key]];
    const description = key === "sqlite" ? detail : `${detail} · ${defaultPorts[key]}`;
    return { key, Icon, name, description, keywords: [key, name, aliases, description].join(" "), open: actions[key] };
  });
}

export function DatabasePicker({ choices, onQuickConnect, onClose }: {
  choices: ReturnType<typeof databaseChoices>;
  onQuickConnect?: () => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const terms = workspaceSearchTerms(query);
  const results = choices.filter(choice => matchesWorkspaceSearch(terms, choice.keywords));

  function clear() {
    setQuery("");
    search.current?.focus();
  }

  function handleKey(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    if (event.key === "Escape" && query) {
      event.preventDefault();
      clear();
      return;
    }
    if (!results.length || !grid.current) return;
    const buttons = Array.from(grid.current.querySelectorAll("button"));
    if (event.target === search.current) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        buttons[event.key === "ArrowDown" ? 0 : buttons.length - 1].focus();
      } else if (event.key === "Enter" && terms.length && !event.repeat) {
        event.preventDefault();
        buttons[0].click();
      }
      return;
    }
    const index = buttons.findIndex(button => button === event.target);
    if (index < 0) return;
    const columns = buttons[1]?.offsetTop === buttons[0].offsetTop ? 2 : 1;
    let next: number;
    switch (event.key) {
      case "ArrowUp": next = index - columns; break;
      case "ArrowDown": next = index + columns; break;
      case "ArrowLeft": next = index - 1; break;
      case "ArrowRight": next = index + 1; break;
      case "Home": next = 0; break;
      case "End": next = buttons.length - 1; break;
      default: return;
    }
    event.preventDefault();
    if (next < 0) search.current?.focus();
    else buttons[Math.min(next, buttons.length - 1)].focus();
  }

  return <Dialog title="데이터베이스 연결 추가" className="database-picker" busy={false}
    onClose={onClose} initialFocus={search} onKeyDown={handleKey}>
    <div className="database-picker-search">
      <Search size={16} aria-hidden />
      <input type="search" aria-label="데이터베이스 종류 검색" placeholder="DB 이름 또는 포트 검색" autoComplete="off"
        spellCheck={false} ref={search} value={query} onChange={event => setQuery(event.target.value)} />
      {query && <button type="button" className="icon-button" aria-label="검색어 지우기" onClick={clear}><X size={15} aria-hidden /></button>}
    </div>
    <div ref={grid} className="database-picker-grid" role="group" aria-label="데이터베이스 종류" data-searching={!!terms.length}>
      {results.map(({ key, Icon, name, description, open }) =>
        <button type="button" key={key} data-engine={key} aria-label={name} aria-description={description}
          onClick={() => { onClose(); open(); }}>
          <span className="database-picker-symbol"><Icon size={19} aria-hidden /></span>
          <span><strong>{name}</strong><small>{description}</small></span>
          <ChevronRight size={15} aria-hidden />
        </button>)}
    </div>
    <div role="status" className={results.length ? "sr-only" : "database-picker-empty"}>
      {!results.length ? "일치하는 데이터베이스가 없습니다." : terms.length ? `검색 결과 ${results.length}개, 첫 번째는 ${results[0].name}` : ""}
    </div>
    <div className="database-picker-footer">
      {onQuickConnect && <button type="button" onClick={() => { onClose(); onQuickConnect(); }}>
        <Link2 size={15} aria-hidden />주소로 빠른 연결
      </button>}
      <span aria-hidden="true"><kbd>↑</kbd><kbd>↓</kbd> 이동 <kbd>Enter</kbd> 선택</span>
    </div>
  </Dialog>;
}

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, ChevronLeft, FileCheck2, Package, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2, Upload } from "lucide-react";
import { Dialog } from "./Dialog";
import type { ToolSelection } from "./localTerminal";
import {
  checksumMatches, selectedTools, suggestedToolId, type ToolCandidate, type ToolCatalog, type ToolDependency, type ToolRelease,
} from "./terminalTools";
import "./terminalTools.css";

type Review = {
  source: ToolCandidate; id: string; version: string; expected: string;
  target?: ToolRelease; dependencies: ToolDependency[]; confirmed: boolean;
};
const message = (e: unknown) => e instanceof Error ? e.message : String(e);
const size = (bytes: number) => bytes.toLocaleString("ko-KR") + "바이트";

export function TerminalToolsDialog({ selection, onApply, onClose }: {
  selection?: ToolSelection;
  onApply: (selection?: ToolSelection) => void;
  onClose: () => void;
}) {
  const [data, setData] = useState<ToolCatalog | null>(null);
  const [ids, setIds] = useState<string[]>([]);
  const [review, setReview] = useState<Review | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const running = useRef(false);
  const body = useRef<HTMLDivElement>(null);
  const active = data?.catalog.active ?? [];
  const chosen = data ? selectedTools(data, { revision: data.revision, ids }) : [];
  const locked = !!busy;

  function load(found: ToolCatalog, current?: ToolSelection) {
    setData(found);
    setIds(current?.revision === found.revision ? current.ids : []);
    if (current && current.revision !== found.revision) setNotice("목록이 변경되어 탭에서 사용할 도구를 다시 선택해야 합니다.");
  }

  useEffect(() => {
    let live = true;
    invoke<ToolCatalog>("list_terminal_tools").then(found => {
      if (live) load(found, selection);
    }, e => { if (live) setError(message(e)); });
    return () => { live = false; };
  }, [selection]);

  useEffect(() => { body.current?.scrollTo(0, 0); }, [review?.source]);

  async function run(label: string, action: () => Promise<void>) {
    if (running.current) return;
    running.current = true;
    setBusy(label);
    setNotice(""); setError("");
    try { await action(); }
    catch (reason) { setError(message(reason)); }
    finally { running.current = false; setBusy(""); }
  }

  function refresh() {
    void run("목록 확인 중…", async () => {
      load(await invoke<ToolCatalog>("list_terminal_tools"), data && ids.length ? { revision: data.revision, ids } : undefined);
    });
  }

  function choose(target?: ToolRelease) {
    void run("파일 선택 및 서명 확인 중…", async () => {
      const source = await invoke<ToolCandidate | null>("choose_terminal_tool");
      if (!source) return;
      setReview({ source, target, id: target?.id ?? suggestedToolId(source.path), version: source.suggestedVersion ?? "",
        expected: "", dependencies: target?.dependencies ?? [], confirmed: false });
    });
  }

  function update(patch: Partial<Review>) {
    if (review) setReview({ ...review, confirmed: false, ...patch });
  }

  function install() {
    if (!data || !review || !review.confirmed || !checksumMatches(review.source, review.expected)) return;
    void run("서명과 파일을 다시 확인하는 중…", async () => {
      const { source, id, version, dependencies, expected } = review;
      const found = await invoke<ToolCatalog>("install_terminal_tool", {
        confirmed: true,
        request: { revision: data.revision, id, version: version.trim(), dependencies, sha256: source.sha256,
          expectedSha256: expected.trim() || null },
      }).catch(reason => {
        setReview(null);
        throw new Error(message(reason) + " 실행 파일을 다시 선택하세요.");
      });
      setData(found); setReview(null);
      setNotice(id + " " + version + (review.target ? " 버전으로 업데이트했습니다." : " 도구를 설치했습니다. 이 탭에서 사용하려면 목록에서 선택하세요."));
    });
  }

  function change(action: "remove" | "rollback" | "cleanup", tool?: ToolRelease, previous?: ToolRelease) {
    if (!data) return;
    const heading = action === "cleanup" ? "삭제 대기 중인 파일을 다시 정리하시겠습니까?"
      : action === "rollback" ? tool!.id + " 버전을 " + tool!.version + "에서 " + previous!.version + "(으)로 전환하시겠습니까?"
      : tool!.id + "의 설치본" + (previous ? "과 보관 버전" : "") + "을 삭제하시겠습니까?\n선택했던 원본 파일은 유지됩니다.";
    if (!window.confirm(heading + "\n이미 열려 있는 터미널에서 이 도구를 사용 중인지 확인하세요.")) return;
    void run("변경 중…", async () => {
      const found = await invoke<ToolCatalog>("change_terminal_tool", {
        revision: data.revision, confirmed: true, id: tool?.id ?? "", action,
      });
      setData(found);
      setIds(ids.filter(id => found.catalog.active.some(item => item.id === id)));
      setNotice(action === "cleanup" ? "대기 파일을 확인했습니다." : action === "rollback"
        ? tool!.id + " " + previous!.version + " 버전으로 전환했습니다." : tool!.id + " 도구를 목록에서 삭제했습니다.");
    });
  }

  function verify(tool: ToolRelease) {
    if (!data) return;
    void run("서명과 SHA-256 확인 중…", async () => {
      await invoke("verify_terminal_tools", { selection: { revision: data.revision, ids: [tool.id] } });
      setNotice(tool.id + " 실행 파일과 의존 도구의 서명 및 SHA-256이 일치합니다.");
    });
  }

  const matching = !review || checksumMatches(review.source, review.expected);
  const duplicate = review && !review.target && active.some(item => item.id === review.id);
  const sameVersion = review?.target && review.version.trim().split("+")[0] === review.target.version.split("+")[0];
  const available = active.filter(item => item.id !== review?.id);
  const valid = review && matching && !duplicate && !sameVersion && /^[a-z][a-z0-9_-]{0,47}$/.test(review.id) && review.version.trim() &&
    review.dependencies.every(dep => dep.id && dep.requirement.trim());
  const back = () => void run("선택 취소 중…", async () => {
    await invoke("discard_terminal_tool");
    setReview(null);
  });
  return <Dialog title={review ? review.target ? "도구 업데이트" : "도구 설치" : "도구 패키지"}
    className="terminal-tools" busy={locked} onClose={review ? back : onClose} interceptEscape>
    <div className="tools-body" ref={body} aria-busy={locked}>
      {review ? <fieldset disabled={locked} className="tool-review">
        <div className="tool-origin">
          <strong><ShieldCheck size={17} aria-hidden /> Windows 서명 확인됨</strong>
          <span>{size(review.source.bytes)}</span>
          <code>{review.source.path}</code>
        </div>
        <div className="tool-fields">
          <label>명령 이름<input spellCheck={false} disabled={!!review.target} autoComplete="off" maxLength={48}
            placeholder="예: mytool" value={review.id} onChange={e => update({ id: e.target.value })} /></label>
          <label>패키지 버전<input spellCheck={false} autoComplete="off" placeholder="1.0.0" value={review.version}
            onChange={e => update({ version: e.target.value })} /></label>
        </div>
        {duplicate ? <p className="form-error">이미 설치된 이름입니다. 목록에서 업데이트를 선택하세요.</p>
          : sameVersion ? <p className="form-error">현재 버전은 {review.target?.version}입니다. + 뒤의 빌드 번호만 바꾸면 같은 버전으로 처리됩니다.</p>
          : <p>{review.target ? "현재 버전 " + review.target.version + "보다 높은 버전을 지정하세요. 기존 보관 버전은 교체됩니다."
            : "명령 이름은 영문 소문자로 시작합니다. 버전은 1.2.3과 같은 SemVer 형식으로 입력하세요."}</p>}
        <div className="tool-digest"><strong>SHA-256</strong><code>{review.source.sha256}</code></div>
        <label>배포처의 SHA-256 (선택)<input value={review.expected} spellCheck={false} autoComplete="off" aria-invalid={!matching}
          placeholder="공식 배포처의 값과 비교" onChange={e => update({ expected: e.target.value })} /></label>
        {!matching && <p role="alert" className="form-error">선택한 파일의 SHA-256과 일치하지 않습니다.</p>}
        <div className="tool-deps-heading">
          <strong>의존 도구</strong>
          <button type="button" className="secondary small" disabled={!available.some(item => !review.dependencies.some(dep => dep.id === item.id))}
            onClick={() => {
              const item = available.find(item => !review.dependencies.some(dep => dep.id === item.id));
              if (item) update({ dependencies: [...review.dependencies, { id: item.id, requirement: "^" + item.version }] });
            }}><Plus size={14} aria-hidden />의존 도구 추가</button>
        </div>
        {!review.dependencies.length && <p>함께 사용할 명령이 있다면 해당 도구를 먼저 설치하세요.</p>}
        {review.dependencies.map((dep, index) => {
          const replace = (next: ToolDependency) => update({ dependencies: review.dependencies.map((old, i) => index === i ? next : old) });
          return <div className="tool-dependency" key={index}>
            <select aria-label={"의존 도구 " + (index+1)} value={dep.id} onChange={e => {
              const item = available.find(option => option.id === e.target.value);
              if (item) replace({ id: item.id, requirement: "^" + item.version });
            }}>
              {available.map(option => <option value={option.id} key={option.id}
                disabled={option.id !== dep.id && review.dependencies.some(other => other.id === option.id)}>{option.id} · {option.version}</option>)}
            </select>
            <input value={dep.requirement} autoComplete="off" spellCheck={false} placeholder="^1.2"
              aria-label={"필요한 버전 " + (index+1)} onChange={e => replace({ ...dep, requirement: e.target.value })} />
            <button type="button" className="icon-button" aria-label={dep.id + " 의존성 삭제"}
              onClick={() => update({ dependencies: review.dependencies.filter((_, i) => index !== i) })}><Trash2 size={14} aria-hidden /></button>
          </div>;
        })}
        <label className="tool-approve"><input type="checkbox" checked={review.confirmed} aria-label="설치 파일 확인"
          disabled={!valid} onChange={e => update({ confirmed: e.target.checked })} />이 파일의 출처를 신뢰하며 앱 전용 폴더에 복사하는 데 동의합니다.</label>
      </fieldset> : <>
        <div className="tools-toolbar">
          <strong>설치된 도구 <span>{active.length}</span></strong>
          <button className="icon-button" type="button" disabled={locked} aria-label="도구 목록 새로 고침" onClick={refresh}><RefreshCw size={15} aria-hidden /></button>
          <button className="secondary small" type="button" disabled={!data || locked} onClick={() => choose()}><Plus size={15} aria-hidden />도구 설치</button>
        </div>
        {!data && !error && <p role="status">도구 목록을 확인하는 중…</p>}
        {data && !active.length && <div className="tools-empty">
          <Package size={25} aria-hidden /><div><strong>설치된 도구가 없습니다</strong>
            <p>Windows 서명이 있는 단일 EXE를 선택하세요. 설치 과정에서 도구를 실행하지 않습니다.</p>
          </div>
        </div>}
        {active.length > 0 && <ul className="tools-list" aria-label="설치된 도구">
          {active.map(item => {
            const pinned = ids.includes(item.id);
            const automatic = !pinned && chosen.includes(item.id);
            const backup = data?.catalog.previous.find(row => row.id === item.id);
            return <li key={item.id}>
              <div className="tool-row">
                <label><input type="checkbox" aria-label={item.id + " 사용"} checked={pinned || automatic} disabled={locked || automatic}
                  onChange={() => setIds(pinned ? ids.filter(id => id !== item.id) : [...ids, item.id])} />
                  <strong>{item.id}</strong></label>
                <code>{item.version}</code>
                {automatic && <span className="tool-auto">의존 도구</span>}
                <div className="tool-actions">
                  <button type="button" className="icon-button" disabled={locked} aria-label={item.id + " 검증"} title="서명과 SHA-256 확인"
                    onClick={() => verify(item)}><FileCheck2 size={16} aria-hidden /></button>
                  <button type="button" className="icon-button" disabled={locked} aria-label={item.id + " 업데이트"} title="업데이트"
                    onClick={() => choose(item)}><Upload size={15} aria-hidden /></button>
                  <button type="button" className="icon-button" disabled={locked} aria-label={item.id + " 삭제"} title="삭제"
                    onClick={() => change("remove", item, backup)}><Trash2 size={15} aria-hidden /></button>
                </div>
              </div>
              {!!item.dependencies.length && <p className="tool-summary">필요한 도구 · {item.dependencies.map(dep => dep.id + " " + dep.requirement).join(", ")}</p>}
              {backup && <button className="tool-restore" type="button" disabled={locked} onClick={() => change("rollback", item, backup)}>
                <RotateCcw size={13} aria-hidden />보관 버전 {backup.version} 사용</button>}
              <details><summary>파일 정보</summary><code>{data!.directory + "\\" + item.folder + "\\" + item.id + ".exe"}</code>
                <p>{size(item.bytes)} · SHA-256</p><code>{item.sha256}</code></details>
            </li>;
          })}
        </ul>}
        <p>선택한 도구와 의존 도구를 이 탭의 PATH 끝에 추가합니다. 같은 이름이 있으면 기존 명령이 우선합니다.</p>
        {!!data?.cleanupPending && <div className="tools-pending">
          <p>삭제 대기 {data.cleanupPending}개 · 파일이 사용 중이거나 내용이 변경됐습니다. 변경된 파일은 지우지 않습니다.</p>
          <button className="secondary small" type="button" disabled={locked} onClick={() => change("cleanup")}>다시 정리</button>
        </div>}
      </>}
    </div>
    {error ? <p role="alert" className="tools-banner tools-error">{error}</p> :
      (busy || notice) && <p role="status" className="tools-banner">{!busy && <CheckCircle2 size={14} aria-hidden />}{busy || notice}</p>}
    <div className="tools-footer">
      {review ? <>
        <button type="button" className="secondary small" disabled={locked} onClick={back}><ChevronLeft size={14} aria-hidden />목록</button>
        <button type="button" className="primary small" disabled={locked || !review.confirmed || !valid} onClick={install}>
          {review.target ? "업데이트" : "설치"}</button>
      </> : <>
        <span>선택 {ids.length}개{chosen.length > ids.length && " · 의존 " + (chosen.length - ids.length) + "개"}</span>
        <button type="button" className="secondary small" disabled={locked} onClick={onClose}>닫기</button>
        <button type="button" className="primary small" disabled={locked || !data}
          onClick={() => onApply(data && ids.length ? { revision: data.revision, ids } : undefined)}>이 탭에 적용</button>
      </>}
    </div>
  </Dialog>;
}

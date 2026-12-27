import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Dialog } from "./Dialog";
import { SftpFolderLabel } from "./SftpFolderLabel";
import { displayFilePath, type Entry } from "./fileBrowse";
import { asFolderTree, compareFileContents, fileComparisonSnapshot, loadFolderComparison, loadFolderTreeComparison,
  type ContentResult, type FileSnapshot, type FolderPair, type FolderTreeComparison, type RemoteFilePair } from "./fileCompare";
import type { SavedSyncProfile } from "./FolderSyncProfilesDialog";
import { FileComparisonResult, FileDifferenceDialog, type ViewableDifference } from "./FileDifferenceDialog";
import { compareFolderTrees, relationNames } from "./folderComparison";
import { defaultComparisonLabels, remoteComparisonLabels } from "./fileDifference";
import { FolderSyncPlanDialog } from "./FolderSyncPlanDialog";

const numbers = new Intl.NumberFormat("ko-KR");
const dates = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "medium" });
const kindLabels = { directory: "폴더", file: "파일", symlink: "심볼릭 링크", other: "기타 항목" };
type Visible = "all" | "issues" | "local" | "remote";
const PAGE_SIZE = 200;

function Metadata({ entries, side }: { entries: Entry[]; side: string }) {
  if (!entries.length) return <td data-side={side}>—</td>;
  if (entries.length > 1) return <td data-side={side}>{numbers.format(entries.length)}개 항목</td>;
  const [entry] = entries;
  return <td data-side={side}>
    <span>{kindLabels[entry.kind]}{entry.kind === "file" && entry.size !== null ? ` · ${numbers.format(BigInt(entry.size))} B` : ""}</span>
    {entry.modified !== null && <div className="files-compare-date">{dates.format(entry.modified * 1000)}</div>}
  </td>;
}

export function FolderCompareDialog({ pair, initial, profile, production, canSaveProfile, onExitGuard, onSynced, onClose }: {
  pair: FolderPair | RemoteFilePair;
  initial: Promise<FolderTreeComparison>;
  profile?: SavedSyncProfile;
  production: boolean;
  canSaveProfile: boolean;
  onExitGuard: (guard: (() => void) | null) => void;
  onSynced: () => void;
  onClose: () => void;
}) {
  const paired = "left" in pair;
  const labels = paired ? remoteComparisonLabels : defaultComparisonLabels;
  const relationLabels = relationNames(labels);
  const resultList = useRef<HTMLDivElement>(null);
  const [pending, setPending] = useState(initial);
  const [result, setResult] = useState<FolderTreeComparison | null>(null);
  const [recursive, setRecursive] = useState(profile?.options.recursive ?? false);
  const [visible, setVisible] = useState<Visible>("issues");
  const [page, setPage] = useState(0);
  const [content, setContent] = useState(new Map<string, ContentResult>());
  const [hashing, setHashing] = useState<string | null>(null);
  const [selection, setSelection] = useState<{ name: string; difference: ViewableDifference } | null>(null);
  const [showPlan, setShowPlan] = useState(!paired && profile !== undefined);
  const hashPending = useRef(false);
  const syncChanged = useRef(false);
  useEffect(() => {
    let live = true;
    void pending.then(value => { if (live) setResult(value); });
    return () => { live = false; };
  }, [pending]);

  const folders = result && "local" in result ? result : null;
  const { rows, localIncomplete, remoteIncomplete } = useMemo(() => folders ? compareFolderTrees(folders.local, folders.remote, labels)
    : { rows: [], localIncomplete: 0, remoteIncomplete: 0 }, [folders, labels]);
  const shown = rows.filter(row => {
    if (visible === "all") return true;
    if (visible !== "issues") return row.relation === visible;
    const checked = content.get(row.name);
    return (row.relation !== "same" && row.relation !== "folder") || hashing === row.name
      || (checked !== undefined && ("error" in checked || !checked.matches));
  });
  const pages = Math.ceil(shown.length / PAGE_SIZE);
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  const pageRows = shown.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

  function goToPage(next: number) {
    setPage(next);
    const list = resultList.current;
    if (!list) return;
    if (getComputedStyle(list).overflowY === "visible") list.scrollIntoView({ block: "start" });
    else list.scrollTo({ top: 0 });
  }

  function refresh(includeChildren: boolean) {
    setRecursive(includeChildren);
    setResult(null);
    setContent(new Map());
    setPage(0);
    setPending(includeChildren ? loadFolderTreeComparison(pair) : loadFolderComparison(pair).then(asFolderTree));
  }

  async function compareFile(name: string, local: FileSnapshot, remote: FileSnapshot) {
    if (hashPending.current) return;
    hashPending.current = true;
    setHashing(name);
    setContent(current => {
      const next = new Map(current);
      next.delete(name);
      return next;
    });
    try {
      const result = await compareFileContents(paired ? pair : pair.id, local, remote);
      setContent(current => new Map(current).set(name, result));
    } finally {
      hashPending.current = false;
      setHashing(null);
    }
  }

  return <><Dialog title="폴더 비교" className="files-compare folder-pair" busy={!!hashing || (paired && !result)} onClose={() => {
    onClose();
    if (syncChanged.current) void pending.then(onSynced);
  }}>
    <div className="files-compare-body" aria-busy={!result}>
      {profile && <p className="form-note">동기화 프로필 · {profile.name}</p>}
      <dl className="files-compare-paths">
        <div><dt>{paired ? "왼쪽 폴더" : "로컬 폴더"}</dt>
          <dd>{paired && <SftpFolderLabel folder={pair.left} />}
            {paired ? folders?.local.path ?? pair.left.path : displayFilePath(folders?.local.path ?? pair.local.path)}</dd></div>
        <div><dt>{paired ? "오른쪽 폴더" : "원격 폴더 · " + pair.target}</dt>
          <dd>{paired && <SftpFolderLabel folder={pair.right} />}
            {folders?.remote.path ?? (paired ? pair.right.path : pair.remote.path)}</dd></div>
      </dl>
      <p className="form-note">{recursive
        ? "하위 항목을 루트 기준 상대 경로로 맞춰 유형·크기·수정 시각을 비교합니다."
        : "현재 폴더 바로 아래 항목의 이름·유형·크기·수정 시각을 비교합니다."}</p>
      {!result && <p className="form-note" role="status">양쪽 폴더를 읽는 중…</p>}
      {result && "errors" in result && result.errors.map(error => <p className="form-error" role="alert" key={error}>{error}</p>)}
      {folders && (localIncomplete > 0 || remoteIncomplete > 0) && <p className="form-note" role="status">
        일부 또는 전체 목록을 확인할 수 없는 폴더 · {labels.left} {numbers.format(localIncomplete)}개 / {labels.right} {numbers.format(remoteIncomplete)}개
      </p>}
      <div className="files-compare-tools">
        <label className="files-compare-scope"><input type="checkbox" checked={recursive} disabled={!result || hashing !== null}
          onChange={event => refresh(event.target.checked)} /> 하위 폴더 포함</label>
        {folders && <>
          <label>표시 <select aria-label="비교 결과 필터" value={visible} onChange={event => {
            setVisible(event.target.value as Visible);
            setPage(0);
            resultList.current?.scrollTo({ top: 0 });
          }}>
            <option value="issues">차이 및 확인 필요</option><option value="all">전체 항목</option>
            <option value="local">{relationLabels.local}</option><option value="remote">{relationLabels.remote}</option>
          </select></label>
          <span role="status">{numbers.format(shown.length)} / {numbers.format(rows.length)}개 항목</span>
        </>}
        <div className="files-compare-actions">
          <button type="button" className="secondary small" disabled={!result || hashing !== null}
            onClick={() => refresh(recursive)}><RefreshCw size={14} aria-hidden /> 다시 비교</button>
          {folders && !paired && <button type="button" className="secondary small" disabled={hashing !== null} onClick={() => setShowPlan(true)}>
            동기화 계획
          </button>}
        </div>
      </div>
      {folders && shown.length > 0 && <div ref={resultList} className="files-compare-results" role="region" aria-label="폴더 비교 결과 스크롤 영역" tabIndex={0}>
        <table className="files-table" aria-label="폴더 비교 결과">
        <thead><tr><th scope="col">{recursive ? "상대 경로" : "이름"}</th><th scope="col">비교 결과</th><th scope="col">{labels.left}</th><th scope="col">{labels.right}</th></tr></thead>
        <tbody>{pageRows.map(row => {
          const local = row.local.length === 1 ? fileComparisonSnapshot(row.local[0]) : null;
          const remote = row.remote.length === 1 ? fileComparisonSnapshot(row.remote[0]) : null;
          const checked = content.get(row.name);
          return <tr key={row.name}>
            <th scope="row" title={row.name}>{row.name}</th>
            <td>
              <strong>{relationLabels[row.relation]}</strong>{row.detail && <div className="files-compare-date">{row.detail}</div>}
              {local && remote && <div className="files-compare-hash">
                <button type="button" className="secondary small" disabled={hashing !== null}
                  aria-label={`${row.name} 내용 비교`} title="SHA-256 · 파일당 16 MiB"
                  onClick={() => void compareFile(row.name, local, remote)}>내용 비교</button>
                {hashing === row.name && <span role="status">내용을 읽는 중…</span>}
                {checked && <FileComparisonResult result={checked} labels={labels} differenceLabel={`${row.name} 차이 보기`}
                  onDifference={difference => setSelection({ name: row.name, difference })} />}
              </div>}
            </td>
            <Metadata side={labels.left} entries={row.local} /><Metadata side={labels.right} entries={row.remote} />
          </tr>;
        })}</tbody>
      </table></div>}
      {pages > 1 && <nav className="files-compare-pages" aria-label="폴더 비교 결과 페이지">
        <button type="button" className="secondary small" disabled={currentPage === 0} onClick={() => goToPage(currentPage - 1)}>이전</button>
        <span role="status">{numbers.format(currentPage + 1)} / {numbers.format(pages)} 페이지</span>
        <button type="button" className="secondary small" disabled={currentPage + 1 === pages} onClick={() => goToPage(currentPage + 1)}>다음</button>
      </nav>}
      {folders && shown.length === 0 && <p className="form-note">이 조건에 해당하는 항목이 없습니다.</p>}
    </div>
  </Dialog>
    {selection && <FileDifferenceDialog {...selection} outputName={selection.name.split("/").at(-1)}
      labels={labels} onClose={() => setSelection(null)} />}
    {!paired && showPlan && folders && <FolderSyncPlanDialog rows={rows} content={content} localPath={folders.local.path} remotePath={folders.remote.path}
      target={pair.target} recursive={recursive} incomplete={localIncomplete + remoteIncomplete} profile={profile}
      sessionId={pair.id} localRoot={pair.local.location} remoteRoot={pair.remote.location} production={production} canSaveProfile={canSaveProfile} onExitGuard={onExitGuard}
      onVerified={verified => setContent(current => new Map([...current, ...verified]))}
      onClose={executed => {
        setShowPlan(false);
        if (executed) {
          syncChanged.current = true;
          refresh(recursive);
        }
      }} />}
  </>;
}

import { useState } from "react";
import { Check, Copy, File, FileQuestionMark, Folder, Link, RefreshCw } from "lucide-react";
import { Dialog } from "./Dialog";
import { sftpPropertyType, unixPermissions, type SftpProperties } from "./sftpProperties";
import "./sftp-properties.css";

export type PropertyView = {
  name: string;
  target: string;
  refresh: () => void;
  result?: SftpProperties;
  error?: string;
};

const dates = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium" });
const numbers = new Intl.NumberFormat("ko-KR");
const formatTime = (seconds: number | null) => seconds === null ? "—" : dates.format(seconds * 1000);

function PropertyDetails({ result }: { result: SftpProperties }) {
  const { entry, path, path_is_lossy: lossy, link_target: linkTarget, link_error: linkError } = result;
  const [copy, setCopy] = useState<"ready" | "copied" | "failed">("ready");
  async function copyPath() {
    try {
      await navigator.clipboard.writeText(path);
      setCopy("copied");
    } catch {
      setCopy("failed");
    }
  }
  return <>
    <dl className="sftp-property-list">
      <div>
        <dt>원격 경로</dt>
        <dd>
          <div className="sftp-property-path">
            <code dir="ltr">{path}</code>
            {!lossy && <button type="button" className="icon-button" title="경로 복사" aria-label="원격 경로 복사" onClick={() => void copyPath()}>
              {copy === "copied" ? <Check size={15} aria-hidden /> : <Copy size={15} aria-hidden />}
            </button>}
          </div>
          {lossy && <span role="status">일부 문자를 표시할 수 없어 경로 복사를 지원하지 않습니다.</span>}
          {copy === "copied" && <span className="sr-only" role="status">경로를 복사했습니다.</span>}
          {copy === "failed" && <span role="alert">경로를 선택해 직접 복사하세요.</span>}
        </dd>
      </div>
      {entry.kind === "symlink" && <div>
        <dt>링크 대상</dt>
        <dd>{linkTarget !== null ? <code dir="ltr">{linkTarget}</code> : <span role="status">{linkError ?? "대상을 확인할 수 없습니다."}</span>}</dd>
      </div>}
      <div><dt>유형</dt><dd><span>{sftpPropertyType(entry)}</span>{entry.hidden && <span className="sftp-property-hidden">숨김</span>}</dd></div>
      <div><dt>크기</dt><dd>{entry.size === null ? "—" : numbers.format(BigInt(entry.size)) + " B"}</dd></div>
      <div><dt>수정 시각</dt><dd>{formatTime(entry.modified)}</dd></div>
      <div><dt>접근 시각</dt><dd>{formatTime(result.accessed)}</dd></div>
      <div><dt>소유자 / 그룹</dt><dd>UID {entry.uid ?? "—"} · GID {entry.gid ?? "—"}</dd></div>
      <div><dt>Unix 권한</dt>
        <dd>{entry.mode === null ? "—" : <code><span>{entry.mode.toString(8).padStart(4, "0")}</span>  {unixPermissions(entry.mode)}</code>}</dd>
      </div>
    </dl>
    {entry.type_unknown && <p className="form-note">서버가 유형을 알려주지 않았습니다. 목록에서 ‘폴더로 열어 보기’를 시도할 수 있습니다.</p>}
    {entry.kind === "symlink" && <p className="form-note">링크 자체의 속성입니다. 대상 경로에는 접근하지 않았습니다.</p>}
  </>;
}

export function SftpPropertiesDialog({ view, onClose }: { view: PropertyView; onClose: () => void }) {
  const { result, error } = view;
  const loading = !result && error === undefined;
  const kind = result?.entry.kind;
  const Icon = kind === "directory" ? Folder : kind === "symlink" ? Link : kind === "file" ? File : FileQuestionMark;
  return <Dialog title="원격 항목 속성" className="sftp-properties-dialog" busy={false} onClose={onClose}>
    <div className="sftp-properties-content">
      <header>
        <span><Icon size={21} aria-hidden /></span>
        <div><h3 dir="auto">{view.name}</h3><p>{view.target}</p></div>
      </header>
      {loading && <p className="form-note" role="status">서버에서 속성을 확인하는 중…</p>}
      {error !== undefined && <p className="form-error" role="alert">{error}</p>}
      {result && <PropertyDetails result={result} />}
    </div>
    <div className="dialog-actions">
      <button type="button" className="secondary small" disabled={loading} onClick={view.refresh}>
        <RefreshCw size={14} aria-hidden />새로고침
      </button>
      <button type="button" className="primary small" onClick={onClose}>확인</button>
    </div>
  </Dialog>;
}

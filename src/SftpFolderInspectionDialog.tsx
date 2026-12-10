import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";

export type FolderInspection = {
  path: string;
  duplicates: { size: number; sha256: string; paths: string[] }[];
  empty_folders: string[];
  links: string[];
  unchecked: { path: string; reason: string }[];
};
export type FolderInspectionSelection = {
  target: string;
  path: string;
  result: Promise<{ report: FolderInspection } | { error: string }>;
};

const count = new Intl.NumberFormat("ko-KR");
const labelPath = (path: string) => path === "." ? "현재 폴더" : path;

export function SftpFolderInspectionDialog({ selection, onClose }: {
  selection: FolderInspectionSelection;
  onClose: () => void;
}) {
  const [result, setResult] = useState<Awaited<FolderInspectionSelection["result"]> | null>(null);
  useEffect(() => {
    let open = true;
    void selection.result.then(value => { if (open) setResult(value); });
    return () => { open = false; };
  }, [selection]);
  const report = result && "report" in result ? result.report : null;
  return <Dialog title="원격 폴더 검사" className="sftp-inspection-dialog" busy={!result} onClose={onClose}>
    <div className="sftp-inspection-body">
      <dl className="files-compare-paths">
        <div><dt>{selection.target}</dt><dd><code>{report?.path ?? selection.path}</code></dd></div>
      </dl>
      {!result && <p className="form-note" role="status">하위 폴더를 확인하고 같은 크기의 파일을 비교하는 중…</p>}
      {result && "error" in result && <p className="form-error" role="alert">{result.error}</p>}
      {report && <>
        {report.unchecked.length > 0 && <p className="sftp-inspection-warning" role="status">
          일부 항목을 확인하지 못했습니다. 아래 목록에서 경로와 사유를 확인하세요.
        </p>}
        <details open>
          <summary>중복 내용 <span>{count.format(report.duplicates.length)}그룹</span></summary>
          {report.duplicates.length === 0 ? <p className="form-note">확인한 파일에서 중복 내용을 찾지 못했습니다.</p> :
            <ul className="sftp-inspection-groups">
              {report.duplicates.map(group => <li key={`${group.size}:${group.sha256}`}>
                <strong>{count.format(group.paths.length)}개 파일 · 각각 {count.format(group.size)} B</strong>
                <ul>{group.paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>
                <details>
                  <summary>SHA-256</summary>
                  <p className="form-note"><code>{group.sha256}</code></p>
                </details>
              </li>)}
            </ul>}
        </details>
        <details open>
          <summary>빈 폴더 <span>{count.format(report.empty_folders.length)}개</span></summary>
          {report.empty_folders.length === 0 ? <p className="form-note">확인한 폴더 중 빈 폴더가 없습니다.</p> :
            <ul>{report.empty_folders.map(path => <li key={path}><code>{labelPath(path)}</code></li>)}</ul>}
        </details>
        {report.links.length > 0 && <details>
          <summary>심볼릭 링크 <span>{count.format(report.links.length)}개</span></summary>
          <p className="form-note">링크의 대상 경로는 검사 범위에서 제외했습니다.</p>
          <ul>{report.links.map(path => <li key={path}><code>{path}</code></li>)}</ul>
        </details>}
        {report.unchecked.length > 0 && <details>
          <summary>확인하지 못한 항목 <span>{count.format(report.unchecked.length)}개</span></summary>
          <ul>{report.unchecked.map(({ path, reason }, index) => <li key={index}>
            <code>{labelPath(path)}</code><p className="form-note">{reason}</p>
          </li>)}</ul>
        </details>}
      </>}
    </div>
  </Dialog>;
}

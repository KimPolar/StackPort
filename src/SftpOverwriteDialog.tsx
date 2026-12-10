import { useId, useRef, useState } from "react";
import { Dialog } from "./Dialog";
import { displayFilePath } from "./fileBrowse";

type FileVersion = { path: string; size: number; modified: number | null; sha256: string };
export type OverwriteReview = { status: "review"; token: string; source: FileVersion; destination: FileVersion; production: boolean };
export type OverwriteDecision = { kind: "replace"; confirmation: string } | { kind: "skip" } | { kind: "stop" };

const number = new Intl.NumberFormat("ko-KR");
const date = new Intl.DateTimeFormat("ko-KR", { dateStyle: "medium", timeStyle: "medium" });

function FileFacts({ file }: { file: FileVersion }) {
  return <div className="sftp-overwrite-facts">
    <strong>{displayFilePath(file.path)}</strong>
    <p className="form-note">{number.format(file.size)} B · {file.modified === null ? "수정 시각 없음" : date.format(file.modified * 1000)}</p>
  </div>;
}

export function SftpOverwriteDialog({ review, direction, onDecide }: {
  review: OverwriteReview;
  direction: "upload" | "download";
  onDecide: (decision: OverwriteDecision) => void;
}) {
  const impactId = useId();
  const safeFocus = useRef<HTMLButtonElement>(null);
  const [confirmation, setConfirmation] = useState("");
  const download = direction === "download";
  return <Dialog title="파일 덮어쓰기 확인" role="alertdialog" describedBy={impactId} className="sftp-overwrite-dialog" busy={false}
    initialFocus={safeFocus} onClose={() => onDecide({ kind: "skip" })}>
    <form onSubmit={event => {
      event.preventDefault();
      if (!review.production || confirmation === "PROD") onDecide({ kind: "replace", confirmation });
    }}>
      <p id={impactId} className="form-note">선택한 기존 파일을 원본 파일의 내용으로 교체합니다.</p>
      <dl>
        <dt>{download ? "원격 원본" : "로컬 원본"}</dt>
        <dd><FileFacts file={review.source} /></dd>
        <dt>{download ? "교체할 로컬 파일" : "교체할 원격 파일"}</dt>
        <dd><FileFacts file={review.destination} /></dd>
      </dl>
      <details className="backup-history-detail">
        <summary>SHA-256 비교값</summary>
        <dl>
          <dt>원본</dt><dd><code>{review.source.sha256}</code></dd>
          <dt>대상</dt><dd><code>{review.destination.sha256}</code></dd>
        </dl>
      </details>
      {review.production && <label className="field sftp-overwrite-confirm">운영 환경 덮어쓰기 확인
        <input required value={confirmation} pattern="PROD" placeholder="PROD" autoComplete="off" maxLength={4}
          onChange={event => setConfirmation(event.target.value)} />
      </label>}
      <div className="dialog-actions">
        <button type="button" className="secondary small" onClick={() => onDecide({ kind: "stop" })}>대기열 중지</button>
        <button type="button" ref={safeFocus} className="secondary small" onClick={() => onDecide({ kind: "skip" })}>이 파일 건너뛰기</button>
        <button type="submit" className="danger small" disabled={review.production && confirmation !== "PROD"}>덮어쓰기</button>
      </div>
    </form>
  </Dialog>;
}

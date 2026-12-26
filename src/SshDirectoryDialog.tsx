import { useRef, useState } from "react";
import { TerminalSquare } from "lucide-react";
import { Dialog } from "./Dialog";
import type { DirectoryLocation } from "./fileBrowse";
import { sshDirectoryCommand, type TerminalFiles } from "./terminalDirectory";

export type SshDirectoryRequest = {
  terminal: TerminalFiles;
  connectionId: string;
  folder: DirectoryLocation;
};

export function SshDirectoryDialog({ request, onInput, onClose }: {
  request: SshDirectoryRequest;
  onInput?: () => boolean;
  onClose: () => void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const sent = useRef(false);
  const [failed, setFailed] = useState(false);
  const { terminal, folder } = request;
  const command = sshDirectoryCommand(folder.path);
  const error = !onInput ? "연결된 SSH 탭이나 폴더가 바뀌었습니다. 현재 폴더에서 다시 시도하세요."
    : !command ? "이 경로는 셸 명령으로 입력할 수 없습니다. 경로 길이와 문자 인코딩을 확인하세요."
    : failed ? "터미널에 입력할 수 없습니다. SSH 연결과 셸 입력 상태를 확인하세요." : "";

  function insert() {
    if (!onInput || error || sent.current) return;
    if (!onInput()) { setFailed(true); return; }
    sent.current = true;
    onClose();
  }

  return <Dialog title="SSH 터미널에 경로 입력" className="ssh-directory-dialog" onClose={onClose}
    busy={false} initialFocus={cancel} describedBy="ssh-directory-help">
    <div className="ssh-directory-body">
      <div className="ssh-directory-target">
        <TerminalSquare size={15} aria-hidden />
        <span>SSH 탭 {terminal.tabNumber}</span>
        {terminal.profile && <span className={"environment " + terminal.profile.environment.toLowerCase()}>{terminal.profile.environment}</span>}
        <strong><bdi>{terminal.endpoint}</bdi></strong>
      </div>
      {command && <code dir="ltr">{command}</code>}
      <p id="ssh-directory-help">Bash 등 POSIX 셸의 빈 입력줄에서 사용하세요.
        명령을 입력한 뒤 터미널에서 <kbd>Enter</kbd>를 누르면 폴더로 이동합니다.</p>
      {error && <p role="alert" className="form-error">{error}</p>}
    </div>
    <footer className="dialog-actions">
      <button type="button" className="secondary small" ref={cancel}
        onClick={event => event.currentTarget.closest("dialog")?.close()}>취소</button>
      <button type="button" className="primary small" disabled={!!error} onClick={insert}>명령 입력</button>
    </footer>
  </Dialog>;
}

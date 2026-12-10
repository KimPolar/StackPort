import { useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArrowUp } from "lucide-react";
import { Dialog } from "./Dialog";
import type { Directory } from "./fileBrowse";
import { listedItemSnapshot, type SftpListedItem, type SftpNameAction } from "./SftpNameDialog";

export type FtpMutationSelection = SftpNameAction
  | { kind: "move" | "delete"; parent: Directory; item: SftpListedItem };

const titles = { create: "원격 새 폴더", rename: "원격 이름 변경", move: "원격 이동", delete: "원격 항목 삭제" };
const actions = { create: "만들기", rename: "이름 변경", move: "이동", delete: "영구 삭제" };
const numbers = new Intl.NumberFormat("ko-KR");

export function FtpMutationDialog({ id, target, selection, onClose, onSaved, onExitGuard }: {
  id: string;
  target: string;
  selection: FtpMutationSelection;
  onClose: () => void;
  onSaved: (path: string) => void;
  onExitGuard: (guard: (() => void) | null) => void;
}) {
  const { kind, parent } = selection;
  const item = "item" in selection ? selection.item : null;
  const [name, setName] = useState(kind === "rename" ? selection.item.name : "");
  const [path, setPath] = useState(parent.path);
  const [folder, setFolder] = useState(kind === "move" ? selection.parent : null);
  const [busy, setBusy] = useState<"checking" | "saving" | null>(null);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const impactId = useId();
  const deleting = kind === "delete";
  const canMove = folder && folder.location !== parent.location && !folder.truncated;
  const subfolders = folder?.entries.filter(entry => entry.kind === "directory" && entry.location) ?? [];
  const canSubmit = kind === "move" ? canMove : deleting || (name.length > 0 && name !== item?.name);

  useLayoutEffect(() => {
    if (!busy) return;
    onExitGuard(() => setError("원격 서버의 응답을 받은 뒤 앱을 닫으세요."));
    return () => onExitGuard(null);
  }, [busy, onExitGuard]);

  async function browse(value: string) {
    if (pending.current || !value) return;
    pending.current = true;
    setBusy("checking");
    setError("");
    setFolder(null);
    try {
      const directory = await invoke<Directory>("ftp_mutation_folder", { id, path: value });
      setFolder(directory);
      setPath(directory.path);
    } catch (cause) {
      setError(String(cause));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !canSubmit) return;
    const source = item && listedItemSnapshot(item);
    const input = {
      kind,
      parent: parent.location,
      ...(source && { source }),
      ...(kind === "move" ? { destination: folder?.location } : !deleting && { name }),
    };
    pending.current = true;
    setBusy("saving");
    setError("");
    try {
      const result = await invoke<string>("mutate_ftp_entry", { id, input });
      onSaved(result);
    } catch (cause) {
      setError(String(cause));
    } finally {
      pending.current = false;
      setBusy(null);
    }
  }

  return <Dialog title={titles[kind]} role={deleting ? "alertdialog" : undefined} describedBy={deleting ? impactId : undefined}
    initialFocus={deleting ? cancel : input} onClose={onClose} busy={!!busy}>
    <form onSubmit={event => void submit(event)} aria-busy={!!busy}>
      <p className="confirm-copy files-download-source"><strong>{target}</strong><br />{item?.location ?? parent.path}</p>
      {deleting ? <p id={impactId} className="form-note">
        {item?.kind === "directory" ? "이 폴더가 비어 있으면 영구 삭제합니다." : "이 파일을 영구 삭제합니다."}
        {item?.size != null && ` 크기 ${numbers.format(BigInt(item.size))} B.`}
      </p> : kind === "move" ? <>
        <label className="field">대상 폴더 경로<span className="file-input">
          <input ref={input} required maxLength={4096} value={path} disabled={!!busy} onChange={event => {
            setPath(event.target.value);
            setFolder(null);
            setError("");
          }} />
          <button type="button" className="secondary" disabled={!path || !!busy} onClick={() => void browse(path)}>경로 확인</button>
        </span></label>
        {folder && <div className="field">
          <div className="file-input">
            <button type="button" className="secondary small" disabled={!folder.parent || !!busy}
              onClick={() => folder.parent && void browse(folder.parent)}><ArrowUp size={14} aria-hidden /> 상위 폴더</button>
            {subfolders.length > 0 && <select aria-label="하위 대상 폴더" value="" disabled={!!busy}
              onChange={event => void browse(event.target.value)}>
              <option value="">하위 폴더 선택</option>
              {subfolders.map(entry => <option key={entry.location} value={entry.location ?? ""}>{entry.name}</option>)}
            </select>}
          </div>
          {folder.truncated && <span className="form-note">폴더 목록이 잘려 대상 이름을 확인할 수 없습니다.</span>}
        </div>}
        {canMove && <p className="form-note files-download-source">이동할 경로<br />
          <output aria-label="확인한 이동 경로">{folder.path.replace(/\/$/, "")}/{item?.name}</output>
        </p>}
      </> : <label className="field">{kind === "rename" ? "새 이름" : "폴더 이름"}
        <input ref={input} required maxLength={255} value={name} disabled={!!busy} onChange={event => {
          setName(event.target.value);
          setError("");
        }} />
      </label>}
      {busy === "checking" && <p className="form-note" role="status">대상 폴더를 읽는 중…</p>}
      {busy === "saving" && <p className="form-note" role="status">원격 서버의 응답을 기다리는 중…</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" ref={cancel} className="secondary" disabled={!!busy} onClick={onClose}>취소</button>
        <button type="submit" className={deleting ? "danger" : "primary"} disabled={!!busy || !canSubmit}>{actions[kind]}</button>
      </div>
    </form>
  </Dialog>;
}

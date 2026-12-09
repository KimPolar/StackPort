import { createContext, useContext, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Tags } from "lucide-react";
import { Dialog } from "./Dialog";
import { useNativeRead } from "./usePostgresRead";
import { favoriteKey, type FavoriteTarget } from "./workspaceFavorites";

export type GroupTarget = Exclude<Extract<FavoriteTarget, { profile_id: string }>, { kind: "backup_plan" }>;
export type WorkspaceGroup = { id: string; name: string; revision: number; members: GroupTarget[] };
type GroupAction = { kind: "create" } | { kind: "rename" | "delete"; group: WorkspaceGroup }
  | { kind: "membership"; name: string; target: GroupTarget; sessionId?: string };

const GroupContext = createContext<{
  groups: WorkspaceGroup[];
  error: string;
  loading: boolean;
  open: (action: GroupAction) => void;
  refresh: () => void;
} | null>(null);

export function WorkspaceGroups({ projectId, children }: { projectId: string; children: ReactNode }) {
  const [revision, setRevision] = useState(0);
  const args = useMemo(() => projectId ? { projectId } : null, [projectId]);
  const read = useNativeRead<WorkspaceGroup[]>("list_workspace_groups", args, revision, true);
  const [dialog, setDialog] = useState<{ projectId: string; action: GroupAction } | null>(null);
  const groups = read.data ?? [];
  function refresh() { setRevision(value => value + 1); }
  const action = dialog?.projectId === projectId ? dialog.action : null;
  return <GroupContext value={{
    groups, error: read.error, loading: read.loading, refresh,
    open: action => setDialog({ projectId, action }),
  }}>
    {children}
    {action?.kind === "membership" ? <WorkspaceGroupMembershipDialog projectId={projectId} groups={groups} action={action}
      onClose={() => setDialog(null)} onSaved={() => { refresh(); setDialog(null); }} />
      : action && <WorkspaceGroupEditor projectId={projectId} action={action}
        onClose={() => setDialog(null)} onSaved={() => { refresh(); setDialog(null); }} />}
  </GroupContext>;
}

export function useWorkspaceGroups() { return useContext(GroupContext); }

export function WorkspaceGroupButton({ target, name, sessionId }: { target: GroupTarget; name: string; sessionId?: string }) {
  const context = useWorkspaceGroups();
  if (!context?.groups.length) return null;
  const label = `${name} 가상 그룹 설정`;
  return <button type="button" className="icon-button" aria-haspopup="dialog" aria-label={label} title={label}
    onClick={() => context.open({ kind: "membership", target, name, sessionId })}>
    <Tags size={15} aria-hidden />
  </button>;
}

function useGroupMutation(onSaved: () => void) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(command: string, args: Record<string, unknown>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      await invoke(command, args);
      onSaved();
    } catch (reason) {
      setError(String(reason));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { busy, error, save };
}

function WorkspaceGroupEditor({ projectId, action, onClose, onSaved }: {
  projectId: string;
  action: Exclude<GroupAction, { kind: "membership" }>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const group = action.kind === "create" ? undefined : action.group;
  const [name, setName] = useState(group?.name ?? "");
  const { busy, error, save } = useGroupMutation(onSaved);
  const descriptionId = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const deleting = action.kind === "delete";
  const title = action.kind === "create" ? "가상 그룹 만들기" : deleting ? "가상 그룹 삭제" : "가상 그룹 이름 변경";
  function submit(event: FormEvent) {
    event.preventDefault();
    const write = group ? { kind: action.kind, id: group.id, revision: group.revision, ...(deleting ? {} : { name }) }
      : { kind: "create", name };
    void save("write_workspace_group", { projectId, write });
  }
  return <Dialog title={title} busy={busy} onClose={onClose} role={deleting ? "alertdialog" : undefined}
    describedBy={deleting ? descriptionId : undefined} initialFocus={deleting ? cancel : undefined}>
    <form onSubmit={submit} aria-busy={busy}>
      {deleting ? <p className="confirm-copy" id={descriptionId}><strong>{group?.name}</strong> 그룹과 이 그룹의 바로가기를 삭제합니다.</p> :
        <label className="field">그룹 이름<input autoFocus required maxLength={80} value={name} disabled={busy}
          onChange={event => setName(event.target.value)} /></label>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button ref={cancel} type="button" className="secondary" onClick={onClose} disabled={busy}>취소</button>
        <button type="submit" className={deleting ? "danger" : "primary"}
          disabled={busy || (!deleting && (!name.trim() || name.trim() === group?.name))}>
          {deleting ? "그룹 삭제" : action.kind === "create" ? "만들기" : "저장"}
        </button>
      </div>
    </form>
  </Dialog>;
}

function WorkspaceGroupMembershipDialog({ projectId, groups, action, onClose, onSaved }: {
  projectId: string;
  groups: WorkspaceGroup[];
  action: Extract<GroupAction, { kind: "membership" }>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { busy, error, save } = useGroupMutation(onSaved);
  const [initial] = useState(() => new Set(groups.filter(group =>
    group.members.some(target => favoriteKey(target) === favoriteKey(action.target))).map(group => group.id)));
  const [selected, setSelected] = useState(initial);
  const addTo = groups.filter(group => selected.has(group.id) && !initial.has(group.id)).map(group => group.id);
  const removeFrom = groups.filter(group => !selected.has(group.id) && initial.has(group.id)).map(group => group.id);
  function submit(event: FormEvent) {
    event.preventDefault();
    void save("change_workspace_group_memberships", {
      projectId, target: action.target, addTo, removeFrom, sessionId: action.sessionId,
    });
  }
  return <Dialog title="가상 그룹 설정" busy={busy} onClose={onClose}>
    <form onSubmit={submit} aria-busy={busy}>
      <p className="confirm-copy"><strong>{action.name}</strong></p>
      <fieldset className="workspace-group-membership" disabled={busy}>
        <legend>그룹 선택</legend>
        {groups.map(group => <label key={group.id} className="files-check">
          <input type="checkbox" checked={selected.has(group.id)} onChange={event => {
            const checked = event.target.checked;
            setSelected(current => {
              const next = new Set(current);
              if (checked) next.add(group.id); else next.delete(group.id);
              return next;
            });
          }} /> {group.name}
        </label>)}
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" onClick={onClose} disabled={busy}>취소</button>
        <button type="submit" className="primary" disabled={busy || (!addTo.length && !removeFrom.length)}>저장</button>
      </div>
    </form>
  </Dialog>;
}

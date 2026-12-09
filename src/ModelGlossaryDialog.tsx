import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Plus, Search } from "lucide-react";
import { Dialog } from "./Dialog";

type Project = { id: string; name: string };
type Version = { id: string; revision: number };
type Details = { domain: string; term: string; definition: string; data_type: string; standard_name: string; prohibited_names: string[] };
type Entry = Version & Details;
type GlossaryPage = { terms: Entry[]; has_next: boolean };

export function ModelGlossaryDialog({ project, onClose }: { project?: Project; onClose: () => void }) {
  const [scope, setScope] = useState<"project" | "shared">(project ? "project" : "shared");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [result, setResult] = useState<{ key: string } & ({ list: GlossaryPage } | { error: string }) | null>(null);
  const [editing, setEditing] = useState<{ entry?: Entry } | null>(null);
  const [notice, setNotice] = useState("");
  const projectId = scope === "project" ? project?.id ?? null : null;
  const queryKey = JSON.stringify([projectId, search, page, reload]);
  const current = result?.key === queryKey ? result : null;
  const list = current && "list" in current ? current.list : null;

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      void invoke<GlossaryPage>("list_model_glossary", { projectId, search, page }).then(list => {
        if (active) setResult({ key: queryKey, list });
      }).catch(cause => { if (active) setResult({ key: queryKey, error: String(cause) }); });
    }, 150);
    return () => { active = false; window.clearTimeout(timer); };
  }, [projectId, search, page, queryKey]);

  function switchScope(next: typeof scope) {
    if (scope === next) return;
    setScope(next);
    setSearch("");
    setPage(0);
    setNotice("");
  }

  function closeEditor(message?: string) {
    setEditing(null);
    setReload(number => number + 1);
    if (message) setNotice(message);
  }

  return <Dialog title="모델 용어집" className="model-glossary-dialog" busy={!!editing} onClose={onClose}>
    <div className="model-glossary-body">
      {project && <div className="model-actions model-glossary-scope" role="group" aria-label="용어집 범위">
        <button type="button" className="secondary small" aria-pressed={scope === "project"} onClick={() => switchScope("project")}>프로젝트</button>
        <button type="button" className="secondary small" aria-pressed={scope === "shared"} onClick={() => switchScope("shared")}>작업 공간 공통</button>
      </div>}
      <p className="form-note">{scope === "project"
        ? `${project?.name} · 같은 도메인과 용어가 있으면 프로젝트 정의를 사용합니다.`
        : "이 작업 공간의 모든 프로젝트에서 사용할 용어를 관리합니다."}</p>
      <div className="model-glossary-tools">
        <label className="field">용어 검색
          <span className="model-glossary-search"><Search size={15} aria-hidden />
            <input type="search" value={search} maxLength={256} placeholder="용어, 정의, 표준명 또는 금지어"
              onChange={event => { setSearch(event.target.value); setPage(0); setNotice(""); }} />
          </span>
        </label>
        <button type="button" className="primary small" onClick={() => { setEditing({}); setNotice(""); }}>
          <Plus size={14} aria-hidden /> 용어 추가
        </button>
      </div>
      {notice && <p className="form-note" role="status">{notice}</p>}
      {!current && <p className="form-note" role="status">용어를 불러오는 중…</p>}
      {current && "error" in current && <p className="form-error" role="alert">{current.error}</p>}
      {list && <>
        {list.terms.length ? <div className="table-wrap model-glossary-table" role="region" aria-label="용어 목록 스크롤 영역" tabIndex={0}>
          <table aria-label="용어 목록"><thead><tr>
            <th scope="col">용어</th><th scope="col">정의</th><th scope="col">표준명 · 자료형</th><th scope="col">금지어</th>
          </tr></thead><tbody>{list.terms.map(entry => <tr key={entry.id}>
            <th scope="row">
              <button type="button" className="secondary small" aria-label={`${entry.term} 용어 편집`}
                onClick={() => { setEditing({ entry }); setNotice(""); }}>{entry.term}</button>
              {entry.domain && <small>{entry.domain}</small>}
            </th>
            <td><span className="model-glossary-snippet">{entry.definition || "—"}</span></td>
            <td><span className="model-glossary-snippet">{[entry.standard_name, entry.data_type].filter(Boolean).join(" · ") || "—"}</span></td>
            <td><span className="model-glossary-snippet">{entry.prohibited_names.join(", ") || "—"}</span></td>
          </tr>)}</tbody></table>
        </div> : <p className="form-note model-glossary-empty">{search.trim() ? "검색어와 일치하는 용어가 없습니다." : "이 범위에 등록된 용어가 없습니다."}</p>}
        {(page > 0 || list.has_next) && <div className="schema-compare-pages" role="group" aria-label="용어 목록 페이지">
          <button type="button" className="secondary small" disabled={!page} onClick={() => setPage(page - 1)}>이전</button>
          <span>{page + 1}페이지</span>
          <button type="button" className="secondary small" disabled={!list.has_next} onClick={() => setPage(page + 1)}>다음</button>
        </div>}
      </>}
    </div>
    {editing && <GlossaryEditor projectId={projectId} scopeName={scope === "project" ? project?.name ?? "" : "작업 공간 공통"}
      entry={editing.entry} onClose={() => closeEditor()} onSaved={message => {
        setPage(0);
        closeEditor(message);
      }} />}
  </Dialog>;
}

function GlossaryEditor({ projectId, scopeName, entry, onSaved, onClose }: {
  projectId: string | null; scopeName: string; entry?: Entry; onSaved: (message: string) => void; onClose: () => void;
}) {
  const [form, setForm] = useState({
    domain: entry?.domain ?? "", term: entry?.term ?? "", definition: entry?.definition ?? "",
    data_type: entry?.data_type ?? "", standard_name: entry?.standard_name ?? "",
    prohibited: entry?.prohibited_names.join("\n") ?? "",
  });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const pending = useRef(false);
  const version: Version | null = entry ? { id: entry.id, revision: entry.revision } : null;

  async function run(action: () => Promise<string>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { onSaved(await action()); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    if (!form.term.trim()) return;
    const { prohibited, ...values } = form;
    const details: Details = { ...values, prohibited_names: prohibited.split(/\r?\n/).map(line => line.trim()).filter(Boolean) };
    void run(async () => {
      await invoke("save_model_glossary_term", { projectId, previous: version, details });
      return "용어를 저장했습니다.";
    });
  }

  function remove() {
    if (!version) return;
    setConfirm(false);
    void run(async () => {
      await invoke("delete_model_glossary_term", { projectId, version });
      return "용어를 삭제했습니다.";
    });
  }

  return <Dialog title={entry ? "용어 편집" : "용어 추가"} className="model-glossary-editor" busy={busy || confirm} onClose={onClose}>
    <form onSubmit={save} aria-busy={busy}>
      <p className="form-note">{scopeName}</p>
      <fieldset className="model-glossary-fields" disabled={busy}>
        <label className="field">용어<input value={form.term} required maxLength={80}
          onChange={event => setForm({ ...form, term: event.target.value })} /></label>
        <label className="field">도메인<input value={form.domain} maxLength={80}
          onChange={event => setForm({ ...form, domain: event.target.value })} /></label>
        <label className="field">표준명<input value={form.standard_name} maxLength={256} spellCheck={false}
          onChange={event => setForm({ ...form, standard_name: event.target.value })} /></label>
        <label className="field">자료형<input value={form.data_type} maxLength={256} spellCheck={false}
          onChange={event => setForm({ ...form, data_type: event.target.value })} /></label>
        <label className="field model-glossary-wide">정의
          <textarea className="edit-value" rows={3} value={form.definition} maxLength={4096}
            onChange={event => setForm({ ...form, definition: event.target.value })} />
        </label>
        <label className="field model-glossary-wide">금지어 목록
          <textarea className="edit-value" rows={3} value={form.prohibited} placeholder="한 줄에 하나씩 입력" maxLength={4096} spellCheck={false}
            onChange={event => setForm({ ...form, prohibited: event.target.value })} />
        </label>
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {entry && <button type="button" className="secondary model-glossary-delete" disabled={busy} onClick={() => setConfirm(true)}>용어 삭제</button>}
        <button type="submit" className="primary" disabled={busy || !form.term.trim()}>용어 저장</button>
      </div>
    </form>
    {confirm && entry && <Dialog title="용어 삭제" role="alertdialog" busy={false} onClose={() => setConfirm(false)}>
      <div className="archive-dialog-body">
        <p className="confirm-copy"><strong>{entry.term}</strong> 용어를 {scopeName} 용어집에서 삭제합니다.</p>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={() => setConfirm(false)}>취소</button>
          <button type="button" className="danger" onClick={remove}>삭제</button>
        </div>
      </div>
    </Dialog>}
  </Dialog>;
}

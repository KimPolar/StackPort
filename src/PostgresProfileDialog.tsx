import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { DatabaseCertificateField, DatabaseProfileFields } from "./DatabaseProfileFields";
import { DatabaseProfileTest } from "./DatabaseProfileTest";
import type { PostgresProfile, PostgresProfileAction, PostgresSettings } from "./PostgresWorkspace";
import { profileActionVerb, profileSubmitVerb } from "./profileActions";

const initial: PostgresSettings = { name: "", host: "", port: 5432, database: "", username: "", environment: "DEV", ca_path: null };

export function PostgresProfileDialog({ action, projectId, onClose, onSaved }: {
  action: PostgresProfileAction;
  projectId: string;
  onClose: () => void;
  onSaved: (profile: PostgresProfile | null) => void;
}) {
  const nameInput = useRef<HTMLInputElement>(null);
  const [values, setValues] = useState("profile" in action ? action.profile.settings : { ...initial, ...action.initial });
  const [port, setPort] = useState(String(values.port));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const deleting = action.kind === "delete";
  const heading = "PostgreSQL 연결 " + profileActionVerb[action.kind];
  const input = { ...values, port: Number(port), ca_path: values.ca_path || null };

  function update<K extends keyof PostgresSettings>(key: K, value: PostgresSettings[K]) {
    setValues(current => ({ ...current, [key]: value }));
  }

  async function perform(work: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try { await work(); }
    catch (reason) { setError(String(reason)); }
    finally { pending.current = false; setBusy(false); }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void perform(async () => {
      if (!("profile" in action)) onSaved(await invoke<PostgresProfile>("create_postgres_profile", { projectId, input }));
      else {
        const { id, revision } = action.profile;
        if (action.kind === "edit") onSaved(await invoke<PostgresProfile>("update_postgres_profile", { id, revision, input }));
        else { await invoke("delete_postgres_profile", { id, revision }); onSaved(null); }
      }
    });
  }

  function chooseCa() {
    void perform(async () => {
      const path = await invoke<string | null>("choose_postgres_ca");
      if (path) update("ca_path", path);
    });
  }

  return <Dialog title={heading} className={deleting ? "" : "database-profile-dialog"} initialFocus={deleting ? undefined : nameInput}
    busy={busy} onClose={onClose}>
    <form onSubmit={save} aria-busy={busy}>
      {deleting ? <p className="confirm-copy"><strong>{action.profile.settings.name}</strong>의 저장된 연결을 삭제하고 열린 SQL 탭을 닫습니다.</p> :
        <DatabaseProfileFields disabled={busy}>
          <div className="database-profile-row">
            <label className="field">연결 이름<input ref={nameInput} value={values.name} required maxLength={80} onChange={event => update("name", event.target.value)} /></label>
            <label className="field">환경<select value={values.environment} onChange={event => update("environment", event.target.value as PostgresSettings["environment"])}>
              <option>DEV</option><option>STAGING</option><option>PROD</option></select></label>
          </div>
          <div className="postgres-profile-address database-profile-row">
            <label className="field">호스트 이름 또는 IP<input value={values.host} required spellCheck={false} onChange={event => update("host", event.target.value)} /></label>
            <label className="field">포트<input type="number" min="1" max="65535" value={port} required onChange={event => setPort(event.target.value)} /></label>
          </div>
          <div className="database-profile-row database-profile-pair">
            <label className="field">사용자 이름<input value={values.username} required spellCheck={false} maxLength={256} onChange={event => update("username", event.target.value)} /></label>
            <label className="field">데이터베이스 이름<input value={values.database} required spellCheck={false} maxLength={256} onChange={event => update("database", event.target.value)} /></label>
          </div>
          <DatabaseCertificateField value={values.ca_path} onChange={value => update("ca_path", value || null)} onChoose={chooseCa} />
        </DatabaseProfileFields>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {!deleting && <DatabaseProfileTest target={{ engine: "postgres", settings: input }} disabled={busy} />}
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>취소</button>
        <button type="submit" className={deleting ? "danger" : "primary"} disabled={busy}>{profileSubmitVerb[action.kind]}</button></div>
    </form>
  </Dialog>;
}

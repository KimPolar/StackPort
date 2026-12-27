import { useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { TriangleAlert } from "lucide-react";
import { Dialog } from "./Dialog";
import { DatabaseCertificateField, DatabaseProfileFields } from "./DatabaseProfileFields";
import { DatabaseProfileTest } from "./DatabaseProfileTest";
import { profileActionVerb, profileSubmitVerb, type ProfileAction } from "./profileActions";

export type RedisSettings = {
  name: string; host: string; port: number; database: number; username: string;
  environment: "DEV" | "STAGING" | "PROD"; tls: boolean; ca_path: string | null;
};
export type RedisProfile = { id: string; project_id: string; revision: number; settings: RedisSettings };
export type RedisProfileAction = ProfileAction<RedisProfile>;

const defaults: RedisSettings = { name: "", host: "", port: 6379, database: 0, username: "", environment: "DEV", tls: true, ca_path: null };

export function RedisProfileDialog({ action, projectId, onClose, onSaved }: {
  action: RedisProfileAction; projectId: string; onClose: () => void; onSaved: (profile: RedisProfile | null) => void;
}) {
  const [values, setValues] = useState("profile" in action ? action.profile.settings : { ...defaults, ...action.initial });
  const [port, setPort] = useState(String(values.port));
  const [database, setDatabase] = useState(String(values.database));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const deleting = action.kind === "delete";
  const title = "Redis 연결 " + profileActionVerb[action.kind];
  const input = { ...values, port: Number(port), database: Number(database), ca_path: values.tls && values.ca_path ? values.ca_path : null };

  function update<K extends keyof RedisSettings>(key: K, value: RedisSettings[K]) {
    setValues(current => ({ ...current, [key]: value }));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (!("profile" in action)) onSaved(await invoke<RedisProfile>("create_redis_profile", { projectId, input }));
      else if (action.kind === "edit") onSaved(await invoke<RedisProfile>("update_redis_profile", { id: action.profile.id, revision: action.profile.revision, input }));
      else { await invoke("delete_redis_profile", { id: action.profile.id, revision: action.profile.revision }); onSaved(null); }
    } catch (reason) { setError(String(reason)); }
    finally { pending.current = false; setBusy(false); }
  }

  async function chooseCertificate() {
    try {
      const path = await invoke<string | null>("choose_postgres_ca");
      if (path) update("ca_path", path);
    } catch (reason) { setError(String(reason)); }
  }

  return <Dialog title={title} className={deleting ? "" : "database-profile-dialog"} initialFocus={deleting ? undefined : nameInput}
    busy={busy} onClose={onClose}>
    <form aria-busy={busy} onSubmit={event => void save(event)}>
      {deleting ? <p className="confirm-copy"><strong>{action.profile.settings.name}</strong>의 저장된 연결 설정을 삭제합니다.</p> :
        <DatabaseProfileFields disabled={busy}>
          <div className="database-profile-row">
            <label className="field">연결 이름<input ref={nameInput} required maxLength={80} value={values.name} onChange={event => update("name", event.target.value)} /></label>
            <label className="field">환경<select value={values.environment} onChange={event => update("environment", event.target.value as RedisSettings["environment"])}>
              <option>DEV</option><option>STAGING</option><option>PROD</option></select></label>
          </div>
          <div className="postgres-profile-address database-profile-row">
            <label className="field">호스트 이름 또는 IP<input required spellCheck={false} value={values.host} onChange={event => update("host", event.target.value)} /></label>
            <label className="field">포트<input type="number" min={1} max={65535} required value={port} onChange={event => setPort(event.target.value)} /></label>
          </div>
          <div className="database-profile-row database-profile-pair">
            <label className="field">ACL 사용자 이름<input maxLength={256} spellCheck={false} value={values.username} onChange={event => update("username", event.target.value)} /></label>
            <label className="field">DB 번호<input type="number" min={0} max={4294967295} required value={database} onChange={event => setDatabase(event.target.value)} /></label>
          </div>
          <div className="database-profile-row database-profile-transport">
            <label className="field">전송 방식<select value={values.tls ? "tls" : "tcp"} onChange={event => update("tls", event.target.value === "tls")}>
              <option value="tls">TLS · 인증서 검증</option><option value="tcp">일반 TCP</option></select></label>
            {values.tls ? <DatabaseCertificateField value={values.ca_path} onChange={value => update("ca_path", value)} onChoose={chooseCertificate} /> :
              <p className="form-note" role="status"><TriangleAlert aria-hidden size={15} />일반 TCP는 암호와 데이터를 평문으로 전송합니다.</p>}
          </div>
        </DatabaseProfileFields>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {!deleting && <DatabaseProfileTest target={{ engine: "redis", settings: input }} disabled={busy} />}
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>취소</button>
        <button type="submit" className={deleting ? "danger" : "primary"} disabled={busy}>{profileSubmitVerb[action.kind]}</button></div>
    </form>
  </Dialog>;
}

import { useRef, useState, type FormEvent } from "react";
import { ChevronRight, TriangleAlert } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { DatabaseProfileTest } from "./DatabaseProfileTest";
import { profileActionVerb, profileSubmitVerb, type ProfileAction } from "./profileActions";
import { DatabaseCertificateField, DatabaseProfileFields } from "./DatabaseProfileFields";

export type MysqlSettings = { name: string; host: string; port: number; username: string; database: string | null;
  environment: "DEV" | "STAGING" | "PROD"; tls: boolean; ca_path: string | null;
  client_certificate_path: string | null; client_key_path: string | null };
export type MysqlProfile = { id: string; project_id: string; revision: number; settings: MysqlSettings };
export type MysqlProfileAction = ProfileAction<MysqlProfile>;
type TlsPath = "ca_path" | "client_certificate_path" | "client_key_path";

const defaults: MysqlSettings = { name: "", host: "", port: 3306, username: "", database: null, environment: "DEV", tls: true, ca_path: null,
  client_certificate_path: null, client_key_path: null };

export function MysqlProfileDialog({ action, projectId, onSaved, onClose }: {
  action: MysqlProfileAction; projectId: string; onSaved: (profile: MysqlProfile | null) => void; onClose: () => void;
}) {
  const [settings, setSettings] = useState("profile" in action ? action.profile.settings : { ...defaults, ...action.initial });
  const [port, setPort] = useState(String(settings.port));
  const [clientAuthOpen, setClientAuthOpen] = useState(Boolean(settings.client_certificate_path || settings.client_key_path));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const deleting = action.kind === "delete";
  const title = "MySQL 계열 연결 " + profileActionVerb[action.kind];
  const input = { ...settings, port: Number(port), database: settings.database || null,
    ca_path: settings.tls ? settings.ca_path || null : null,
    client_certificate_path: settings.tls ? settings.client_certificate_path || null : null,
    client_key_path: settings.tls ? settings.client_key_path || null : null };

  function update<K extends keyof MysqlSettings>(key: K, value: MysqlSettings[K]) {
    setSettings(current => ({ ...current, [key]: value }));
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true; setBusy(true); setError("");
    try {
      if (!("profile" in action)) onSaved(await invoke<MysqlProfile>("create_mysql_profile", { projectId, input }));
      else {
        const target = { id: action.profile.id, revision: action.profile.revision };
        if (action.kind === "edit") onSaved(await invoke<MysqlProfile>("update_mysql_profile", { ...target, input }));
        else { await invoke("delete_mysql_profile", target); onSaved(null); }
      }
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  async function chooseTlsFile(field: TlsPath) {
    try {
      const path = field === "ca_path"
        ? await invoke<string | null>("choose_postgres_ca")
        : await invoke<string | null>("choose_mysql_client_tls_file", { key: field === "client_key_path" });
      if (path) update(field, path);
    } catch (cause) { setError(String(cause)); }
  }

  function tlsFile(field: TlsPath, label?: string, chooseLabel?: string, required = false) {
    return <DatabaseCertificateField label={label} chooseLabel={chooseLabel} required={required}
      value={settings[field]} onChange={value => update(field, value)} onChoose={() => void chooseTlsFile(field)} />;
  }

  return <Dialog title={title} className={deleting ? "" : "database-profile-dialog"} initialFocus={deleting ? undefined : nameInput}
    busy={busy} onClose={onClose}>
    <form aria-busy={busy} onSubmit={event => void save(event)}>
      {deleting ? <p className="confirm-copy"><strong>{action.profile.settings.name}</strong>의 저장된 연결 설정을 삭제합니다.</p> :
        <DatabaseProfileFields disabled={busy}>
          <div className="database-profile-row">
            <label className="field">연결 이름<input ref={nameInput} required maxLength={80} value={settings.name} onChange={event => update("name", event.target.value)} /></label>
            <label className="field">환경<select value={settings.environment} onChange={event => update("environment", event.target.value as MysqlSettings["environment"])}>
              <option>DEV</option><option>STAGING</option><option>PROD</option></select></label>
          </div>
          <div className="postgres-profile-address database-profile-row">
            <label className="field">호스트 이름 또는 IP<input required spellCheck={false} value={settings.host} onChange={event => update("host", event.target.value)} /></label>
            <label className="field">포트<input type="number" min={1} max={65535} required value={port} onChange={event => setPort(event.target.value)} /></label>
          </div>
          <div className="database-profile-row database-profile-pair">
            <label className="field">사용자 이름<input required spellCheck={false} maxLength={128} value={settings.username} onChange={event => update("username", event.target.value)} /></label>
            <label className="field">시작 데이터베이스 (선택)<input spellCheck={false} maxLength={64} value={settings.database ?? ""} onChange={event => update("database", event.target.value)} /></label>
          </div>
          <div className="database-profile-row database-profile-transport">
            <label className="field">전송 방식<select value={settings.tls ? "tls" : "tcp"} onChange={event => update("tls", event.target.value === "tls")}>
              <option value="tls">TLS · 인증서 검증</option><option value="tcp">일반 TCP</option></select></label>
            {settings.tls ? tlsFile("ca_path") :
              <p className="form-note" role="status"><TriangleAlert aria-hidden size={15} />일반 TCP 연결에는 TLS 전송 보호가 적용되지 않습니다.</p>}
          </div>
          {settings.tls && <details open={clientAuthOpen}
            onToggle={event => {
              const section = event.currentTarget;
              setClientAuthOpen(section.open);
              if (section.open && section.querySelector("summary:focus")) section.scrollIntoView({ block: "nearest" });
            }}>
            <summary><ChevronRight aria-hidden size={15} />클라이언트 인증서 (선택)</summary>
            <p className="form-note">서버가 클라이언트 인증서를 요구하면 PEM 인증서와 암호화되지 않은 PEM 개인 키를 함께 지정하세요.</p>
            {tlsFile("client_certificate_path", "클라이언트 인증서 경로", "클라이언트 인증서 파일 선택", !!settings.client_key_path)}
            {tlsFile("client_key_path", "클라이언트 개인 키 경로", "클라이언트 개인 키 파일 선택", !!settings.client_certificate_path)}
          </details>}
        </DatabaseProfileFields>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {!deleting && <DatabaseProfileTest target={{ engine: "mysql", settings: input }} disabled={busy} />}
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>취소</button>
        <button type="submit" className={deleting ? "danger" : "primary"} disabled={busy}>{profileSubmitVerb[action.kind]}</button></div>
    </form>
  </Dialog>;
}

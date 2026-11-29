import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

type Configuration = {
  host: string; port: string; security: "tls" | "starttls";
  from: string; to: string; username: string; attach_result: boolean;
};
type Settings = {
  revision: number; configuration: (Omit<Configuration, "port"> & { port: number }) | null;
  enabled: boolean; password_supported: boolean; password_saved: boolean; warning: string | null;
};

const defaultConfiguration: Configuration = {
  host: "", port: "465", security: "tls", from: "", to: "", username: "", attach_result: false,
};

export function BackupEmailDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [configuration, setConfiguration] = useState<Configuration>(defaultConfiguration);
  const [enabled, setEnabled] = useState(false);
  const [password, setPassword] = useState("");
  const [clearPassword, setClearPassword] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const configured = Boolean(configuration.host || configuration.from || configuration.to || configuration.username);

  function apply(next: Settings) {
    setSettings(next);
    setConfiguration(next.configuration ? { ...next.configuration, port: String(next.configuration.port) } : defaultConfiguration);
    setEnabled(next.enabled);
    setPassword("");
    setClearPassword(false);
  }

  async function load() {
    setBusy(true);
    setError("");
    setNotice("");
    try { apply(await invoke<Settings>("backup_email_settings")); }
    catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  useEffect(() => {
    dialog.current?.showModal();
    void load();
  }, []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      apply(await invoke<Settings>("save_backup_email_settings", { input: {
        revision: settings.revision,
        configuration: configured ? { ...configuration, port: Number(configuration.port) } : null,
        enabled, password: password || null, clear_password: clearPassword,
      } }));
      setNotice("이메일 설정을 저장했습니다.");
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  function set<K extends keyof Configuration>(key: K, value: Configuration[K]) {
    setConfiguration(current => ({ ...current, [key]: value }));
  }

  return <dialog ref={dialog} className="dialog" aria-labelledby="backup-email-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <div className="dialog-heading"><h2 id="backup-email-title">백업 결과 이메일</h2></div>
    <form onSubmit={event => void save(event)}>
      <p className="form-note">이 작업 공간에서 백업 배치가 끝나면 배치 ID, 결과, 시각, 항목 수를 보냅니다.</p>
      <fieldset disabled={busy || !settings}>
        <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> 배치 결과 이메일 전송</label>
        <label className="field">SMTP 서버<input required={enabled || configured} value={configuration.host} maxLength={253}
          onChange={event => set("host", event.target.value)} /></label>
        <div className="backup-plan-fields">
          <label className="field">연결 보안<select value={configuration.security} onChange={event => {
            const security = event.target.value as Configuration["security"];
            setConfiguration(current => ({ ...current, security,
              port: current.port === (current.security === "tls" ? "465" : "587") ? (security === "tls" ? "465" : "587") : current.port,
            }));
          }}><option value="tls">TLS</option><option value="starttls">STARTTLS 필수</option></select></label>
          <label className="field">SMTP 포트<input type="number" min={1} max={65535} required={enabled || configured}
            value={configuration.port} onChange={event => set("port", event.target.value)} /></label>
        </div>
        <label className="field">보내는 주소<input type="email" required={enabled || configured} value={configuration.from} maxLength={254}
          onChange={event => set("from", event.target.value)} /></label>
        <label className="field">받는 주소<input type="email" required={enabled || configured} value={configuration.to} maxLength={254}
          onChange={event => set("to", event.target.value)} /></label>
        {settings?.password_supported && <>
          <label className="field">SMTP 사용자 이름<input value={configuration.username} maxLength={320}
            onChange={event => set("username", event.target.value)} /></label>
          <label className="field">SMTP 암호<input type="password" autoComplete="new-password" disabled={clearPassword}
            maxLength={512} value={password} onChange={event => setPassword(event.target.value)} /></label>
          {settings.password_saved && <label><input type="checkbox" checked={clearPassword} onChange={event => {
            setClearPassword(event.target.checked);
            if (event.target.checked) setPassword("");
          }} /> 저장한 암호 삭제</label>}
          <p className="form-note">{settings.password_saved ? "저장한 암호가 있습니다. 새 값을 입력하면 교체합니다." : "계정 암호는 Windows 자격 증명 관리자에 저장합니다."}</p>
        </>}
        <label><input type="checkbox" checked={configuration.attach_result} onChange={event => set("attach_result", event.target.checked)} /> 결과 요약 JSON 첨부</label>
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      {settings?.warning && <p className="form-error" role="alert">{settings.warning}</p>}
      {notice && <p className="form-note" role="status">{notice}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => void load()}>다시 불러오기</button>
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button>
        <button type="submit" className="primary" disabled={busy || !settings}>저장</button>
      </div>
    </form>
  </dialog>;
}

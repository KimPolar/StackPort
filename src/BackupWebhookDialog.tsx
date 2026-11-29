import { useEffect, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";

type Settings = {
  revision: number; endpoint: string; enabled: boolean;
  token_supported: boolean; token_saved: boolean; warning: string | null;
};

export function BackupWebhookDialog({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [enabled, setEnabled] = useState(false);
  const [token, setToken] = useState("");
  const [clearToken, setClearToken] = useState(false);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  function apply(next: Settings) {
    setSettings(next);
    setEndpoint(next.endpoint);
    setEnabled(next.enabled);
    setToken("");
    setClearToken(false);
  }

  async function load() {
    setBusy(true);
    setError("");
    setNotice("");
    try { apply(await invoke<Settings>("backup_webhook_settings")); }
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
      const next = await invoke<Settings>("save_backup_webhook_settings", {
        input: { revision: settings.revision, endpoint, enabled, token: token || null, clear_token: clearToken },
      });
      apply(next);
      setNotice("Webhook 설정을 저장했습니다.");
    } catch (cause) { setError(String(cause)); }
    finally { setBusy(false); }
  }

  return <dialog ref={dialog} className="dialog" aria-labelledby="backup-webhook-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <h2 id="backup-webhook-title">백업 결과 Webhook</h2>
    <form onSubmit={event => void save(event)}>
      <p className="form-note">이 작업 공간의 배치가 끝날 때 상태, 시각, 항목 수를 전송합니다.</p>
      <fieldset disabled={busy || !settings}>
        <label><input type="checkbox" checked={enabled} onChange={event => setEnabled(event.target.checked)} /> 배치 결과 전송</label>
        <label className="field">수신 주소<input type="url" required={enabled} value={endpoint} maxLength={2048}
          onChange={event => setEndpoint(event.target.value)} /></label>
        {settings?.token_supported && <>
          <label className="field">인증 토큰<input type="password" autoComplete="new-password" disabled={clearToken}
            maxLength={1024} value={token} onChange={event => setToken(event.target.value)} /></label>
          {settings.token_saved && <label><input type="checkbox" checked={clearToken} onChange={event => {
            setClearToken(event.target.checked);
            if (event.target.checked) setToken("");
          }} /> 저장한 토큰 삭제</label>}
          <p className="form-note">{settings.token_saved ? "저장한 토큰이 있습니다. 새 값을 입력하면 교체합니다." : "인증 토큰은 Windows 자격 증명 관리자에 저장합니다."}</p>
        </>}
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

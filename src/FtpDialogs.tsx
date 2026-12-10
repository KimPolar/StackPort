import { useEffect, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import type { Directory } from "./fileBrowse";
import type { FtpSecurity, QuickFtpTarget } from "./quickConnect";
import { isLocalFilename, localFilePath, type TransferSelection } from "./SftpTransferDialog";
import { SftpTransferStatus, useSftpTransfer } from "./SftpTransferStatus";

type Encoding = "utf8" | "korean" | "windows1252";
type FtpSettings = {
  security: FtpSecurity; host: string; port: number; username: string; active: boolean; ascii: boolean; encoding: Encoding;
  caFile: string | null; proxy: { host: string; port: number; username: string | null } | null;
};
type OpenedFtp = { id: string; endpoint: string; directory: Directory; proxied: boolean; initial_directory_error?: string };
export type FtpConnection = OpenedFtp & { settings: FtpSettings };
export type FtpTransferResult = { path: string; bytes: string; sha256: string; warning?: string; kind: TransferSelection["kind"] };

export function FtpConnectDialog({ target, reconnect, onClose, onOpened }: {
  target?: QuickFtpTarget | null;
  reconnect?: { settings: FtpSettings; folder: string };
  onClose: () => void;
  onOpened: (connection: FtpConnection) => Promise<void>;
}) {
  const original = reconnect?.settings;
  const initial = original ?? target;
  const [security, setSecurity] = useState<FtpSecurity>(initial?.security ?? "explicit_tls");
  const [host, setHost] = useState(initial?.host ?? "");
  const [port, setPort] = useState(initial ? String(initial.port) : "21");
  const [username, setUsername] = useState(initial?.username ?? "");
  const [password, setPassword] = useState("");
  const [startFolder, setStartFolder] = useState(reconnect?.folder ?? target?.path ?? "");
  const [allowPlaintext, setAllowPlaintext] = useState(false);
  const [active, setActive] = useState(original?.active ?? false);
  const [ascii, setAscii] = useState(original?.ascii ?? false);
  const [encoding, setEncoding] = useState<Encoding>(original?.encoding ?? "utf8");
  const [caFile, setCaFile] = useState(original?.caFile ?? "");
  const [useProxy, setUseProxy] = useState(Boolean(original?.proxy));
  const [proxyHost, setProxyHost] = useState(original?.proxy?.host ?? "");
  const [proxyPort, setProxyPort] = useState(original?.proxy ? String(original.proxy.port) : "1080");
  const [proxyAuthentication, setProxyAuthentication] = useState(original?.proxy?.username != null);
  const [proxyUser, setProxyUser] = useState(original?.proxy?.username ?? "");
  const [proxyPassword, setProxyPassword] = useState("");
  const [pending, setPending] = useState<"connect" | "certificate" | null>(null);
  const [error, setError] = useState("");
  const insecure = security === "ftp";

  async function connect(event: FormEvent) {
    event.preventDefault();
    if (pending || (insecure && !allowPlaintext)) return;
    setError("");
    setPending("connect");
    const settings: FtpSettings = original ?? {
      host: host.trim(), port: Number(port), username, security, active, ascii, encoding,
      caFile: insecure ? null : caFile || null,
      proxy: useProxy ? { host: proxyHost.trim(), port: Number(proxyPort), username: proxyAuthentication ? proxyUser : null } : null,
    };
    const { proxy } = settings;
    try {
      const opened = await invoke<OpenedFtp>("open_ftp", { input: {
        host: settings.host, port: settings.port, username: settings.username, password, security: settings.security, allow_plaintext: allowPlaintext,
        active: settings.active, ascii: settings.ascii, encoding: settings.encoding, ca_file: settings.caFile,
        start_folder: reconnect?.folder ?? (startFolder || null),
        proxy: proxy ? { host: proxy.host, port: proxy.port,
          authentication: proxy.username !== null ? { username: proxy.username, password: proxyPassword } : null } : null,
      } });
      await onOpened({ ...opened, settings });
      setPassword(""); setProxyPassword("");
    } catch (error) { setError(String(error)); }
    finally { setPending(null); }
  }

  async function chooseCertificate() {
    setPending("certificate");
    setError("");
    try {
      const file = await invoke<string | null>("choose_ftp_ca_file");
      if (file) setCaFile(file);
    } catch (error) { setError(String(error)); }
    finally { setPending(null); }
  }

  return <Dialog title={reconnect ? "FTP / FTPS 다시 연결" : "FTP / FTPS 연결"} className="ftp-connect-dialog" busy={pending !== null} onClose={onClose}>
    <form onSubmit={event => void connect(event)}>
      <fieldset disabled={pending !== null}>
        <label className="field">프로토콜<select value={security} disabled={Boolean(reconnect)} onChange={event => {
          const next = event.target.value as FtpSecurity;
          const preferred = security === "implicit_tls" ? "990" : "21";
          if (port === preferred) setPort(next === "implicit_tls" ? "990" : "21");
          setSecurity(next);
          setAllowPlaintext(false);
        }}>
          <option value="explicit_tls">FTPS (명시적 TLS)</option>
          <option value="implicit_tls">FTPS (암시적 TLS)</option>
          <option value="ftp">FTP (암호화 없음)</option>
        </select></label>
        {insecure && <div className="ftp-plaintext-note">
          <p>FTP는 사용자 이름, 암호와 파일을 평문으로 전송합니다.</p>
          <label className="files-check"><input type="checkbox" required checked={allowPlaintext} onChange={event => setAllowPlaintext(event.target.checked)} /> 평문 전송을 허용합니다</label>
        </div>}
        <div className="ftp-host-fields">
          <label className="field">호스트<input required value={host} readOnly={Boolean(reconnect)} maxLength={253} autoComplete="off" spellCheck={false} onChange={event => setHost(event.target.value)} /></label>
          <label className="field">포트<input required type="number" min={1} max={65535} value={port} readOnly={Boolean(reconnect)} onChange={event => setPort(event.target.value)} /></label>
        </div>
        <div className="ftp-option-fields">
          <label className="field">사용자 이름<input required value={username} readOnly={Boolean(reconnect)} maxLength={1024} autoComplete="off" onChange={event => setUsername(event.target.value)} /></label>
          <label className="field">암호<input type="password" value={password} maxLength={4096} autoComplete="off" onChange={event => setPassword(event.target.value)} /></label>
        </div>
        {(target || reconnect) && <label className="field">원격 시작 폴더<input value={startFolder} readOnly={Boolean(reconnect)} maxLength={4096} placeholder="서버 기본 폴더"
          spellCheck={false} onChange={event => setStartFolder(event.target.value)} /></label>}
        {reconnect && useProxy && <p className="form-note">SOCKS5 프록시 · {proxyHost}:{proxyPort}</p>}
        {reconnect && proxyAuthentication && <label className="field">프록시 암호<input required type="password" value={proxyPassword} maxLength={255}
          autoComplete="off" onChange={event => setProxyPassword(event.target.value)} /></label>}
        {!reconnect && <details className="ftp-connect-options">
          <summary>전송 설정</summary>
          <div className="ftp-option-fields">
            <label className="field">데이터 연결<select value={active ? "active" : "passive"} disabled={useProxy} onChange={event => setActive(event.target.value === "active")}>
              <option value="passive">수동 (Passive)</option><option value="active">능동 (Active)</option>
            </select></label>
            <label className="field">파일 전송 형식<select value={ascii ? "ascii" : "binary"} onChange={event => setAscii(event.target.value === "ascii")}>
              <option value="binary">바이너리</option><option value="ascii">ASCII (텍스트 줄바꿈 변환)</option>
            </select></label>
            <label className="field">경로 인코딩<select value={encoding} onChange={event => setEncoding(event.target.value as Encoding)}>
              <option value="utf8">UTF-8</option><option value="korean">한국어 (CP949)</option><option value="windows1252">서유럽어 (Windows-1252)</option>
            </select></label>
            <label className="field">프록시<select value={useProxy ? "socks5" : "direct"} onChange={event => {
              const enabled = event.target.value === "socks5";
              setUseProxy(enabled);
              if (enabled) setActive(false);
              else setProxyPassword("");
            }}><option value="direct">직접 연결</option><option value="socks5">SOCKS5</option></select></label>
          </div>
          {useProxy && <>
            <div className="ftp-host-fields">
              <label className="field">프록시 호스트<input required value={proxyHost} maxLength={253} autoComplete="off" spellCheck={false} onChange={event => setProxyHost(event.target.value)} /></label>
              <label className="field">프록시 포트<input required type="number" min={1} max={65535} value={proxyPort} onChange={event => setProxyPort(event.target.value)} /></label>
            </div>
            <label className="files-check"><input type="checkbox" checked={proxyAuthentication} onChange={event => {
              setProxyAuthentication(event.target.checked);
              if (!event.target.checked) setProxyPassword("");
            }} /> 프록시 사용자 인증</label>
            {proxyAuthentication && <>
              <div className="ftp-option-fields">
                <label className="field">프록시 사용자 이름<input required value={proxyUser} maxLength={255} autoComplete="off"
                  onChange={event => setProxyUser(event.target.value)} /></label>
                <label className="field">프록시 암호<input required type="password" value={proxyPassword} maxLength={255} autoComplete="off"
                  onChange={event => setProxyPassword(event.target.value)} /></label>
              </div>
              <p className="form-note">SOCKS5 인증 정보는 프록시까지 평문으로 전송됩니다.</p>
            </>}
          </>}
          {!insecure && <label className="field">추가 신뢰 CA 인증서 (선택)<span className="file-input">
            <input value={caFile} placeholder="시스템 신뢰 인증서 사용" onChange={event => setCaFile(event.target.value)} />
            <button type="button" className="secondary small" onClick={() => void chooseCertificate()}>파일 선택</button>
          </span></label>}
        </details>}
      </fieldset>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="submit" className="primary" disabled={pending !== null || (insecure && !allowPlaintext)}>{pending === "connect" ? "연결 중…" : "연결"}</button>
      </div>
    </form>
  </Dialog>;
}

export function FtpTransferDialog({ connection, file, onExitGuard, onClose, onSaved }: {
  connection: FtpConnection;
  file: TransferSelection;
  onExitGuard: (guard: (() => void) | null) => void;
  onClose: () => void;
  onSaved: (result: FtpTransferResult) => void;
}) {
  const downloading = file.kind === "download";
  const action = downloading ? "다운로드" : "업로드";
  const [destination, setDestination] = useState(() => file.kind === "download"
    ? localFilePath(file.folder, isLocalFilename(file.name) ? file.name : "다운로드") : file.name);
  const [exitNotice, setExitNotice] = useState(false);
  const transfer = useSftpTransfer(connection.id, action, "cancel_ftp_transfer");
  useEffect(() => {
    if (!transfer.running) return;
    onExitGuard(() => setExitNotice(true));
    return () => onExitGuard(null);
  }, [transfer.running, onExitGuard]);

  async function start(event: FormEvent) {
    event.preventDefault();
    setExitNotice(false);
    const outcome = file.kind === "download"
      ? await transfer.run("download_ftp_file", { input: { source: file.location, destination } })
      : await transfer.run("upload_ftp_file", { input: { source: file.location, directory: file.remoteDirectory, filename: destination } });
    if (!outcome) return;
    const path = file.kind === "download" ? destination : outcome.saved_as
      ? `${file.remotePath.replace(/\/$/, "")}/${outcome.saved_as}` : file.remotePath;
    onSaved({ path, kind: file.kind, bytes: outcome.bytes, sha256: outcome.sha256, warning: outcome.warning });
  }

  return <Dialog title={`FTP 파일 ${action}`} busy={transfer.running} onClose={onClose}>
    <form onSubmit={event => void start(event)}>
      <p className="confirm-copy files-download-source"><strong>{file.name}</strong><br />{connection.endpoint}
        {file.kind === "upload" && <><br />{file.remotePath}</>}
      </p>
      <label className="field">{downloading ? "로컬 저장 경로" : "원격 파일 이름 (서버가 고유 이름 할당)"}
        <input required value={destination} maxLength={4096} onChange={event => setDestination(event.target.value)} disabled={transfer.running} />
      </label>
      <SftpTransferStatus transfer={transfer} />
      {exitNotice && transfer.running && <p className="form-note" role="status">전송을 마치거나 중단한 뒤 앱을 닫으세요.</p>}
      <div className="dialog-actions">
        {transfer.running ? <button type="button" className="secondary" disabled={!transfer.canCancel} onClick={() => void transfer.cancel()}>{action} 중단</button>
          : <button type="submit" className="primary">{action}</button>}
      </div>
    </form>
  </Dialog>;
}

import { useEffect, useRef, useState } from "react";
import { ImagePlus, Info, Layers3, RotateCcw, X } from "lucide-react";
import { normalizedProfileLogo, readProfileLogo } from "./profileLogo";
import type { ToolPreferences } from "./toolPreferences";
import "./workspaceProfile.css";

type Branding = { name: string; message: string; logo: string };
export type PresentationPreset = {
  branding: Branding | null;
  hidden: ToolPreferences["hidden"] | null;
  startup: ToolPreferences["startup"] | null;
};
const blank: Branding = { name: "", message: "", logo: "" };
export const noPreset: PresentationPreset = { branding: null, hidden: null, startup: null };
const controls = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function normalize(input: Branding): Branding {
  const { name, message, logo } = input;
  const png = logo ? normalizedProfileLogo(logo) : "";
  if (typeof name !== "string" || name.length > 32 || typeof message !== "string" || message.length > 280 ||
      typeof logo !== "string" || png === null) throw new Error("프로필 형식이 올바르지 않습니다.");
  return { name: name.replace(controls, "").replaceAll("\n", "").trim(), message: message.replace(controls, "").trim(), logo: png };
}

type Location = { data_mode: string; data_directory: string };
async function storageKey(location: Location) {
  // Portable mode has its own WebView directory, which moves with the app.
  const prefix = "stackport.profile.v1.";
  if (location.data_mode !== "custom") return prefix + location.data_mode;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(location.data_directory));
  return prefix + Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
}

export function useWorkspaceProfile(location: Location | null, preset: PresentationPreset | null) {
  const [value, setValue] = useState(blank);
  const [message, setMessage] = useState("");
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const managed = Boolean(preset?.branding);

  useEffect(() => {
    if (!location || !preset) return;
    let active = true;
    function apply(raw: string | null, startup: boolean) {
      try {
        const next = normalize(preset!.branding ?? (raw ? JSON.parse(raw) : blank));
        setValue(next);
        if (startup) setMessage(next.message);
        setError("");
      } catch {
        setValue(blank);
        setError("프로필을 읽지 못해 기본 표시를 사용합니다.");
      }
    }
    if (preset.branding) {
      apply(null, true);
      return;
    }
    let currentKey = "";
    function receive(event: StorageEvent) {
      if (event.storageArea === window.localStorage && (event.key === currentKey || event.key === null)) apply(event.newValue, false);
    }
    void storageKey(location).then(id => {
      if (!active) return;
      currentKey = id;
      setKey(id);
      apply(window.localStorage.getItem(id), true);
      window.addEventListener("storage", receive);
    }).catch(() => { if (active) setError("저장 공간에 접근할 수 없어 프로필을 읽지 못했습니다."); });
    return () => { active = false; window.removeEventListener("storage", receive); };
  }, [location, preset]);

  function change(next: Branding) {
    if (managed || !key) return;
    setValue(next);
    try {
      if (next === blank) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, JSON.stringify({ ...next, name: next.name.trim(), message: next.message.trim() }));
      setError("");
    } catch { setError("프로필을 저장할 수 없어 현재 창에만 적용됩니다."); }
    if (!next.message.trim()) setMessage("");
  }

  return { value, message, dismiss: () => setMessage(""), change, managed, error, ready: managed || Boolean(key) };
}
export type WorkspaceProfile = ReturnType<typeof useWorkspaceProfile>;

export function ProfileMark({ value }: { value: Branding }) {
  const [failed, setFailed] = useState("");
  const title = value.name.trim() || "StackPort";
  return <>
    <span className="brand-mark" aria-hidden>
      {value.logo && failed !== value.logo
        ? <img alt="" src={value.logo} onError={() => setFailed(value.logo)} />
        : <Layers3 size={17} strokeWidth={2.2} />}
    </span>
    <span className="brand-name" title={title}>{title}</span>
  </>;
}

export function StartupMessage({ profile }: { profile: WorkspaceProfile }) {
  if (!profile.message) return null;
  return <section className="profile-announcement" aria-label="시작 메시지">
    <Info size={15} aria-hidden /><p>{profile.message}</p>
    <button className="icon-button" aria-label="시작 메시지 닫기" title="시작 메시지 닫기" onClick={profile.dismiss}>
      <X size={15} aria-hidden />
    </button>
  </section>;
}

export function ProfileSettings({ profile }: { profile: WorkspaceProfile }) {
  const { value, change, managed, ready, error } = profile;
  const picker = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [fileError, setFileError] = useState("");
  const disabled = managed || !ready || loading;
  async function select(file: File) {
    setFileError("");
    setLoading(true);
    try { change({ ...value, logo: await readProfileLogo(file) }); }
    catch (reason) { setFileError(reason instanceof Error ? reason.message : "로고를 불러올 수 없습니다."); }
    finally { setLoading(false); }
  }
  return <div className="profile-settings">
    <div className="profile-preview" aria-label="상단 표시 미리보기"><ProfileMark value={value} /></div>
    {managed && <p>조직에서 지정한 프로필입니다.</p>}
    <label className="field">앱 표시 이름
      <input type="text" maxLength={32} disabled={disabled} placeholder="StackPort" value={value.name}
        onChange={event => change({ ...value, name: event.target.value.replace(controls, "") })} />
    </label>
    <div className="profile-logo-picker">
      <strong>로고</strong>
      <input ref={picker} type="file" hidden disabled={disabled} accept="image/png" aria-label="로고 PNG 파일"
        onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void select(file);
        }} />
      <button type="button" className="secondary small" disabled={disabled} onClick={() => picker.current?.click()}>
        <ImagePlus size={14} aria-hidden />{loading ? "불러오는 중…" : "로고 선택"}
      </button>
      {value.logo && <button type="button" className="secondary small" disabled={disabled}
        onClick={() => { setFileError(""); change({ ...value, logo: "" }); }}>로고 지우기</button>}
      <p>PNG · 최대 2 MiB · 가로와 세로 각각 2,048픽셀 이하</p>
      {fileError && <p className="form-error" role="alert">{fileError}</p>}
    </div>
    <label className="field">시작 메시지
      <textarea maxLength={280} rows={3} disabled={disabled} placeholder="앱을 열 때 표시할 안내를 입력하세요."
        value={value.message} onChange={event => change({ ...value, message: event.target.value.replace(controls, "") })} />
    </label>
    <p>이름과 로고는 이 작업 공간 상단에 표시됩니다. 시작 메시지는 다음에 앱을 열 때 표시됩니다.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="profile-reset">
      <button type="button" className="secondary small" disabled={disabled}
        onClick={() => { setFileError(""); change(blank); }}>
        <RotateCcw size={13} aria-hidden />프로필 기본값 복원
      </button>
    </div>
  </div>;
}

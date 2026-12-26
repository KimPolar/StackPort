import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LockKeyhole, Plus, ShieldCheck } from "lucide-react";
import "./columnMask.css";

type MaskSettings = { revision: number; columns: string[]; active: string[]; locked: string[] };

function names(text: string) {
  const seen = new Set<string>();
  return text.split(/\r?\n/).map(item => item.trim()).filter(item => {
    if (!item || seen.has(item.toLowerCase())) return false;
    seen.add(item.toLowerCase());
    return true;
  });
}

function same(left: string[], right: string[]) {
  return left.length === right.length && left.every((name, index) => right[index] === name);
}

export function ColumnMaskPanel({ id, visible, busy, setBusy, onDirty, discard, onDiscard, onResume }: {
  id: string; visible: boolean; busy: boolean; setBusy: (value: boolean) => void; onDirty: (dirty: boolean) => void;
  discard: boolean; onDiscard: () => void; onResume: () => void;
}) {
  const [settings, setSettings] = useState<MaskSettings | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const resume = useRef<HTMLButtonElement>(null);
  const columns = names(text);
  const dirty = !!settings && !same(settings.columns, columns);
  const pending = !!settings && !same(settings.active, settings.columns);

  useEffect(() => {
    if (!visible || settings) return;
    let active = true;
    setError("");
    invoke<MaskSettings>("column_mask_settings").then(value => {
      if (active) { setSettings(value); setText(value.columns.join("\n")); }
    }).catch(e => { if (active) setError(String(e)); });
    return () => { active = false; };
  }, [settings, visible, retry]);

  useEffect(() => { if (visible && discard) resume.current?.focus(); }, [visible, discard]);

  function update(next: string) {
    setText(next);
    onDirty(!!settings && !same(settings.columns, names(next)));
  }

  async function save() {
    if (!settings || !dirty || busy || columns.length > 128) return;
    setBusy(true);
    setError("");
    try {
      const saved = await invoke<MaskSettings>("save_column_mask_settings", { revision: settings.revision, columns });
      setSettings(saved);
      setText(saved.columns.join("\n"));
      onDirty(false);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }

  const existing = new Set([...columns, ...settings?.locked ?? []].map(name => name.toLowerCase()));
  const suggestions = ["email", "phone", "password", "이메일", "전화번호"].filter(name => !existing.has(name));
  return <>
    <div className="appearance-panel mask-panel" role="tabpanel" id={id + "-mask"}
      aria-labelledby={id + "-tab-mask"} hidden={!visible}>
      {settings && <>
        <div className="mask-status">
          <ShieldCheck size={18} aria-hidden />
          <div><strong>현재 적용 중</strong>
            <p>{settings.active.length ? settings.active.join(", ") : "작업 공간에 지정한 열이 없습니다."}</p>
            {!!settings.locked.length && <p className="mask-locked"><LockKeyhole size={12} aria-hidden />실행 환경에서 고정 · {settings.locked.join(", ")}</p>}
          </div>
        </div>
        <label className="field" htmlFor={id + "-columns"}>
          <span>가릴 열 이름 <small>{columns.length} / 128</small></span>
          <textarea ref={input} id={id + "-columns"} value={text} disabled={busy || discard} spellCheck={false} rows={4}
            aria-describedby={id + "-mask-info"} aria-invalid={columns.length > 128}
            placeholder="열 이름을 한 줄에 하나씩 입력하세요." onChange={event => update(event.target.value)} />
        </label>
        {!!suggestions.length && <div className="mask-add" role="group" aria-label="자주 쓰는 열 추가">
          {suggestions.map(name => <button key={name} type="button" className="secondary small"
            disabled={busy || discard || columns.length >= 128} onClick={() => {
              update([...columns, name].join("\n"));
              input.current?.focus();
            }}><Plus size={12} aria-hidden />{name}</button>)}
        </div>}
        <p id={id + "-mask-info"}>모든 관계형 DB에서 대소문자 구분 없이 결과 열 이름을 대조합니다. 일치하는 값은 표와 복사본, CSV·JSON 파일에 <strong>••••</strong>로 표시합니다.</p>
        <p>다른 이름으로 조회한 열과 백업 파일에는 원본 값이 포함될 수 있습니다.</p>
        {columns.length > 128 && <p className="form-error" role="alert">열 이름을 128개 이내로 줄이세요.</p>}
      </>}
      {!settings && !error && <p role="status">설정을 불러오는 중입니다.</p>}
      {error && <div className="mask-retry"><p className="form-error" role="alert">{error}</p>
        <button type="button" className="secondary small" disabled={busy} onClick={() => {
          setSettings(null); onDirty(false); onResume(); setRetry(value => value + 1);
        }}>{dirty ? "입력 취소 후 다시 불러오기" : "다시 불러오기"}</button></div>}
    </div>
    {visible && settings && <div className="appearance-footer mask-footer">
      {discard ? <>
        <strong role="alert">저장하지 않은 변경을 버릴까요?</strong>
        <button type="button" ref={resume} className="secondary small" onClick={() => { onResume(); requestAnimationFrame(() => input.current?.focus()); }}>계속 편집</button>
        <button type="button" className="secondary small" onClick={onDiscard}>버리고 닫기</button>
      </> : <>
        <span role="status">{pending ? "저장됨 · 앱을 다시 시작하면 적용됩니다." : "저장 후 앱을 다시 시작하면 적용됩니다."}</span>
        <button className="primary small" type="button" disabled={!dirty || busy || columns.length > 128} onClick={() => void save()}>
          {busy ? "저장 중" : "마스킹 저장"}
        </button>
      </>}
    </div>}
  </>;
}

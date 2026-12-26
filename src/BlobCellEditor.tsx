import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FolderOpen } from "lucide-react";
import { blobHexError, blobLimitMessage, normalizeBlobHex, readBlobFile, staticPngSource } from "./blobCell";
import "./blobCellEditor.css";

type Props = { column?: string; value: string; onChange: (value: string) => void };

export function BlobCellEditor({ column, value, onChange }: Props) {
  const field = useId();
  const picker = useRef<HTMLInputElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const applyFile = useRef(onChange);
  const selection = useRef<number | null>(null);
  const [notice, setNotice] = useState("");
  const [loaded, setLoaded] = useState("");
  const [reading, setReading] = useState(false);
  const error = blobHexError(value);
  const png = useMemo(() => staticPngSource(value), [value]);

  // A file may finish after other fields have changed in a multi-row draft.
  useLayoutEffect(() => { applyFile.current = onChange; }, [onChange]);

  useLayoutEffect(() => {
    if (selection.current !== null && editor.current === document.activeElement) {
      editor.current?.setSelectionRange(selection.current, selection.current);
    }
    selection.current = null;
  }, [value]);

  function edit(text: string, cursor: number) {
    try {
      const next = normalizeBlobHex(text);
      const caret = next.length === text.length ? cursor : text.slice(0, cursor).replace(/[ \t\r\n]/g, "").length;
      if (next !== value) selection.current = caret;
      setNotice("");
      onChange(next);
    } catch {
      setNotice(blobLimitMessage);
    }
  }

  async function chooseFile(file: File) {
    setNotice("");
    setReading(true);
    try {
      const hex = await readBlobFile(file);
      // A row change unmounts this editor. Do not apply a late file read to a
      // different cell, a reverted draft or a pending confirmation.
      const input = editor.current;
      if (input && !input.matches(":disabled") && input.value === value) applyFile.current(hex);
    } catch (cause) {
      if (editor.current) setNotice(cause instanceof Error ? cause.message : "파일을 읽을 수 없습니다.");
    } finally {
      if (editor.current) setReading(false);
    }
  }

  return <div className="blob-editor">
    <div className="blob-toolbar">
      <label htmlFor={field}>{column ? "값" : "변경할 값"}</label>
      <input ref={picker} type="file" hidden aria-label={column ? column + " BLOB 파일" : "BLOB 파일"} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = "";
        if (file) void chooseFile(file);
      }} />
      <button type="button" disabled={reading} className="secondary small" onClick={() => picker.current?.click()}>
        <FolderOpen size={14} aria-hidden />{reading ? "읽는 중…" : "파일에서 읽기"}
      </button>
    </div>
    <textarea id={field} ref={editor} className="edit-value" value={value} rows={4} aria-invalid={!!error}
      aria-label={column ? column + " 값" : undefined}
      aria-describedby={field + "-note"} placeholder="00 1A FF" readOnly={reading} spellCheck={false}
      onChange={event => edit(event.currentTarget.value, event.currentTarget.selectionStart)} />
    <div className="blob-note" id={field + "-note"}>
      {error ? <span role="alert">{error}</span> : <span>HEX · {(value.length / 2).toLocaleString("ko-KR")} / 8,192 B</span>}
      {!value && <span>빈 BLOB</span>}
      {notice && <span role="alert">{notice}</span>}
    </div>
    {png && <img className="blob-preview" src={png} alt="셀 PNG 미리보기" hidden={loaded !== png}
      onLoad={event => setLoaded(event.currentTarget.src)} onError={() => setLoaded("")} />}
  </div>;
}

import { useId, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { SchemaModelImportDialog } from "./SchemaModelImportDialog";
import { modelEngines, type ModelEngine } from "./schemaModel";
import type { ModelProject } from "./schemaModelNavigation";
import { indexSchemaDiagram, type DiagramTable } from "./sqlSchemaDiagram";
import { fileEncodings, type FileEncoding } from "./structuredFilePreview";

type DdlSnapshot = { tables: DiagramTable[]; ignored_statements: number; omitted_options: number };
const identity = (value: string) => value;

export function ModelDdlImportDialog({ project, onClose, onCreated }: {
  project: ModelProject;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const [path, setPath] = useState("");
  const [engine, setEngine] = useState<ModelEngine>("sqlite");
  const [encoding, setEncoding] = useState<FileEncoding | "auto">("auto");
  const [snapshot, setSnapshot] = useState<DdlSnapshot | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const field = useId();
  const relationships = useMemo(() => snapshot && indexSchemaDiagram(snapshot.tables, identity).relationships, [snapshot]);

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const source = path.trim();
    if (!source) return;
    void run(async () => {
      setSnapshot(await invoke<DdlSnapshot>("read_schema_model_ddl", { source, engine, encoding: encoding === "auto" ? null : encoding }));
    });
  }

  if (snapshot && relationships) {
    return <SchemaModelImportDialog project={project} engine={engine} connection={path.trim()} sourceLabel="SQL DDL 파일"
      tables={snapshot.tables} relations={relationships} initialSelection={snapshot.tables.map(table => table.name)}
      ignoredStatements={snapshot.ignored_statements} omittedOptions={snapshot.omitted_options}
      onCreated={onCreated} onClose={onClose} />;
  }

  return <Dialog title="SQL DDL 가져오기" busy={busy} onClose={onClose} initialFocus={input}>
    <form onSubmit={submit} aria-busy={busy}>
      <div className="field">
        <label htmlFor={field + "-path"}>SQL DDL 파일 경로</label>
        <div className="file-input">
          <input id={field + "-path"} ref={input} value={path} required disabled={busy} onChange={event => { setPath(event.target.value); setError(""); }} />
          <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
            const selected = await invoke<string | null>("choose_sql_document_path", { save: false });
            if (selected) setPath(selected);
          })}>찾아보기</button>
        </div>
      </div>
      <div className="field">
        <label htmlFor={field + "-engine"}>SQL 방언</label>
        <select id={field + "-engine"} value={engine} disabled={busy} onChange={event => setEngine(event.target.value as ModelEngine)}>
          {Object.entries(modelEngines).filter(([value]) => value !== "snowflake")
            .map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        </select>
      </div>
      <div className="field">
        <label htmlFor={field + "-encoding"}>파일 인코딩</label>
        <select id={field + "-encoding"} value={encoding} disabled={busy} onChange={event => setEncoding(event.target.value as FileEncoding | "auto")}>
          <option value="auto">자동 (BOM 또는 UTF-8)</option>
          {Object.entries(fileEncodings).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="submit" className="primary" disabled={busy || !path.trim()}>{busy ? "읽는 중…" : "구조 읽기"}</button>
      </div>
    </form>
  </Dialog>;
}

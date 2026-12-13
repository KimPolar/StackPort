import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { ObjectDefinitionPanel } from "./ObjectDefinitionPanel";
import { isMysqlModel, modelDdlEngines, modelEngines, type ModelDocument, type ModelEngine } from "./schemaModel";

type Preview = {
  sql: string;
  schemas: number;
  tables: string[];
  foreign_keys: { source: string; target: string; source_columns: string[]; target_columns: string[] }[];
  warnings: string[];
};
type Result = { engine: ModelEngine } & ({ preview: Preview } | { error: string });

export function ModelDdlPreviewDialog({ document, revision, dirty, onClose }: {
  document: ModelDocument;
  revision: number;
  dirty: boolean;
  onClose: () => void;
}) {
  const [target, setTarget] = useState<ModelEngine>("sqlite");
  const engine = document.engine ?? target;
  const [result, setResult] = useState<Result | null>(null);
  const current = result?.engine === engine ? result : null;
  const preview = current && "preview" in current ? current.preview : null;
  const engineName = modelEngines[engine];

  useEffect(() => {
    let live = true;
    void invoke<Preview>("preview_schema_model_ddl", { document, engine }).then(preview => {
      if (live) setResult({ engine, preview });
    }).catch(cause => {
      if (live) setResult({ engine, error: String(cause) });
    });
    return () => { live = false; };
  }, [document, engine]);

  return <Dialog title="모델 DDL 미리보기" className="model-ddl-preview" busy={false} onClose={onClose}>
    <div className="model-ddl-content" aria-busy={!current}>
      <p className="form-note"><strong>{document.name}</strong> · {dirty ? "편집 중인 초안" : `버전 ${revision}`}{document.engine && ` · ${engineName}`}</p>
      {!document.engine && <label className="field">대상 DB 엔진
        <select value={engine} onChange={event => { setResult(null); setTarget(event.target.value as ModelEngine); }}>
          {Object.entries(modelDdlEngines).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>}
      {!current && <p className="form-note" role="status">생성 SQL을 준비하는 중…</p>}
      {current && "error" in current && <p className="form-error" role="alert">{current.error}</p>}
      {preview && <>
        <p className="form-note">{preview.schemas > 0 && `${isMysqlModel(engine) ? "데이터베이스" : "스키마"} 준비 ${preview.schemas}개 · `}테이블 생성 {preview.tables.length}개 · 외래 키 {preview.foreign_keys.length}개</p>
        {preview.foreign_keys.length > 0 && <details className="model-ddl-dependencies">
          <summary>외래 키 의존 관계</summary>
          <ul>{preview.foreign_keys.map((key, index) => <li key={index}>
            <code>{key.source}</code> ({key.source_columns.join(", ")}) → <code>{key.target}</code> ({key.target_columns.join(", ")})
          </li>)}</ul>
        </details>}
        {preview.warnings.length > 0 && <ul className="model-import-warnings">{preview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
        <ObjectDefinitionPanel text={preview.sql} target={document.name} engine={engineName} title="생성 SQL" />
      </>}
    </div>
  </Dialog>;
}

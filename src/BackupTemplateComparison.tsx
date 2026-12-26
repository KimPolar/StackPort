import { useEffect, useState } from "react";
import { ChevronDown, GitCompareArrows, RefreshCw } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { BackupBatchTemplate } from "./BackupBatchTemplateDialog";
import { backupTemplateChanges, type TemplateChange } from "./backupTemplateChanges";

const labels = { added: "추가", removed: "제외", changed: "변경" };

function ChangeList({ preview, baseline }: { preview: BackupBatchTemplate; baseline: number }) {
  const [rows, setRows] = useState<TemplateChange[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    void invoke<BackupBatchTemplate>("read_backup_batch_template", { id: preview.id, revision: baseline })
      .then(previous => {
        if (!live) return;
        if (previous.id !== preview.id || previous.revision !== baseline) { setFailed(true); return; }
        setRows(backupTemplateChanges(previous, preview));
      })
      .catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [preview, baseline, attempt]);

  if (failed) return <div className="template-changes-notice">
    <span role="alert">비교 기준 버전을 불러오지 못했습니다.</span>
    <button type="button" className="secondary small" onClick={() => { setFailed(false); setAttempt(value => value + 1); }}>
      <RefreshCw size={13} aria-hidden /> 다시 시도
    </button>
  </div>;
  if (!rows) return <p role="status">변경 내용을 확인하고 있습니다.</p>;
  if (!rows.length) return <p role="status">두 버전의 배치 설정과 계획이 같습니다.</p>;
  return <ul aria-label="버전별 변경 내용">
    {rows.map(({ kind, title, detail }, index) => <li key={index}>
      <span data-change={kind}>{labels[kind]}</span>
      <div><strong>{title}</strong><p>{detail}</p></div>
    </li>)}
  </ul>;
}

export function BackupTemplateComparison({ preview, versions, busy }: {
  preview: BackupBatchTemplate;
  versions: { revision: number; name: string }[];
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const candidates = versions.filter(version => version.revision !== preview.revision);
  // History is newest first. Default to the previous version, or the next one for v1.
  const [baseline, setBaseline] = useState(() => (candidates.find(version => version.revision < preview.revision)
    ?? candidates.at(-1))?.revision);
  if (!baseline) return null;
  return <section className="template-changes" aria-label="버전 비교">
    <button className="template-changes-toggle" type="button" aria-expanded={open} disabled={busy}
      onClick={() => setOpen(value => !value)}>
      <GitCompareArrows size={15} aria-hidden /> 버전 비교
      <span>v{baseline} → v{preview.revision}</span>
      <ChevronDown size={15} aria-hidden />
    </button>
    {open && <div className="template-changes-body">
      <div className="template-changes-base">
        <label>비교 기준
          <select value={baseline} disabled={busy} onChange={event => setBaseline(Number(event.target.value))}>
            {candidates.map(version =>
              <option key={version.revision} value={version.revision}>v{version.revision} · {version.name}</option>)}
          </select>
        </label>
        <strong>선택한 버전 v{preview.revision}</strong>
      </div>
      <ChangeList key={baseline} preview={preview} baseline={baseline} />
    </div>}
  </section>;
}

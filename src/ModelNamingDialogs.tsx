import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { modelEngines, type ModelDocument, type ModelEngine } from "./schemaModel";

const targets = { table: "테이블", column: "열", key: "키" } as const;
const issueTargets = { schema: "스키마", table: "테이블", column: "열", primary_key: "기본 키", foreign_key: "외래 키" } as const;
const cases = { any: "제한 없음", lower: "소문자", upper: "대문자" } as const;
type RuleKind = keyof typeof targets;
type Rule = { prefix: string; suffix: string; max_chars: number | null; letter_case: keyof typeof cases };
type Rules = Record<RuleKind, Rule> & { check_keywords: boolean };
type Policy = { revision: number; rules: Rules };
type Issue = { entity: string; table: string; target: keyof typeof issueTargets; name: string | null; messages: string[] };
const pageSize = 30;

export function ModelNamingRulesDialog({ projectId, projectName, onClose }: {
  projectId: string; projectName: string; onClose: () => void;
}) {
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const fieldId = useId();
  const pending = useRef(false);
  useEffect(() => {
    let live = true;
    void invoke<Policy>("model_naming_rules", { projectId }).then(policy => {
      if (live) setPolicy(policy);
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId, loadVersion]);

  function change(kind: RuleKind, rule: Rule) {
    setPolicy(previous => previous && { ...previous, rules: { ...previous.rules, [kind]: rule } });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!policy || pending.current) return;
    pending.current = true;
    setSaving(true);
    setError("");
    try {
      await invoke("save_model_naming_rules", { projectId, expected: policy.revision, rules: policy.rules });
      onClose();
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setSaving(false); }
  }

  return <Dialog title="모델 명명 규칙" className="model-naming-dialog" busy={saving} onClose={onClose}>
    <form onSubmit={event => void save(event)} aria-busy={saving || (!policy && !error)}>
      <p className="form-note">{projectName}</p>
      {!policy && !error && <p className="form-note" role="status">명명 규칙을 불러오는 중…</p>}
      {policy && <>
        {(Object.entries(targets) as [RuleKind, string][]).map(([kind, label]) => {
          const rule = policy.rules[kind];
          return <fieldset className="model-naming-rule" key={kind} disabled={saving}>
            <legend>{label}</legend>
            <label className="field">접두어<input value={rule.prefix} maxLength={256}
              onChange={event => change(kind, { ...rule, prefix: event.target.value })} /></label>
            <label className="field">접미어<input value={rule.suffix} maxLength={256}
              onChange={event => change(kind, { ...rule, suffix: event.target.value })} /></label>
            <label className="field">최대 글자 수<input type="number" min={1} max={256} placeholder="제한 없음" value={rule.max_chars ?? ""}
              onChange={event => change(kind, { ...rule, max_chars: event.target.value ? Number(event.target.value) : null })} /></label>
            <div className="field">
              <label htmlFor={`${fieldId}-${kind}`}>대소문자</label>
              <select id={`${fieldId}-${kind}`} value={rule.letter_case}
                onChange={event => change(kind, { ...rule, letter_case: event.target.value as Rule["letter_case"] })}>
                {Object.entries(cases).map(([value, title]) => <option key={value} value={value}>{title}</option>)}
              </select>
            </div>
          </fieldset>;
        })}
        <label className="files-check model-name-keywords">
          <input type="checkbox" disabled={saving} checked={policy.rules.check_keywords} onChange={event => {
            const check_keywords = event.target.checked;
            setPolicy(previous => previous && { ...previous, rules: { ...previous.rules, check_keywords } });
          }} /> DB 키워드 검사
        </label>
      </>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {error && <button type="button" className="secondary" disabled={saving} onClick={() => {
          setPolicy(null); setError(""); setLoadVersion(version => version + 1);
        }}>규칙 다시 불러오기</button>}
        {policy && <button type="submit" className="primary" disabled={saving}>규칙 저장</button>}
      </div>
    </form>
  </Dialog>;
}

export function ModelNameCheckDialog({ projectId, document, onInspect, onClose }: {
  projectId: string; document: ModelDocument; onInspect: (entity: string) => void; onClose: () => void;
}) {
  const [engine, setEngine] = useState<ModelEngine>(document.engine ?? "postgres");
  const [result, setResult] = useState<{ issues: Issue[] } | { error: string } | null>(null);
  const [page, setPage] = useState(0);
  const engineId = useId();
  useEffect(() => {
    let live = true;
    void invoke<Issue[]>("check_model_names", { projectId, document, engine }).then(issues => {
      if (live) setResult({ issues });
    }).catch(cause => { if (live) setResult({ error: String(cause) }); });
    return () => { live = false; };
  }, [projectId, document, engine]);
  const issues = result && "issues" in result ? result.issues : null;
  const pages = Math.ceil((issues?.length ?? 0) / pageSize);

  return <Dialog title="모델 이름 검사" className="model-naming-dialog" busy={false} onClose={onClose}>
    <div className="model-name-check" aria-busy={!result}>
      <p className="form-note"><strong>{document.name}</strong>{document.engine && ` · ${modelEngines[document.engine]}`}</p>
      {!document.engine && <div className="field model-name-engine">
        <label htmlFor={engineId}>검사할 DB 엔진</label>
        <select id={engineId} value={engine} onChange={event => { setEngine(event.target.value as ModelEngine); setResult(null); setPage(0); }}>
          {Object.entries(modelEngines).map(([value, title]) => <option value={value} key={value}>{title}</option>)}
        </select>
      </div>}
      {!result && <p className="form-note" role="status">모델 이름을 검사하는 중…</p>}
      {result && "error" in result && <p className="form-error" role="alert">{result.error}</p>}
      {issues && <p className="form-note" role="status">{issues.length ? `수정할 이름 ${issues.length}개` : "명명 규칙에 맞습니다."}</p>}
      {!!issues?.length && <div className="table-wrap model-name-issues" role="region" aria-label="이름 검사 결과 스크롤 영역" tabIndex={0}>
        <table aria-label="이름 검사 결과"><thead><tr><th scope="col">위치</th><th scope="col">이름</th><th scope="col">검사 결과</th></tr></thead>
          <tbody>{issues.slice(page * pageSize, (page + 1) * pageSize).map((issue, index) => <tr key={index}>
            <th scope="row"><button type="button" className="secondary small" onClick={() => onInspect(issue.entity)}>{issue.table || "이름 없는 테이블"}</button></th>
            <td>{issueTargets[issue.target]} <strong>{issue.name?.trim() ? issue.name : "이름 없음"}</strong></td>
            <td><ul>{issue.messages.map(message => <li key={message}>{message}</li>)}</ul></td>
          </tr>)}</tbody>
        </table>
      </div>}
      {pages > 1 && <div className="schema-compare-pages" role="group" aria-label="이름 검사 결과 페이지">
        <button type="button" className="secondary small" disabled={page === 0} onClick={() => setPage(page - 1)}>이전</button>
        <span>{page + 1} / {pages}</span>
        <button type="button" className="secondary small" disabled={page + 1 === pages} onClick={() => setPage(page + 1)}>다음</button>
      </div>}
    </div>
  </Dialog>;
}

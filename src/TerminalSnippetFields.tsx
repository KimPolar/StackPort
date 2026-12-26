import { useId } from "react";
import { LockKeyhole, SquareTerminal, TriangleAlert } from "lucide-react";
import { snippetParameters, type SnippetInput, type SnippetParameter } from "./terminalSnippets";
import "./terminalSnippetFields.css";

const shellNames = { any: "공통", powershell: "PowerShell", cmd: "CMD", posix: "POSIX 셸" };

export function TerminalSnippetEditor({ draft, onChange, scopeName }: {
  draft: SnippetInput;
  onChange: (value: SnippetInput) => void;
  scopeName: string;
}) {
  const id = useId();
  const bytes = new TextEncoder().encode(draft.body).byteLength;
  let parameters: SnippetParameter[] = [];
  let error = "";
  if (draft.body) {
    try { parameters = snippetParameters(draft.body); }
    catch (cause) { error = cause instanceof Error ? cause.message : "매개변수 형식을 확인하세요."; }
  }

  return <div className="terminal-snippet-fields">
    <div className="snippet-editor-identity">
      <label className="field">스니펫 이름
        <input autoComplete="off" value={draft.name} onChange={event => onChange({ ...draft, name: event.target.value })} />
      </label>
      <label className="field">셸 종류
        <select value={draft.shell} onChange={event => onChange({ ...draft, shell: event.target.value as SnippetInput["shell"] })}>
          {Object.entries(shellNames).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
        </select>
      </label>
    </div>
    <div className="field snippet-editor-command">
      <div className="snippet-field-heading">
        <label htmlFor={id}>명령 템플릿</label>
        <span id={id + "-size"} className={bytes > 4095 ? "form-error" : undefined}>
          UTF-8 · {bytes.toLocaleString("ko-KR")} / 4,095바이트
        </span>
      </div>
      <input id={id} type="text" value={draft.body} spellCheck={false} autoComplete="off" autoCapitalize="off"
        aria-describedby={id + "-size " + id + "-syntax " + id + "-parameters"} aria-invalid={!!error || bytes > 4095}
        onChange={event => onChange({ ...draft, body: event.target.value })} />
      <div id={id + "-syntax"} className="snippet-field-hint">
        <p>명령은 한 줄로 입력하세요. 매개변수는 따옴표로 감싸지 말고 다른 인자와 공백으로 구분하세요.</p>
        <p>예시 <code>{"echo {{이름}} {{개수=20}}"}</code></p>
        <p>이 예시에서 이름은 필수이고 개수의 기본값은 20입니다.</p>
      </div>
    </div>
    {error ? <p id={id + "-parameters"} className="form-error" role="alert">{error}</p> :
      <div id={id + "-parameters"} className="snippet-detected" role="status">
        <strong>매개변수 {parameters.length}개</strong>
        {parameters.map(parameter => <span key={parameter.name}>
          <bdi>{parameter.name}</bdi>
          <small>{parameter.sensitive ? "민감" : parameter.defaultValue === undefined ? "필수" : "기본값 있음"}</small>
        </span>)}
      </div>}
    <div className="snippet-storage-note">
      <TriangleAlert size={15} aria-hidden />
      <div><strong>저장 범위 · {scopeName}</strong>
        <p>템플릿과 기본값은 원문 그대로 저장됩니다. 암호나 토큰 등 비밀값은 넣지 마세요.</p>
      </div>
    </div>
  </div>;
}

export function TerminalSnippetPreview({ snippet, parameters, values, onChange, command, warning }: {
  snippet: SnippetInput;
  parameters: SnippetParameter[];
  values: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
  command: string | null;
  warning: string;
}) {
  const hint = useId();
  const sensitive = parameters.some(parameter => parameter.sensitive);
  return <div className="terminal-snippet-fields">
    <div className="snippet-field-heading">
      <h3>{snippet.name}</h3>
      <span>{shellNames[snippet.shell]}</span>
    </div>
    <div className="snippet-command">
      <h4>명령 템플릿</h4>
      <pre aria-label="명령 템플릿" tabIndex={0}>{snippet.body}</pre>
    </div>
    {parameters.length > 0 && <fieldset className="snippet-parameters">
      <legend>매개변수 {parameters.length}개</legend>
      <p id={hint} className="snippet-field-hint">{sensitive
        ? "민감한 값은 스니펫에 저장되지 않으며 미리보기에서 가려집니다."
        : "암호나 토큰 등 비밀값은 입력하지 마세요."}</p>
      <div className="snippet-parameter-list">
        {parameters.map(({ name, defaultValue, sensitive }) => <label key={name} className="field">
          <span className="snippet-field-heading">
            <bdi>{name}</bdi>
            <span>{sensitive ? <><LockKeyhole size={12} aria-hidden />민감</> : defaultValue === undefined ? "필수" : "기본값 있음"}</span>
          </span>
          <input type={sensitive ? "password" : "text"} autoComplete={sensitive ? "new-password" : "off"}
            spellCheck={false} autoCapitalize="off" aria-label={name} aria-describedby={hint}
            value={Object.hasOwn(values, name) ? values[name] : ""}
            onChange={event => onChange({ ...values, [name]: event.target.value })} />
        </label>)}
      </div>
    </fieldset>}
    <div className="snippet-command snippet-resolved">
      <h4><SquareTerminal size={15} aria-hidden />입력 미리보기</h4>
      {command !== null
        ? <pre aria-label="입력 미리보기" tabIndex={0}>{command}</pre>
        : <p className="snippet-field-hint">명령을 미리 보려면 입력값을 확인하세요.</p>}
      {warning && <p className="form-error" role="alert">{warning}</p>}
    </div>
  </div>;
}

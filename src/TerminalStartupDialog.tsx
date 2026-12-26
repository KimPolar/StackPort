import { useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { Monitor, Play, ShieldAlert } from "lucide-react";
import { Dialog } from "./Dialog";
import { prepareStartup, type StartupPlan } from "./terminalStartup";
import "./terminalStartupDialog.css";

const shellNames = { powershell: "PowerShell", cmd: "CMD" };

export function TerminalStartupDialog({ initialShell, busy, error, onClose, onLaunch }: {
  initialShell: "powershell" | "cmd";
  busy: boolean;
  error: string;
  onClose: () => void;
  onLaunch: (plan: StartupPlan) => void;
}) {
  const [shell, setShell] = useState(initialShell);
  const [command, setCommand] = useState("");
  const [keepTab, setKeepTab] = useState(true);
  const [plan, setPlan] = useState<StartupPlan | null>(null);
  const [validation, setValidation] = useState("");
  const [attempted, setAttempted] = useState(false);
  const consumed = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const preview = useRef<HTMLPreElement>(null);
  const commandId = useId();
  const keepNote = useId();
  const problem = validation || (attempted && !busy ? error : "");

  function guardLine(event: ClipboardEvent<HTMLInputElement> | DragEvent<HTMLInputElement>) {
    const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
    const text = data.getData("text/plain");
    if (["\r", "\n", "\u0085", "\u2028", "\u2029"].some(separator => text.includes(separator))) {
      event.preventDefault();
      setValidation("여러 줄은 입력할 수 없습니다. 한 줄만 선택해 다시 붙여넣으세요.");
    }
  }

  function review() {
    if (busy || plan) return;
    try {
      setPlan(prepareStartup({ shell, command, keepTab }));
      setValidation("");
      consumed.current = false;
    } catch (reason) {
      setValidation(reason instanceof Error ? reason.message : "실행할 명령을 확인하세요.");
    }
  }

  function launch() {
    if (!plan || busy || consumed.current) return;
    consumed.current = true;
    setAttempted(true);
    onLaunch(plan);
  }

  return <Dialog key={plan ? "review" : "edit"} className="terminal-startup" title="시작 명령"
    initialFocus={plan ? preview : input} busy={busy} interceptEscape onClose={onClose}>
    <div className="terminal-startup-body">
      <div className="startup-target">
        <span><Monitor size={16} aria-hidden /><strong>이 PC</strong></span>
        {plan ? <strong>{shellNames[plan.shell]}</strong> : <label>셸 종류
          <select value={shell} disabled={busy} onChange={event => {
            setShell(event.currentTarget.value as StartupPlan["shell"]);
            setValidation("");
          }}>
            <option value="powershell">PowerShell</option>
            <option value="cmd">CMD</option>
          </select>
        </label>}
      </div>
      <div className="startup-command">
        {plan ? <>
          <strong>실행할 명령</strong>
          <pre ref={preview} tabIndex={0} aria-label="실행할 명령">{plan.command}</pre>
        </> : <>
          <label htmlFor={commandId}>실행할 명령</label>
          <input ref={input} id={commandId} type="text" autoComplete="off" autoCapitalize="off" spellCheck={false}
            placeholder="명령을 한 줄로 입력하세요." value={command} disabled={busy}
            onPaste={guardLine} onDrop={guardLine} onChange={event => {
              setCommand(event.currentTarget.value);
              setValidation("");
            }} />
        </>}
      </div>
      <div className="startup-retention">
        {plan ? <strong>{plan.keepTab ? "종료 후 탭 유지" : "정상 종료 시 탭 닫기"}</strong> :
          <label><input type="checkbox" checked={keepTab} aria-describedby={keepNote} disabled={busy}
            onChange={event => setKeepTab(event.currentTarget.checked)} />종료 후 탭 유지</label>}
        <p id={keepNote}>{(plan?.keepTab ?? keepTab)
          ? "실행 결과를 새 탭에 남깁니다."
          : "종료 코드가 0이면 닫습니다. 고정한 탭과 하위 프로세스가 남은 탭은 유지합니다."}</p>
      </div>
      <div className="startup-notice">
        <ShieldAlert size={15} aria-hidden />
        <div>
          <strong>StackPort의 권한으로 한 번 실행합니다.</strong>
          <p>암호나 토큰은 입력하지 마세요. 명령은 저장되지 않으며 탭 복원 시 다시 실행되지 않습니다.</p>
        </div>
      </div>
    </div>
    {problem && <p role="alert" className="startup-problem">{problem}</p>}
    <div className="terminal-startup-footer">
      <span>현재 탭은 그대로 유지됩니다.</span>
      {plan ? <>
        <button type="button" className="secondary" disabled={busy}
          onClick={() => { setPlan(null); setAttempted(false); }}>수정</button>
        <button type="button" className="primary" disabled={busy || attempted} aria-label="새 탭에서 실행"
          onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }}
          onClick={event => { if (event.detail < 2) launch(); }}>
          <Play size={14} aria-hidden />{busy ? "새 탭 여는 중…" : "새 탭에서 실행"}
        </button>
      </> : <button type="button" className="primary" disabled={busy || !command.trim()} onClick={review}>실행 검토</button>}
    </div>
  </Dialog>;
}

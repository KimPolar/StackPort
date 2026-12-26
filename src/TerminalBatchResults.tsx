import { useEffect, useRef, useState } from "react";
import { CircleCheck, CircleX, Plus, TriangleAlert } from "lucide-react";
import type { BroadcastTarget } from "./terminalBroadcast";
import type { SshBatchResult } from "./terminalBatch";
import "./terminalBatchResults.css";

// Strip terminal instructions, including OSC links and clipboard payloads, before
// rendering or copying text. A truncated control string ends at the buffer limit.
function plainText(value: string) {
  try {
    return value
      .replace(/(?:\x1b[\x50\x58\x5d-\x5f]|[\x90\x98\x9d-\x9f])[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, "")
      .replace(/(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]?/g, "")
      .replace(/\x1b[\x20-\x2f]*[\x30-\x7e]?/g, "")
      .replace(/\r\n?|[\x85\u2028\u2029]/g, "\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Bidi_Control}]/gu, "");
  } finally {
    // RegExp statics can otherwise retain the last host's output.
    /(?:)/.test("");
  }
}

function Output({ name, text }: { name: string; text: string }) {
  const content = plainText(text);
  return <div className="batch-output">
    <h4>{name}</h4>
    <pre dir="ltr" aria-label={name} aria-description={content ? undefined : "출력 없음"}
      tabIndex={content ? 0 : undefined}>{content}</pre>
  </div>;
}

function failureDetail(result?: SshBatchResult) {
  if (!result) return "이 호스트의 실행 결과를 받지 못했습니다.";
  const detail = plainText(result.error ?? "").trim();
  if (detail) return detail;
  if (result.code === null) return "종료 코드를 받지 못해 실행 결과를 확인할 수 없습니다.";
  return result.code !== 0 ? "명령이 종료 코드 " + result.code + "로 끝났습니다." : "명령 실행 중 오류가 발생했습니다.";
}

export function TerminalBatchResults({ targets, results, onReset }: {
  targets: readonly BroadcastTarget[];
  results: readonly SshBatchResult[];
  onReset: () => void;
}) {
  const [failedOnly, setFailedOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedButton = useRef<HTMLButtonElement>(null);
  const byId = new Map(results.map(result => [result.id, result]));
  const rows = targets.map(target => {
    const result = byId.get(target.id);
    return { target, result, failed: !result || result.code !== 0 || result.error !== null };
  });
  const failed = rows.filter(row => row.failed);
  const visible = failedOnly ? failed : rows;
  const selected = visible.find(row => row.target.id === selectedId) ?? failed[0] ?? visible[0];
  const output = selected?.result;

  useEffect(() => {
    const frame = requestAnimationFrame(() => selectedButton.current?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(frame);
  }, [selected?.target.id, failedOnly]);

  return <div className="terminal-batch-results">
    <div className="batch-result-toolbar">
      <div role="status">
        <strong>전체 {rows.length}개</strong>
        <span className="batch-result-success">성공 {rows.length - failed.length}개</span>
        <span className={failed.length ? "batch-result-failure" : undefined}>실패 {failed.length}개</span>
      </div>
      <label><input type="checkbox" checked={failedOnly} onChange={event => setFailedOnly(event.currentTarget.checked)} />
        실패만 보기
      </label>
      <button type="button" className="secondary small" onClick={onReset}><Plus size={14} aria-hidden />새 명령</button>
    </div>
    {selected ? <>
      <ul className="batch-result-hosts" aria-label="호스트별 실행 결과">
        {visible.map(({ target, result, failed }) => {
          const status = failed ? "실패" : "성공";
          const code = "종료 코드 " + (result?.code ?? "없음");
          const duration = result ? result.elapsed_ms.toLocaleString("ko-KR") + "ms" : "시간 미확인";
          const Icon = failed ? CircleX : CircleCheck;
          return <li key={target.id}>
            <button type="button" ref={selected.target.id === target.id ? selectedButton : undefined}
              aria-pressed={selected.target.id === target.id} aria-label={target.label}
              aria-description={[target.endpoint, target.environment, status, code, duration].filter(Boolean).join(" · ")}
              onClick={() => setSelectedId(target.id)}>
              <span className="batch-result-host">
                <span><strong>{target.label}</strong>
                  {target.environment && <span className={"environment " + target.environment.toLowerCase()}>{target.environment}</span>}
                </span>
                <code>{target.endpoint}</code>
              </span>
              <span className={failed ? "batch-result-failure" : "batch-result-success"}>
                <Icon size={14} aria-hidden /><span>{status}</span>
              </span>
              <span>{code}</span>
              <span>{duration}</span>
            </button>
          </li>;
        })}
      </ul>
      <div key={selected.target.id} className="batch-result-detail">
        <div className="batch-result-caption">
          <h3>{selected.target.label}</h3>
          {output?.truncated && <span role="status"><TriangleAlert size={14} aria-hidden />일부 출력이 잘렸습니다.</span>}
        </div>
        {selected.failed && <p role="alert">{failureDetail(output)}</p>}
        <Output name="표준 출력" text={output?.stdout ?? ""} />
        <Output name="오류 출력" text={output?.stderr ?? ""} />
      </div>
    </> : <p className="batch-result-empty" role="status">{failedOnly ? "실패한 호스트가 없습니다." : "실행 결과가 없습니다."}</p>}
  </div>;
}

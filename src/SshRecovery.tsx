import { useEffect, useState } from "react";
import { CircleCheck, RefreshCw, Unplug } from "lucide-react";
import "./sshRecovery.css";

export type SshProgress = {
  attempt: number;
} & ({ phase: "waiting"; seconds: number }
  | { phase: "connecting" | "verifying" }
  | { phase: "unreachable"; timed_out: boolean });

export type SshRecovery = {
  progress?: SshProgress;
  retryAt?: number;
  failures: string[];
  stopped?: string;
  opened?: { id: string; number: number };
};

export function progressUpdate(state: SshRecovery, progress: SshProgress, now: number): SshRecovery {
  if (state.opened || state.stopped) return state;
  return {
    progress,
    retryAt: progress.phase === "waiting" ? now + progress.seconds * 1000 : undefined,
    failures: progress.phase === "unreachable"
      ? [...state.failures, progress.attempt + "회차 TCP 연결 실패" + (progress.timed_out ? " (시간 초과)" : "")]
      : state.failures,
  };
}

export function SshRecoveryOption({ attempts, onChange, saved }: {
  attempts: number;
  onChange: (count: number) => void;
  saved: boolean;
}) {
  return <div className="ssh-retry-option">
    <div>
      <label className="files-check"><input type="checkbox" checked={attempts > 0}
        onChange={e => onChange(e.target.checked ? 3 : 0)} />연결이 끊기면 자동 재연결</label>
      {attempts > 0 && <label>최대
        <select aria-label="자동 재연결 최대 횟수" value={attempts} onChange={e => onChange(Number(e.target.value))}>
          {[1, 2, 3, 4, 5].map(count => <option key={count} value={count}>{count}회</option>)}
        </select>
      </label>}
    </div>
    {attempts > 0 && <p>
      {saved ? "연결할 때 저장된 암호를 다시 확인합니다." : "재연결을 위해 이 세션의 암호를 앱 메모리에 보관합니다."}
      {" "}새 탭에서 열며 명령과 전송을 다시 실행하지 않습니다. 인증 실패 시 중지합니다.
    </p>}
  </div>;
}

function Wait({ until }: { until: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, []);
  return <>자동 재연결 대기 · {Math.max(1, Math.ceil((until - now) / 1000))}초 후</>;
}

export function SshRecoveryNotice({ recovery, attempts, onStop, onManual, blocked }: {
  recovery?: SshRecovery;
  attempts?: number;
  onStop: () => void;
  onManual: () => void;
  blocked: boolean;
}) {
  const pending = recovery && !recovery.stopped && !recovery.opened;
  const progress = recovery?.progress;
  const Icon = recovery?.opened ? CircleCheck : pending ? RefreshCw : Unplug;
  return <div className="ssh-retry-notice" data-success={!!recovery?.opened}>
    <div role="status">
      <strong><Icon size={15} aria-hidden />
        {recovery?.opened ? "재연결 완료 · SSH " + recovery.opened.number + " 탭" :
          pending ? <>
            {recovery.retryAt ? <Wait key={recovery.retryAt} until={recovery.retryAt} /> :
              progress?.phase === "verifying" ? "접속 정보 확인 중" : "자동 재연결 중"}
            {progress && " · " + progress.attempt + "/" + attempts + "회"}
          </> : recovery?.stopped || "SSH 네트워크 연결이 끊겼습니다."}
      </strong>
      {!!recovery?.failures.length && <p>{recovery.failures.join(" · ")}</p>}
    </div>
    {pending ? <button className="secondary small" type="button" onClick={onStop}>
      자동 재연결 중지</button> : !recovery?.opened && <button type="button" className="secondary small"
      disabled={blocked} aria-haspopup="dialog" onClick={onManual}>SSH 다시 연결</button>}
  </div>;
}

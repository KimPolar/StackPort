import { DiagnosticResultNote, type DiagnosticReceipt } from "./DiagnosticResultNote";
import { invoke, type Channel } from "@tauri-apps/api/core";
import type { SshChallenge } from "./SshInteractive";
import { NetworkDiagnosticResult, type NetworkDiagnostics } from "./NetworkDiagnosticsPanel";
import type { SshPasswordChoice } from "./SshPasswordOptions";
import type { SshProfile } from "./ssh-profile-types";
import type { SshEndpoint } from "./terminalDirectory";

type Access = "ssh" | "sftp";
type Phase = "handshake" | "authentication" | "channel" | "subsystem" | "directory";
type Step = { phase: Phase } & ({ status: "passed" } | { status: "failed"; code: string; detail: string });
export type SshDiagnostic = { access: Access; network: NetworkDiagnostics; steps: Step[]; diagnostic: DiagnosticReceipt };
type NativeCredentials = {
  interactive?: Channel<SshChallenge>;
  authentication?: { kind: "password"; password: string } | { kind: "private_key"; path: string; passphrase: string }
    | { kind: "agent"; fingerprint: string };
  passwordChoice?: SshPasswordChoice;
};

export function testSshConnection(target: SshProfile | SshEndpoint, confirmation: string, access: Access, credentials: NativeCredentials) {
  const { authentication, passwordChoice } = credentials;
  return invoke<SshDiagnostic>("test_ssh_connection", {
    target: "id" in target ? { kind: "saved", profile: target, confirmation } :
      { kind: "direct", host: target.host, port: target.port, username: target.username },
    access, authentication, interactive: credentials.interactive, passwordChoice: passwordChoice?.mode === "saved" ? passwordChoice : undefined,
  });
}

const labels: Record<Phase, string> = {
  handshake: "SSH 키 교환 및 지문 검증",
  authentication: "사용자 인증",
  channel: "SSH 세션 채널",
  subsystem: "SFTP 서브시스템",
  directory: "시작 폴더 읽기",
};

export function SshDiagnosticResult({ result }: { result: SshDiagnostic }) {
  const protocol = result.access === "sftp" ? "SFTP" : "SSH";
  const permissions: Phase[] = result.access === "sftp" ? ["subsystem", "directory"] : ["channel"];
  const phases: Phase[] = ["handshake", "authentication", ...permissions];
  const failure = result.steps.find(step => step.status === "failed");
  const passed = !failure && result.network.tcp.status === "connected" && result.steps.length === phases.length;
  return <section className="ssh-probe-result" aria-label={`${protocol} 연결 테스트 결과`}>
    <NetworkDiagnosticResult result={result.network} showScope={false} />
    <div className="ssh-diagnostic-result">
      <dl aria-label="SSH 단계별 결과">
        {phases.map(phase => {
          const step = result.steps.find(item => item.phase === phase);
          return <div key={phase}>
            <dt>{labels[phase]}</dt>
            <dd data-status={step?.status}>{step?.status === "passed" ? "통과" : step?.status === "failed" ? "실패" : "미실행"}</dd>
          </div>;
        })}
      </dl>
      {passed && <p role="status">{protocol} 연결 테스트를 통과했습니다.</p>}
      <DiagnosticResultNote receipt={result.diagnostic} detail={failure?.detail} />
    </div>
  </section>;
}

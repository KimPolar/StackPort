import { invoke, type Channel } from "@tauri-apps/api/core";
import type { SshChallenge } from "./SshInteractive";
import { NetworkDiagnosticResult, type NetworkDiagnostics } from "./NetworkDiagnosticsPanel";
import type { SshPasswordChoice } from "./SshPasswordOptions";
import type { SshProfile } from "./ssh-profile-types";
import type { SshEndpoint } from "./terminalDirectory";

type Access = "ssh" | "sftp";
type Phase = "handshake" | "authentication" | "channel" | "subsystem" | "directory";
type Step = { phase: Phase } & ({ status: "passed" } | { status: "failed"; code: string; detail: string });
export type SshDiagnostic = { access: Access; network: NetworkDiagnostics; steps: Step[] };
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

const recovery: Record<Phase, string> = {
  handshake: "SSH 포트와 서버 설정을 확인하세요. 지문이 바뀌었다면 서버 관리자에게 받은 값과 대조한 뒤 다시 시도하세요.",
  authentication: "사용자 이름과 인증 방식을 확인하세요. 서버에 인증 시도 제한이 있다면 해제된 뒤 다시 시도하세요.",
  channel: "서버에서 세션 채널을 허용하는지 확인하세요. 동시 세션 한도에 도달했다면 기존 세션을 닫은 뒤 다시 시도하세요.",
  subsystem: "서버에서 SFTP를 사용하도록 설정했는지, 이 계정에서 허용하는지 확인한 뒤 다시 시도하세요.",
  directory: "SFTP 인증에는 성공했습니다. 시작 폴더에 접근할 수 없다면 연결 후 원격 파일 경로에 다른 폴더를 입력하세요.",
};

export function SshDiagnosticResult({ result }: { result: SshDiagnostic }) {
  const protocol = result.access === "sftp" ? "SFTP" : "SSH";
  const permissions: Phase[] = result.access === "sftp" ? ["subsystem", "directory"] : ["channel"];
  const phases: Phase[] = ["handshake", "authentication", ...permissions];
  const failure = result.steps.find(step => step.status === "failed");
  const networkFailure = result.network.dns.status !== "literal" && result.network.dns.status !== "resolved"
    ? { code: `DNS_${result.network.dns.status.toUpperCase()}`, action: "호스트 이름과 DNS 설정을 확인한 뒤 다시 시도하세요." }
    : result.network.tcp.status !== "connected"
      ? { code: `TCP_${result.network.tcp.status.toUpperCase()}`, action: "서버 포트와 방화벽 또는 VPN 경로를 확인한 뒤 다시 시도하세요." }
      : null;
  const passed = !failure && !networkFailure && result.steps.length === phases.length;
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
      {failure && <div className="ssh-probe-failure" role="alert">
        <code>{failure.code}</code>
        <p>{failure.detail}</p>
        <p className="form-note">{recovery[failure.phase]}</p>
      </div>}
      {networkFailure && <div className="ssh-probe-failure" role="alert">
        <code>{networkFailure.code}</code>
        <p className="form-note">{networkFailure.action}</p>
      </div>}
    </div>
  </section>;
}

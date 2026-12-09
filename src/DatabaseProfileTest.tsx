import { useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { NetworkDiagnosticResult, type NetworkDiagnostics } from "./NetworkDiagnosticsPanel";
import type { MongoSettings } from "./MongoProfileDialog";
import type { MysqlSettings } from "./MysqlProfileDialog";
import type { OracleProfile } from "./OracleProfileDialog";
import type { PostgresSettings } from "./PostgresWorkspace";
import type { RedisSettings } from "./RedisProfileDialog";
import type { SnowflakeProfile } from "./SnowflakeProfileDialog";
import type { SqlServerProfile } from "./SqlServerProfileDialog";

type Target =
  | { engine: "sqlite"; path: string; environment: string }
  | { engine: "postgres"; settings: PostgresSettings }
  | { engine: "mysql"; settings: MysqlSettings }
  | { engine: "redis"; settings: RedisSettings }
  | { engine: "mongo"; settings: MongoSettings }
  | { engine: "sql_server"; settings: SqlServerProfile["settings"] }
  | { engine: "oracle"; settings: OracleProfile["settings"] }
  | { engine: "snowflake"; settings: SnowflakeProfile["settings"] };

type Diagnostic = {
  network: NetworkDiagnostics | null;
  outcome: { status: "not_run" | "passed" } | { status: "failed"; phase: "connection" | "read"; detail: string };
};

const labels = {
  sqlite: { name: "SQLite", connection: "파일 열기", read: "스키마 읽기" },
  postgres: { name: "PostgreSQL", connection: "TLS 및 로그인", read: "기본 읽기 쿼리" },
  mysql: { name: "MySQL 계열", connection: "프로토콜 및 로그인", read: "기본 읽기 쿼리" },
  redis: { name: "Redis", connection: "전송 방식 및 인증", read: "서버 정보 및 DB 선택" },
  mongo: { name: "MongoDB", connection: "서버 검색 및 인증", read: "DB 또는 컬렉션 목록 조회" },
  sql_server: { name: "SQL Server", connection: "TLS 및 로그인", read: "기본 읽기 쿼리" },
  oracle: { name: "Oracle Database", connection: "전송 방식 및 로그인", read: "기본 읽기 쿼리" },
  snowflake: { name: "Snowflake", connection: "SQL API 및 토큰 인증", read: "DB·역할·웨어하우스 확인" },
};

export function DatabaseProfileTest({ target, disabled }: { target: Target; disabled: boolean }) {
  const [draft, setDraft] = useState<Target | null>(null);
  return <>
    <button type="button" className="secondary profile-test-trigger" disabled={disabled} onClick={() => setDraft(target)}>연결 테스트</button>
    {draft && createPortal(<TestDialog target={draft} onClose={() => setDraft(null)} />, document.body)}
  </>;
}

function TestDialog({ target, onClose }: { target: Target; onClose: () => void }) {
  const [secret, setSecret] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [result, setResult] = useState<Diagnostic | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const engine = labels[target.engine];
  const production = (target.engine === "sqlite" ? target.environment : target.settings.environment) === "PROD";
  const hasSecret = target.engine !== "sqlite"
    && !(target.engine === "sql_server" && target.settings.authentication === "windows")
    && !(target.engine === "mongo" && !target.settings.username);
  const secretRequired = target.engine === "oracle" || target.engine === "snowflake";
  const secretLabel = target.engine === "snowflake" ? "테스트용 액세스 토큰" :
    secretRequired ? "테스트용 암호" : "테스트용 암호 (선택)";

  async function run(event: FormEvent) {
    event.preventDefault();
    event.stopPropagation();
    if (pending.current || (production && confirmation !== "PROD")) return;
    setResult(null);
    setError("");
    if ("settings" in target && "port" in target.settings &&
        (!Number.isSafeInteger(target.settings.port) || target.settings.port < 1 || target.settings.port > 65535)) {
      setError("연결 설정의 포트를 1부터 65535까지 입력한 뒤 다시 테스트하세요.");
      return;
    }
    pending.current = true;
    setBusy(true);
    try {
      setResult(await invoke<Diagnostic>("test_database_connection", {
        target: target.engine === "sqlite" ? target : { ...target, secret },
        confirmation,
      }));
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title={`${engine.name} 연결 테스트`} className="database-test-dialog" busy={busy} onClose={onClose} interceptEscape>
    <form onSubmit={run} aria-busy={busy}>
      {hasSecret && <label className="field">{secretLabel}
        <input autoFocus type="password" autoComplete="off" maxLength={target.engine === "snowflake" ? 16384 : 4096}
          required={secretRequired} disabled={busy} value={secret} onChange={event => {
            setSecret(event.target.value); setResult(null); setError("");
          }} />
      </label>}
      {production && <label className="field">운영 환경 확인
        <input required disabled={busy} pattern="PROD" autoComplete="off" value={confirmation}
          onChange={event => { setConfirmation(event.target.value); setResult(null); setError(""); }} placeholder="PROD" />
      </label>}
      {result && <DatabaseTestResult result={result} engine={engine} />}
      {error && <p className="form-error" role="alert">{error}</p>}
      {busy && <p className="form-note" role="status">연결과 기본 읽기 요청을 확인하는 중…</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>닫기</button>
        <button type="submit" className="primary" disabled={busy || (production && confirmation !== "PROD")}>테스트 실행</button>
      </div>
    </form>
  </Dialog>;
}

function DatabaseTestResult({ result, engine }: { result: Diagnostic; engine: (typeof labels)[keyof typeof labels] }) {
  const { outcome, network } = result;
  const failure = outcome.status === "failed" ? outcome : null;
  const connectionPassed = outcome.status === "passed" || failure?.phase === "read";
  const networkFailure = outcome.status === "not_run" && network
    ? network.tcp.status === "not_tested" ? { code: `DB_DNS_${network.dns.status.toUpperCase()}`,
      action: "호스트 이름과 DNS 설정을 확인한 뒤 다시 시도하세요." }
      : { code: `DB_TCP_${network.tcp.status.toUpperCase()}`,
        action: "서버 포트와 방화벽 또는 VPN 경로를 확인한 뒤 다시 시도하세요." }
    : null;

  return <section className="ssh-probe-result" aria-label="데이터베이스 연결 테스트 결과">
    {network && <NetworkDiagnosticResult result={network} showScope={false} />}
    <div className="ssh-diagnostic-result">
      <dl>
        <dt>{engine.connection}</dt>
        <dd data-status={connectionPassed ? "passed" : failure ? "failed" : undefined}>
          {connectionPassed ? "통과" : failure ? "실패" : "미실행"}
        </dd>
        <dt>{engine.read}</dt>
        <dd data-status={outcome.status === "passed" ? "passed" : failure?.phase === "read" ? "failed" : undefined}>
          {outcome.status === "passed" ? "통과" : failure?.phase === "read" ? "실패" : "미실행"}
        </dd>
      </dl>
      {outcome.status === "passed" && <p role="status">연결 테스트를 통과했습니다.</p>}
      {failure && <div className="ssh-probe-failure" role="alert">
        <code>{failure.phase === "connection" ? "DB_CONNECTION_FAILED" : "DB_READ_FAILED"}</code>
        <p>{failure.detail}</p>
      </div>}
      {networkFailure && <div className="ssh-probe-failure" role="alert">
        <code>{networkFailure.code}</code><p>{networkFailure.action}</p>
      </div>}
    </div>
  </section>;
}

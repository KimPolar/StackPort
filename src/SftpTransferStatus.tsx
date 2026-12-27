import { useRef, useState } from "react";
import { Channel, invoke } from "@tauri-apps/api/core";
import { OperationsButton } from "./OperationsButton";
import { beginTransfer } from "./transferActivity";

type Saved = { status: "saved"; bytes: string; sha256: string; audit_warning: string | null; saved_as?: string; warning?: string; resumed_from?: string };
type Outcome = Saved
  | { status: "skipped"; reason: string; audit_warning: string | null }
  | { status: "unconfirmed"; error: string }
  | { status: "resume_ready"; error: string; received: string; audit_warning?: string | null }
  | { status: "cancelled"; cleanup_warning: string | null; audit_warning: string | null };
export type TransferRunOutcome = Outcome | { status: "failed"; error: string };
type Progress = { transfer_id: string; transferred: string; total: string | null; elapsed_ms: number; verifying: boolean; resumed_from?: string };
type ActiveTransfer = { progress: Progress | null; stopping: boolean; activity: ReturnType<typeof beginTransfer> };
const integer = new Intl.NumberFormat("ko-KR");

export function useSftpTransfer(id: string, action: string, cancelCommand = "cancel_sftp_transfer") {
  const active = useRef<ActiveTransfer | null>(null);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  function clearFeedback() {
    setNotice("");
    setError("");
  }

  async function runOutcome(command: string, args: Record<string, unknown>): Promise<TransferRunOutcome> {
    if (active.current) return { status: "failed", error: "진행 중인 파일 전송이 있습니다." };
    const request: ActiveTransfer = { progress: null, stopping: false, activity: beginTransfer(command, action) };
    active.current = request;
    setRunning(true);
    setProgress(null);
    clearFeedback();
    let channel: Channel<Progress> | undefined;
    try {
      channel = new Channel<Progress>(update => {
        const first = request.progress === null;
        request.progress = update;
        request.activity.progress(update);
        setProgress(update);
        if (first && request.stopping && active.current === request) void sendCancellation(request);
      });
      const outcome = await invoke<Outcome>(command, { ...args, id, progress: channel });
      request.activity.finish(outcome);
      if (outcome.status === "cancelled") {
        setNotice(`${action}가 중단되었습니다.`);
        setError([outcome.cleanup_warning, outcome.audit_warning].filter(Boolean).join(" "));
      }
      if (outcome.status === "unconfirmed" || outcome.status === "resume_ready") setError(outcome.error);
      return outcome;
    } catch (cause) {
      request.activity.finish({ status: "failed" });
      const error = String(cause);
      setError(error);
      return { status: "failed", error };
    }
    finally {
      if (channel) channel.onmessage = () => {};
      active.current = null;
      setRunning(false);
      setStopping(false);
    }
  }

  async function run(command: string, args: Record<string, unknown>) {
    const outcome = await runOutcome(command, args);
    if (outcome.status === "saved") return outcome;
  }

  async function cancel() {
    const request = active.current;
    if (!request || request.stopping) return;
    request.stopping = true;
    request.activity.setCancelling(true);
    setStopping(true);
    setError("");
    if (request.progress) await sendCancellation(request);
  }

  async function sendCancellation(request: ActiveTransfer) {
    if (!request.progress) return;
    try {
      const accepted = await invoke<boolean>(cancelCommand, { id, transferId: request.progress.transfer_id });
      if (active.current === request) {
        if (!accepted) request.activity.setCancelling(false);
        setNotice(accepted ? `${action} 중단을 요청했습니다.` : "파일 저장을 마무리하고 있습니다.");
      }
    } catch (error) {
      if (active.current === request) {
        request.stopping = false;
        request.activity.setCancelling(false);
        setError(String(error));
        setStopping(false);
      }
    }
  }

  return { action, running, progress, notice, error, canCancel: running && !!progress && !stopping, run, runOutcome, cancel, clearFeedback };
}

export function SftpTransferStatus({ transfer }: { transfer: ReturnType<typeof useSftpTransfer> }) {
  const { action, running, progress, notice, error } = transfer;
  const received = Number(progress?.transferred ?? 0);
  const total = progress?.total == null ? null : Number(progress.total);
  const elapsed = (progress?.elapsed_ms ?? 0) / 1000;
  const speed = elapsed > 0 ? Math.max(0, received - Number(progress?.resumed_from ?? 0)) / elapsed : 0;
  const remaining = total !== null && total > received && speed > 0 ? Math.ceil((total - received) / speed) : null;
  const percentage = total === null ? undefined : total === 0 ? 100 : Math.min(100, received / total * 100);

  return <>
    {running && <div className="files-transfer" role="status">
      <progress aria-label={`${action} 진행률`} max={100} value={percentage} />
      <span>{notice || (progress ? `${progress.verifying ? "SHA-256 확인 · " : ""}${integer.format(BigInt(progress.transferred))} B${progress.total !== null ? ` / ${integer.format(BigInt(progress.total))} B` : ""}` : "파일을 준비하는 중…")}</span>
      {!notice && !progress?.verifying && speed > 0 && <span>{integer.format(speed / 1024)} KiB/s{remaining !== null && ` · 약 ${integer.format(remaining)}초 남음`}</span>}
    </div>}
    {running && <OperationsButton />}
    {!running && notice && <p className="form-note" role="status">{notice}</p>}
    {error && <p className="form-error" role="alert">{error}</p>}
  </>;
}

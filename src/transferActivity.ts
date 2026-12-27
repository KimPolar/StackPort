type FinalPhase = "saved" | "skipped" | "cancelled" | "failed" | "unconfirmed" | "resume_ready";

export type TransferActivity = {
  id: string;
  protocol: "SFTP" | "FTP";
  action: string;
  phase: "running" | "verifying" | "cancelling" | FinalPhase;
  startedAt: number;
  endedAt?: number;
  bytes: string;
  total: string | null;
};

const recentLimit = 12;
const listeners = new Set<() => void>();
let snapshot: readonly TransferActivity[] = [];
let nextId = 0;

export function subscribeTransfers(callback: () => void) {
  listeners.add(callback);
  return () => { listeners.delete(callback); };
}

export function transferSnapshot() {
  return snapshot;
}

function publish(items: readonly TransferActivity[]) {
  snapshot = items;
  for (const notify of listeners) notify();
}

export function clearRecentTransfers() {
  const active = snapshot.filter(item => item.endedAt === undefined);
  if (active.length !== snapshot.length) publish(active);
}

// Never use server responses, file names or connection identifiers as display labels.
function operation(command: string, action: string) {
  switch (command) {
    case "upload_ftp_file":
    case "upload_sftp_file": return "업로드";
    case "download_ftp_file":
    case "download_sftp_file": return "다운로드";
    case "copy_sftp_file": return "복사";
    case "copy_between_sftp_sessions": return "서버 간 복사";
    case "save_sftp_editor": return "편집 파일 저장";
    case "overwrite_sftp_file": return action === "다운로드" || action === "업로드" ? action : "덮어쓰기";
    case "apply_sftp_archive": return action === "보관 파일 풀기" ? "보관 파일 풀기" : "보관 파일 만들기";
    default: return "파일 전송";
  }
}

function byteCount(value?: string | null) {
  return typeof value === "string" && /^\d{1,20}$/.test(value) ? value : null;
}

export function beginTransfer(command: string, action: string) {
  let item: TransferActivity = {
    id: `transfer-${++nextId}`,
    protocol: command === "download_ftp_file" || command === "upload_ftp_file" ? "FTP" : "SFTP",
    action: operation(command, action),
    phase: "running",
    startedAt: Date.now(),
    bytes: "0",
    total: null,
  };
  publish([item, ...snapshot]);

  let verifying = false;
  let cancelling = false;
  function update(bytes: string, total: string | null) {
    if (item.endedAt !== undefined) return;
    const phase = cancelling ? "cancelling" : verifying ? "verifying" : "running";
    if (item.phase === phase && item.bytes === bytes && item.total === total) return;
    item = { ...item, phase, bytes, total };
    publish(snapshot.map(row => row.id === item.id ? item : row));
  }

  return {
    progress(data: { transferred: string; total: string | null; verifying: boolean }) {
      verifying = data.verifying;
      update(byteCount(data.transferred) ?? item.bytes, byteCount(data.total));
    },
    setCancelling(value: boolean) {
      cancelling = value;
      update(item.bytes, item.total);
    },
    finish(outcome: { status: FinalPhase; bytes?: string; received?: string }) {
      if (item.endedAt !== undefined) return;
      const phase = outcome.status;
      const bytes = byteCount(phase === "saved" ? outcome.bytes : phase === "resume_ready" ? outcome.received : null) ?? item.bytes;
      item = { ...item, phase, endedAt: Date.now(), bytes, total: phase === "saved" ? bytes : item.total };
      const active = snapshot.filter(row => row.endedAt === undefined && row.id !== item.id);
      const recent = snapshot.filter(row => row.endedAt !== undefined).slice(0, recentLimit - 1);
      publish([...active, item, ...recent]);
    },
  };
}

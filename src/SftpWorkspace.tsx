import { useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type FormEvent, type ReactNode } from "react";
import { sftpRow, type SessionRow, type SelectSession } from "./sessionNavigation";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { getCurrentWebview, type DragDropEvent } from "@tauri-apps/api/webview";
import { ArrowDown, ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUp, ArrowUpDown, Cable, Copy, Download, Eye, File, FileArchive, FileDiff, FilePenLine, FileQuestionMark, FolderInput, FolderOpen, FolderPlus, FolderSearch, FolderSync, FolderTree, GitCompareArrows, HardDrive, History, Info, Link, Pencil, RefreshCw, Search, Server, TerminalSquare, Trash2, Unplug, Upload, X, type LucideIcon } from "lucide-react";
import { Dialog } from "./Dialog";
import { ConnectionError, JournalButton, type DiagnosticReceipt } from "./DiagnosticResultNote";
import { FtpConnectDialog, FtpTransferDialog, type FtpConnection, type FtpTransferResult } from "./FtpDialogs";
import { FtpMutationDialog, type FtpMutationSelection } from "./FtpMutationDialog";
import { displayFilePath, type BrowsePath, type Directory, type DirectoryLocation, type Entry } from "./fileBrowse";
import { FolderNavigation, type BranchStatus } from "./FolderNavigation";
import { collapseBranch, expandBranch, startOutline, syncOutline, type FolderOutline, type FolderRow } from "./folderOutline";
import { FilePreviewDialog, type FilePreview, type PreviewSelection } from "./FilePreviewDialog";
import { FolderCompareDialog } from "./FolderCompareDialog";
import { FolderSyncProfilesDialog, type SavedSyncProfile } from "./FolderSyncProfilesDialog";
import { FilePairCompareDialog } from "./FilePairCompareDialog";
import { asFolderTree, loadFolderComparison, loadFolderTreeComparison, type FolderComparison, type FolderPair, type FolderTreeComparison, type RemoteFilePair } from "./fileCompare";
import { NetworkDiagnosticResult, type NetworkDiagnostics } from "./NetworkDiagnosticsPanel";
import { networkAddressText, type QuickFtpTarget, type QuickSftpTarget } from "./quickConnect";
import { resolveSshRoute, type SshProfile } from "./ssh-profile-types";
import { SftpBatchDeleteDialog, maxSftpBatchDeleteItems, type BatchDeletePreview, type BatchDeleteSelection } from "./SftpBatchDeleteDialog";
import { SftpDeleteDialog, type SftpDeletePreview, type SftpDeleteSelection } from "./SftpDeleteDialog";
import { SftpDestinationDialog, type SftpDestinationSelection } from "./SftpDestinationDialog";
import { SftpEditorDialog, type SftpEditDocument, type SftpEditorSelection } from "./SftpEditorDialog";
import { SftpFolderInspectionDialog, type FolderInspection, type FolderInspectionSelection } from "./SftpFolderInspectionDialog";
import { SftpPropertiesDialog, type PropertyView } from "./SftpPropertiesDialog";
import { SftpPairDialog, type PairResult } from "./SftpPairDialog";
import { canCopyBetween, initialPair, pairScope, resolvePair, type PairCopy, type PairQueue, type SftpPairIds } from "./sftpPair";
import { replaceSftpEntry, type SftpProperties } from "./sftpProperties";
import { listedItemSnapshot, SftpNameDialog, type SftpListedItem, type SftpNameAction } from "./SftpNameDialog";
import { SftpPermissionsDialog, type PermissionSelection } from "./SftpPermissionsDialog";
import { SftpRecoveryDialog } from "./SftpRecoveryDialog";
import { SftpTransferDialog, type FileSelection, type TransferDestination, type TransferResult, type TransferSelection } from "./SftpTransferDialog";
import { FileTransferQueueDialog, type TransferQueueSelection } from "./FileTransferQueueDialog";
import { archiveSuffix, SftpArchiveDialog, type ArchivePreview, type ArchiveSelection } from "./SftpArchiveDialog";
import { SshRouteDialog } from "./SshRouteDialog";
import { SshDirectoryDialog, type SshDirectoryRequest } from "./SshDirectoryDialog";
import { SshPasswordOptions, useSshPassword } from "./SshPasswordOptions";
import { AdditionalAuthHint, combinedLogin, firstFactor, NativeAuthOptions, useSshInteractive, type NativeSshMethod } from "./SshInteractive";
import { SshAgentKeyField, useSshAgentKeys } from "./SshAgentKeyField";
import { SshDiagnosticResult, testSshConnection, type SshDiagnostic } from "./SshDiagnosticResult";
import type { SshEndpoint, TerminalDirectory, TerminalFiles } from "./terminalDirectory";
import type { ResumeSftpSelection } from "./WorkspaceResume";
import { emptySftpRecoveryStatus, type SftpRecoveryEntry, type SftpRecoveryStatus } from "./useSftpDraftCheckpoint";

type Session = { id: string; recovery_identity: string; directory: Directory | null; initial_directory_error?: string; credential_warning?: string; separate_transport?: boolean; diagnostic?: DiagnosticReceipt };
type Host = { status: string; token: string | null; keys: { algorithm: string; fingerprint: string }[] };
type DirectoryHistory = { visits: DirectoryLocation[]; index: number };
type FileConnection = Session & { endpoint: string; profile?: SshProfile; target?: SshEndpoint; route: SshProfile[]; projectName: string; terminalId?: string; tabNumber?: number; separate?: boolean; preferStandalone?: boolean; resumePriorityTerminal?: string; refresh?: number; initialPath?: string };
export type SftpOpenRequest = { address: QuickSftpTarget; profile?: SshProfile };
type PausedTerminal = { message?: string; retrySeparately?: boolean; method?: NativeSshMethod; diagnosticId?: string };
type SeparateConnection = { terminal: TerminalFiles; projectName: string; method?: NativeSshMethod };
type ResumeConnection = { profile: SshProfile; profiles: SshProfile[]; hopIds: string[]; projectName: string };
type QueueReconnect = { connection: FileConnection; queue: TransferQueueSelection; target: SshProfile | SshEndpoint; sharedError?: string };
type ComparisonSelection = { kind: "files"; pair: FolderPair | RemoteFilePair; result: Promise<FolderComparison> }
  | { kind: "folder"; pair: FolderPair | RemoteFilePair; result: Promise<FolderTreeComparison>; profile?: SavedSyncProfile };
type FileSort = { key: "name" | "size" | "modified"; direction: "ascending" | "descending" };
type FilePaneSide = "local" | "remote";
type FileDropTarget = { side: FilePaneSide; scope: string; folder?: string };
type FileDrag = { token: string; side: FilePaneSide; scope: string; files: SftpListedItem[] };
type FileDropHandlers = {
  "data-transfer-drop"?: "ready";
  onDragOver: (event: DragEvent<HTMLElement>) => void;
  onDrop: (event: DragEvent<HTMLElement>) => void;
};
const fileDragType = "application/x-stackport-files";
const numbers = new Intl.NumberFormat("ko-KR");
const dates = new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short" });
const names = new Intl.Collator("ko-KR", { numeric: true, sensitivity: "base" });
const fileColumns = [["name", "이름"], ["size", "크기"], ["modified", "수정"]] as const;
const mutationTitles = { create: "원격 폴더 생성 완료", rename: "원격 이름 변경 완료", move: "원격 이동 완료", delete: "원격 삭제 완료", permissions: "원격 권한·소유자 변경 완료", archiveCreate: "원격 보관 파일 생성 완료", archiveExtract: "원격 보관 파일 풀기 완료" };
const transferTitles = { download: "다운로드 완료", upload: "업로드 완료", copy: "원격 복사 완료", edit: "원격 파일 저장 완료" };

function sessionTarget({ profile, endpoint }: FileConnection) {
  return profile ? `${profile.name} · ${profile.environment}` : endpoint;
}

function pairName(connection: FileConnection) {
  const { profile, endpoint, projectName, terminalId, tabNumber } = connection;
  return [profile?.name ?? endpoint, terminalId ? `SSH ${tabNumber ?? ""}` : "파일 전용",
    profile && projectName].filter(Boolean).join(" · ");
}

function pairLabel(connection: FileConnection) {
  const { profile, endpoint } = connection;
  return [profile?.environment, pairName(connection), profile && endpoint].filter(Boolean).join(" · ");
}

function remoteFolder(connection: FileConnection, directory: Directory) {
  return { ...directoryLocation(directory), id: connection.id, label: pairName(connection),
    endpoint: connection.profile ? connection.endpoint : "", environment: connection.profile?.environment };
}

function FileAction({ icon: Icon, label, onClick, disabled, dialog, count, pressed }: {
  icon: LucideIcon; label: string; onClick: () => void; disabled?: boolean; dialog?: boolean; count?: number; pressed?: boolean;
}) {
  const title = count ? `${label} (${count})` : label;
  return <button type="button" className="secondary small" title={title} aria-label={title}
    aria-haspopup={dialog ? "dialog" : undefined} aria-pressed={pressed} disabled={disabled} onClick={onClick}>
    <Icon size={15} aria-hidden /><span>{label}</span>{count ? ` (${count})` : null}
  </button>;
}

export function SftpWorkspace({ projectName, profiles, onExitGuard, onRequestExit, terminalDirectory, terminalFiles, liveTerminalIds, isFilePaused, setFilePaused, terminalProjectName, onDirectoryInput,
  quickTarget, onQuickTargetHandled, quickFtp, onQuickFtpHandled, resume, onResumeChange, resumeProjectName, recoveryOpen, onRecoveryOpen, onOpenLocalTerminal, onSessions, selectSession, selectTerminal }: {
  onSessions: (rows: SessionRow[]) => void;
  selectSession: SelectSession;
  selectTerminal: SelectSession;
  projectName: string;
  profiles: SshProfile[];
  onExitGuard: (guard: (() => void) | null) => void;
  onRequestExit: () => void;
  terminalDirectory: TerminalDirectory | null;
  terminalFiles: TerminalFiles | null;
  onDirectoryInput?: (terminalId: string, path: string) => boolean;
  onOpenLocalTerminal: (directory: string) => void;
  liveTerminalIds: ReadonlySet<string>;
  isFilePaused: (id: string) => boolean;
  setFilePaused: (id: string, paused: boolean) => void;
  terminalProjectName: string;
  quickTarget: SftpOpenRequest | null;
  onQuickTargetHandled: () => void;
  quickFtp: QuickFtpTarget | null;
  onQuickFtpHandled: () => void;
  resume: ResumeSftpSelection | null;
  onResumeChange: (selection: ResumeSftpSelection | null) => void;
  resumeProjectName: string;
  recoveryOpen: boolean;
  onRecoveryOpen: (open: boolean) => void;
}) {
  const [selectedId, setSelectedId] = useState("");
  const [activePane, setActivePane] = useState<FilePaneSide>("local");
  const [pairedIds, setPairedIds] = useState<SftpPairIds | null>(null);
  const [pairCopy, setPairCopy] = useState<PairCopy | null>(null);
  const [pairQueue, setPairQueue] = useState<PairQueue | null>(null);
  const [pairResult, setPairResult] = useState<PairResult | null>(null);
  const [directoryRequest, setDirectoryRequest] = useState<SshDirectoryRequest | null>(null);
  const [standalone, setStandalone] = useState<FileConnection | null>(null);
  const [linkedConnections, setLinkedConnections] = useState<ReadonlyMap<string, FileConnection>>(() => new Map());
  const [lastFollowedTerminal, setLastFollowedTerminal] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [quickConnecting, setQuickConnecting] = useState(false);
  const [attachingIds, setAttachingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [pausedTerminals, setPausedTerminals] = useState<ReadonlyMap<string, PausedTerminal>>(() => new Map());
  const [separate, setSeparate] = useState<SeparateConnection | null>(null);
  const [resumeDialog, setResumeDialog] = useState<ResumeConnection | null>(null);
  const [closing, setClosing] = useState(false);
  const [localFolder, setLocalFolder] = useState<Directory | null>(null);
  const [comparison, setComparison] = useState<ComparisonSelection | null>(null);
  const [inspection, setInspection] = useState<FolderInspectionSelection | null>(null);
  const [properties, setProperties] = useState<PropertyView | null>(null);
  const propertyRequest = useRef<symbol | null>(null);
  const [showSyncProfiles, setShowSyncProfiles] = useState(false);
  const [transfer, setTransfer] = useState<TransferSelection | null>(null);
  const [queue, setQueue] = useState<TransferQueueSelection | null>(null);
  const [queueReconnect, setQueueReconnect] = useState<QueueReconnect | null>(null);
  const [dropTarget, setDropTarget] = useState<FileDropTarget | null>(null);
  const [finished, setFinished] = useState<TransferResult | null>(null);
  const [nameAction, setNameAction] = useState<SftpNameAction | null>(null);
  const [destinationSelection, setDestinationSelection] = useState<SftpDestinationSelection | null>(null);
  const [deleteSelection, setDeleteSelection] = useState<SftpDeleteSelection | null>(null);
  const [batchDelete, setBatchDelete] = useState<BatchDeleteSelection | null>(null);
  const [archive, setArchive] = useState<ArchiveSelection | null>(null);
  const [editorSelection, setEditorSelection] = useState<SftpEditorSelection | null>(null);
  const [recoveryStatus, setRecoveryStatus] = useState(emptySftpRecoveryStatus);
  const [permissionSelection, setPermissionSelection] = useState<PermissionSelection | null>(null);
  const [savedDraftPath, setSavedDraftPath] = useState("");
  const [nameResult, setNameResult] = useState<{ kind: keyof typeof mutationTitles; name: string; auditWarning: string | null } | null>(null);
  const [preview, setPreview] = useState<PreviewSelection | null>(null);
  const [localRefresh, setLocalRefresh] = useState(0);
  const [error, setError] = useState("");
  const [ftpDialog, setFtpDialog] = useState(false);
  const [ftp, setFtp] = useState<FtpConnection | null>(null);
  const [ftpVisible, setFtpVisible] = useState(false);
  const ftpFolder = ftp?.directory;
  const [ftpSelection, setFtpSelection] = useState<TransferSelection | null>(null);
  const [ftpMutation, setFtpMutation] = useState<FtpMutationSelection | null>(null);
  const [ftpMutationResult, setFtpMutationResult] = useState<{ kind: FtpMutationSelection["kind"]; path: string } | null>(null);
  const [ftpQueue, setFtpQueue] = useState<TransferQueueSelection | null>(null);
  const [ftpReconnecting, setFtpReconnecting] = useState(false);
  const [ftpResult, setFtpResult] = useState<FtpTransferResult | null>(null);
  const [ftpRefresh, setFtpRefresh] = useState(0);
  const ownedFtp = useRef<string | null>(null);
  const mounted = useRef(false);
  const currentTerminals = useRef(liveTerminalIds);
  const ownedSessions = useRef(new Set<string>());
  const pendingAttachments = useRef(new Set<string>());
  const fileDrag = useRef<FileDrag | null>(null);
  const workspacePanel = useRef<HTMLElement>(null);
  const nativeDrag = useRef<string | null>(null);
  const pendingNativeDrop = useRef<symbol | null>(null);
  const [nativeDropTarget, setNativeDropTarget] = useState<FileDropTarget | null>(null);
  const selected = profiles.find(profile => profile.id === selectedId) ?? profiles[0];
  const pairTransfer = !!(pairCopy || pairQueue);
  const followPaused = Boolean(pairTransfer || directoryRequest || closing || quickTarget || quickFtp || resumeDialog || transfer || queue || comparison || inspection || properties || showSyncProfiles || nameAction || destinationSelection || deleteSelection || batchDelete || archive || editorSelection || recoveryOpen || permissionSelection || preview || ftpDialog || ftpSelection || ftpMutation || ftpQueue);
  const followFrozen = followPaused || connecting || separate !== null;
  const activeTerminalId = terminalFiles?.terminalId ?? null;
  const linkedTerminal = followFrozen ? lastFollowedTerminal : activeTerminalId;
  const linked = linkedTerminal ? linkedConnections.get(linkedTerminal) : undefined;
  const pausedReason = linkedTerminal ? pausedTerminals.get(linkedTerminal) : undefined;
  const attaching = linkedTerminal !== null && attachingIds.has(linkedTerminal);
  const preferStandalone = standalone?.preferStandalone || (activeTerminalId !== null && standalone?.resumePriorityTerminal === activeTerminalId);
  const remote = preferStandalone ? standalone : linked ?? standalone;
  const activeFtp = ftpVisible ? ftp : null;
  const sessions = [...(standalone ? [standalone] : []), ...linkedConnections.values()];
  const available = sessions.filter(connection => !connection.terminalId || liveTerminalIds.has(connection.terminalId));
  const pair = !activeFtp ? resolvePair(available, pairedIds) : null;
  const paired = pair !== null;
  useLayoutEffect(() => {
    if (pairedIds && !paired) setPairedIds(null);
    if (paired) setPairResult(null);
  }, [paired, pairedIds]);
  const ftpProtocol = activeFtp?.settings.security === "ftp" ? "FTP" : "FTPS";
  const remoteDirectory = remote?.directory;
  const inputTerminal = !activeFtp && onDirectoryInput && terminalFiles && remote?.terminalId === terminalFiles.terminalId
    && liveTerminalIds.has(terminalFiles.terminalId) ? terminalFiles : null;
  const remoteProfile = remote?.profile;
  const remoteTarget = remote ? sessionTarget(remote) : "";
  const remoteDetails = remoteProfile ? `${remoteTarget} · ${remote?.endpoint}` : remoteTarget;
  const uploadTarget = remoteDirectory ? { kind: "upload" as const, remotePath: remoteDirectory.path, remoteDirectory: remoteDirectory.location } : null;
  const downloadTarget = { kind: "download" as const, folder: localFolder ? displayFilePath(localFolder.path) : "" };
  const ftpUploadTarget = ftpFolder ? { kind: "upload" as const, remotePath: ftpFolder.path, remoteDirectory: ftpFolder.location } : null;
  const dragConnection = pair ? null : activeFtp ?? remote;
  const dragUploadTarget = activeFtp ? ftpUploadTarget : uploadTarget;
  const pairedScope = pairScope(pair);
  const dragScope = followFrozen ? null : pair ? pairedScope : dragConnection && dragUploadTarget && localFolder
    ? JSON.stringify([dragConnection.id, dragUploadTarget.remoteDirectory, localFolder.location]) : null;
  const nativeUploadScope = !followFrozen && dragConnection && dragUploadTarget
    ? JSON.stringify([dragConnection.id, dragUploadTarget.remoteDirectory]) : null;
  const activeDrop = nativeDropTarget?.scope === nativeUploadScope ? nativeDropTarget
    : dropTarget?.scope === dragScope ? dropTarget : null;
  const remoteTerminalPath = !preferStandalone && terminalDirectory?.kind === "ssh" && (remote?.terminalId
    ? terminalDirectory.terminalId === remote.terminalId
    : remoteProfile && terminalDirectory.profileId === remoteProfile.id && terminalDirectory.revision === remoteProfile.revision)
    ? terminalDirectory.path : null;

  const activeSftp = pair ? (activePane === "local" ? pair.left : pair.right) : remote;
  useEffect(() => {
    const rows: SessionRow[] = [];
    for (const [id, connection] of linkedConnections) {
      if (liveTerminalIds.has(id)) rows.push(sftpRow(connection, !activeFtp && activeSftp === connection));
    }
    if (standalone) rows.push(sftpRow(standalone, !activeFtp && activeSftp === standalone));
    if (ftp) rows.push({ kind: "ftp", id: ftp.id, title: ftp.settings.security === "ftp" ? "FTP" : "FTPS",
      detail: "파일 전용", active: !!activeFtp });
    onSessions(rows);
  }, [linkedConnections, liveTerminalIds, standalone, ftp, activeFtp, activeSftp, onSessions]);

  useImperativeHandle(selectSession, () => (row: SessionRow) => {
    if (followFrozen || activeDrop || ftpReconnecting) return false;
    if (row.kind === "ftp") {
      if (ownedFtp.current !== row.id || ftp?.id !== row.id) return false;
    } else if (row.kind === "resume") {
      if (standalone || resume?.project_id !== row.projectId || resume?.profile_id !== row.id) return false;
    } else if (row.kind === "sftp") {
      const connection = row.terminalId ? linkedConnections.get(row.terminalId) : standalone;
      if (connection?.id !== row.id || connection.profile?.project_id !== row.projectId || !ownedSessions.current.has(row.id)) return false;
      if (row.terminalId) {
        if (!liveTerminalIds.has(row.terminalId) || !selectTerminal.current?.(row)) return false;
        setStandalone(current => current && { ...current, preferStandalone: false, resumePriorityTerminal: undefined });
      } else {
        setStandalone(current => current && { ...current, resumePriorityTerminal: activeTerminalId ?? undefined });
      }
    } else return false;
    setPairedIds(null);
    setFtpVisible(row.kind === "ftp");
    setActivePane("remote");
    return true;
  });

  useLayoutEffect(() => {
    currentTerminals.current = liveTerminalIds;
    if (!followFrozen) setLastFollowedTerminal(activeTerminalId);
  }, [activeTerminalId, followFrozen, liveTerminalIds]);
  useLayoutEffect(() => {
    if (fileDrag.current && fileDrag.current.scope !== dragScope) {
      fileDrag.current = null;
      setDropTarget(null);
    }
  }, [dragScope]);
  useLayoutEffect(() => {
    nativeDrag.current = null;
    pendingNativeDrop.current = null;
    setNativeDropTarget(null);
  }, [nativeUploadScope]);
  useLayoutEffect(() => {
    setStandalone(current => current?.resumePriorityTerminal && current.resumePriorityTerminal !== activeTerminalId
      ? { ...current, resumePriorityTerminal: undefined } : current);
  }, [activeTerminalId]);

  const closeOwnedSession = useCallback(async (id: string) => {
    await invoke("close_sftp", { id });
    ownedSessions.current.delete(id);
  }, []);

  useEffect(() => {
    mounted.current = true;
    const sessions = ownedSessions.current;
    return () => {
      mounted.current = false;
      for (const id of sessions) void closeOwnedSession(id).catch(() => {});
      const ftpId = ownedFtp.current;
      if (ftpId) void invoke("close_ftp", { id: ftpId }).catch(() => {});
      ownedFtp.current = null;
    };
  }, [closeOwnedSession]);

  useEffect(() => {
    if (recoveryOpen) return;
    let live = true;
    void invoke<SftpRecoveryStatus>("sftp_recovery_status").then(status => {
      if (live) setRecoveryStatus(status);
    }).catch(() => {});
    return () => { live = false; };
  }, [editorSelection, recoveryOpen]);

  useEffect(() => {
    // Closing either SSH tab must signal the same in-flight server-to-server copy.
    const keep = (id: string) => liveTerminalIds.has(id) || (!pairTransfer && followFrozen && id === linkedTerminal);
    const ended = [...linkedConnections].filter(([terminalId]) => !keep(terminalId));
    for (const [, session] of ended) void closeOwnedSession(session.id).catch(() => {});
    if (ended.length) setLinkedConnections(current => {
      const next = new Map(current);
      for (const [id, session] of ended) {
        if (next.get(id)?.id === session.id) next.delete(id);
      }
      return next;
    });
    setPausedTerminals(current => [...current.keys()].every(keep) ? current : new Map([...current].filter(([id]) => keep(id))));
  }, [liveTerminalIds, linkedConnections, followFrozen, linkedTerminal, pairTransfer, closeOwnedSession]);

  useEffect(() => {
    if (followFrozen || !terminalFiles || linked || pausedReason !== undefined) return;
    const { terminalId } = terminalFiles;
    if (isFilePaused(terminalId)) {
      pauseTerminal(terminalId);
      return;
    }
    if (pendingAttachments.current.has(terminalId)) return;
    pendingAttachments.current.add(terminalId);
    setAttachingIds(new Set(pendingAttachments.current));
    setError("");
    async function attach(terminal: TerminalFiles) {
      try {
        const session = await invoke<Session>("open_terminal_sftp", { terminalId });
        if (!mounted.current || !currentTerminals.current.has(terminalId)) {
          await closeOwnedSession(session.id).catch(() => {});
          return;
        }
        ownedSessions.current.add(session.id);
        setLinkedConnections(current => new Map(current).set(terminalId, { ...session, ...terminal,
          projectName: terminalProjectName, separate: session.separate_transport }));
      } catch (error) {
        if (!mounted.current || !currentTerminals.current.has(terminalId)) return;
        const detail = error as { retry_separately?: boolean; message?: string; suggested_authentication?: NativeSshMethod; diagnostic?: DiagnosticReceipt } | null;
        pauseTerminal(terminalId, { message: detail?.message ?? String(error), retrySeparately: detail?.retry_separately === true,
          method: detail?.suggested_authentication, diagnosticId: detail?.diagnostic?.recorded ? detail.diagnostic.id : undefined });
      } finally {
        pendingAttachments.current.delete(terminalId);
        if (mounted.current) setAttachingIds(new Set(pendingAttachments.current));
      }
    }
    void attach(terminalFiles);
  }, [terminalFiles, terminalProjectName, pausedReason, linked, followFrozen, closeOwnedSession, isFilePaused]);

  const remoteId = remote?.id;
  useLayoutEffect(() => {
    setFinished(null); setNameResult(null); setSavedDraftPath(""); setError("");
    if (remoteId && !paired) setActivePane("remote");
  }, [remoteId, paired]);

  function pauseTerminal(id: string, reason: PausedTerminal = {}) {
    setPausedTerminals(current => new Map(current).set(id, reason));
  }

  async function separateOpened(session: Session, connection: SeparateConnection) {
    const { terminal, projectName } = connection;
    if (!mounted.current || !currentTerminals.current.has(terminal.terminalId)) {
      await closeOwnedSession(session.id);
      if (mounted.current) setSeparate(null);
      return;
    }
    ownedSessions.current.add(session.id);
    setFilePaused(terminal.terminalId, false);
    setLinkedConnections(current => new Map(current).set(terminal.terminalId, {
      ...session, ...terminal, projectName, separate: true,
    }));
    setSeparate(null);
  }

  function standaloneOpened(connection: Omit<FileConnection, "route">, hops: SshProfile[]) {
    setPairedIds(null);
    const { profile } = connection;
    ownedSessions.current.add(connection.id);
    setStandalone({ ...connection, route: hops });
    onResumeChange(profile ? { project_id: profile.project_id, profile_id: profile.id, name: profile.name, hop_ids: hops.map(hop => hop.id) } : null);
    setActivePane("remote");
  }

  async function prepareResume() {
    if (!resume || connecting || closing || quickTarget || resumeDialog) return;
    setConnecting(true);
    setError("");
    try {
      if (!resumeProjectName) throw new Error("파일 연결의 프로젝트를 찾을 수 없습니다.");
      const current = await invoke<SshProfile[]>("list_ssh_profiles", { projectId: resume.project_id });
      const profile = resolveSshRoute(current, resume.profile_id, resume.hop_ids);
      setResumeDialog({ profile, profiles: current, hopIds: resume.hop_ids, projectName: resumeProjectName });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setConnecting(false);
    }
  }

  function resumeOpened(session: Session, hops: SshProfile[], request: ResumeConnection) {
    const { profile, projectName } = request;
    standaloneOpened({ ...session, profile, projectName, resumePriorityTerminal: activeTerminalId ?? undefined,
      endpoint: `${profile.username}@${networkAddressText(profile)}` }, hops);
    setResumeDialog(null);
  }

  async function quickOpened(request: SftpOpenRequest, session: Session, route: SshProfile[], username: string) {
    const { address, profile } = request;
    let directory = session.directory;
    let directoryError = session.initial_directory_error;
    if (address.path) {
      try {
        directory = await invoke<Directory>("list_sftp_directory", { id: session.id, path: { kind: "text", value: address.path } });
        directoryError = undefined;
      } catch (cause) {
        const recovery = directory ? "서버의 시작 폴더를 표시합니다." : "원격 경로를 확인하고 다시 시도하세요.";
        directoryError = `요청한 원격 폴더를 열지 못했습니다. ${recovery} ${String(cause)}`;
      }
    }
    if (standalone) {
      try {
        await closeOwnedSession(standalone.id);
      } catch (cause) {
        await invoke("close_sftp", { id: session.id }).catch(() => {});
        throw cause;
      }
    }
    standaloneOpened({ ...session, directory, initial_directory_error: directoryError, profile,
      // A URL path is a separate request after the home directory probe.
      diagnostic: address.path ? undefined : session.diagnostic,
      initialPath: directory ? undefined : address.path ?? undefined,
      target: profile ? undefined : { host: address.host, port: address.port, username },
      endpoint: `${username}@${networkAddressText(address)}`, projectName, preferStandalone: true }, route);
    setFtpVisible(false);
    onQuickTargetHandled();
  }

  async function ftpOpened(connection: FtpConnection) {
    const previous = ownedFtp.current;
    if (previous) {
      try { await invoke("close_ftp", { id: previous }); }
      catch (error) {
        void invoke("close_ftp", { id: connection.id }).catch(() => {});
        throw error;
      }
    }
    if (!mounted.current) {
      void invoke("close_ftp", { id: connection.id }).catch(() => {});
      return;
    }
    ownedFtp.current = connection.id;
    setFtp(connection);
    setFtpVisible(true);
    setFtpDialog(false);
    onQuickFtpHandled();
    setFtpResult(null);
    setFtpMutation(null);
    setFtpMutationResult(null);
    setFtpRefresh(0);
    setError("");
    setActivePane("remote");
  }

  async function closeFtp(connection: FtpConnection) {
    try {
      await invoke("close_ftp", { id: connection.id });
      if (ownedFtp.current !== connection.id) return;
      ownedFtp.current = null;
      setFtp(null);
      setFtpVisible(false);
      setFtpResult(null);
      setFtpMutation(null);
      setFtpMutationResult(null);
      setFtpRefresh(0);
    } catch (error) { setError(String(error)); }
  }

  async function ftpReopened(connection: FtpConnection) {
    if (!ftpQueue || connection.initial_directory_error || connection.directory.location !== ftpQueue.remoteDirectory) {
      await invoke("close_ftp", { id: connection.id }).catch(() => {});
      throw new Error("기존 대기열의 원격 폴더를 확인할 수 없습니다. 해당 폴더에 접근할 수 있는지 확인하세요.");
    }
    await ftpOpened(connection);
    setFtpQueue(current => current?.id === ftpQueue.id ? { ...current, id: connection.id } : current);
    setFtpReconnecting(false);
  }

  function updateConnection(connection: FileConnection, change: (current: FileConnection) => FileConnection) {
    const terminalId = connection.terminalId;
    if (terminalId) setLinkedConnections(current => {
      const stored = current.get(terminalId);
      return stored?.id === connection.id ? new Map(current).set(terminalId, change(stored)) : current;
    });
    else setStandalone(current => current?.id === connection.id ? change(current) : current);
  }

  function refreshRemote() {
    if (remote) updateConnection(remote, current => ({ ...current, refresh: (current.refresh ?? 0) + 1 }));
  }

  function resumeTerminal(id: string) {
    setFilePaused(id, false);
    setPausedTerminals(current => {
      const next = new Map(current);
      next.delete(id);
      return next;
    });
  }

  async function disconnect() {
    if (!remote || closing) return;
    setClosing(true);
    setError("");
    try {
      if (remote.terminalId) {
        setFilePaused(remote.terminalId, true);
        await closeOwnedSession(remote.id);
        const terminalId = remote.terminalId;
        pauseTerminal(terminalId, remote.separate ? pausedTerminals.get(terminalId) : undefined);
        setLinkedConnections(current => {
          const next = new Map(current);
          next.delete(terminalId);
          return next;
        });
      } else {
        await closeOwnedSession(remote.id);
        setStandalone(null);
        onResumeChange(null);
      }
      setTransfer(null);
      setComparison(null);
      setShowSyncProfiles(false);
      setFinished(null);
      setNameAction(null);
      setDestinationSelection(null);
      setDeleteSelection(null);
      setBatchDelete(null);
      setEditorSelection(null);
      setPermissionSelection(null);
      setSavedDraftPath("");
      setNameResult(null);
    } catch (error) {
      setError(String(error));
    } finally {
      setClosing(false);
    }
  }

  function chooseTransfer(selection: TransferSelection) {
    setFinished(null);
    setNameResult(null);
    setTransfer(selection);
  }

  function transferSaved(result: TransferResult) {
    setFinished(result);
    setTransfer(null);
    if (result.kind === "download") setLocalRefresh(value => value + 1);
    else refreshRemote();
  }

  function chooseQueue(files: FileSelection[], destination: TransferDestination, ignoredLocalItems?: number) {
    if (!remote?.directory) return;
    setFinished(null);
    setNameResult(null);
    setQueue({ ...destination, files, id: remote.id, target: remoteDetails, ignoredLocalItems,
      remoteDirectory: destination.kind === "upload" ? destination.remoteDirectory : remote.directory.location });
  }

  function chooseFtpQueue(files: FileSelection[], destination: TransferDestination, ignoredLocalItems?: number) {
    if (!activeFtp || !ftpFolder) return;
    setFtpResult(null);
    setFtpMutationResult(null);
    setFtpQueue({ ...destination, files, id: activeFtp.id, target: `${ftpProtocol} · ${activeFtp.endpoint}`, ignoredLocalItems,
      remoteDirectory: destination.kind === "upload" ? destination.remoteDirectory : ftpFolder.location });
  }

  const handleNativeFileDrop = useEffectEvent(async (event: DragDropEvent) => {
    if (event.type === "leave") {
      nativeDrag.current = null;
      setNativeDropTarget(null);
      return;
    }
    if (event.type === "enter") {
      pendingNativeDrop.current = null;
      nativeDrag.current = event.paths.length ? nativeUploadScope : null;
    }
    const scope = nativeDrag.current;
    if (!scope || scope !== nativeUploadScope || !dragUploadTarget) return;
    // Tauri reports physical pixels relative to the webview's client area.
    const { x, y } = event.position;
    const element = document.elementFromPoint(x / window.devicePixelRatio, y / window.devicePixelRatio);
    const target = element?.closest(".folder-navigation, [data-drop-blocked]") ? null : element?.closest<HTMLElement>("[data-native-upload-target]");
    const hit = target && workspacePanel.current?.contains(target) ? target : null;
    const folder = hit?.dataset.nativeUploadFolder;
    const name = hit?.dataset.nativeUploadName;
    if (event.type !== "drop") {
      setNativeDropTarget(previous => hit
        ? previous?.scope === scope && previous.folder === folder ? previous : { side: "remote", scope, folder }
        : null);
      return;
    }
    nativeDrag.current = null;
    setNativeDropTarget(null);
    if (!hit || !event.paths.length) return;

    const destination = folder && name ? {
      ...dragUploadTarget, remotePath: `${dragUploadTarget.remotePath.replace(/\/$/, "")}/${name}`, remoteDirectory: folder,
    } : dragUploadTarget;
    const request = Symbol();
    pendingNativeDrop.current = request;
    setError("");
    try {
      const { files, ignored } = await invoke<{ files: FileSelection[]; ignored: number }>("inspect_local_file_drop", { paths: event.paths });
      if (!mounted.current || pendingNativeDrop.current !== request) return;
      setActivePane("remote");
      if (activeFtp) chooseFtpQueue(files, destination, ignored);
      else chooseQueue(files, destination, ignored);
    } catch (cause) {
      if (mounted.current && pendingNativeDrop.current === request) setError(String(cause));
    } finally {
      if (pendingNativeDrop.current === request) pendingNativeDrop.current = null;
    }
  });

  useEffect(() => {
    if (!isTauri()) return;
    let live = true;
    const listener = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (live) void handleNativeFileDrop(payload);
    }).catch(() => undefined);
    return () => {
      live = false;
      void listener.then(unlisten => unlisten?.());
    };
  }, []);

  async function acceptQueueConnection(session: Session, request: QueueReconnect, shared: boolean) {
    const { connection, queue: interrupted } = request;
    try {
      await invoke("verify_sftp_queue_reconnection", {
        id: session.id, identity: connection.recovery_identity, location: interrupted.remoteDirectory,
      });
      if (!mounted.current) {
        await closeOwnedSession(session.id);
        return;
      }
      await closeOwnedSession(connection.id);
    } catch (cause) {
      await closeOwnedSession(session.id).catch(() => {});
      throw cause;
    }
    const next = { ...connection, ...session, separate: !shared || session.separate_transport, refresh: 0 };
    ownedSessions.current.add(session.id);
    const terminalId = connection.terminalId;
    if (terminalId && !currentTerminals.current.has(terminalId) && !standalone) {
      setLinkedConnections(current => {
        const remaining = new Map(current);
        remaining.delete(terminalId);
        return remaining;
      });
      standaloneOpened({ ...next, terminalId: undefined, preferStandalone: true }, connection.route);
    } else {
      updateConnection(connection, () => next);
    }
    setQueue(current => current?.id === interrupted.id ? { ...current, id: session.id } : current);
    setQueueReconnect(null);
  }

  async function reconnectQueue() {
    if (!remote || !queue || remote.id !== queue.id || connecting || queueReconnect) return;
    const target = remote.profile ?? remote.target;
    if (!target) return;
    const request = { connection: remote, queue, target };
    if (!remote.terminalId || !currentTerminals.current.has(remote.terminalId)) {
      setQueueReconnect(request);
      return;
    }
    setConnecting(true);
    try {
      const session = await invoke<Session>("open_terminal_sftp", { terminalId: remote.terminalId });
      await acceptQueueConnection(session, request, true);
    } catch (cause) {
      const detail = cause as { message?: string } | null;
      if (mounted.current) setQueueReconnect({ ...request, sharedError: detail?.message ?? String(cause) });
    } finally {
      if (mounted.current) setConnecting(false);
    }
  }

  function choosePairQueue(source: FileConnection, destination: FileConnection, files: SftpListedItem[], folder?: FileSelection) {
    if (!source.directory || !destination.directory || followFrozen) return;
    const next: PairQueue = {
      kind: "copy", from: remoteFolder(source, source.directory), to: remoteFolder(destination, destination.directory),
      sourceIdentity: source.recovery_identity, files, folder,
    };
    setPairResult(null);
    setPairQueue(next);
  }

  function refreshDestination(id: string) {
    const destination = sessions.find(session => session.id === id);
    if (destination) updateConnection(destination, current => ({ ...current, refresh: (current.refresh ?? 0) + 1 }));
  }

  function startFileDrag(event: DragEvent<HTMLElement>, source: FilePaneSide, files: SftpListedItem[]) {
    if (!dragScope) {
      event.preventDefault();
      return;
    }
    const side = source === "local" ? "remote" : "local";
    const token = crypto.randomUUID();
    fileDrag.current = { token, side, scope: dragScope, files };
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(fileDragType, token);
    setDropTarget({ side, scope: dragScope });
  }

  function clearFileDrag() {
    fileDrag.current = null;
    setDropTarget(null);
  }

  function matchingFileDrag(event: DragEvent<HTMLElement>, side: FilePaneSide) {
    if (event.target instanceof Element && event.target.closest(".folder-navigation, [data-drop-blocked]")) return null;
    const drag = fileDrag.current;
    return drag && drag.side === side && drag.scope === dragScope
      && event.dataTransfer.types.includes(fileDragType) ? drag : null;
  }

  function fileDrop(side: FilePaneSide, folder?: FileSelection): FileDropHandlers {
    return {
      "data-transfer-drop": activeDrop?.side === side && (!folder || activeDrop.folder === folder.location) ? "ready" : undefined,
      onDragOver: event => {
        if (!matchingFileDrag(event, side)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = "copy";
        setDropTarget(current => current && current.folder !== folder?.location ? { ...current, folder: folder?.location } : current);
      },
      onDrop: event => {
        const drag = matchingFileDrag(event, side);
        if (!drag || event.dataTransfer.getData(fileDragType) !== drag.token) return;
        event.preventDefault();
        event.stopPropagation();
        clearFileDrag();
        setActivePane(side);
        if (pair) {
          const [from, to] = side === "local" ? [pair.right, pair.left] : [pair.left, pair.right];
          choosePairQueue(from, to, drag.files, folder);
          return;
        }
        if (!dragUploadTarget) return;
        const destination = side === "local"
          ? { ...downloadTarget, folder: folder ? displayFilePath(folder.location) : downloadTarget.folder }
          : folder
            ? { ...dragUploadTarget, remotePath: `${dragUploadTarget.remotePath.replace(/\/$/, "")}/${folder.name}`, remoteDirectory: folder.location }
            : dragUploadTarget;
        if (activeFtp) chooseFtpQueue(drag.files, destination);
        else chooseQueue(drag.files, destination);
      },
    };
  }

  function choosePreview(name: string, source: string, result: Promise<FilePreview>) {
    setPreview({
      name,
      source,
      result: result.then(preview => ({ preview }), error => ({ error: String(error) })),
    });
  }

  function chooseNameAction(action: SftpNameAction) {
    setFinished(null);
    setNameResult(null);
    setNameAction(action);
  }

  function chooseDestination(selection: SftpDestinationSelection) {
    setFinished(null);
    setNameResult(null);
    setDestinationSelection(selection);
  }

  function chooseDelete(parent: Directory, item: SftpListedItem) {
    if (!remote) return;
    setFinished(null);
    setNameResult(null);
    const result = invoke<SftpDeletePreview>("preview_sftp_delete", { id: remote.id, parent: parent.location, source: listedItemSnapshot(item) });
    setDeleteSelection({ name: item.name, result: result.then(preview => ({ preview }), error => ({ error: String(error) })) });
  }

  function closeDelete() {
    if (remote && deleteSelection) {
      void deleteSelection.result.then(result => {
        if ("preview" in result) return invoke("discard_sftp_delete", { id: remote.id, token: result.preview.token });
      }).catch(() => {});
    }
    setDeleteSelection(null);
  }

  function chooseBatchDelete(connection: FileConnection, parent: Directory, items: SftpListedItem[]) {
    const result = invoke<BatchDeletePreview>("preview_sftp_batch_delete", {
      id: connection.id, parent: parent.location, sources: items.map(listedItemSnapshot),
    });
    setFinished(null);
    setNameResult(null);
    setBatchDelete({
      id: connection.id, target: remoteDetails, parent: parent.path, names: items.map(item => item.name),
      result: result.then(preview => ({ preview }), error => ({ error: String(error) })),
    });
  }

  function closeBatchDelete() {
    const selection = batchDelete;
    if (selection) void selection.result.then(result => {
      if ("preview" in result && result.preview.token) {
        return invoke("discard_sftp_delete", { id: selection.id, token: result.preview.token });
      }
    }).catch(() => {});
    setBatchDelete(null);
  }

  function chooseArchive(connection: FileConnection, parent: Directory, items: SftpListedItem[], extract: boolean) {
    const input = extract ? { kind: "extract", parent: parent.location, source: listedItemSnapshot(items[0]) }
      : { kind: "create", parent: parent.location, sources: items.map(listedItemSnapshot) };
    const result = invoke<ArchivePreview>("preview_sftp_archive", { id: connection.id, input });
    const stem = items.length === 1 ? items[0].name : "보관 파일";
    setFinished(null);
    setNameResult(null);
    setArchive({ id: connection.id, target: remoteDetails, extract,
      name: extract ? stem.replace(archiveSuffix, "") : stem, source: extract ? stem : undefined,
      result: result.then(preview => ({ preview }), error => ({ error: String(error) })) });
  }

  function closeArchive() {
    if (archive) void archive.result.then(result => {
      if ("preview" in result) return invoke("discard_sftp_archive", { id: archive.id, token: result.preview.token });
    }).catch(() => {});
    setArchive(null);
  }

  function chooseEditor(parent: Directory, item: SftpListedItem) {
    if (!remote) return;
    setFinished(null);
    setNameResult(null);
    setSavedDraftPath("");
    const result = invoke<SftpEditDocument>("open_sftp_editor", { id: remote.id, parent: parent.location, source: listedItemSnapshot(item) });
    setEditorSelection({
      name: item.name,
      parentPath: parent.path,
      result: result.then(document => ({ document }), error => ({ error: String(error) })),
    });
  }

  async function recoverEditor(entry: SftpRecoveryEntry) {
    if (!remote) return;
    const connection = remote.id;
    const result = await invoke<{ document: SftpEditDocument; text: string }>("recover_sftp_editor", {
      connection, id: entry.id, stamp: entry.stamp,
    });
    if (!mounted.current) {
      void invoke("discard_sftp_editor", { id: connection, token: result.document.token }).catch(() => {});
      return;
    }
    setFinished(null);
    setNameResult(null);
    setSavedDraftPath("");
    setError("");
    const separator = entry.path.lastIndexOf("/");
    setEditorSelection({
      name: entry.path.slice(separator + 1),
      parentPath: entry.path.slice(0, separator) || "/",
      result: Promise.resolve(result),
      restored: entry,
    });
    onRecoveryOpen(false);
  }

  function closeEditor() {
    if (remote && editorSelection) {
      void editorSelection.result.then(result => {
        if ("document" in result) return invoke("discard_sftp_editor", { id: remote.id, token: result.document.token });
      }).catch(() => {});
    }
    setEditorSelection(null);
  }

  function mutationSaved(kind: keyof typeof mutationTitles, name: string, auditWarning: string | null) {
    setNameResult({ kind, name, auditWarning });
    refreshRemote();
  }

  function chooseFtpMutation(selection: FtpMutationSelection) {
    setFtpResult(null);
    setFtpMutationResult(null);
    setFtpMutation(selection);
  }

  function openComparison(kind: "folder" | "files") {
    let folders: FolderPair | RemoteFilePair;
    if (pair) {
      const { left, right } = pair;
      if (!left.directory || !right.directory) return;
      folders = {
        left: remoteFolder(left, left.directory), right: remoteFolder(right, right.directory),
      };
    } else {
      if (!localFolder || !remote?.directory) return;
      folders = {
        id: remote.id, target: remoteTarget, exactRoots: kind === "folder",
        local: directoryLocation(localFolder), remote: directoryLocation(remote.directory),
      };
    }
    const result = loadFolderComparison(folders);
    setComparison(kind === "folder" ? { kind, pair: folders, result: result.then(asFolderTree) } : { kind, pair: folders, result });
  }

  async function inspectEntry(connection: FileConnection, parent: string, name: string, location: string) {
    const request = Symbol();
    propertyRequest.current = request;
    const view = { name, target: paired ? pairLabel(connection) : sessionTarget(connection), refresh: () => void inspectEntry(connection, parent, name, location) };
    setProperties(view);
    try {
      const result = await invoke<SftpProperties>("sftp_entry_properties", { id: connection.id, parent, location });
      if (propertyRequest.current !== request) return;
      setProperties({ ...view, result });
      updateConnection(connection, current => ({
        ...current, directory: replaceSftpEntry(current.directory, parent, location, result.entry),
      }));
    } catch (error) {
      if (propertyRequest.current === request) setProperties({ ...view, error: String(error) });
    }
  }

  function inspectFolder(connection: FileConnection, directory: Directory) {
    const result = invoke<FolderInspection>("inspect_sftp_folder", { id: connection.id, location: directory.location });
    setInspection({
      target: paired ? pairLabel(connection) : sessionTarget(connection),
      path: directory.path,
      result: result.then(report => ({ report }), error => ({ error: String(error) })),
    });
  }

  function openSyncProfile(profile: SavedSyncProfile) {
    if (!remote || !profile.available) return;
    const pair = {
      id: remote.id, target: remoteTarget, exactRoots: true,
      local: { path: profile.local_root, location: profile.local_root },
      remote: { path: profile.remote_path, location: profile.remote_root },
    };
    const result = profile.options.recursive ? loadFolderTreeComparison(pair) : loadFolderComparison(pair).then(asFolderTree);
    setShowSyncProfiles(false);
    setComparison({ kind: "folder", pair, result, profile });
  }

  return <section ref={workspacePanel} className="network-workspace files-workspace" aria-label="파일 탐색" onDragEnd={clearFileDrag}>
    <header className="files-header">
      <div className="files-title">
        <h1><FolderOpen size={20} aria-hidden /> 파일 탐색</h1>
        {activeFtp && <div className="files-connection" aria-label="FTP 연결 대상">
          <strong>{activeFtp.endpoint}</strong><span>{ftpProtocol}{activeFtp.settings.security === "ftp" ? " · 평문 전송" : " · TLS 암호화"}
            {activeFtp.proxied && " · SOCKS5 경유"}</span>
        </div>}
        {!pair && !activeFtp && remote && <div className="files-connection" aria-label="SFTP 연결 대상">
          {remoteProfile && <span className={`environment ${remoteProfile.environment.toLowerCase()}`}>{remoteProfile.environment}</span>}
          <strong>{remoteProfile?.name ?? remote.endpoint}</strong>
          {remote.terminalId && <span>{remote.separate ? "터미널과 별도 연결" : "SSH 터미널과 공유"}</span>}
          {remoteProfile && <span className="files-endpoint" title={remote.endpoint}>{[remote.projectName, remote.endpoint].filter(Boolean).join(" · ")}</span>}
          {remote.route.length > 0 && <span>경유 {remote.route.map(hop => hop.name).join(" → ")}</span>}
        </div>}
      </div>
      <div className="files-header-actions" role="group" aria-label="파일 탐색 작업">
        {!activeFtp && available.length > 1 && <FileAction icon={Server} label="원격 간 탐색" pressed={paired}
          disabled={followFrozen} onClick={() => {
            setPairResult(null);
            setPairedIds(pair ? null : initialPair(available, remoteId));
            setActivePane("remote");
          }} />}
        {pair ? <>
          <FileAction icon={ArrowLeftRight} label="좌우 바꾸기" onClick={() => {
            setPairedIds({ left: pair.right.id, right: pair.left.id });
            setActivePane(current => current === "remote" ? "local" : "remote");
          }} />
          <FileAction icon={FileDiff} label="파일 비교" dialog disabled={!pair.left.directory || !pair.right.directory}
            onClick={() => openComparison("files")} />
          <FileAction icon={GitCompareArrows} label="폴더 비교" dialog disabled={!pair.left.directory || !pair.right.directory}
            onClick={() => openComparison("folder")} />
        </> : <>
        {!ftp ? <FileAction icon={Cable} label="FTP / FTPS 연결" dialog disabled={closing || connecting || Boolean(quickTarget)}
          onClick={() => setFtpDialog(true)} /> : <FileAction icon={Server} label={activeFtp ? "SFTP 보기" : "FTP / FTPS 보기"}
          onClick={() => { setFtpVisible(!activeFtp); setActivePane("remote"); }} />}
        {activeFtp ? <FileAction icon={Unplug} label={`${ftpProtocol} 연결 끊기`} onClick={() => void closeFtp(activeFtp)} /> : <>
          <FileAction icon={History} label="SFTP 초안 복구" dialog disabled={closing} count={recoveryStatus.count}
            onClick={() => onRecoveryOpen(true)} />
          {remote && <>
            <FileAction icon={FileDiff} label="파일 비교" dialog disabled={closing || !localFolder || !remoteDirectory}
              onClick={() => openComparison("files")} />
            <FileAction icon={GitCompareArrows} label="폴더 비교" dialog disabled={closing || !localFolder || !remoteDirectory}
              onClick={() => openComparison("folder")} />
            {remoteProfile && <FileAction icon={FolderSync} label="동기화 프로필" dialog disabled={closing} onClick={() => setShowSyncProfiles(true)} />}
            <FileAction icon={Unplug} label="SFTP 연결 끊기" disabled={closing} onClick={() => void disconnect()} />
          </>}
        </>}
        </>}
      </div>
    </header>
    {pairResult && <div className="success-banner files-download-result" role="status">
      <strong>서버 간 복사 완료</strong><span>{pairResult.target} · {pairResult.name} · {numbers.format(BigInt(pairResult.bytes))} B</span>
      <details><summary>SHA-256</summary><code>{pairResult.sha256}</code></details>
      {pairResult.warning && <strong className="audit-warning">{pairResult.warning}</strong>}
      <button type="button" className="icon-button" aria-label="복사 결과 닫기" onClick={() => setPairResult(null)}><X size={14} /></button>
    </div>}
    {!pair && !activeFtp && <>
    {attaching && <p className="form-note" role="status">SSH 세션에서 원격 파일을 여는 중…</p>}
    {remote?.credential_warning && <p className="form-note" role="status">{remote.credential_warning}</p>}
    {remote?.initial_directory_error && remote.diagnostic?.recorded && <div className="files-header-actions">
      <JournalButton id={remote.diagnostic.id} />
    </div>}
    {!linked && terminalFiles && terminalFiles.terminalId === linkedTerminal && pausedReason && <div className="files-header-actions">
      <button type="button" className="secondary small" disabled={connecting || attaching}
        onClick={() => resumeTerminal(terminalFiles.terminalId)}>SSH 세션의 SFTP 다시 열기</button>
      {pausedReason.retrySeparately && <button type="button" className="secondary small" disabled={connecting || attaching}
        onClick={() => setSeparate({ terminal: terminalFiles, projectName: terminalProjectName, method: pausedReason.method })}>별도 SFTP 연결</button>}
      {pausedReason.diagnosticId && <JournalButton id={pausedReason.diagnosticId} />}
    </div>}
    {resume && !standalone && <section className="results-card files-setup files-resume" aria-label="복원된 SFTP 연결">
      <div className="files-connection"><strong>{resume.name}</strong>
        {resumeProjectName && <span>{resumeProjectName}</span>}
        <span>파일 전용 · 연결 전</span>
      </div>
      <div className="files-header-actions">
        <button type="button" className="primary small" aria-haspopup="dialog" disabled={connecting || Boolean(quickTarget)}
          onClick={() => void prepareResume()}>SFTP 다시 연결</button>
        <button type="button" className="secondary small" disabled={connecting || Boolean(quickTarget)} onClick={() => {
          setError("");
          onResumeChange(null);
        }}>복원 항목 닫기</button>
      </div>
    </section>}
    {!remote && !attaching && !resume && <div className="results-card files-setup">
      <label className="field">{projectName ? `${projectName}의 SSH 연결` : "SSH 연결"}
        <select aria-label="SSH 연결 선택" value={selected?.id ?? ""} disabled={!profiles.length || connecting} onChange={event => setSelectedId(event.target.value)}>
          {!profiles.length && <option value="">저장된 SSH 연결 없음</option>}
          {profiles.map(profile => <option value={profile.id} key={profile.id}>{profile.name} · {profile.environment}</option>)}
        </select>
      </label>
      {selected && <SftpConnect key={`${selected.id}:${selected.revision}`} target={selected} profiles={profiles} onConnecting={setConnecting}
        onOpened={(session, route) => standaloneOpened({ ...session, profile: selected,
          endpoint: `${selected.username}@${networkAddressText(selected)}`, projectName }, route)} />}
    </div>}
    {(error || (!linked && pausedReason?.message)) && <p className="error-banner" role="alert">{error || pausedReason?.message}</p>}
    {finished && <div className="success-banner files-download-result" role="status">
      <strong>{transferTitles[finished.kind]}</strong><span>{displayFilePath(finished.path)} · {numbers.format(BigInt(finished.bytes))} B</span>
      <details><summary>SHA-256</summary><code>{finished.sha256}</code></details>
      {finished.auditWarning && <strong className="audit-warning">{finished.auditWarning}</strong>}
    </div>}
    {nameResult && <div className="success-banner" role="status">
      <strong>{mutationTitles[nameResult.kind]}</strong><span>{nameResult.name}</span>
      {nameResult.auditWarning && <strong className="audit-warning">{nameResult.auditWarning}</strong>}
    </div>}
    {savedDraftPath && <div className="success-banner files-download-result" role="status">
      <strong>로컬 초안 저장 완료</strong><span>{savedDraftPath}</span>
    </div>}
    </>}
    {activeFtp && error && <p className="error-banner" role="alert">{error}</p>}
    {activeFtp && ftpResult && <div className="success-banner files-download-result" role="status">
      <strong>{transferTitles[ftpResult.kind]}</strong><span>{displayFilePath(ftpResult.path)} · {numbers.format(BigInt(ftpResult.bytes))} B</span>
      <details><summary>SHA-256 (전송 데이터)</summary><code>{ftpResult.sha256}</code></details>
      {ftpResult.warning && <p>{ftpResult.warning}</p>}
    </div>}
    {activeFtp && ftpMutationResult && <div className="success-banner files-download-result" role="status">
      <strong>{mutationTitles[ftpMutationResult.kind]}</strong><span>{ftpMutationResult.path}</span>
    </div>}
    <div className="files-pane-switch" role="group" aria-label="파일 창 선택">
      <button type="button" className="secondary small" aria-pressed={activePane === "local"} aria-controls={pair ? "left-remote-files" : "local-files"}
        {...fileDrop("local")}
        onClick={() => setActivePane("local")}>{pair ? <><Server size={14} aria-hidden /> 왼쪽 원격 파일 보기</> : <><HardDrive size={14} aria-hidden /> 로컬 파일 보기</>}</button>
      <button type="button" className="secondary small" aria-pressed={activePane === "remote"} aria-controls="remote-files"
        data-native-upload-target={nativeUploadScope ? "" : undefined}
        {...fileDrop("remote")}
        onClick={() => setActivePane("remote")}><Server size={14} aria-hidden /> {pair ? "오른쪽 원격 파일 보기" : "원격 파일 보기"}</button>
    </div>
    <div className="files-panes" onFocusCapture={pair ? event => {
      const pane = event.target.closest(".files-pane");
      if (pane) setActivePane(pane.id === "left-remote-files" ? "local" : "remote");
    } : undefined}>
      <DirectoryPane id="local-files" visible={!pair} active={activePane === "local"} title="로컬 파일"
        onOpenTerminal={directory => onOpenLocalTerminal(displayFilePath(directory.path))}
        load={path => invoke("browse_local_directory", { path: path.value })} chooseFolder
        loadBranch={path => invoke("list_local_branch", { path })}
        terminalPath={terminalDirectory?.kind === "local" ? terminalDirectory.path : null} followPaused={followPaused || Boolean(activeDrop)}
        directory={localFolder} onFolder={setLocalFolder} refresh={localRefresh}
        onPreview={file => choosePreview(file.name, "로컬 파일", invoke("preview_local_browse_file", { path: file.location }))}
        onFileDrag={dragScope ? (event, files) => startFileDrag(event, "local", files) : undefined}
        drop={folder => fileDrop("local", folder)}
        action={activeFtp && ftpUploadTarget ? {
          kind: "upload",
          selectionKey: JSON.stringify([activeFtp.id, ftpUploadTarget.remoteDirectory]),
          run: file => { setFtpResult(null); setFtpSelection({ ...file, ...ftpUploadTarget }); },
          queue: files => chooseFtpQueue(files, ftpUploadTarget),
        } : remote && uploadTarget && !activeFtp ? {
          kind: "upload",
          selectionKey: JSON.stringify([remote.id, uploadTarget.remoteDirectory]),
          run: file => chooseTransfer({ ...file, ...uploadTarget }),
          queue: files => chooseQueue(files, uploadTarget),
        } : undefined} />
      {(pair ? [pair.left, ...sessions.filter(connection => connection !== pair.left)] : sessions).map(connection => {
        const left = connection === pair?.left;
        const peer = left ? pair?.right : connection === pair?.right ? pair.left : undefined;
        const side = left ? "왼쪽" : "오른쪽";
        const visible = !activeFtp && connection.id === remoteId;
        const environment = connection.profile?.environment;
        return <DirectoryPane key={connection.id} id={left ? "left-remote-files" : peer || visible ? "remote-files" : undefined}
          visible={pair ? !!peer : visible} active={activePane === (left ? "local" : "remote")}
          title={peer ? side + " 원격 파일" : "원격 파일"} directory={connection.directory}
          initialError={connection.initial_directory_error} initialPath={connection.initialPath}
          sessionPicker={peer && <div className="files-pair-session">
            {environment && <span className={`environment ${environment.toLowerCase()}`}>{environment}</span>}
            <select aria-label={side + " SFTP 연결"} value={connection.id} title={pairLabel(connection)}
              onChange={event => {
                const id = event.target.value;
                if (id === peer.id) return;
                setActivePane(left ? "local" : "remote");
                setPairedIds(left ? { left: id, right: peer.id } : { left: peer.id, right: id });
              }}>
              {available.map(session => <option key={session.id} value={session.id} disabled={session === peer}>
                {session === connection && environment ? pairName(session) + " · " + session.endpoint : pairLabel(session)}
              </option>)}
            </select>
          </div>}
          peerCopy={peer ? { direction: left ? "오른쪽" : "왼쪽", disabled: !peer.directory,
            selectionKey: pairedScope, queue: files => choosePairQueue(connection, peer, files), open: (directory, item) => {
            if (!peer.directory) return;
            setPairResult(null);
            setPairCopy({ from: remoteFolder(connection, directory), to: remoteFolder(peer, peer.directory), item });
          } } : undefined}
          load={path => invoke("list_sftp_directory", { id: connection.id, path })}
          loadBranch={location => invoke("list_sftp_branch", { id: connection.id, location })}
          terminalPath={!pair && visible ? remoteTerminalPath : null} followAvailable={!pair} followPaused={followPaused || Boolean(activeDrop)}
          onOpenTerminal={!pair && visible && inputTerminal && !closing && !connecting ? folder => setDirectoryRequest({
            terminal: inputTerminal, connectionId: connection.id, folder: directoryLocation(folder),
          }) : undefined}
          onFolder={directory => updateConnection(connection, current => ({ ...current, directory, initial_directory_error: undefined, initialPath: undefined }))}
          refresh={connection.refresh ?? 0}
          onNameAction={pair ? undefined : chooseNameAction}
          onDestination={pair ? undefined : chooseDestination}
          onDelete={pair ? undefined : chooseDelete}
          onBatchDelete={pair ? undefined : (parent, items) => chooseBatchDelete(connection, parent, items)}
          onArchive={pair ? undefined : (parent, items, extract) => chooseArchive(connection, parent, items, extract)}
          onEdit={pair ? undefined : chooseEditor}
          onInspect={directory => inspectFolder(connection, directory)}
          onProperties={(parent, name, location) => void inspectEntry(connection, parent, name, location)}
          onPermissions={pair ? undefined : selection => { setFinished(null); setNameResult(null); setPermissionSelection(selection); }}
          onPreview={file => choosePreview(file.name, pair ? pairLabel(connection) : sessionTarget(connection),
            invoke("preview_sftp_file", { id: connection.id, location: file.location }))}
          onFileDrag={dragScope ? (event, files) => startFileDrag(event, left ? "local" : "remote", files) : undefined}
          nativeUploadDrop={visible && Boolean(nativeUploadScope)}
          drop={folder => fileDrop(left ? "local" : "remote", folder)}
          action={pair ? undefined : {
            kind: "download",
            selectionKey: localFolder?.location ?? "",
            run: file => chooseTransfer({ ...file, ...downloadTarget }),
            queue: files => chooseQueue(files, downloadTarget),
          }} />;
      })}
      {ftp && <DirectoryPane key={ftp.id} id={activeFtp ? "remote-files" : undefined} visible={Boolean(activeFtp)} active={activePane === "remote"}
        title="원격 파일" directory={ftp.directory} initialError={ftp.initial_directory_error}
        load={path => invoke("list_ftp_directory", { id: ftp.id, path: path.value })}
        loadBranch={(path, enter) => invoke(enter ? "list_ftp_directory" : "ftp_mutation_folder", { id: ftp.id, path })}
        onFolder={directory => setFtp(current => current?.id === ftp.id ? { ...current, directory, initial_directory_error: undefined } : current)} refresh={ftpRefresh}
        onNameAction={chooseFtpMutation}
        onMove={(parent, item) => chooseFtpMutation({ kind: "move", parent, item })}
        onDelete={(parent, item) => chooseFtpMutation({ kind: "delete", parent, item })}
        terminalPath={null} followPaused followAvailable={false}
        onFileDrag={dragScope ? (event, files) => startFileDrag(event, "remote", files) : undefined}
        nativeUploadDrop={Boolean(activeFtp && nativeUploadScope)}
        drop={folder => fileDrop("remote", folder)}
        action={{ kind: "download", selectionKey: localFolder?.location ?? "",
          run: file => { setFtpResult(null); setFtpSelection({ ...file, ...downloadTarget }); },
          queue: files => chooseFtpQueue(files, downloadTarget),
        }} />}
      {!pair && !activeFtp && !remote && <section className="results-card files-pane" id="remote-files" data-active={activePane === "remote"} aria-label="원격 파일">
          <div className="panel-heading"><div><Server size={15} aria-hidden /><strong>원격 파일</strong></div></div>
          <div className="files-empty"><p>{attaching ? "원격 폴더를 여는 중입니다." : resume || profiles.length ? "위에서 SSH 연결을 확인한 뒤 원격 폴더를 엽니다." : "탐색기에서 SSH 연결을 추가하면 원격 폴더를 열 수 있습니다."}</p></div>
        </section>}
    </div>
    {pairQueue && <FileTransferQueueDialog queue={pairQueue} protocol="SFTP" pairValid={canCopyBetween(pair, pairQueue)}
      onClose={() => setPairQueue(null)} onExitGuard={onExitGuard} onFilesSaved={() => refreshDestination(pairQueue.to.id)} />}
    {pairCopy && <SftpPairDialog copy={pairCopy} valid={canCopyBetween(pair, pairCopy)} onClose={() => setPairCopy(null)}
      onExitGuard={onExitGuard} onSaved={result => {
        refreshDestination(pairCopy.to.id);
        setPairResult(result);
      }} />}
    {(ftpDialog || quickFtp) && <FtpConnectDialog key={quickFtp ? JSON.stringify(quickFtp) : "direct"} target={quickFtp}
      onClose={() => { setFtpDialog(false); onQuickFtpHandled(); }} onOpened={ftpOpened} />}
    {directoryRequest && <SshDirectoryDialog request={directoryRequest} onClose={() => setDirectoryRequest(null)}
      onInput={onDirectoryInput && inputTerminal?.terminalId === directoryRequest.terminal.terminalId
        && remoteId === directoryRequest.connectionId && remoteDirectory?.location === directoryRequest.folder.location
        && remoteDirectory.path === directoryRequest.folder.path && !closing && !connecting
        ? () => onDirectoryInput(directoryRequest.terminal.terminalId, directoryRequest.folder.path) : undefined} />}
    {activeFtp && ftpMutation && <FtpMutationDialog id={activeFtp.id} target={`${ftpProtocol} · ${activeFtp.endpoint}`}
      selection={ftpMutation} onClose={() => setFtpMutation(null)} onExitGuard={onExitGuard} onSaved={path => {
        setFtpMutationResult({ kind: ftpMutation.kind, path });
        setFtpMutation(null);
        setFtpRefresh(current => current + 1);
      }} />}
    {activeFtp && ftpSelection && <FtpTransferDialog connection={activeFtp} file={ftpSelection} onExitGuard={onExitGuard}
      onClose={() => setFtpSelection(null)} onSaved={result => {
        setFtpSelection(null);
        setFtpResult(result);
        if (result.kind === "download") setLocalRefresh(current => current + 1);
        else setFtpRefresh(current => current + 1);
      }} />}
    {activeFtp && ftpQueue && <FileTransferQueueDialog queue={ftpQueue} protocol={ftpProtocol} onExitGuard={onExitGuard}
      onClose={() => setFtpQueue(null)} reconnecting={ftpReconnecting} onReconnect={() => setFtpReconnecting(true)}
      onFilesSaved={() => {
        if (ftpQueue.kind === "download") setLocalRefresh(current => current + 1);
        else setFtpRefresh(current => current + 1);
      }} />}
    {activeFtp && ftpQueue && ftpReconnecting && <FtpConnectDialog reconnect={{ settings: activeFtp.settings, folder: ftpQueue.remoteDirectory }}
      onClose={() => setFtpReconnecting(false)} onOpened={ftpReopened} />}
    {separate && (separate.terminal.route.length > 0 && separate.terminal.profile
      ? <SshRouteDialog<Session> tool="sftp" target={separate.terminal.profile} profiles={separate.terminal.route} fixedHops initialMethod={separate.method}
        initialHops={separate.terminal.route.map(hop => hop.id)} onBusy={setConnecting} onClose={() => setSeparate(null)}
        onOpened={session => separateOpened(session, separate)} />
      : <Dialog title="별도 SFTP 연결" className="sftp-quick-dialog" busy={connecting} onClose={() => setSeparate(null)}>
        <p className="form-note">터미널을 유지한 채 같은 서버에서 파일 전용 연결을 엽니다.</p>
        <SftpConnect target={separate.terminal.profile ?? separate.terminal.target} profiles={[]} onConnecting={setConnecting} initialMethod={separate.method}
          onOpened={session => separateOpened(session, separate)} />
      </Dialog>)}
    {resumeDialog && (resumeDialog.hopIds.length
      ? <SshRouteDialog<Session> tool="sftp" target={resumeDialog.profile} profiles={resumeDialog.profiles} initialHops={resumeDialog.hopIds} fixedHops
        onBusy={setConnecting} onClose={() => setResumeDialog(null)} onOpened={(session, hops) => resumeOpened(session, hops, resumeDialog)} />
      : <Dialog title="SFTP 다시 연결" busy={connecting} onClose={() => setResumeDialog(null)}>
        <SftpConnect target={resumeDialog.profile} profiles={[]} onConnecting={setConnecting}
          onOpened={(session, hops) => resumeOpened(session, hops, resumeDialog)} />
      </Dialog>)}
    {quickTarget && !resumeDialog && <Dialog title="SFTP 빠른 연결" className="sftp-quick-dialog" busy={connecting || quickConnecting || closing}
      onClose={onQuickTargetHandled}>
      {quickTarget.address.path && <p className="form-note">원격 폴더 <code>{quickTarget.address.path}</code></p>}
      {standalone && <p className="form-note">연결에 성공하면 기존 파일 전용 연결을 닫습니다.</p>}
      {connecting || closing ? <p className="form-note" role="status">현재 파일 연결의 처리가 끝나길 기다리는 중입니다.</p> :
        <SftpConnect target={quickTarget.profile ?? quickTarget.address} profiles={profiles} onConnecting={setQuickConnecting}
          onOpened={(session, route, username) => quickOpened(quickTarget, session, route, username)} />}
    </Dialog>}
    {remote && transfer && <SftpTransferDialog id={remote.id} target={remoteDetails}
      file={transfer} onClose={() => setTransfer(null)} onSaved={transferSaved} />}
    {queue && <FileTransferQueueDialog queue={queue} protocol="SFTP" onClose={() => setQueue(null)} onExitGuard={onExitGuard}
      reconnecting={connecting || queueReconnect !== null} onReconnect={() => void reconnectQueue()}
      onFilesSaved={() => {
        if (queue.kind === "download") setLocalRefresh(value => value + 1);
        else if (remote?.id === queue.id) refreshRemote();
      }} />}
    {queueReconnect && (queueReconnect.connection.route.length > 0 && queueReconnect.connection.profile
      ? <SshRouteDialog<Session> tool="sftp" target={queueReconnect.connection.profile} profiles={queueReconnect.connection.route}
        initialHops={queueReconnect.connection.route.map(hop => hop.id)} fixedHops queueRecovery
        onBusy={setConnecting} onClose={() => setQueueReconnect(null)}
        onOpened={session => acceptQueueConnection(session, queueReconnect, false)} />
      : <Dialog title="전송 대기열 다시 연결" className="sftp-quick-dialog" busy={connecting} onClose={() => setQueueReconnect(null)}>
        {queueReconnect.sharedError && <p className="form-note">{queueReconnect.sharedError}</p>}
        <SftpConnect target={queueReconnect.target} profiles={[]} onConnecting={setConnecting} queueRecovery
          onOpened={session => acceptQueueConnection(session, queueReconnect, false)} />
      </Dialog>)}
    {remote && nameAction && <SftpNameDialog id={remote.id} target={remoteDetails}
      action={nameAction} onClose={() => setNameAction(null)} onSaved={(name, warning) => mutationSaved(nameAction.kind, name, warning)} />}
    {remote && destinationSelection && <SftpDestinationDialog id={remote.id} target={remoteDetails}
      selection={destinationSelection} onClose={() => setDestinationSelection(null)}
      onMoved={(path, warning) => mutationSaved("move", path, warning)} onCopied={transferSaved} />}
    {remote && deleteSelection && <SftpDeleteDialog id={remote.id} target={remoteDetails}
      selection={deleteSelection} onClose={closeDelete} onDeleted={(path, warning) => mutationSaved("delete", path, warning)} />}
    {batchDelete && <SftpBatchDeleteDialog selection={batchDelete} onClose={closeBatchDelete} onExitGuard={onExitGuard}
      onApplied={() => { if (remote?.id === batchDelete.id) refreshRemote(); }} />}
    {archive && <SftpArchiveDialog selection={archive} onClose={closeArchive} onExitGuard={onExitGuard}
      onSaved={(name, warning) => mutationSaved(archive.extract ? "archiveExtract" : "archiveCreate", name, warning)} />}
    {remote && editorSelection && <SftpEditorDialog id={remote.id} target={remoteDetails}
      selection={editorSelection} onClose={closeEditor} onSaved={transferSaved} onDraftSaved={setSavedDraftPath}
      recoveryEnabled={recoveryStatus.enabled} onRecoveryError={setError}
      onExitGuard={onExitGuard} onRequestExit={onRequestExit} />}
    {recoveryOpen && <SftpRecoveryDialog connected={Boolean(remote)} onStatus={setRecoveryStatus}
      onRecover={recoverEditor} onClose={() => onRecoveryOpen(false)} />}
    {remote && permissionSelection && <SftpPermissionsDialog id={remote.id} target={remoteDetails}
      production={remoteProfile?.environment === "PROD"} selection={permissionSelection} onClose={() => setPermissionSelection(null)}
      onRefresh={refreshRemote} onSaved={(name, warning) => mutationSaved("permissions", name, warning)} />}
    {preview && <FilePreviewDialog selection={preview} onClose={() => setPreview(null)} />}
    {remote && remoteProfile && showSyncProfiles && <FolderSyncProfilesDialog id={remote.id} target={remoteTarget}
      onOpen={openSyncProfile} onClose={() => setShowSyncProfiles(false)} />}
    {comparison?.kind === "folder" && <FolderCompareDialog pair={comparison.pair} initial={comparison.result} profile={comparison.profile}
      production={remoteProfile?.environment === "PROD"} canSaveProfile={Boolean(remoteProfile)} onExitGuard={onExitGuard} onClose={() => setComparison(null)}
      onSynced={() => { setLocalRefresh(value => value + 1); refreshRemote(); }} />}
    {comparison?.kind === "files" && <FilePairCompareDialog pair={comparison.pair} initial={comparison.result} onClose={() => setComparison(null)} />}
    {inspection && <SftpFolderInspectionDialog selection={inspection} onClose={() => setInspection(null)} />}
    {properties && <SftpPropertiesDialog view={properties} onClose={() => {
      propertyRequest.current = null;
      setProperties(null);
    }} />}
  </section>;
}

function SftpConnect({ target, profiles, onConnecting, onOpened, queueRecovery = false, initialMethod = "password" }: {
  initialMethod?: NativeSshMethod;
  target: SshProfile | SshEndpoint; profiles: SshProfile[]; onConnecting: (busy: boolean) => void;
  onOpened: (session: Session, route: SshProfile[], username: string) => void | Promise<void>;
  queueRecovery?: boolean;
}) {
  const [routeDialog, setRouteDialog] = useState(false);
  const [info, setInfo] = useState<Host | null>(null);
  const [selected, setSelected] = useState("");
  const [compared, setCompared] = useState(false);
  const [method, setMethod] = useState<NativeSshMethod>(initialMethod);
  const first = firstFactor(method);
  const interactive = useSshInteractive();
  const agent = useSshAgentKeys(first === "agent" && info?.status === "trusted");
  const [agentFingerprint, setAgentFingerprint] = useState("");
  const [secret, setSecret] = useState("");
  const [keyPath, setKeyPath] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [username, setUsername] = useState(target.username);
  const [networkTest, setNetworkTest] = useState<NetworkDiagnostics | null>(null);
  const [connectionTest, setConnectionTest] = useState<SshDiagnostic | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>("");
  const pending = useRef(false);
  const profile = "id" in target ? target : null;
  const host = target.host.includes(":") ? `[${target.host}]` : target.host;
  const production = profile?.environment === "PROD";
  const password = useSshPassword(first === "password" ? profile : null, info?.status === "trusted" ? info.keys[0]?.fingerprint : undefined);
  const credentialsReady = first === "password" ? password.useSaved || Boolean(secret)
    : first === "agent" ? agent.has(agentFingerprint)
    : method === "keyboard_interactive" || Boolean(keyPath.trim());
  const testReady = !password.clearing && credentialsReady && (!production || confirmation === "PROD") && Boolean(username.trim());

  async function perform(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    onConnecting(true);
    setError("");
    try { await action(); }
    catch (error) { setError(error); }
    finally { interactive.finish(); pending.current = false; setBusy(false); onConnecting(false); }
  }

  function inspect() {
    void perform(async () => {
      setConnectionTest(null);
      const result = await invoke<Host>("inspect_ssh_host", { host: target.host, port: target.port });
      if (queueRecovery && result.status !== "trusted") {
        throw new Error("원래 SSH 호스트 키를 확인할 수 없어 이 대기열에 다시 연결할 수 없습니다.");
      }
      setInfo(result);
      setSelected(result.keys.length === 1 ? result.keys[0].fingerprint : "");
      setCompared(false);
    });
  }

  function diagnose() {
    void perform(async () => {
      setConnectionTest(null); setNetworkTest(null);
      setNetworkTest(await invoke<NetworkDiagnostics>("diagnose_ssh_network", { host: target.host, port: target.port }));
    });
  }

  function trust() {
    if (!info?.token || !selected || !compared) return;
    void perform(async () => {
      setInfo(await invoke<Host>("trust_ssh_host", { token: info.token, fingerprint: selected, confirmation: "" }));
    });
  }

  function nativeCredentials() {
    const prompts = interactive.begin(method, { ...target, username: username.trim() });
    if (first === "keyboard_interactive") return prompts;
    if (first === "password") return { ...password.argumentsFor(secret), ...prompts };
    if (first === "agent") return { authentication: { kind: "agent" as const, fingerprint: agentFingerprint }, ...prompts };
    return { authentication: { kind: first, path: keyPath, passphrase: secret }, ...prompts };
  }

  function testConnection() {
    if (info?.status !== "trusted" || !testReady) return;
    void perform(async () => {
      setNetworkTest(null); setConnectionTest(null);
      setConnectionTest(await testSshConnection(profile ?? { ...target, username: username.trim() },
        confirmation, "sftp", nativeCredentials()));
    });
  }

  function open(event: FormEvent) {
    event.preventDefault();
    if (info?.status !== "trusted" || busy || !testReady) return;
    void perform(async () => {
      const credentials = nativeCredentials();
      setSecret("");
      setNetworkTest(null); setConnectionTest(null);
      const session = profile ? await invoke<Session>("open_sftp", { profile, confirmation, ...credentials })
        : await invoke<Session>("open_direct_sftp", { host: target.host, port: target.port, username: username.trim(), ...credentials });
      await onOpened(session, [], username.trim());
    });
  }

  return <><form className="files-auth" data-step={info ? "review" : "inspect"} onSubmit={open}>
    <p className={`files-target ${profile?.environment.toLowerCase() ?? ""}`}>{target.username && `${target.username}@`}{host}:{target.port}{profile && ` · ${profile.environment}`}</p>
    {!profile && !target.username && <label className="field">사용자 이름<input required maxLength={128} disabled={busy}
      value={username} onChange={event => setUsername(event.target.value)} /></label>}
    {!info && <button type="button" className="secondary small" disabled={busy} onClick={inspect}>SSH 호스트 키 확인</button>}
    {!info && <button type="button" className="secondary small" disabled={busy} onClick={diagnose}>DNS·TCP 진단</button>}
    {profile && profiles.some(item => item.host !== profile.host || item.port !== profile.port) &&
      <button type="button" className="secondary small" disabled={busy} onClick={() => setRouteDialog(true)}>경유 서버 사용</button>}
    {info && !info.token && <p className="form-note">저장된 SSH 호스트 키 <code>{info.keys[0]?.fingerprint}</code></p>}
    {info?.token && <fieldset className="files-trust" disabled={busy}>
      <legend>서버 지문 확인</legend>
      <p className="form-note">서버 관리자에게 별도로 받은 지문과 비교한 뒤 일치하는 키를 선택하세요.</p>
      {info.keys.map(key => <label className="ssh-key" key={key.fingerprint}><input type="radio" name="sftp-key-fingerprint" checked={selected === key.fingerprint}
        onChange={() => { setSelected(key.fingerprint); setCompared(false); }} /><span><strong>{key.algorithm}</strong><code>{key.fingerprint}</code></span></label>)}
      <label className="files-check"><input type="checkbox" checked={compared} onChange={event => setCompared(event.target.checked)} /> 별도로 받은 지문과 일치합니다</label>
      <button type="button" className="secondary small" disabled={!selected || !compared} onClick={trust}>확인한 키 신뢰</button>
    </fieldset>}
    {info?.status === "trusted" && <fieldset className="files-credentials" disabled={busy || password.clearing}>
      <legend className="sr-only">SFTP 사용자 인증</legend>
      <label className="field">인증 방식<select value={method} onChange={event => {
        setMethod(event.target.value as typeof method); setAgentFingerprint(""); setSecret(""); password.resetChoice(); setConnectionTest(null); setError("");
      }}>
        <NativeAuthOptions />
      </select></label>
      {first === "private_key" && <label className="field">개인 키 파일 경로<span className="file-input">
        <input required value={keyPath} onChange={event => setKeyPath(event.target.value)} />
        <button type="button" className="secondary" onClick={() => void perform(async () => {
          const path = await invoke<string | null>("choose_ssh_identity_file");
          if (path) setKeyPath(path);
        })}>키 선택</button>
      </span></label>}
      {first === "agent" ? <SshAgentKeyField agent={agent} fingerprint={agentFingerprint} onChange={value => {
        setAgentFingerprint(value); setConnectionTest(null); setError("");
      }} />
      : method === "keyboard_interactive" ? <p className="form-note ssh-interactive-hint">연결할 때 서버가 요청하는 암호와 인증 코드를 직접 입력합니다.</p>
      : !password.useSaved && <label className="field">{first === "password" ? "SSH 암호" : "개인 키 암호 (선택)"}
        <input required={first === "password"} type="password" autoComplete="off" maxLength={4096} disabled={password.clearing} value={secret} onChange={event => setSecret(event.target.value)} />
      </label>}
      {combinedLogin(method) && <AdditionalAuthHint />}
      {profile && first === "password" && <SshPasswordOptions credentials={password} clearPassword={() => setSecret("")} />}
      {production && <label className="field">운영 환경 확인<input required pattern="PROD" placeholder="PROD" value={confirmation} onChange={event => setConfirmation(event.target.value)} /></label>}
      <button type="button" className="secondary small" disabled={!testReady} onClick={testConnection}>연결 테스트</button>
      <button type="submit" className="primary small" disabled={password.clearing || (first === "agent" && !credentialsReady)}>SFTP 연결</button>
    </fieldset>}
    {networkTest && <NetworkDiagnosticResult result={networkTest} ssh />}
    {connectionTest && <SshDiagnosticResult result={connectionTest} />}
    {busy && <p className="form-note" role="status">요청을 처리하는 중…</p>}
    <ConnectionError reason={error} />
  </form>{interactive.dialog}{routeDialog && profile && <SshRouteDialog<Session> tool="sftp" target={profile} profiles={profiles} onBusy={onConnecting}
    onClose={() => setRouteDialog(false)} onOpened={(session, hops) => onOpened(session, hops, profile.username)} />}</>;
}

function directoryLocation({ path, location }: Directory): DirectoryLocation {
  return { path, location };
}

function compareEntries(left: Entry, right: Entry, { key, direction }: FileSort) {
  if ((left.kind === "directory") !== (right.kind === "directory")) return left.kind === "directory" ? -1 : 1;
  const byName = names.compare(left.name, right.name) || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const order = direction === "ascending" ? 1 : -1;
  if (key === "name") return byName * order;
  const a = key === "size" && left.kind === "directory" ? null : left[key];
  const b = key === "size" && right.kind === "directory" ? null : right[key];
  if (a === null || b === null) return a === b ? byName : a === null ? 1 : -1;
  const sizeOrTimeA = key === "size" ? BigInt(a) : a;
  const sizeOrTimeB = key === "size" ? BigInt(b) : b;
  return (sizeOrTimeA < sizeOrTimeB ? -order : sizeOrTimeA > sizeOrTimeB ? order : byName);
}

function DirectoryPane({ id, visible = true, active, title, sessionPicker, peerCopy, load, loadBranch, directory, initialError, initialPath, chooseFolder, onFolder, onPreview, onNameAction, onDestination, onMove, onDelete, onBatchDelete, onArchive, onEdit, onInspect, onProperties, onPermissions, onFileDrag, drop, nativeUploadDrop, action, refresh, terminalPath, onOpenTerminal, followPaused, followAvailable = true }: {
  sessionPicker?: ReactNode;
  peerCopy?: { direction: "왼쪽" | "오른쪽"; disabled: boolean; open: (directory: Directory, item: SftpListedItem) => void;
    selectionKey: string | null; queue: (files: SftpListedItem[]) => void };
  id?: string; visible?: boolean; active: boolean; title: string; load: (path: BrowsePath) => Promise<Directory>; directory: Directory | null;
  loadBranch: (location: string, enter: boolean) => Promise<Directory>;
  initialError?: string; initialPath?: string; chooseFolder?: boolean;
  onPreview?: (file: FileSelection) => void;
  onNameAction?: (action: SftpNameAction) => void;
  onInspect?: (directory: Directory) => void;
  onProperties?: (parent: string, name: string, location: string) => void;
  onDestination?: (selection: SftpDestinationSelection) => void;
  onMove?: (directory: Directory, item: SftpListedItem) => void;
  onDelete?: (directory: Directory, item: SftpListedItem) => void;
  onBatchDelete?: (directory: Directory, items: SftpListedItem[]) => void;
  onArchive?: (directory: Directory, items: SftpListedItem[], extract: boolean) => void;
  onEdit?: (directory: Directory, item: SftpListedItem) => void;
  onPermissions?: (selection: PermissionSelection) => void;
  onFileDrag?: (event: DragEvent<HTMLElement>, files: SftpListedItem[]) => void;
  drop: (folder?: FileSelection) => Partial<FileDropHandlers>;
  nativeUploadDrop?: boolean;
  onFolder: (directory: Directory) => void;
  onOpenTerminal?: (directory: Directory) => void;
  action?: { kind: "download" | "upload"; selectionKey: string; run: (file: FileSelection) => void; queue?: (files: FileSelection[]) => void };
  refresh: number;
  terminalPath: string | null; followPaused: boolean; followAvailable?: boolean;
}) {
  const [value, setValue] = useState(() => directory ? displayFilePath(directory.path) : initialPath ?? (initialError ? "." : ""));
  const [history, setHistory] = useState<DirectoryHistory>(() => ({
    visits: directory ? [directoryLocation(directory)] : [], index: directory ? 0 : -1,
  }));
  const [hidden, setHidden] = useState(false);
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState<FileSort>({ key: "name", direction: "ascending" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(initialError ?? "");
  const [following, setFollowing] = useState(false);
  const [selection, setSelection] = useState<{ key: string; mode: "transfer" | "delete"; items: Map<string, SftpListedItem> } | null>(null);
  const lastTerminalPath = useRef<string | null>(null);
  const pending = useRef(false);
  const filterInput = useRef<HTMLInputElement>(null);
  const pathInput = useRef<HTMLInputElement>(null);
  const treeToggle = useRef<HTMLButtonElement>(null);
  const [outline, setOutline] = useState<FolderOutline | null>(null);
  const [branchStatus, setBranchStatus] = useState<BranchStatus | null>(null);
  useLayoutEffect(() => {
    setOutline(current => current && directory ? syncOutline(current, directory) : null);
    setBranchStatus(null);
  }, [directory]);
  const { shown, available } = useMemo(() => {
    const entries = directory?.entries.filter(entry => hidden || !entry.hidden) ?? [];
    const query = filter.normalize("NFC").toLocaleLowerCase("ko-KR");
    const shown = query ? entries.filter(entry => entry.name.normalize("NFC").toLocaleLowerCase("ko-KR").includes(query)) : entries;
    return { available: entries.length, shown: shown.sort((left, right) => compareEntries(left, right, sort)) };
  }, [directory, filter, hidden, sort]);
  const actionLabel = peerCopy ? peerCopy.direction + "으로 복사" : action?.kind === "upload" ? "업로드" : "다운로드";
  const batchTransfer = peerCopy?.queue ?? action?.queue;
  const selectionKey = peerCopy ? peerCopy.selectionKey : action?.selectionKey;
  useLayoutEffect(() => {
    setSelection(current => current?.mode === "transfer" && current.key !== selectionKey ? null : current);
  }, [selectionKey]);
  const batch = batchTransfer && selection?.mode === "transfer" && selection.key === selectionKey ? selection : null;
  const deletion = onBatchDelete && selection?.mode === "delete" && selection.key === directory?.location ? selection : null;
  const selectedItems = deletion?.items ?? batch?.items;

  function toggleSelected(item: SftpListedItem) {
    setSelection(current => {
      if (!current) return null;
      const items = new Map(current.items);
      if (!items.delete(item.location)) {
        if (current.mode === "delete" && items.size >= maxSftpBatchDeleteItems) return current;
        items.set(item.location, item);
      }
      return { ...current, items };
    });
  }

  function toggleOutline() {
    if (!directory || pending.current) return;
    setBranchStatus(null);
    setOutline(outline ? null : startOutline(directory));
    treeToggle.current?.focus();
  }

  async function toggleBranch(row: FolderRow) {
    if (!outline || !directory || pending.current) return;
    setBranchStatus(null);
    if (row.expanded) {
      setOutline(collapseBranch(outline, row.location));
      return;
    }
    pending.current = true;
    setBusy(true);
    setBranchStatus({ location: row.location });
    try {
      const children = row.location === directory.location ? directory : await loadBranch(row.location, false);
      setOutline(expandBranch(outline, row.location, children));
      setBranchStatus(null);
    } catch (cause) {
      setBranchStatus({ location: row.location, error: String(cause) });
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  async function navigate(path: BrowsePath | null, historyIndex?: number, origin?: "terminal" | "tree") {
    if (pending.current) return;
    pending.current = true;
    setBranchStatus(null);
    setBusy(true);
    setError("");
    try {
      if (!path) {
        const picked = await invoke<string | null>("choose_local_browse_directory");
        if (!picked) return;
        path = { kind: "text", value: picked };
      }
      const next = origin === "tree" ? await loadBranch(path.value, true) : await load(path);
      if (next.location !== directory?.location) setFilter("");
      setSelection(null);
      setHistory(current => {
        if (historyIndex !== undefined) {
          const visits = current.visits.slice();
          visits[historyIndex] = directoryLocation(next);
          return { visits, index: historyIndex };
        }
        if (current.visits[current.index]?.location === next.location) return current;
        return { visits: [...current.visits.slice(0, current.index + 1), directoryLocation(next)], index: current.index + 1 };
      });
      setValue(displayFilePath(next.path));
      onFolder(next);
    } catch (error) {
      setError(origin === "terminal" ? `터미널 경로를 열지 못했습니다. ${String(error)}` : String(error));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  const reload = useEffectEvent(() => {
    if (directory) void navigate({ kind: "token", value: directory.location });
  });
  useEffect(() => { if (refresh) reload(); }, [refresh]);

  const follow = useEffectEvent((path: string) => {
    if (pending.current || lastTerminalPath.current === path) return;
    lastTerminalPath.current = path;
    if (path !== displayFilePath(directory?.path ?? "")) void navigate({ kind: "text", value: path }, undefined, "terminal");
  });
  useEffect(() => {
    if (!visible) return;
    if (!following || terminalPath === null) {
      lastTerminalPath.current = null;
      return;
    }
    if (busy || followPaused || deletion) return;
    const timer = window.setTimeout(() => follow(terminalPath), 180);
    return () => window.clearTimeout(timer);
  }, [visible, following, terminalPath, busy, followPaused, deletion]);

  function go(event: FormEvent) {
    event.preventDefault();
    void navigate(directory && value === displayFilePath(directory.path) ? { kind: "token", value: directory.location } : { kind: "text", value });
  }

  function travel(offset: -1 | 1) {
    const index = history.index + offset;
    const target = history.visits[index];
    if (target) void navigate({ kind: "token", value: target.location }, index);
  }

  function selectAddress() {
    pathInput.current?.focus();
    pathInput.current?.select();
  }

  if (!visible) return null;
  const previous = history.visits[history.index - 1];
  const next = history.visits[history.index + 1];
  const PaneIcon = chooseFolder ? HardDrive : Server;
  const acceptsNativeDrop = nativeUploadDrop && !busy && !!directory && !deletion;
  return <section className="results-card files-pane" id={id} data-active={active} aria-label={title}
    data-native-upload-target={acceptsNativeDrop ? "" : undefined} {...(!busy ? drop() : {})} onKeyDown={event => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      travel(event.key === "ArrowLeft" ? -1 : 1);
    } else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "l") {
      event.preventDefault();
      selectAddress();
    }
  }}>
    <div className="panel-heading"><div><PaneIcon size={15} aria-hidden /><strong>{title}</strong>
      {directory && <span aria-live="polite">{numbers.format(shown.length)}{filter ? ` / ${numbers.format(available)}` : ""}개 항목</span>}</div>
      {chooseFolder ? <button type="button" className="secondary small" disabled={busy} onClick={() => void navigate(null)}>폴더 선택</button>
        : directory && <div className="files-pane-actions">
          {onNameAction && <FileAction icon={FolderPlus} label="새 폴더" dialog disabled={busy}
            onClick={() => onNameAction({ kind: "create", parent: directory })} />}
          {onInspect && <FileAction icon={FolderSearch} label="폴더 검사" dialog disabled={busy} onClick={() => onInspect(directory)} />}
        </div>}
    </div>
    {sessionPicker}
    <form className="files-path" onSubmit={go}>
      <div className="files-path-history">
        <button type="button" className="icon-button" aria-label={`${title} 뒤로`} aria-keyshortcuts="Alt+ArrowLeft"
          title={previous ? displayFilePath(previous.path) : "뒤로"} disabled={busy || !previous}
          onClick={() => travel(-1)}><ArrowLeft size={15} aria-hidden /></button>
        <button type="button" className="icon-button" aria-label={`${title} 앞으로`} aria-keyshortcuts="Alt+ArrowRight"
          title={next ? displayFilePath(next.path) : "앞으로"} disabled={busy || !next}
          onClick={() => travel(1)}><ArrowRight size={15} aria-hidden /></button>
        <button type="button" className="icon-button" aria-label={`${title} 상위 폴더`} title="상위 폴더" disabled={busy || !directory?.parent}
          onClick={() => directory?.parent && void navigate({ kind: "token", value: directory.parent })}><ArrowUp size={15} aria-hidden /></button>
      </div>
      <div className="files-path-address">
        <input ref={pathInput} required aria-label={`${title} 경로`} aria-keyshortcuts="Control+L" value={value} maxLength={4096} disabled={busy}
          onChange={event => setValue(event.target.value)} />
        <button type="submit" className="secondary small" disabled={busy}>이동</button>
        <button type="button" className="icon-button" aria-label={`${title} 새로고침`} title="새로고침" disabled={busy || !directory}
          onClick={() => directory && void navigate({ kind: "token", value: directory.location })}><RefreshCw size={14} aria-hidden /></button>
      </div>
    </form>
    {followAvailable && <div className="files-follow-control">
      <label className="files-check"><input type="checkbox" checked={following} onChange={event => setFollowing(event.target.checked)} />
        터미널 경로 따라가기</label>
      {onOpenTerminal && directory && <button type="button" className="files-terminal-input"
        aria-haspopup="dialog" disabled={busy} onClick={() => onOpenTerminal(directory)}>
        <TerminalSquare size={14} aria-hidden /> {chooseFolder ? "이 폴더에서 터미널 열기" : "터미널에 경로 입력"}
      </button>}
      {following && !terminalPath && <span role="status">{chooseFolder ? "활성 PowerShell의 폴더 경로를 기다리는 중" : "같은 SSH 연결의 활성 터미널 경로를 기다리는 중"}</span>}
    </div>}
    {directory && <div className="files-list-controls">
      <button type="button" className="icon-button folder-tree-toggle" ref={treeToggle}
        aria-label={`${title} 폴더 트리`} aria-pressed={!!outline} disabled={busy}
        title={outline ? "폴더 트리 숨기기" : "폴더 트리 표시"} onClick={toggleOutline}>
        <FolderTree size={16} aria-hidden />
      </button>
      <div className="files-filter">
        <Search size={14} aria-hidden />
        <input ref={filterInput} type="search" aria-label={`${title} 이름으로 찾기`} placeholder="이름으로 찾기" spellCheck={false} autoComplete="off"
          value={filter} onChange={event => setFilter(event.target.value)} onKeyDown={event => {
            if (event.key === "Escape" && filter) {
              event.preventDefault();
              setFilter("");
            }
          }} />
        {filter && <button type="button" className="icon-button" aria-label={`${title} 이름 검색 지우기`}
          onClick={() => { setFilter(""); filterInput.current?.focus(); }}><X size={14} aria-hidden /></button>}
      </div>
      <label className="files-check"><input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)} /> 숨김 파일 표시</label>
      {batchTransfer && selectionKey != null && <button type="button" className="secondary small" aria-pressed={Boolean(batch)} disabled={busy}
        onClick={() => setSelection(batch ? null : { key: selectionKey, mode: "transfer", items: new Map() })}>여러 파일 선택</button>}
      {onBatchDelete && <button type="button" className="secondary small" aria-pressed={Boolean(deletion)} disabled={busy}
        onClick={() => setSelection(deletion ? null : { key: directory.location, mode: "delete", items: new Map() })}>삭제 항목 선택</button>}
      {batchTransfer && batch && <button type="button" className="primary small"
        disabled={busy || !batch.items.size} onClick={() => {
          batchTransfer(Array.from(batch.items.values()));
          setSelection(null);
        }}>선택 {batch.items.size}개 {actionLabel}</button>}
      {onArchive && batch && <button type="button" className="secondary small" aria-haspopup="dialog" disabled={busy || !batch.items.size}
        onClick={() => onArchive(directory, Array.from(batch.items.values()), false)}>보관 파일 만들기</button>}
      {onBatchDelete && deletion && <button type="button" className="primary small" aria-haspopup="dialog"
        disabled={busy || !deletion.items.size}
        onClick={() => onBatchDelete(directory, Array.from(deletion.items.values()))}>삭제 검토 {deletion.items.size}개</button>}
    </div>}
    {deletion && <p className="form-note files-note">파일과 빈 폴더를 한 번에 {maxSftpBatchDeleteItems}개까지 선택할 수 있습니다.</p>}
    {busy && !branchStatus && <p className="form-note files-note" role="status">폴더를 읽는 중…</p>}
    {error && (initialError && !directory && !chooseFolder
      ? <div className="files-path-recovery" role="alert">
        <FolderSearch size={19} aria-hidden />
        <div>
          <strong>SFTP 인증 완료</strong>
          <p>{error}</p>
          <button type="button" className="secondary small" onClick={selectAddress}>다른 경로 입력</button>
        </div>
      </div>
      : <p className="form-error files-note" role="alert">{error}</p>)}
    {directory?.truncated && <p className="form-note files-note">처음 2,000개 항목을 표시합니다. 하위 폴더는 경로를 입력해 열 수 있습니다.</p>}
    {directory && <div className="files-browser" data-outline={!!outline}>
      {outline && <FolderNavigation label={`${title} 폴더 트리`} current={directory.location} outline={outline}
        hidden={hidden} status={branchStatus} busy={busy} onToggle={row => void toggleBranch(row)} onDismiss={toggleOutline}
        onOpen={location => void navigate({ kind: "token", value: location }, undefined, "tree")} />}
      <div className="files-table-wrap"><table className="files-table" data-pair={peerCopy ? "" : undefined} aria-label={`${title} 목록`}>
      <thead><tr>{selectedItems && <th scope="col" className="files-selection-cell"><span className="sr-only">{deletion ? "삭제 선택" : "전송 선택"}</span></th>}
        {fileColumns.map(([key, label]) => {
        const active = sort.key === key;
        const SortIcon = active ? sort.direction === "ascending" ? ArrowUp : ArrowDown : ArrowUpDown;
        return <th scope="col" key={key} aria-sort={active ? sort.direction : undefined}>
          <button type="button" className="files-sort" onClick={() => setSort(current => ({
            key, direction: current.key === key && current.direction === "ascending" ? "descending" : "ascending",
          }))}>{label}<SortIcon size={12} aria-hidden /></button>
        </th>;
      })}{!chooseFolder && <th scope="col">권한 · UID/GID</th>}<th scope="col"><span className="sr-only">파일 작업</span></th></tr></thead>
      <tbody>{shown.map((entry, index) => {
        const location = entry.location;
        const kind = entry.kind;
        const rights = `${entry.mode === null ? "—" : entry.mode.toString(8).padStart(4, "0")} · ${entry.uid ?? "—"}/${entry.gid ?? "—"}`;
        const unknown = kind === "other" && entry.type_unknown;
        const EntryIcon = kind === "directory" ? FolderOpen : kind === "symlink" ? Link : unknown ? FileQuestionMark : File;
        const icon = <EntryIcon size={14} aria-hidden />;
        const checked = Boolean(location && selectedItems?.has(location));
        const selectable = location && !entry.name_is_lossy && (kind === "file" || (deletion && kind === "directory"))
          ? { ...entry, kind, location } : null;
        const draggable = Boolean(onFileDrag && kind === "file" && location && !entry.name_is_lossy && !busy && !deletion);
        const folder = kind === "directory" && location && !entry.name_is_lossy ? { name: entry.name, location } : null;
        return <tr key={entry.location ?? index} data-transfer-selected={checked && batch ? "true" : undefined}
          {...(!busy && folder ? drop(folder) : {})}
          data-drop-blocked={kind === "directory" && !folder ? "" : undefined}
          data-native-upload-target={acceptsNativeDrop && folder ? "" : undefined}
          data-native-upload-folder={acceptsNativeDrop ? folder?.location : undefined}
          data-native-upload-name={acceptsNativeDrop ? folder?.name : undefined}
          data-delete-selected={checked && deletion ? "true" : undefined}>
          {selectedItems && <td className="files-selection-cell">{selectable &&
            <input type="checkbox" aria-label={`${entry.name} ${deletion ? "삭제 선택" : "선택"}`} checked={checked}
              disabled={busy || (!checked && deletion?.items.size === maxSftpBatchDeleteItems)}
              onChange={() => toggleSelected(selectable)} />}</td>}
          <td className="files-entry-cell" title={entry.name}>{entry.kind === "directory" && location ? <button type="button" className="files-entry" disabled={busy}
            onClick={() => void navigate({ kind: "token", value: location })}>{icon}<span>{entry.name}</span></button>
            : <span className="files-entry" draggable={draggable} title={draggable ? "반대쪽 폴더로 끌어 전송" : undefined}
              onDragStart={event => {
                if (!draggable || !location || !onFileDrag) return;
                const files = checked && batch ? Array.from(batch.items.values()) : [{ ...entry, kind: "file" as const, location }];
                onFileDrag(event, files);
              }}>{icon}<span title={entry.name}>{entry.name}</span></span>}</td>
          <td>{entry.kind !== "directory" && entry.size !== null ? `${numbers.format(BigInt(entry.size))} B` : "—"}</td>
          <td>{entry.modified === null ? "—" : dates.format(entry.modified * 1000)}</td>
          {!chooseFolder && <td>{onPermissions && location && !entry.name_is_lossy && (kind === "file" || kind === "directory") &&
            (entry.mode !== null || (entry.uid !== null && entry.gid !== null))
            ? <button type="button" className="files-sort files-permission-value" disabled={busy} aria-label={`${entry.name} 권한 변경`}
              title="권한·소유자 변경" onClick={() => onPermissions({ parent: directory, item: { ...entry, kind, location } })}>{rights}</button>
            : rights}</td>}
          <td className="files-actions-cell">{location && (onProperties || kind === "file" || kind === "directory") && <div className="files-row-actions">
            {onProperties && <button type="button" className="icon-button" disabled={busy || !!selectedItems}
              aria-haspopup="dialog" aria-label={`${entry.name} 속성`} title="속성"
              onClick={() => onProperties(directory.location, entry.name, location)}><Info size={14} aria-hidden /></button>}
            {unknown && !entry.name_is_lossy &&
            <button type="button" className="files-try-folder" disabled={busy}
              title="서버가 유형을 알려주지 않았습니다. 폴더인지 확인하고 엽니다."
              aria-label={`${entry.name} 폴더로 열어 보기`}
              onClick={() => void navigate({ kind: "token", value: location })}>
              <FolderSearch size={14} aria-hidden />폴더로 열어 보기
            </button>}
            {(kind === "file" || kind === "directory") && <>
            {kind === "file" && <>
              {onPreview && <button type="button" className="icon-button" disabled={busy} aria-label={`${entry.name} 미리보기`} title="미리보기"
                onClick={() => onPreview({ name: entry.name, location })}><Eye size={14} /></button>}
              {onEdit && <button type="button" className="icon-button" disabled={busy}
                aria-label={`${entry.name} 편집`} title="텍스트 편집"
                onClick={() => onEdit(directory, { ...entry, kind, location })}><FilePenLine size={14} /></button>}
              {peerCopy && !batch && !entry.name_is_lossy && <button type="button" className="icon-button files-pair-copy"
                disabled={busy || peerCopy.disabled} aria-haspopup="dialog" aria-label={`${entry.name} ${peerCopy.direction}으로 복사`}
                title={peerCopy.disabled ? "대상 폴더를 먼저 여세요" : `${peerCopy.direction}으로 복사`}
                onClick={() => peerCopy.open(directory, { ...entry, kind, location })}>
                {peerCopy.direction === "왼쪽" ? <ArrowLeft size={15} /> : <ArrowRight size={15} />}
              </button>}
              {action && <button type="button" className="icon-button" disabled={busy}
                aria-label={`${entry.name} ${actionLabel}`} title={actionLabel} onClick={() => action.run({ name: entry.name, location })}>
                {action.kind === "upload" ? <Upload size={14} /> : <Download size={14} />}</button>}
            </>}
            {onNameAction && <button type="button" className="icon-button" disabled={busy}
              aria-label={`${entry.name} 이름 변경`} title="이름 변경"
              onClick={() => onNameAction({ kind: "rename", parent: directory, item: { ...entry, kind, location } })}><Pencil size={14} /></button>}
            {(onDestination || onMove) && <button type="button" className="icon-button" disabled={busy}
              aria-label={`${entry.name} 다른 폴더로 이동`} title="다른 폴더로 이동"
              onClick={() => {
                const item = { ...entry, kind, location };
                if (onMove) onMove(directory, item);
                else onDestination?.({ kind: "move", parent: directory, item });
              }}><FolderInput size={14} /></button>}
            {kind === "file" && onDestination && <button type="button" className="icon-button" disabled={busy}
              aria-label={`${entry.name} 복사`} title="복사"
              onClick={() => onDestination({ kind: "copy", parent: directory, item: { ...entry, kind, location } })}><Copy size={14} /></button>}
            {onArchive && !entry.name_is_lossy && (kind === "directory" || archiveSuffix.test(entry.name)) &&
              <button type="button" className="icon-button" disabled={busy} aria-haspopup="dialog"
                aria-label={`${entry.name} ${kind === "directory" ? "보관 파일 만들기" : "보관 파일 풀기"}`}
                title={kind === "directory" ? "보관 파일 만들기" : "보관 파일 풀기"}
                onClick={() => onArchive(directory, [{ ...entry, kind, location }], kind === "file")}><FileArchive size={14} aria-hidden /></button>}
            {onDelete && <button type="button" className="icon-button" disabled={busy}
              aria-label={`${entry.name} 삭제`} title="삭제"
              onClick={() => onDelete(directory, { ...entry, kind, location })}><Trash2 size={14} /></button>}
            </>}
          </div>}</td>
        </tr>;
      })}</tbody>
    </table>
    {!shown.length && <p className="form-note files-note">{filter ? "이름이 일치하는 항목이 없습니다." : "표시할 파일이 없습니다."}</p>}
    </div></div>}
    {!directory && !busy && !error && <div className="files-empty"><p>폴더를 선택하거나 경로를 입력하세요.</p></div>}
  </section>;
}

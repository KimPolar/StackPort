import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { terminalRow, type SessionRow, type SelectSession } from "./sessionNavigation";
import { ShortcutContext, useTabCycle } from "./ShortcutContext";
import { shortcutAria, shortcutFor, shortcutTitle } from "./workspaceShortcuts";
import { Channel, invoke } from "@tauri-apps/api/core";
import { SshRecoveryNotice, SshRecoveryOption, progressUpdate, type SshRecovery, type SshProgress } from "./SshRecovery";
import { AppWindow, Highlighter, Maximize2, Minimize2, PanelTopOpen, PanelTopClose, PictureInPicture2 } from "lucide-react";
import { useTerminalWindow } from "./useTerminalWindow";
import { TerminalGrid, TerminalGridControls } from "./TerminalGrid";
import {
  activateTerminal, arrangeTerminals, reconcileTerminals, replaceTerminal, restoreTerminalGrid, saveTerminalGrid,
} from "./terminalLayout";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon, type ISearchResultChangeEvent } from "@xterm/addon-search";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Bell, ChevronDown, ChevronUp, Ellipsis, FileDown, FolderOpen, History, ListFilter, Pin, Plug, Plus, RadioTower, Search, Settings, SlidersHorizontal, SquareCode, SquarePlay, TerminalSquare, X } from "lucide-react";
import { resolveSshRoute, type SshProfile } from "./ssh-profile-types";
import { NetworkDiagnosticResult, type NetworkDiagnostics } from "./NetworkDiagnosticsPanel";
import { SshDiagnosticResult, testSshConnection, type SshDiagnostic } from "./SshDiagnosticResult";
import { TerminalOutputDialog, type TerminalOutputFormat } from "./TerminalOutputDialog";
import { createTerminalTimeLog, type TerminalTimeLog, type TimeLogSnapshot } from "./terminalTimeLog";
import { terminalText } from "./terminalText";
import { TerminalFilterDialog } from "./TerminalFilterDialog";
import { TerminalHighlightDialog } from "./TerminalHighlightDialog";
import { TerminalLinkDialog } from "./TerminalLinkDialog";
import { attachTerminalLinks } from "./terminalLinks";
import { attachTerminalHighlights } from "./terminalHighlights";
import { noHighlights, readTerminalHighlights, type TerminalHighlightSettings } from "./terminalHighlightSettings";
import { maxFilterTextLength } from "./terminalFilter";
import { ConnectionTabDialog } from "./ConnectionTabDialog";
import type { LinkTab } from "./workspaceLink";
import { movePinnedTab, togglePinnedTab } from "./pinnedTabs";
import { SshRouteDialog } from "./SshRouteDialog";
import { SshPasswordOptions, useSshPassword } from "./SshPasswordOptions";
import { AdditionalAuthHint, AdditionalAuthOptions, combinedLogin, firstFactor, NativeAuthOptions, useSshInteractive, type NativeSshMethod } from "./SshInteractive";
import { SshAgentKeyField, useSshAgentKeys } from "./SshAgentKeyField";
import { sshDirectoryCommand, terminalDirectoryFromOsc, type SshEndpoint, type TerminalDirectory, type TerminalFiles, type TerminalFileTabs, type TerminalOpenRequest } from "./terminalDirectory";
import type { ResumeTerminalLaunch, ResumeTerminalSelection, ResumeTerminalTab } from "./WorkspaceResume";
import type { ColorScheme } from "./appearance";
import { displayOptions, terminalLigatureRanges, terminalPalette, type TerminalAppearance } from "./terminalAppearance";
import { SshTerminalSettingsDialog } from "./SshTerminalSettingsDialog";
import { bindTerminalClipboard } from "./terminalClipboard";
import { isCurrentSnippet, TerminalSnippetLibrary, type SnippetSource } from "./TerminalSnippetLibrary";
import { TerminalHistoryDialog } from "./TerminalHistoryDialog";
import { TerminalStartupDialog } from "./TerminalStartupDialog";
import { LocalTerminalDialog } from "./LocalTerminalDialog";
import { emptyLocalOptions, localShellNames, validateLocalOptions, type ConfiguredLaunch, type LocalOptions } from "./localTerminal";
import { canCloseStartup, takeStartup, type StartupPlan } from "./terminalStartup";
import { TerminalHistoryStore, historyScopeKey, type HistoryEntry } from "./terminalHistory";
import { bindTerminalHistory, historyPromptReady } from "./terminalHistoryCapture";
import { TerminalBroadcastDialog } from "./TerminalBroadcastDialog";
import { privilegedEndpoint, type BroadcastPort, type BroadcastTarget } from "./terminalBroadcast";
import { createTerminalInputQueue } from "./terminalInputQueue";
import { recordedCommand, type MacroTarget } from "./terminalMacros";
import { createMacroPort } from "./terminalMacroPort";
import { useTerminalMacros, type MacroPanePort, type Recorder } from "./useTerminalMacros";
import { useWorkspaceGroups } from "./WorkspaceGroups";
import type { TerminalInputSettings } from "./terminalInput";
import { TerminalPasteDialog } from "./TerminalPasteDialog";
import { reviewTerminalPaste, type TerminalPasteReview } from "./terminalPaste";
import { SshGroupPlanDialog } from "./SshGroupPlanDialog";
import { missingSshPrerequisite, readSshGroupPlan, saveSshGroupPlan, type SshGroupStep } from "./sshGroupPlan";
import {
  createSshOutputDecoder, effectiveTerminalAppearance, readSshTerminalOverrides, saveSshTerminalOverrides,
  type SshTerminalEncoding, type SshTerminalIdentity, type SshTerminalOverrides,
} from "./sshTerminalSettings";
import "@xterm/xterm/css/xterm.css";
import "./terminalDisplay.css";
import "./terminalCells.css";
import "./terminalWindow.css";
import "./sshConnection.css";

type LocalShell = "powershell" | "cmd";
type Shell = LocalOptions["shell"] | "ssh";
type TerminalInfo = { id: string; shell: Shell; process_id: number | null; target: string | null; environment: SshProfile["environment"] | null; cwd_authority: string | null; credential_warning?: string; reconnect_attempts?: number };
type TerminalExit = { code: number | null; error: string | null; transport_lost?: boolean };
type TerminalRead = { data: number[]; exit: TerminalExit | null; output_closed: boolean; output_error: string | null };
type DirectoryInputRef = RefObject<((terminalId: string, path: string) => boolean) | null>;
type SnippetInputRef = RefObject<((terminalId: string, command: string, sensitive: boolean, source: SnippetSource) => boolean) | null>;
const snippetBlocked = "전체 화면 프로그램이 열려 있어 스니펫 입력을 취소했습니다. 셸로 돌아가 다시 시도하세요.";
const snippetOutdated = "최신 스니펫을 확인할 수 없어 입력을 취소했습니다. 스니펫을 다시 열어 확인하세요.";
const historyBlocked = "빈 셸 프롬프트를 확인할 수 없어 기록 입력을 취소했습니다.";
const historyOutdated = "선택한 명령이 기록에서 삭제되어 입력을 취소했습니다.";
type PasteSource = { kind: "snippet"; revision: SnippetSource } | { kind: "history"; id: number };
type TerminalLaunch = { kind: "local"; shell: LocalShell }
  | ConfiguredLaunch
  | { kind: "saved_ssh"; projectId: string; profileId: string; name: string; revision: number; authentication: SshAuthenticationMode; withFiles: boolean }
  | { kind: "routed_ssh"; projectId: string; profileId: string; name: string; revision: number; hops: Pick<SshProfile, "id" | "name">[]; withFiles: boolean }
  | { kind: "direct_ssh"; target: SshEndpoint; authentication: SshAuthenticationMode; withFiles: boolean };
type ClosedTab = { number: number; name: string; launch: TerminalLaunch | ResumeTerminalLaunch };
type LiveTab = TerminalInfo & {
  detached?: boolean;
  recovery?: SshRecovery;
  recoveredFrom?: string;
  logStatus?: TimeLogSnapshot["status"];
  number: number; exit: TerminalExit | null; directory: string | null; unreadOutput: boolean; pinned: boolean;
  launch: TerminalLaunch; files?: TerminalFiles; restored?: false;
  startup?: "keep" | "closeOnSuccess";
  returnTo?: string;
  startupNotice?: string;
  localName?: string;
  overrides?: SshTerminalOverrides; encoding?: SshTerminalEncoding;
};
type SettingsTarget = SshTerminalIdentity & { name: string };

function settingsTarget(launch: TerminalLaunch): SettingsTarget | undefined {
  if (launch.kind !== "saved_ssh" && launch.kind !== "routed_ssh") return;
  return { projectId: launch.projectId, profileId: launch.profileId, name: launch.name };
}

function encodingLabel(encoding?: SshTerminalEncoding) {
  return encoding === "windows-949" ? "Windows-949" : encoding === "windows-1252" ? "Windows-1252" : "UTF-8";
}
type RestoredTab = ResumeTerminalTab & { id: string; shell: Shell; target: string | null; restored: true; exit?: never; directory?: never; unreadOutput?: never; files?: never };
type Tab = LiveTab | RestoredTab;
type ReopenTab = { kind: "recent" | "restored"; number: number };
type SshDialogRequest = {
  profile: SshProfile | null;
  target?: SshEndpoint;
  profiles?: SshProfile[];
  route?: { ids: string[]; returnToConnection: boolean };
  authentication?: SshAuthenticationMode;
  withFiles?: boolean;
  reopen?: ReopenTab;
};
const groupOutcome = {
  opened: "탭 열림", skipped: "건너뜀", stopped: "중단됨", changed: "연결 정의 변경", unmet: "선행 연결 건너뜀",
};
type GroupOutcome = keyof typeof groupOutcome;
type SshGroup = {
  sequence: number; projectId: string; profiles: SshProfile[]; outcomes: GroupOutcome[];
  plan: SshGroupStep[]; remembered: boolean;
};
type GroupStep = { position: number; total: number; skip: () => void; edit?: () => void; remembered: boolean };

function advanceGroup(group: SshGroup, outcome: GroupOutcome): SshGroup {
  const outcomes = [...group.outcomes, outcome];
  if (outcome === "stopped") {
    while (outcomes.length < group.plan.length) outcomes.push("stopped");
  } else {
    // Resolve a whole chain before mounting another login form.
    while (missingSshPrerequisite(group.plan, outcomes)) outcomes.push("unmet");
  }
  return { ...group, outcomes };
}
type SshKey = { algorithm: string; fingerprint: string };
type SshAuthenticationMode = "automatic" | "key_files" | "profile_password" | Exclude<NativeSshMethod, "private_key">;
type SshHost = { status: "trusted" | "unknown" | "replacement"; host: string; port: number; token: string | null; keys: SshKey[]; previous: SshKey | null };

const call = <T,>(command: string, args?: Record<string, unknown>) => invoke<T>(command, args);
const errorText = (error: unknown) => typeof error === "string" ? error : String(error);
const shellName = (shell: Shell) => shell === "ssh" ? "SSH" : localShellNames[shell];
const commandShell = (shell: Shell): MacroTarget["shell"] => shell === "powershell" || shell === "cmd" ? shell : "posix";
function tabName(tab: Tab) {
  const detail = tab.target ?? (!tab.restored && tab.localName);
  return `${shellName(tab.shell)} ${tab.number}${detail ? ` · ${detail}` : ""}`;
}

function nativeOnly(method: string): method is Exclude<NativeSshMethod, "password" | "private_key" | "keyboard_interactive"> {
  return method === "agent" || combinedLogin(method);
}

function nativeSsh(launch: TerminalLaunch) {
  if (launch.kind === "routed_ssh") return true;
  if (launch.kind !== "direct_ssh" && launch.kind !== "saved_ssh") return false;
  return launch.withFiles || launch.authentication === "profile_password" || nativeOnly(launch.authentication);
}

function broadcastTarget(tab: LiveTab, closing: string[]): BroadcastTarget {
  const ssh = tab.shell === "ssh";
  const suffix = ssh ? ` · ${settingsTarget(tab.launch)?.name ?? "임시 연결"}` : tab.localName ? ` · ${tab.localName}` : "";
  return {
    id: tab.id, label: `${shellName(tab.shell)} ${tab.number}${suffix}`,
    endpoint: ssh ? tab.target ?? "호스트 미확인" : "이 컴퓨터",
    environment: tab.environment, encoding: encodingLabel(tab.encoding), nativeSsh: nativeSsh(tab.launch),
    privileged: ssh && !!tab.target && privilegedEndpoint(tab.target),
    available: tab.shell !== "custom" && !tab.startup && !tab.exit && !closing.includes(tab.id) && (!ssh || !!tab.target),
  };
}
const restoredId = (number: number) => `restored-${number}`;

function restoreTab(tab: ResumeTerminalTab): RestoredTab {
  const { launch } = tab;
  return { ...tab, id: restoredId(tab.number), restored: true,
    shell: launch.kind === "ssh" ? "ssh" : launch.shell, target: launch.kind === "ssh" ? launch.name : null };
}

function saveTerminalTab(tab: Tab): ResumeTerminalTab[] {
  if (!tab.restored && tab.recovery?.opened) return [];
  const { number, pinned, launch } = tab;
  if (launch.kind === "direct_ssh") return [];
  if (launch.kind === "configured") return [{ number, pinned, launch: { kind: "configured", shell: launch.shell } }];
  if (launch.kind === "local" || launch.kind === "ssh") return [{ number, pinned, launch }];
  return [{ number, pinned, launch: {
    kind: "ssh", project_id: launch.projectId, profile_id: launch.profileId, name: launch.name,
    hop_ids: launch.kind === "routed_ssh" ? launch.hops.map(hop => hop.id) : [], with_files: launch.withFiles,
  } }];
}

const highlightLimit = 500;
const searchDecorations = {
  matchBorder: "var(--terminal-match)", activeMatchBorder: "var(--terminal-cursor)",
  matchOverviewRuler: "#d59836", activeMatchColorOverviewRuler: "#248569",
};

export function TerminalWorkspace({ visible, popupFocus, onQuickOpen, colorScheme, appearance, inputSettings, onOpenAppearance, onCountChange, initialResume, onResumeChange, request, sshProfiles, onLink, projectId, projectName, snippetsOpen, onSnippetsOpen, onRequestHandled, onDirectoryChange, directoryInputRef, onFilesChange, isFilePaused, filesVisible, onShowFiles, onReturnToFiles, onSessions, selectSession }: {
  onSessions: (rows: SessionRow[]) => void;
  selectSession: SelectSession;
  visible: boolean;
  popupFocus: number;
  onQuickOpen: () => void;
  colorScheme: ColorScheme;
  appearance: TerminalAppearance;
  inputSettings: TerminalInputSettings;
  onOpenAppearance: () => void;
  onCountChange: (count: number, live: number, logs: number) => void;
  initialResume: ResumeTerminalSelection | null;
  onResumeChange: (selection: ResumeTerminalSelection | null) => void;
  request: TerminalOpenRequest | null;
  onReturnToFiles: () => void;
  sshProfiles: SshProfile[];
  onLink: (source: LinkTab) => void;
  projectId: string;
  projectName: string;
  snippetsOpen: boolean;
  onSnippetsOpen: (open: boolean) => void;
  onRequestHandled: (sequence: number) => void;
  onDirectoryChange: (directory: TerminalDirectory | null) => void;
  directoryInputRef?: DirectoryInputRef;
  onFilesChange: (files: TerminalFileTabs) => void;
  isFilePaused: (id: string) => boolean;
  filesVisible: boolean;
  onShowFiles: () => void;
}) {
  const [settings, setSettings] = useState<{ target: SettingsTarget; initial: SshTerminalOverrides } | null>(null);
  const [tabs, setTabs] = useState<Tab[]>(() => initialResume?.tabs.map(restoreTab) ?? []);
  const [highlights, setHighlights] = useState(readTerminalHighlights);
  const [layout, setLayout] = useState(() => restoreTerminalGrid(tabs, initialResume?.active_number, initialResume?.grid));
  const [ratios, setRatios] = useState(() => ({
    width: initialResume?.grid?.width ?? 50, height: initialResume?.grid?.height ?? 50,
  }));
  const [recentTabs, setRecentTabs] = useState<ClosedTab[]>([]);
  const [tabDialogOpen, setTabDialogOpen] = useState(false);
  const [dropTarget, setDropTarget] = useState("");
  const [opening, setOpening] = useState(false);
  const [startup, setStartup] = useState<LocalShell | null>(null);
  const [localDialog, setLocalDialog] = useState<{ initial: LocalOptions | null; reopened?: ReopenTab } | null>(null);
  const [localError, setLocalError] = useState("");
  const [startupError, setStartupError] = useState("");
  const [sshDialog, setSshDialog] = useState<SshDialogRequest | null>(null);
  const [group, setGroup] = useState<SshGroup | null>(null);
  const [planning, setPlanning] = useState(false);
  const [history] = useState(() => new TerminalHistoryStore());
  const [broadcastOpen, setBroadcastOpen] = useState(false);
  const [broadcastPorts] = useState(() => new Map<string, BroadcastPort>());
  const workspaceGroups = useWorkspaceGroups();
  const snippetInput = useRef<SnippetInputRef["current"]>(null);
  const [sshOpening, setSshOpening] = useState(false);
  const [closing, setClosing] = useState<string[]>([]);
  const [error, setError] = useState("");
  const closingRef = useRef(new Set<string>());
  const recovering = useRef(new Set<string>());
  const stopping = useRef(new Set<string>());
  useEffect(() => {
    const pending = recovering.current;
    return () => {
      for (const id of pending) void call("stop_ssh_recovery", { id }).catch(() => {});
      pending.clear();
    };
  }, []);
  const openingRef = useRef(false);
  const draggedTab = useRef("");
  const nextNumber = useRef(tabs.reduce((next, tab) => Math.max(next, tab.number + 1), 1));
  const sshRequestGeneration = useRef(0);
  const ids = useMemo(() => tabs.map(tab => tab.id), [tabs]);
  const grid = useMemo(() => reconcileTerminals(layout, ids), [layout, ids]);
  if (grid !== layout) setLayout(grid);
  const { activeId } = grid;
  const shown = grid.zoomed ? [activeId] : grid.slots;
  function setActiveId(id: string) {
    setLayout(current => activateTerminal(current, id));
  }
  const selectedSession = useRef(activeId);
  useLayoutEffect(() => { selectedSession.current = activeId; }, [activeId]);
  const activeIndex = tabs.findIndex(tab => tab.id === activeId);
  const activeTab = tabs[activeIndex];
  const workspace = useRef<HTMLElement>(null);
  const shortcuts = useContext(ShortcutContext);
  function focusTerminal(id: string) {
    setActiveId(id);
    requestAnimationFrame(() => {
      if (selectedSession.current !== id || document.querySelector("dialog[open]")) return;
      document.getElementById(`terminal-panel-${id}`)?.querySelector<HTMLElement>(
        ".terminal-detached-placeholder button, .xterm-helper-textarea, .terminal-resume button")?.focus();
    });
  }
  const availableTabs = useMemo(() => tabs.filter(tab => !closing.includes(tab.id)), [tabs, closing]);
  const cycle = useTabCycle(availableTabs, activeId, tab => focusTerminal(tab.id));
  useEffect(() => {
    onSessions(availableTabs.map(tab => terminalRow(tab, shellName(tab.shell), activeId)));
  }, [availableTabs, activeId, onSessions]);
  useImperativeHandle(selectSession, () => (row: SessionRow) => {
    const id = row.kind === "terminal" ? row.id : row.terminalId;
    if (!id || closingRef.current.has(id)) return false;
    const tab = availableTabs.find(item => item.id === id);
    if (!tab || terminalRow(tab, shellName(tab.shell), activeId).projectId !== row.projectId) return false;
    if (row.kind === "terminal") focusTerminal(id);
    else if (row.kind === "sftp" && tab.files && !tab.exit) setActiveId(id);
    else return false;
    return true;
  });
  useLayoutEffect(() => {
    if (!visible || !activeId) return;
    const cell = workspace.current?.querySelector<HTMLElement>('.terminal-cell[data-active="true"]');
    const viewport = cell?.closest(".terminal-grid");
    const tab = workspace.current?.querySelector<HTMLElement>(".terminal-tab.selected");
    const strip = tab?.parentElement;
    if (!cell || !viewport || !tab || !strip) return;
    // The workspace itself may have scrollable ancestors. Reveal only the
    // active pane and tab, without moving the file panel or focusing xterm.
    const reveal = () => {
      const bounds = strip.getBoundingClientRect();
      const label = tab.getBoundingClientRect();
      if (label.left < bounds.left || label.width > bounds.width) strip.scrollLeft += label.left - bounds.left;
      else if (label.right > bounds.right) strip.scrollLeft += label.right - bounds.right;
      const pane = cell.getBoundingClientRect();
      const area = viewport.getBoundingClientRect();
      const right = area.left + viewport.clientWidth;
      const bottom = area.top + viewport.clientHeight;
      if (pane.left < area.left) viewport.scrollLeft += pane.left - area.left;
      else if (pane.right > right) viewport.scrollLeft += pane.right - right;
      if (pane.top < area.top) viewport.scrollTop += pane.top - area.top;
      else if (pane.bottom > bottom) viewport.scrollTop += pane.bottom - bottom;
    };
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(strip);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [visible, activeId, activeIndex, grid]);
  useEffect(() => {
    if (!popupFocus) return;
    const frame = requestAnimationFrame(() => {
      if (document.querySelector("dialog[open]")) return;
      const panel = workspace.current?.querySelector('.terminal-cell[data-active="true"]');
      const control = panel?.querySelector<HTMLElement>(".terminal-detached-placeholder button, .xterm-helper-textarea")
        ?? panel?.querySelector<HTMLElement>(".terminal-resume button")
        ?? workspace.current?.querySelector<HTMLElement>(".terminal-local-actions .primary");
      control?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [popupFocus]);
  const palette = (!activeTab?.restored && activeTab?.overrides?.palette) || appearance.palette;
  const colors = useMemo(() => terminalPalette(palette, colorScheme), [palette, colorScheme]);
  const activeDirectory = activeTab?.exit ? null : activeTab?.directory;
  const activeLaunch = activeTab?.restored ? undefined : activeTab?.launch;
  const launch = activeTab?.launch;
  const linkSource: LinkTab | undefined = launch?.kind === "ssh"
    ? { kind: "ssh", projectId: launch.project_id, id: launch.profile_id, name: launch.name }
    : launch?.kind === "saved_ssh" || launch?.kind === "routed_ssh"
      ? { kind: "ssh", projectId: launch.projectId, id: launch.profileId, name: launch.name, revision: launch.revision }
      : undefined;
  const snippetTarget = activeTab && !activeTab.restored && !activeTab.detached && activeTab.shell !== "custom" && !activeTab.startup && !activeTab.exit ? {
    id: activeTab.id, label: tabName(activeTab), environment: activeTab.environment,
    shell: commandShell(activeTab.shell),
  } : null;
  const sessionProject = activeLaunch && settingsTarget(activeLaunch)?.projectId;
  const activeFiles = !activeTab?.exit ? activeTab?.files : undefined;
  useEffect(() => { if (!visible) setBroadcastOpen(false); }, [visible]);
  const broadcastTargets = useMemo(() => tabs.flatMap(tab => tab.restored ? [] : [broadcastTarget(tab, closing)]), [tabs, closing]);
  const broadcastEnabled = broadcastTargets.filter(target => target.available).length >= 2;
  const macroTargets = useMemo(() => tabs.flatMap<MacroTarget>(tab => tab.restored || tab.detached ? [] : [{
    ...broadcastTarget(tab, closing), shell: commandShell(tab.shell),
  }]), [tabs, closing]);
  const macros = useTerminalMacros(macroTargets, activeId, visible, setActiveId);
  const broadcastGroups = useMemo(() => {
    if (!broadcastOpen || !workspaceGroups || workspaceGroups.loading || workspaceGroups.error) return [];
    const revisions = new Map(sshProfiles.filter(p => p.project_id === projectId).map(p => [p.id, p.revision]));
    // A group refers to current profiles. An existing session can still point
    // to an earlier host after a profile has been edited.
    const connected = tabs.flatMap(tab => {
      if (tab.restored || tab.exit || closing.includes(tab.id) || !tab.target) return [];
      const launch = tab.launch;
      if ((launch.kind !== "saved_ssh" && launch.kind !== "routed_ssh") ||
          launch.projectId !== projectId || revisions.get(launch.profileId) !== launch.revision) return [];
      return [{ id: tab.id, profileId: launch.profileId }];
    });
    return workspaceGroups.groups.flatMap(({ id, name, members }) => {
      const profiles = new Set(members.filter(member => member.kind === "ssh").map(member => member.profile_id));
      const ids = connected.filter(tab => profiles.has(tab.profileId)).map(tab => tab.id);
      return ids.length >= 2 ? [{ id, name, ids }] : [];
    });
  }, [broadcastOpen, workspaceGroups, sshProfiles, projectId, tabs, closing]);
  const groupIndex = group?.outcomes.length ?? 0;
  const orderedProfiles = useMemo(() => {
    if (!group) return [];
    const profiles = new Map(group.profiles.map(profile => [profile.id, profile]));
    return group.plan.map(step => profiles.get(step.id)!);
  }, [group?.plan, group?.profiles]);
  const groupProfile = orderedProfiles[groupIndex];
  const groupProjectCurrent = group?.projectId === projectId;
  const groupProfileCurrent = groupProjectCurrent && groupProfile !== undefined && sshProfiles.some(item =>
    item.project_id === projectId && item.id === groupProfile.id && item.revision === groupProfile.revision);
  const connectionDialog: SshDialogRequest | null = sshDialog ??
    (groupProfile && (groupProfileCurrent || sshOpening) ? { profile: groupProfile } : null);
  const groupDialogKey = group && groupProfile ? `${group.sequence}:${groupIndex}:${groupProfile.id}` : "single";
  const connectingProfile = connectionDialog?.profile;
  const connectionSettings = useMemo(() => connectingProfile && readSshTerminalOverrides({
    projectId: connectingProfile.project_id, profileId: connectingProfile.id,
  }), [connectingProfile, settings]);

  function openSettings(target: SettingsTarget) {
    setSettings({ target, initial: readSshTerminalOverrides(target) });
  }

  function saveSettings(overrides: SshTerminalOverrides) {
    if (!settings || !saveSshTerminalOverrides(settings.target, overrides)) return false;
    // Apply the visual overrides to all live copies. Each stream keeps its original codec.
    setTabs(current => current.map(tab => {
      if (tab.restored) return tab;
      const target = settingsTarget(tab.launch);
      return target && target.projectId === settings.target.projectId && target.profileId === settings.target.profileId
        ? { ...tab, overrides } : tab;
    }));
    return true;
  }

  const pendingCount = Number(opening) + Number(sshOpening);
  const liveCount = tabs.filter(tab => !tab.restored).length;
  const logCount = tabs.filter(tab => !tab.restored && tab.logStatus && tab.logStatus !== "empty").length;
  useEffect(() => { onCountChange(tabs.length + pendingCount, liveCount + pendingCount, logCount); },
    [tabs.length, pendingCount, liveCount, logCount, onCountChange]);
  useEffect(() => {
    const saved = tabs.flatMap(saveTerminalTab);
    const numbers = new Set(saved.map(tab => tab.number));
    const selection = saveTerminalGrid(grid, tabs.filter(tab => numbers.has(tab.number)), ratios);
    onResumeChange(saved.length ? { ...selection, tabs: saved } : null);
  }, [grid, ratios, tabs, onResumeChange]);
  useEffect(() => {
    onFilesChange({
      active: activeFiles ?? null,
      liveIds: new Set(tabs.flatMap(tab => tab.files && !tab.exit ? [tab.id] : [])),
      tabIds: new Set(tabs.map(tab => tab.id)),
      recoveries: tabs.flatMap(tab => !tab.restored && tab.recoveredFrom ? [{ from: tab.recoveredFrom, to: tab.id }] : []),
    });
  }, [activeFiles, tabs, onFilesChange]);
  useEffect(() => {
    if (activeDirectory && (activeLaunch?.kind === "local" || activeLaunch?.kind === "configured")) {
      onDirectoryChange({ kind: "local", path: activeDirectory });
    } else if (activeDirectory && (activeLaunch?.kind === "saved_ssh" || activeLaunch?.kind === "routed_ssh")) {
      onDirectoryChange({ kind: "ssh", path: activeDirectory, profileId: activeLaunch.profileId, revision: activeLaunch.revision, terminalId: activeId });
    } else if (activeDirectory && activeLaunch?.kind === "direct_ssh") {
      onDirectoryChange({ kind: "ssh", path: activeDirectory, terminalId: activeId });
    } else {
      onDirectoryChange(null);
    }
  }, [activeDirectory, activeLaunch, activeId, onDirectoryChange]);
  useEffect(() => {
    if (!visible || !activeId) return;
    setTabs(current => current.some(tab => tab.id === activeId && tab.unreadOutput)
      ? current.map(tab => !tab.restored && tab.id === activeId ? { ...tab, unreadOutput: false } : tab)
      : current);
  }, [visible, activeId]);
  useEffect(() => {
    if (!request || sshDialog || groupProfile || sshOpening || localDialog || opening) return;
    sshRequestGeneration.current++;
    if ("localDirectory" in request) {
      setLocalError("");
      setLocalDialog({ initial: { ...emptyLocalOptions("powershell"), directory: request.localDirectory } });
    } else if ("group" in request) {
      if (request.group.projectId === projectId) {
        const saved = readSshGroupPlan(projectId, request.group.profiles);
        setGroup({ ...request.group, sequence: request.sequence, outcomes: [], remembered: Boolean(saved),
          plan: saved ?? request.group.profiles.map(({ id }) => ({ id })) });
      }
    } else if ("profile" in request) {
      if (request.profile.project_id === projectId) setSshDialog({ profile: request.profile });
    } else setSshDialog({ profile: null, target: request.target });
    onRequestHandled(request.sequence);
  }, [request, sshDialog, groupProfile, sshOpening, localDialog, opening, projectId, onRequestHandled]);

  useEffect(() => {
    if (!group || !groupProfile || groupProfileCurrent || sshOpening) return;
    setSshDialog(null);
    setPlanning(false);
    setGroup(current => current === group ? advanceGroup(group, groupProjectCurrent ? "changed" : "stopped") : current);
  }, [group, groupProfile, groupProfileCurrent, groupProjectCurrent, sshOpening]);

  function applyGroupPlan(plan: SshGroupStep[], remember: boolean) {
    if (!group || !groupProfileCurrent || groupIndex || sshOpening) return false;
    if ((remember || group.remembered) && !saveSshGroupPlan(group.projectId, group.profiles, remember ? plan : null)) return false;
    if (plan[0].id !== groupProfile.id) setSshDialog(null);
    setGroup({ ...group, plan, remembered: remember });
    return true;
  }

  function finishSshStep(outcome: GroupOutcome) {
    setSshDialog(null);
    if (!group || !groupProfile) return;
    setGroup(current => current === group ? advanceGroup(group, outcome) : current);
  }

  function addTerminal(terminal: TerminalInfo & Pick<LiveTab, "startup" | "returnTo" | "localName">, launch: TerminalLaunch, reopened?: ReopenTab, profile?: SshProfile, route: SshProfile[] = []) {
    const number = reopened?.kind === "restored" ? reopened.number : nextNumber.current++;
    let files: TerminalFiles | undefined;
    if (terminal.target && "withFiles" in launch && launch.withFiles) {
      const endpoint = { terminalId: terminal.id, endpoint: terminal.target, tabNumber: number };
      if (launch.kind === "direct_ssh") files = { ...endpoint, target: launch.target, route: [] };
      else if (profile) files = { ...endpoint, profile, route };
    }
    const target = settingsTarget(launch);
    const overrides = target && readSshTerminalOverrides(target);
    // OpenSSH on Windows goes through ConPTY, which already produces UTF-8.
    const native = nativeSsh(launch);
    const tab: LiveTab = { ...terminal, launch, number, exit: null, directory: null, unreadOutput: false, pinned: false, files,
      overrides, encoding: native ? overrides?.encoding : undefined };
    setTabs(current => reopened?.kind === "restored"
      ? current.map(item => item.id === restoredId(number) ? { ...tab, pinned: item.pinned } : item)
      : [...current, tab]);
    if (reopened?.kind === "recent") setRecentTabs(current => current.filter(tab => tab.number !== reopened.number));
    setLayout(current => activateTerminal(reopened?.kind === "restored"
      ? replaceTerminal(current, restoredId(number), terminal.id) : current, terminal.id));
    if (files) onShowFiles();
  }

  async function launchLocal(input: LocalOptions) {
    if (!localDialog || !visible || openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    setError("");
    setLocalError("");
    try {
      const { tools, ...options } = validateLocalOptions(input);
      const terminal = await call<TerminalInfo>("open_local_terminal", { options, tools: tools ?? null, rows: 24, cols: 80 });
      const localName = options.shell === "custom" ? options.executable?.split("\\").pop()
        : options.distribution ?? undefined;
      // Never put the full options in a tab, a history key, or a resume record.
      addTerminal({ ...terminal, localName }, { kind: "configured", shell: options.shell }, localDialog.reopened);
      setLocalDialog(null);
    } catch (reason) {
      setLocalError(typeof reason === "string" ? reason : "로컬 셸을 열 수 없습니다. 실행 파일과 시작 폴더를 확인하세요.");
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }

  async function launchStartup(plan: StartupPlan) {
    if (!startup || !visible || openingRef.current) return;
    openingRef.current = true;
    setOpening(true);
    setStartupError("");
    setError("");
    try {
      const terminal = await call<TerminalInfo>("open_startup_terminal", takeStartup(plan));
      addTerminal({ ...terminal, startup: plan.keepTab ? "keep" : "closeOnSuccess", returnTo: activeId },
        { kind: "local", shell: plan.shell });
      setStartup(null);
    } catch {
      setStartupError("시작 명령을 열지 못했습니다. 셸 설치 상태와 명령을 확인한 뒤 다시 검토하세요.");
    } finally {
      openingRef.current = false;
      setOpening(false);
    }
  }

  async function openTerminal(launch: TerminalLaunch | ResumeTerminalLaunch, reopened?: ReopenTab) {
    if (openingRef.current) return;
    setTabDialogOpen(false);
    setError("");
    if (launch.kind === "configured") {
      setLocalError("");
      setLocalDialog({ initial: emptyLocalOptions(launch.shell), reopened });
      return;
    }
    if (launch.kind === "direct_ssh") {
      setSshDialog({ profile: null, target: launch.target, authentication: launch.authentication, withFiles: launch.withFiles, reopen: reopened });
      return;
    }
    const generation = ++sshRequestGeneration.current;
    openingRef.current = true; setOpening(true);
    try {
      if (launch.kind === "local") {
        const terminal = await call<TerminalInfo>("open_terminal", { shell: launch.shell, rows: 24, cols: 80 });
        addTerminal(terminal, launch, reopened);
      } else {
        const project = launch.kind === "ssh" ? launch.project_id : launch.projectId;
        const profileId = launch.kind === "ssh" ? launch.profile_id : launch.profileId;
        const withFiles = launch.kind === "ssh" ? launch.with_files : launch.withFiles;
        const ids = launch.kind === "ssh" ? launch.hop_ids : launch.kind === "routed_ssh" ? launch.hops.map(hop => hop.id) : [];
        const profiles = await call<SshProfile[]>("list_ssh_profiles", { projectId: project });
        if (generation !== sshRequestGeneration.current) return;
        const profile = resolveSshRoute(profiles, profileId, ids);
        if (ids.length) {
          setSshDialog({ profile, profiles, route: { ids, returnToConnection: false }, withFiles, reopen: reopened });
        } else {
          setSshDialog({ profile, profiles, authentication: launch.kind === "saved_ssh" ? launch.authentication : undefined, withFiles, reopen: reopened });
        }
      }
    } catch (e) { if (launch.kind === "local" || generation === sshRequestGeneration.current) setError(errorText(e)); }
    finally { openingRef.current = false; setOpening(false); }
  }

  async function closeTabs(targets: Tab[], warning: string) {
    const available = targets.filter(tab => !closingRef.current.has(tab.id) && !(tab.restored && openingRef.current));
    if (available.some(tab => !tab.restored && tab.logStatus && tab.logStatus !== "empty")) {
      warning = "이 탭을 닫으면 저장하지 않은 시간 로그가 사라집니다.\n" + warning;
    }
    if (!available.length || (available.some(tab => !tab.restored) && !window.confirm(warning))) return;
    setTabDialogOpen(false);
    setError("");
    for (const tab of available) {
      closingRef.current.add(tab.id);
      recovering.current.delete(tab.id);
    }
    setClosing([...closingRef.current]);
    const results = await Promise.allSettled(available.map(tab => tab.restored ? Promise.resolve() : call("close_terminal", { id: tab.id })));
    const closed = available.filter((_, index) => results[index].status === "fulfilled");
    const closedIds = new Set(closed.map(tab => tab.id));
    for (const tab of closed) {
      if (!tab.restored && (tab.launch.kind === "direct_ssh" || tab.launch.kind === "configured")) {
        history.forget(historyScopeKey(tab.launch, tab.id));
      }
    }
    setTabs(current => current.filter(tab => !closedIds.has(tab.id)));
    setRecentTabs(current => [...closed.map(tab => ({ number: tab.number, name: tabName(tab), launch: tab.launch })), ...current].slice(0, 12));
    const failures = results.flatMap((result, index) => result.status === "rejected"
      ? [`${tabName(available[index])} · ${errorText(result.reason)}`] : []);
    if (failures.length) setError(failures.join(" · "));
    for (const tab of available) closingRef.current.delete(tab.id);
    setClosing([...closingRef.current]);
  }

  function closeTerminal(tab: Tab) {
    const warning = tab.exit ? `${tabName(tab)} 셸은 종료되었습니다. 남아 있는 연결된 프로세스가 종료될 수 있습니다. 닫으시겠습니까?`
      : `${tabName(tab)} 터미널을 닫으면 실행 중인 작업과 연결된 하위 프로세스가 종료됩니다. 닫으시겠습니까?`;
    return closeTabs([tab], warning);
  }

  const unpinnedTabs = tabs.filter(tab => !tab.pinned && !closing.includes(tab.id));

  function closeUnpinned() {
    const names = unpinnedTabs.slice(0, 8).map(tabName).join("\n");
    const remaining = unpinnedTabs.length > 8 ? `\n그 외 ${unpinnedTabs.length - 8}개` : "";
    return closeTabs(unpinnedTabs, `고정하지 않은 터미널 ${unpinnedTabs.length}개를 닫으면 실행 중인 작업과 하위 프로세스가 종료됩니다.\n\n${names}${remaining}\n\n닫으시겠습니까?`);
  }

  function updateRecovery(id: string, update: (state: SshRecovery) => SshRecovery) {
    setTabs(current => current.map(tab => !tab.restored && tab.id === id
      ? { ...tab, recovery: update(tab.recovery ?? { failures: [] }) } : tab));
  }

  async function stopRecovery(id: string) {
    if (stopping.current.has(id)) return;
    stopping.current.add(id);
    try {
      await call("stop_ssh_recovery", { id });
      recovering.current.delete(id);
      setTabs(current => current.map(tab => !tab.restored && tab.id === id && !tab.recovery?.opened
        ? { ...tab, reconnect_attempts: undefined, recovery: { failures: tab.recovery?.failures ?? [], stopped: "자동 재연결을 중지했습니다." } }
        : tab));
    } catch (e) {
      if (!closingRef.current.has(id)) setError(errorText(e));
    } finally { stopping.current.delete(id); }
  }

  async function recover(tab: LiveTab) {
    const { id } = tab;
    if (recovering.current.has(id) || stopping.current.has(id)) return;
    recovering.current.add(id);
    updateRecovery(id, () => ({ failures: [] }));
    const progress = new Channel<SshProgress>(event => {
      if (!recovering.current.has(id)) return;
      const now = Date.now();
      updateRecovery(id, state => progressUpdate(state, event, now));
    });
    try {
      const terminal = await call<TerminalInfo>("recover_ssh_terminal", {
        id, withFiles: !!tab.files && !isFilePaused(id), progress,
      });
      if (!recovering.current.has(id) || stopping.current.has(id) || closingRef.current.has(id)) {
        await call("close_terminal", { id: terminal.id });
        return;
      }
      // Keep the old xterm and log intact. A new ID prevents stale input,
      // macro steps, transfer jobs and pending approvals from following it.
      const number = nextNumber.current++;
      const files = tab.files && { ...tab.files, terminalId: terminal.id, tabNumber: number };
      setTabs(current => {
        const previous = current.find(item => item.id === id);
        if (!previous || previous.restored) return current;
        const next: LiveTab = { ...terminal, number, launch: previous.launch, overrides: previous.overrides,
          encoding: previous.overrides?.encoding, directory: null, exit: null, unreadOutput: false,
          pinned: previous.pinned, recoveredFrom: id, files };
        const opened = { id: terminal.id, number };
        const completed = { ...previous, recovery: { failures: previous.recovery?.failures ?? [], opened } };
        return current.flatMap<Tab>(item => item === previous ? [completed, next] : [item]);
      });
      if (selectedSession.current !== id || !document.querySelector("dialog[open]")) {
        setLayout(current => replaceTerminal(current, id, terminal.id));
      }
    } catch (e) {
      if (recovering.current.has(id)) updateRecovery(id, state => ({ failures: state.failures, stopped: errorText(e) }));
    } finally {
      recovering.current.delete(id);
    }
  }

  function reportExit(id: string, exit: TerminalExit, outputFailed: boolean) {
    setTabs(current => current.map(tab => !tab.restored && tab.id === id ? { ...tab, exit } : tab));
    const tab = tabs.find(item => item.id === id);
    if (exit.transport_lost && tab && !tab.restored && tab.reconnect_attempts &&
        !closingRef.current.has(id) && !outputFailed) {
      void recover(tab);
      return;
    }
    if (!tab || tab.restored || closingRef.current.has(id) ||
        !canCloseStartup(tab.startup, tab.pinned, exit, outputFailed)) return;
    closingRef.current.add(id);
    setClosing([...closingRef.current]);
    void call<boolean>("close_finished_startup", { id }).catch(() => false).then(closed => {
      if (closed) {
        setTabs(current => current.filter(item => item.id !== id));
        if (tab.returnTo) setLayout(current => current.activeId === id ? activateTerminal(current, tab.returnTo!) : current);
      } else {
        setTabs(current => current.map(item => item.id === id && !item.restored
          ? { ...item, startupNotice: "하위 프로세스의 종료를 확인할 수 없어 탭을 유지합니다." } : item));
      }
      closingRef.current.delete(id);
      setClosing([...closingRef.current]);
    });
  }

  function reportDirectory(id: string, directory: string | null) {
    setTabs(current => current.some(tab => tab.id === id && tab.directory !== directory)
      ? current.map(tab => !tab.restored && tab.id === id ? { ...tab, directory } : tab)
      : current);
  }

  function reportActivity(id: string) {
    setTabs(current => current.some(tab => tab.id === id && !tab.unreadOutput)
      ? current.map(tab => !tab.restored && tab.id === id ? { ...tab, unreadOutput: true } : tab)
      : current);
  }

  function reportLog(id: string, logStatus: TimeLogSnapshot["status"]) {
    setTabs(current => current.map(tab => tab.id === id && !tab.restored ? { ...tab, logStatus } : tab));
  }

  function reportWindow(id: string, detached: boolean) {
    setTabs(current => current.map(tab => tab.id === id && !tab.restored ? { ...tab, detached } : tab));
  }

  function reorderTab(id: string, targetId: string) {
    setTabs(current => movePinnedTab(current, id, targetId));
  }

  function togglePinned(id: string) {
    setTabs(current => togglePinnedTab(current, id));
  }

  function openTabDialog(tab: Tab) {
    setActiveId(tab.id);
    setTabDialogOpen(true);
  }

  function moveTab(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const tab = tabs[index];
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openTabDialog(tab);
      return;
    }
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
      event.preventDefault();
      const target = tabs[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (!target || target.pinned !== tab.pinned) return;
      reorderTab(tab.id, target.id);
      requestAnimationFrame(() => document.getElementById(`terminal-tab-${tab.id}`)?.focus());
      return;
    }
    const destination = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (destination < 0) return;
    event.preventDefault();
    const next = tabs[destination].id;
    setActiveId(next);
    requestAnimationFrame(() => document.getElementById(`terminal-tab-${next}`)?.focus());
  }

  function paneControls(tab: Tab, slot: number) {
    if (grid.mode === "single" || slot < 0) return null;
    const label = grid.zoomed ? "분할로 복귀" : "이 터미널 확대";
    return <div className="terminal-pane-controls">
      <select aria-label={`${slot + 1}번 영역 터미널`} title={tabName(tab)} value={tab.id}
        onChange={event => {
          const id = event.currentTarget.value;
          setLayout(current => replaceTerminal(activateTerminal(current, tab.id), tab.id, id));
        }}>
        {tabs.map(item => <option key={item.id} value={item.id} disabled={closing.includes(item.id)}>{tabName(item)}</option>)}
      </select>
      <button className="terminal-tool-button" type="button" title={label} aria-label={label}
        onClick={() => setLayout(current => ({ ...activateTerminal(current, tab.id), zoomed: !current.zoomed }))}>
        {grid.zoomed ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={14} aria-hidden />}
      </button>
    </div>;
  }

  return <section ref={workspace} className="terminal-workspace" aria-label="터미널" onKeyDownCapture={cycle}>
    <header className="terminal-heading session-heading">
      <div className="terminal-heading-title" hidden={!!popupFocus}>
        <h1><TerminalSquare size={20} aria-hidden /> 터미널</h1>
        <button type="button" className="icon-button quick-terminal-trigger" aria-label="빠른 터미널" title={shortcutTitle("빠른 터미널", shortcuts.quickTerminal)}
          aria-keyshortcuts={shortcutAria(shortcuts.quickTerminal)} onClick={onQuickOpen}><PanelTopOpen size={16} aria-hidden /></button>
      </div>
      <div className="terminal-actions" role="group" aria-label="터미널 작업">
        {macros.action}
        <button type="button" className="secondary small terminal-snippets-open" aria-haspopup="dialog"
          title="터미널 명령 스니펫" aria-label="터미널 명령 스니펫" onClick={() => onSnippetsOpen(true)}>
          <SquareCode size={15} aria-hidden /><span>스니펫</span>
        </button>
        {activeFiles && !filesVisible && <button type="button" className="secondary small"
          onClick={onShowFiles}><FolderOpen size={14} aria-hidden /> SSH 원격 파일 보기</button>}
        <button type="button" className="secondary small terminal-startup-open" disabled={opening} aria-haspopup="dialog"
          title="시작 명령" aria-label="시작 명령" onClick={() => {
            setStartupError("");
            setStartup(activeTab?.shell === "cmd" ? "cmd" : "powershell");
          }}><SquarePlay size={14} aria-hidden /><span>시작 명령</span></button>
        <div className="terminal-local-actions" role="group" aria-label="로컬 셸">
          <button type="button" className="primary small" disabled={opening} aria-label="PowerShell 열기" title="PowerShell 열기"
            onClick={() => void openTerminal({ kind: "local", shell: "powershell" })}><Plus size={14} aria-hidden /> PowerShell</button>
          <button type="button" className="secondary small" disabled={opening} aria-label="CMD 열기" title="CMD 열기"
            onClick={() => void openTerminal({ kind: "local", shell: "cmd" })}>CMD</button>
          <button type="button" className="secondary small" disabled={opening} aria-haspopup="dialog"
            title="로컬 터미널 열기 · Git Bash, WSL, 시작 폴더와 환경 변수" aria-label="로컬 터미널 열기"
            onClick={() => { setLocalError(""); setLocalDialog({ initial: null }); }}>
            다른 셸<ChevronDown size={14} aria-hidden />
          </button>
        </div>
        <button type="button" className="secondary small" disabled={opening}
          onClick={() => setSshDialog({ profile: null })}><Plug size={14} aria-hidden /> SSH 연결</button>
      </div>
    </header>
    {macros.banner}
    {opening && <p className="terminal-hint" role="status">터미널을 여는 중…</p>}
    {group && !groupProfile && <details className="terminal-group-result">
      <summary>SSH 그룹 접속 결과 · {group.profiles.length}개 중 {group.outcomes.filter(result => result === "opened").length}개 탭 열림</summary>
      <ul aria-label="그룹 연결 결과">
        {orderedProfiles.map((profile, index) => <li key={profile.id}><strong>{profile.name}</strong><span>{groupOutcome[group.outcomes[index]]}</span></li>)}
      </ul>
    </details>}
    {error && <div className="error-banner" role="alert">{error}</div>}
    {tabs.length === 0 ? <div className="terminal-empty">
      <TerminalSquare size={30} aria-hidden /><strong>열린 터미널이 없습니다</strong>
      <span>{popupFocus ? "위에서 셸을 선택하거나 SSH로 연결하세요." : "상단에서 새 터미널을 열거나 탐색기에서 저장된 SSH 연결을 선택하세요."}</span>
      {recentTabs.length > 0 && <button type="button" className="secondary small" aria-haspopup="dialog" onClick={() => setTabDialogOpen(true)}>최근 닫은 탭</button>}
    </div> : <div className="terminal-card" style={{
      "--terminal-background": colors.background, "--terminal-foreground": colors.foreground,
      "--terminal-cursor": colors.cursor, "--terminal-selection": colors.selectionBackground,
    } as CSSProperties}>
      <div className="terminal-tab-strip">
        <div className="terminal-tabs" role="tablist" aria-label="터미널 목록">{tabs.map((tab, index) => <div
          className={`terminal-tab ${tab.id === activeId ? "selected" : ""}`} data-drop-target={tab.id === dropTarget || undefined} key={tab.id}>
          <button type="button" role="tab" id={`terminal-tab-${tab.id}`} aria-label={tabName(tab)}
            aria-describedby={[tab.pinned && `terminal-pin-${tab.id}`, tab.unreadOutput && `terminal-activity-${tab.id}`, tab.exit && `terminal-exit-tab-${tab.id}`,
              !tab.restored && tab.logStatus && tab.logStatus !== "empty" && `terminal-log-${tab.id}`,
              tab.restored && `terminal-restored-tab-${tab.id}`].filter(Boolean).join(" ") || undefined}
            aria-selected={tab.id === activeId} aria-controls={`terminal-panel-${tab.id}`} tabIndex={tab.id === activeId ? 0 : -1}
            onKeyDown={event => moveTab(event, index)} onClick={() => focusTerminal(tab.id)}
            onContextMenu={event => { event.preventDefault(); openTabDialog(tab); }}
            draggable={!closing.includes(tab.id)} onDragStart={event => {
              draggedTab.current = tab.id;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("application/x-stackport-terminal-tab", "move");
            }} onDragOver={event => {
              const source = tabs.find(item => item.id === draggedTab.current);
              if (!source || source.id === tab.id || source.pinned !== tab.pinned) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setDropTarget(tab.id);
            }} onDragLeave={() => setDropTarget(current => current === tab.id ? "" : current)}
            onDragEnd={() => { draggedTab.current = ""; setDropTarget(""); }} onDrop={event => {
              if (!draggedTab.current) return;
              event.preventDefault();
              reorderTab(draggedTab.current, tab.id);
              draggedTab.current = "";
              setDropTarget("");
            }}>
            {tab.pinned ? <><Pin size={14} aria-hidden /><span className="sr-only" id={`terminal-pin-${tab.id}`}>고정됨</span></>
              : !tab.restored && tab.detached ? <AppWindow size={14} aria-hidden /> : <TerminalSquare size={14} aria-hidden />}
            <span>{tabName(tab)}</span>
            {!tab.restored && tab.logStatus && tab.logStatus !== "empty" &&
              <span className="terminal-log-dot" id={`terminal-log-${tab.id}`} data-status={tab.logStatus}
                title={tab.logStatus === "recording" ? "시간 로그 기록 중" : "저장하지 않은 시간 로그"}>
                <span className="sr-only">{tab.logStatus === "recording" ? "시간 로그 기록 중" : "저장하지 않은 시간 로그"}</span>
              </span>}
            {tab.unreadOutput && <small className="terminal-activity" id={`terminal-activity-${tab.id}`}>새 출력</small>}
            {tab.exit && <small id={`terminal-exit-tab-${tab.id}`}>{tab.exit.transport_lost
              ? tab.recovery?.opened ? "이전 세션" : tab.recovery && !tab.recovery.stopped ? "재연결 중" : "끊김"
              : "종료"}</small>}
            {tab.restored && <small id={`terminal-restored-tab-${tab.id}`}>{tab.shell === "ssh" ? "연결 전" : "시작 전"}</small>}
          </button>
          <button type="button" className="terminal-close" aria-label={`${tabName(tab)} 터미널 닫기`}
            disabled={closing.includes(tab.id) || (tab.restored && opening)} onClick={() => void closeTerminal(tab)}><X size={14} aria-hidden /></button>
        </div>)}</div>
        <TerminalGridControls mode={grid.mode} count={tabs.length}
          onChange={mode => setLayout(arrangeTerminals(mode, ids, activeId))} />
        <button type="button" className="terminal-tool-button terminal-broadcast-trigger" aria-label="터미널 동시 입력" aria-haspopup="dialog"
          title={broadcastEnabled ? "터미널 동시 입력 및 SSH 일괄 실행" : "터미널을 두 개 이상 열면 동시 입력을 사용할 수 있습니다."}
          disabled={!broadcastEnabled} onClick={() => setBroadcastOpen(true)}>
          <RadioTower size={15} aria-hidden /><span>동시 입력</span>
        </button>
        <button type="button" className="icon-button terminal-tab-menu" aria-label="터미널 탭 관리" aria-haspopup="dialog"
          title="터미널 탭 관리" disabled={!activeTab} onClick={() => setTabDialogOpen(true)}><Ellipsis size={17} aria-hidden /></button>
      </div>
      <TerminalGrid mode={grid.zoomed ? "single" : grid.mode} count={shown.length} ratios={ratios} onResize={setRatios}>
        {tabs.map(tab => {
          const slot = shown.indexOf(tab.id);
          const displayed = visible && slot >= 0;
          const active = tab.id === activeId;
          const select = () => { if (displayed && !active) setActiveId(tab.id); };
          const controls = paneControls(tab, slot);
          return <div key={tab.id} className="terminal-cell" data-active={active} data-slot={slot >= 0 ? slot : undefined}
            hidden={!displayed} onPointerDownCapture={select} onFocusCapture={select}>
            {tab.restored ? <>
              {controls && <div className="terminal-tools">{controls}</div>}
              <div role="tabpanel" id={`terminal-panel-${tab.id}`} aria-labelledby={`terminal-tab-${tab.id}`}
                className="terminal-empty terminal-resume" hidden={!displayed}>
                <TerminalSquare size={26} aria-hidden /><strong>{tab.target ?? shellName(tab.shell)}</strong>
                <button type="button" className="primary small" disabled={opening || closing.includes(tab.id)} aria-haspopup={tab.launch.kind !== "local" ? "dialog" : undefined}
                  onClick={() => void openTerminal(tab.launch, { kind: "restored", number: tab.number })}>
                  {tab.shell === "ssh" ? "SSH 다시 연결" : `${shellName(tab.shell)} 다시 열기`}
                </button>
              </div>
            </> : <TerminalPane tab={tab} colorScheme={colorScheme} defaults={appearance} onOpenAppearance={onOpenAppearance}
              highlights={highlights} onHighlights={setHighlights} controls={controls}
              onOpenSettings={openSettings} inputSettings={inputSettings} snippetInput={snippetInput} history={history}
              broadcastPorts={broadcastPorts} macroPorts={macros.ports}
              visible={displayed} active={displayed && active} onExit={reportExit} onWindow={reportWindow}
              detachBlocked={!!macros.banner || closing.includes(tab.id)}
              onStopRecovery={() => void stopRecovery(tab.id)} onReconnect={() => void openTerminal(tab.launch)}
              reconnectBlocked={opening || sshOpening || closing.includes(tab.id)}
              closingRef={closingRef} directoryInputRef={displayed && !tab.detached && filesVisible && active && tab.shell === "ssh"
                && tab.files?.terminalId === tab.id && !tab.exit && !closing.includes(tab.id) ? directoryInputRef : undefined}
              onActivity={reportActivity} onDirectory={reportDirectory} onLog={reportLog} />}
          </div>;
        })}
      </TerminalGrid>
    </div>}
    {macros.dialog}
    {localDialog && visible && <LocalTerminalDialog initial={localDialog.initial} busy={opening} error={localError}
      onClose={() => {
        setLocalDialog(null);
        if (localDialog.initial?.directory) onReturnToFiles();
      }} onOpen={launchLocal} />}
    {startup && visible && <TerminalStartupDialog initialShell={startup} busy={opening} error={startupError}
      onClose={() => setStartup(null)} onLaunch={launchStartup} />}
    {broadcastOpen && visible && <TerminalBroadcastDialog targets={broadcastTargets} groups={broadcastGroups} panes={shown}
      ports={broadcastPorts} onClose={() => setBroadcastOpen(false)} />}
    {tabDialogOpen && <ConnectionTabDialog title="터미널 탭 관리" name={activeTab && tabName(activeTab)} pinned={activeTab?.pinned ?? false}
      canMoveLeft={Boolean(activeTab && tabs[activeIndex - 1]?.pinned === activeTab.pinned)}
      canMoveRight={Boolean(activeTab && tabs[activeIndex + 1]?.pinned === activeTab.pinned)}
      recent={recentTabs.map(tab => ({ id: tab.number, name: tab.name }))} opening={opening} unpinnedCount={unpinnedTabs.length} onCloseUnpinned={() => void closeUnpinned()}
      onPin={() => { if (activeTab) togglePinned(activeTab.id); }}
      onMove={offset => { if (activeTab) reorderTab(activeTab.id, tabs[activeIndex + offset].id); }}
      onDuplicate={() => { if (activeTab) void openTerminal(activeTab.launch); }}
      onLink={linkSource ? () => onLink(linkSource) : undefined}
      onReopen={number => {
        const item = recentTabs.find(tab => tab.number === number);
        if (item) void openTerminal(item.launch, { kind: "recent", number });
      }}
      onClose={() => setTabDialogOpen(false)} />}
    {connectionDialog?.route && connectionDialog.profile ? <SshRouteDialog<TerminalInfo> key={groupDialogKey} tool="terminal"
      target={connectionDialog.profile} profiles={connectionDialog.profiles ?? sshProfiles} initialHops={connectionDialog.route.ids} initialFiles={connectionDialog.withFiles}
      onBusy={setSshOpening} onClose={() => setSshDialog(connectionDialog.route?.returnToConnection ? { ...connectionDialog, route: undefined } : null)}
      onOpened={(terminal, hops, withFiles) => {
        const profile = connectionDialog.profile!;
        addTerminal(terminal, { kind: "routed_ssh", projectId: profile.project_id, profileId: profile.id,
          name: profile.name, revision: profile.revision, hops: hops.map(({ id, name }) => ({ id, name })), withFiles }, connectionDialog.reopen, profile, hops);
        finishSshStep("opened");
      }} /> : connectionDialog && <SshDialog key={groupDialogKey} profile={connectionDialog.profile} target={connectionDialog.target}
      onOpenSettings={openSettings} encoding={connectionSettings?.encoding}
      initialAuthentication={connectionDialog.authentication} initialFiles={connectionDialog.withFiles}
      groupStep={group && groupProfile ? { position: groupIndex + 1, total: group.profiles.length, remembered: group.remembered,
        edit: groupIndex === 0 ? () => setPlanning(true) : undefined, skip: () => finishSshStep("skipped") } : undefined}
      onRoute={connectionDialog.profile && (connectionDialog.profiles ?? sshProfiles).some(item => item.host !== connectionDialog.profile?.host || item.port !== connectionDialog.profile?.port)
        ? withFiles => setSshDialog({ ...connectionDialog, withFiles, route: { ids: [], returnToConnection: true } }) : undefined}
      onClose={() => finishSshStep("stopped")} onOpeningChange={setSshOpening}
      onOpened={(terminal, launch) => { addTerminal(terminal, launch, connectionDialog.reopen, connectionDialog.profile ?? undefined); finishSshStep("opened"); }} />}
    {snippetsOpen && <TerminalSnippetLibrary key={projectId} projectId={projectId || null} projectName={projectName}
      target={visible ? snippetTarget : null} projectMatches={!sessionProject || sessionProject === projectId}
      onInsert={(id, text, sensitive, source) => snippetInput.current?.(id, text, sensitive, source) ?? false}
      onClose={() => onSnippetsOpen(false)} />}
    {planning && group && groupProfileCurrent && <SshGroupPlanDialog profiles={group.profiles} initial={group.plan}
      remembered={group.remembered} onSave={applyGroupPlan} onClose={() => setPlanning(false)} />}
    {settings && <SshTerminalSettingsDialog profileName={settings.target.name} defaults={appearance} initial={settings.initial}
      colorScheme={colorScheme} onSave={saveSettings} onClose={() => setSettings(null)} />}
  </section>;
}

function TerminalPane({ tab, visible: displayed, active: selected, controls, colorScheme, defaults, highlights, onHighlights, inputSettings, snippetInput, history, broadcastPorts, macroPorts, onOpenAppearance, onOpenSettings, onExit, onStopRecovery, onReconnect, reconnectBlocked, onActivity, onDirectory, onLog, closingRef, directoryInputRef, onWindow, detachBlocked }: {
  tab: LiveTab;
  onWindow: (id: string, detached: boolean) => void;
  detachBlocked: boolean;
  onStopRecovery: () => void;
  onReconnect: () => void;
  reconnectBlocked: boolean;
  onLog: (id: string, status: TimeLogSnapshot["status"]) => void;
  highlights: TerminalHighlightSettings;
  onHighlights: (settings: TerminalHighlightSettings) => void;
  visible: boolean;
  active: boolean;
  controls: ReactNode;
  colorScheme: ColorScheme;
  defaults: TerminalAppearance;
  snippetInput: SnippetInputRef;
  history: TerminalHistoryStore;
  broadcastPorts: Map<string, BroadcastPort>;
  macroPorts: Map<string, MacroPanePort>;
  inputSettings: TerminalInputSettings;
  onOpenAppearance: () => void;
  onOpenSettings: (target: SettingsTarget) => void;
  onExit: (id: string, exit: TerminalExit, outputFailed: boolean) => void;
  onActivity: (id: string) => void;
  onDirectory: (id: string, directory: string | null) => void;
  closingRef: RefObject<ReadonlySet<string>>;
  directoryInputRef?: DirectoryInputRef;
}) {
  const target = settingsTarget(tab.launch);
  const appearance = useMemo(() => tab.overrides ? effectiveTerminalAppearance(defaults, tab.overrides) : defaults,
    [defaults, tab.overrides]);
  const shortcuts = useContext(ShortcutContext);
  const colors = useMemo(() => terminalPalette(appearance.palette, colorScheme), [appearance.palette, colorScheme]);
  const container = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const outputOpen = useRef(false);
  const inputOptions = useRef(inputSettings);
  inputOptions.current = inputSettings;
  const historyKey = historyScopeKey(tab.launch, tab.id);
  const sensitivePaste = useRef(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyEnabled = useSyncExternalStore(
    history.subscribe, () => history.get(historyKey).enabled,
  );
  const pendingPaste = useRef<{ text: string; source?: PasteSource; sensitive: boolean } | null>(null);
  const [review, setReview] = useState<TerminalPasteReview | null>(null);
  const searchAddon = useRef<SearchAddon | null>(null);
  const serializeAddon = useRef<SerializeAddon | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const fit = useRef<(() => void) | null>(null);
  const joiner = useRef<number | null>(null);
  const visualBell = useRef(appearance.visualBell);
  const [ringing, setRinging] = useState(false);
  const [error, setError] = useState("");
  const view = useMemo(() => ({
    name: tabName(tab), environment: tab.environment, conpty: tab.process_id !== null,
    appearance, input: inputSettings, scheme: colorScheme, ended: !!tab.exit, error,
    status: tab.exit?.transport_lost ? "SSH 연결이 끊어졌습니다. 원래 탭에서 재연결 상태를 확인하세요."
      : tab.exit ? tab.exit.error ?? `셸이 종료되었습니다. 종료 코드 ${tab.exit.code ?? "확인 불가"}` : "",
  }), [tab, appearance, inputSettings, colorScheme, error]);
  const child = useTerminalWindow(terminal, serializeAddon, view, setError);
  const visible = displayed && !child.detached;
  const active = selected && !child.detached;
  const visibleRef = useRef(visible);
  const activeRef = useRef(active);
  useLayoutEffect(() => {
    if (!!tab.detached === child.detached) return;
    onWindow(tab.id, child.detached);
    if (!child.detached && active && !document.querySelector("dialog[open]")) terminal.current?.focus();
  }, [active, child.detached, onWindow, tab.detached, tab.id]);
  const exitCallback = useRef(onExit);
  const activityCallback = useRef(onActivity);
  const directoryCallback = useRef(onDirectory);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [matches, setMatches] = useState<ISearchResultChangeEvent | null>(null);
  const searchActive = useRef(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [link, setLink] = useState<string | null>(null);
  const [highlightOpen, setHighlightOpen] = useState(false);
  const [highlightError, setHighlightError] = useState("");
  const highlighter = useRef<ReturnType<typeof attachTerminalHighlights> | null>(null);
  const highlightEnabled = highlights.errors || highlights.warnings || highlights.rules.length > 0;
  const [outputDialog, setOutputDialog] = useState(false);
  const logRef = useRef<TerminalTimeLog | null>(null);
  const [savedOutput, setSavedOutput] = useState<{ path: string; bytes: number } | null>(null);
  visibleRef.current = visible;
  activeRef.current = active;
  exitCallback.current = onExit;
  activityCallback.current = onActivity;
  directoryCallback.current = onDirectory;

  function inputOpen() {
    return outputOpen.current && !closingRef.current.has(tab.id)
      && terminal.current !== null && !terminal.current.options.disableStdin;
  }

  function acceptingInput() {
    return activeRef.current && inputOpen();
  }

  function sendPaste(text: string, source?: PasteSource, sensitive = false) {
    if (source) {
      if (source.kind === "history" && !history.get(historyKey).entries.some(e => e.id === source.id && e.command === text)) {
        setError(historyOutdated);
        return;
      }
      if (!terminal.current || (source.kind === "history" ? !historyPromptReady(terminal.current, tab.shell)
          : terminal.current.buffer.active.type !== "normal")) {
        setError(source.kind === "snippet" ? snippetBlocked : historyBlocked);
        return;
      }
      setError(current => [snippetBlocked, snippetOutdated, historyBlocked, historyOutdated].includes(current) ? "" : current);
    }
    // xterm emits onData synchronously, before the async input queue runs.
    sensitivePaste.current = sensitive;
    try { terminal.current?.paste(text); }
    finally { sensitivePaste.current = false; }
  }

  function requestPaste(text: string, sensitive = false, source?: PasteSource) {
    if (!text || pendingPaste.current !== null || !acceptingInput()) return;
    const risk = reviewTerminalPaste(text, tab.environment === "PROD", sensitive, inputOptions.current.confirmEveryPaste);
    if (!risk) {
      sendPaste(text, source);
      return;
    }
    // The modal only receives metadata. Keep this exact snapshot scoped to the originating terminal.
    pendingPaste.current = { text, source, sensitive: risk.sensitive || risk.multiline || risk.controls };
    setReview(risk);
  }

  async function finishPaste(confirmed: boolean) {
    const pending = pendingPaste.current;
    if (confirmed && pending?.source?.kind === "snippet") {
      // The confirmation (including the optional delay) can outlive an edit in another window.
      const current = await isCurrentSnippet(pending.source.revision).catch(() => false);
      if (pendingPaste.current !== pending) return;
      if (!current) {
        confirmed = false;
        setError(snippetOutdated);
      }
    }
    pendingPaste.current = null;
    setReview(null);
    if (confirmed && pending && acceptingInput()) sendPaste(pending.text, pending.source, pending.sensitive);
    requestAnimationFrame(() => {
      if (acceptingInput() && !document.querySelector("dialog[open]")) terminal.current?.focus();
    });
  }

  function insertHistory(entry: HistoryEntry) {
    if (!entry.command || !acceptingInput() || pendingPaste.current || !terminal.current ||
        !historyPromptReady(terminal.current, tab.shell) || !history.get(historyKey).entries.includes(entry)) return false;
    requestPaste(entry.command, false, { kind: "history", id: entry.id });
    requestAnimationFrame(() => {
      if (acceptingInput() && !document.querySelector("dialog[open]")) terminal.current?.focus();
    });
    return true;
  }

  useLayoutEffect(() => {
    if (active && !tab.exit) return;
    pendingPaste.current = null;
    setReview(null);
  }, [active, tab.exit]);

  useLayoutEffect(() => {
    if (!active || tab.exit) return;
    function insert(id: string, command: string, sensitive: boolean, source: SnippetSource) {
      const emulator = terminal.current;
      if (id !== tab.id || !emulator || !acceptingInput() || pendingPaste.current !== null ||
          emulator.buffer.active.type !== "normal" || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(command)) return false;
      requestPaste(command, sensitive, { kind: "snippet", revision: source });
      requestAnimationFrame(() => {
        if (acceptingInput() && !document.querySelector("dialog[open]")) emulator.focus();
      });
      return true;
    }
    snippetInput.current = insert;
    return () => { if (snippetInput.current === insert) snippetInput.current = null; };
  }, [active, tab.exit, tab.id, snippetInput]);

  useLayoutEffect(() => {
    if (!directoryInputRef) return;
    function ready(emulator: Terminal) {
      return directoryInputRef?.current === send && !closingRef.current.has(tab.id) && outputOpen.current
        && terminal.current === emulator && !emulator.options.disableStdin && emulator.buffer.active.type === "normal";
    }
    function send(terminalId: string, path: string) {
      const emulator = terminal.current;
      if (terminalId !== tab.id || !emulator || !ready(emulator)) return false;
      const command = sshDirectoryCommand(path);
      if (!command) return false;
      // xterm emits onData synchronously, preserving the order of typed input without sending Enter.
      emulator.input(command);
      requestAnimationFrame(() => {
        if (ready(emulator) && !document.querySelector("dialog[open]")) emulator.focus();
      });
      return true;
    }
    directoryInputRef.current = send;
    return () => { if (directoryInputRef.current === send) directoryInputRef.current = null; };
  }, [closingRef, directoryInputRef, tab.id]);

  useLayoutEffect(() => {
    visualBell.current = appearance.visualBell;
    const emulator = terminal.current;
    if (!emulator) return;
    // Never shrink a live buffer. xterm immediately discards excess history on scrollback changes.
    emulator.options = displayOptions(appearance, colors);
    if (appearance.ligatures && joiner.current === null) {
      joiner.current = emulator.registerCharacterJoiner(terminalLigatureRanges);
    } else if (!appearance.ligatures && joiner.current !== null) {
      emulator.deregisterCharacterJoiner(joiner.current);
      joiner.current = null;
    }
  }, [appearance, colors]);

  useLayoutEffect(() => {
    if (!visible) { setHighlightOpen(false); setLink(null); setOutputDialog(false); }
    setHighlightError("");
    highlighter.current?.update(visible ? highlights : noHighlights);
  }, [highlights, visible]);

  useEffect(() => {
    if (!visible) { setFilterOpen(false); setHistoryOpen(false); return; }
    const frame = requestAnimationFrame(() => { fit.current?.(); });
    return () => cancelAnimationFrame(frame);
  }, [visible, appearance.font, appearance.fontSize, appearance.lineHeight]);

  useEffect(() => {
    if (!active) return;
    function handleShortcut(event: globalThis.KeyboardEvent) {
      if (shortcutFor(event, shortcuts) !== "terminalSearch" || document.querySelector("dialog[open]")) return;
      if (event.target instanceof Element && event.target.closest(".terminal-workspace") !== container.current?.closest(".terminal-workspace")
          && event.target !== document.body) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) {
        setSearchOpen(true);
        requestAnimationFrame(() => searchInput.current?.focus());
      }
    }
    window.addEventListener("keydown", handleShortcut, true);
    return () => window.removeEventListener("keydown", handleShortcut, true);
  }, [active, shortcuts]);

  useEffect(() => {
    let stopped = false;
    let dispose = () => {};
    // StrictMode may mount and immediately unmount an effect in development.
    // Starting after that cleanup prevents two readers consuming one stream.
    queueMicrotask(() => {
      const host = container.current;
      if (stopped || !host) return;
      const emulator = new Terminal({
        ...displayOptions(appearance, colors),
        scrollback: appearance.scrollback,
        // ConPTY redraws the visible rows on growth. Pulling history back into
        // those rows loses it on the repaint. Raw SSH has no local process.
        windowsPty: tab.process_id !== null ? { backend: "conpty" } : undefined,
        allowProposedApi: true, // Character joiners and search decorations in xterm 6.
      });
      const addon = new FitAddon();
      const search = new SearchAddon({ highlightLimit });
      const serializer = new SerializeAddon();
      emulator.loadAddon(addon);
      emulator.loadAddon(search);
      const searchResults = search.onDidChangeResults(result => {
        if (searchActive.current) setMatches(result);
      });
      emulator.loadAddon(serializer);
      emulator.open(host);
      const links = attachTerminalLinks(emulator, url => {
        if (visibleRef.current && !document.querySelector("dialog[open]")) setLink(url);
      });
      const marks = attachTerminalHighlights(emulator, setHighlightError);
      const log = createTerminalTimeLog(emulator, tab.process_id !== null);
      logRef.current = log;
      let lastStatus: TimeLogSnapshot["status"] = "empty";
      log.subscribe(() => {
        const snapshot = log.getSnapshot();
        const status = snapshot.status === "stopped" && !snapshot.count && !snapshot.eventCount ? "empty" : snapshot.status;
        if (lastStatus !== status) { lastStatus = status; onLog(tab.id, status); }
      });
      highlighter.current = marks;
      marks.update(visibleRef.current ? highlights : noHighlights);
      if (appearance.ligatures) joiner.current = emulator.registerCharacterJoiner(terminalLigatureRanges);
      let bellTimeout: number | undefined;
      const bell = emulator.onBell(() => {
        if (!visualBell.current || !visibleRef.current) return;
        window.clearTimeout(bellTimeout);
        setRinging(true);
        bellTimeout = window.setTimeout(() => setRinging(false), 1200);
      });
      host.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.setAttribute("aria-label", "터미널 입력");
      terminal.current = emulator;
      searchAddon.current = search;
      serializeAddon.current = serializer;
      let rendering = false;
      let resizeQueue = Promise.resolve();
      let reportedExit = false;
      const directoryUpdates = emulator.parser.registerOscHandler(7, data => {
        if (tab.cwd_authority || tab.files || tab.launch.kind === "saved_ssh" || tab.launch.kind === "routed_ssh") {
          const directory = terminalDirectoryFromOsc(data, tab.cwd_authority);
          if (directory !== undefined) directoryCallback.current(tab.id, directory);
        }
        return true;
      });
      const encoder = new TextEncoder();
      const decoder = tab.encoding && createSshOutputDecoder(tab.encoding);
      async function writeInput(value: string, binary: boolean, rejected?: () => void) {
        if (stopped || reportedExit) throw new Error("터미널이 종료되었습니다.");
        if (!binary) log.noteInput(value);
        if (!binary && tab.encoding) {
          // Validate all encoded bytes and reserve the native queue before writing.
          try { await call("write_encoded_terminal", { id: tab.id, text: value, encoding: tab.encoding }); }
          catch (reason) { rejected?.(); throw reason; }
          return;
        }
        // Legacy mouse coordinates are bytes, including values above 0x7f.
        const data = binary ? Uint8Array.from(value, char => char.charCodeAt(0)) : encoder.encode(value);
        for (let start = 0; start < data.length && !stopped; start += 16384) {
          await call("write_terminal", { id: tab.id, data: Array.from(data.subarray(start, start + 16384)) });
        }
      }
      const queue = createTerminalInputQueue(writeInput, () => {
        if (stopped || reportedExit || !outputOpen.current || closingRef.current.has(tab.id)
          || terminal.current !== emulator || emulator.options.disableStdin) return "연결이 종료되었거나 닫히는 중입니다.";
        if (pendingPaste.current !== null || child.link.current?.reviewing || rendering) return "이전 입력 또는 화면 갱신을 확인하세요.";
        if (!historyPromptReady(emulator, tab.shell)) return "빈 셸 프롬프트를 확인할 수 없습니다.";
        return null;
      }, e => { if (!stopped) setError(`입력을 보내지 못했습니다: ${errorText(e)}`); });
      if (tab.encoding) {
        queue.port.canEncode = text => call<boolean>("can_encode_terminal_input", { text, encoding: tab.encoding });
      }
      broadcastPorts.set(tab.id, queue.port);
      // BEL and OSC title changes are not echoes. Wait for the displayed line
      // or the cursor to advance before accepting another broadcast.
      const cursorMoved = emulator.onCursorMove(queue.rendered);
      const lineAdvanced = emulator.onLineFeed(queue.rendered);
      let recordStep: Recorder | null = null;
      const capture = bindTerminalHistory(emulator, {
        shell: tab.shell, active: () => acceptingInput() || (!!child.link.current?.ready && inputOpen()),
        enabled: () => tab.shell !== "custom" && !tab.startup && (!!recordStep || history.get(historyKey).enabled),
        beginCommand: tab.shell !== "custom" && !tab.startup ? log.beginCommand : undefined,
        record(command, sensitive) {
          history.record(historyKey, tab.id, command, sensitive);
          if (recordStep && acceptingInput()) recordStep(recordedCommand(command, sensitive));
        },
      });
      const macroPort: MacroPanePort = {
        ...createMacroPort(emulator, queue.port, acceptingInput),
        focus() { if (acceptingInput()) emulator.focus(); },
        captureTo(record) { capture.cancelHistory(); recordStep = record; },
      };
      macroPorts.set(tab.id, macroPort);
      // Printable input is read only from a submitted, displayed shell line.
      // Only these two explicit actions can be recorded as standalone keys.
      const recordKey = emulator.onKey(({ key, domEvent }) => {
        if ((!recordStep && !log.getSnapshot().options.controls) || !acceptingInput() || !domEvent.ctrlKey || domEvent.isComposing ||
            domEvent.repeat || domEvent.altKey || domEvent.metaKey || domEvent.shiftKey ||
            (key !== "\x03" && key !== "\x0c") || queue.port.check() !== null) return;
        log.control(key === "\x03" ? "interrupt" : "clear");
        recordStep?.({ kind: "key", key: key === "\x03" ? "Ctrl+C" : "Ctrl+L", timeoutSeconds: 10 });
      });
      const input = emulator.onData(value => {
        // While detached only the visible renderer reports focus transitions.
        if (child.link.current?.ready && (value === "\x1b[I" || value === "\x1b[O")) return;
        queue.enqueue(value, false, sensitivePaste.current ? capture.markSensitive() : undefined);
      });
      child.input.current = event => {
        if (!inputOpen() || pendingPaste.current !== null) return;
        if (event.type === "paste") {
          const risk = reviewTerminalPaste(event.text, tab.environment === "PROD", false, inputOptions.current.confirmEveryPaste);
          if (risk && !event.confirmed) { setError("붙여넣기 설정이 변경되었습니다. 다시 확인하세요."); return; }
          sendPaste(event.text, undefined, risk ? risk.sensitive || risk.controls || risk.multiline : false);
          return;
        }
        if (event.enter && !event.binary && event.value === "\r") capture.beginEnter();
        queue.enqueue(event.value, event.binary);
      };
      let previous = history.get(historyKey);
      const unsubscribe = history.subscribe(() => {
        const next = history.get(historyKey);
        if (next !== previous && (!next.enabled || !next.entries.length)) capture.cancelHistory();
        previous = next;
      });
      const binaryInput = emulator.onBinary(value => queue.enqueue(value, true));
      // The previous tab is still a resizable xterm after the remote PTY
      // exits. Only forward dimensions while its output is open.
      const canResize = () => !stopped && !reportedExit && outputOpen.current && !closingRef.current.has(tab.id);
      const resized = emulator.onResize(({ rows, cols }) => {
        resizeQueue = resizeQueue.then(async () => {
          if (canResize()) await call("resize_terminal", { id: tab.id, rows, cols });
        }).catch(e => { if (canResize()) setError(`크기를 변경하지 못했습니다: ${errorText(e)}`); });
      });
      const fitNow = () => {
        if (visibleRef.current && host.clientWidth > 0 && host.clientHeight > 0) addon.fit();
      };
      fit.current = fitNow;
      const observer = new ResizeObserver(fitNow);
      observer.observe(host);
      const unbindClipboard = bindTerminalClipboard(host, emulator, {
        settings: () => inputOptions.current, active: () => activeRef.current, paste: requestPaste, error: setError,
      });
      fitNow();
      if (activeRef.current && !document.querySelector("dialog[open]")) emulator.focus();

      void (async () => {
        outputOpen.current = true;
        try {
          while (!stopped) {
            const output = await call<TerminalRead>("read_terminal", { id: tab.id });
            if (stopped) break;
            if (output.exit || output.output_closed || output.output_error) {
              outputOpen.current = false;
              if (pendingPaste.current !== null) finishPaste(false);
            }
            const endOfStream = output.output_closed || Boolean(output.output_error);
            if (output.data.length || (decoder && endOfStream)) {
              const bytes = new Uint8Array(output.data);
              const rendered = decoder ? decoder.decode(bytes, { stream: !endOfStream }) : bytes;
              if (!visibleRef.current && !child.link.current?.ready) activityCallback.current(tab.id);
              if (rendered.length) {
                rendering = true;
                try {
                  await new Promise<void>(resolve => emulator.write(rendered, () => {
                    child.link.current?.output(rendered);
                    resolve();
                  }));
                } finally { rendering = false; }
              }
            }
            // ConPTY can leave the output pipe open until the tab closes.
            // Drain queued chunks after shell exit, then stop on the first idle read.
            if (endOfStream || (output.exit && !output.data.length)) log.stop();
            if (output.exit && !reportedExit && (!output.exit.transport_lost || endOfStream)) {
              reportedExit = true;
              emulator.options.disableStdin = true;
              exitCallback.current(tab.id, output.exit, Boolean(output.output_error));
            }
            if (output.output_error) { setError(output.output_error); break; }
            if (output.output_closed && output.exit) break;
            if (output.output_closed) await new Promise(resolve => setTimeout(resolve, 250));
          }
        } catch (e) {
          if (!stopped) {
            outputOpen.current = false;
            if (pendingPaste.current !== null) finishPaste(false);
            log.stop();
            setError(`출력을 읽지 못했습니다: ${errorText(e)}`);
          }
        }
      })();

      dispose = () => {
        child.input.current = null;
        if (macroPorts.get(tab.id) === macroPort) macroPorts.delete(tab.id);
        recordStep = null;
        recordKey.dispose();
        if (broadcastPorts.get(tab.id) === queue.port) broadcastPorts.delete(tab.id);
        cursorMoved.dispose();
        lineAdvanced.dispose();
        outputOpen.current = false;
        pendingPaste.current = null;
        unsubscribe();
        capture.dispose();
        unbindClipboard();
        binaryInput.dispose();
        window.clearTimeout(bellTimeout);
        searchResults.dispose();
        highlighter.current = null;
        marks.dispose();
        links.dispose();
        log.dispose();
        logRef.current = null;
        bell.dispose();
        joiner.current = null;
        observer.disconnect(); input.dispose(); resized.dispose(); directoryUpdates.dispose(); emulator.dispose();
        fit.current = null; terminal.current = null; searchAddon.current = null; serializeAddon.current = null;
      };
    });
    return () => { stopped = true; dispose(); };
  }, [tab.id]);

  function clearSearch() {
    searchActive.current = false;
    searchAddon.current?.clearDecorations();
    terminal.current?.clearSelection();
    setMatches(null);
  }

  function closeSearch() {
    clearSearch(); setSearchText(""); setCaseSensitive(false); setSearchOpen(false);
    terminal.current?.focus();
  }

  function closeHighlights() {
    setHighlightOpen(false);
    requestAnimationFrame(() => {
      if (!activeRef.current || document.querySelector("dialog[open]")) return;
      if (searchInput.current) searchInput.current.focus();
      else terminal.current?.focus();
    });
  }

  function find(direction: "next" | "previous") {
    const search = searchAddon.current;
    if (!search || !searchText) return;
    searchActive.current = true;
    const options = { caseSensitive, decorations: searchDecorations };
    if (direction === "next") search.findNext(searchText, options);
    else search.findPrevious(searchText, options);
  }

  function captureFilterText() {
    const emulator = terminal.current;
    return emulator ? terminalText(emulator.buffer.active, emulator.cols, tab.process_id !== null, maxFilterTextLength) : "";
  }

  function closeOutput() {
    setOutputDialog(false);
    requestAnimationFrame(() => {
      if (activeRef.current && !document.querySelector("dialog[open]")) terminal.current?.focus();
    });
  }

  function captureOutput(format: TerminalOutputFormat, forPrint = false) {
    const emulator = terminal.current;
    if (!emulator) return "";
    if (forPrint) {
      const text = terminalText(emulator.buffer.normal, emulator.cols, tab.process_id !== null, 2 * 1024 * 1024, true);
      if (text === null) throw new Error("2 MiB를 넘는 출력은 파일로 저장한 뒤 인쇄하세요.");
      return text;
    }
    if (format === "ansi") return serializeAddon.current?.serialize({ excludeAltBuffer: true, excludeModes: true }) ?? "";
    return terminalText(emulator.buffer.normal, emulator.cols, tab.process_id !== null);
  }

  return <div role="tabpanel" id={`terminal-panel-${tab.id}`} aria-labelledby={`terminal-tab-${tab.id}`} className="terminal-panel" hidden={!displayed}
    style={{ "--terminal-background": colors.background, "--terminal-foreground": colors.foreground,
      "--terminal-cursor": colors.cursor, "--terminal-selection": colors.selectionBackground } as CSSProperties}>
    {tab.target && <div className={`terminal-remote ${tab.environment === "PROD" ? "prod" : ""}`}><strong>SSH · {tab.target} · {tab.environment ?? "환경 미지정"}</strong>
      {tab.launch.kind === "routed_ssh" ? <span>경유 {tab.launch.hops.map(hop => hop.name).join(" → ")}</span>
        : <span className="terminal-remote-hint">이 터미널의 명령은 원격 서버에서 실행됩니다.</span>}
      {!tab.exit && !!tab.reconnect_attempts && <button className="ssh-retry-disable" type="button"
        aria-label="자동 재연결 끄기" title="이 세션의 자동 재연결 끄기" onClick={onStopRecovery}>
        자동 재연결 {tab.reconnect_attempts}회 <X size={12} aria-hidden /></button>}
    </div>}
    <div className="terminal-tools" hidden={child.detached && !controls}>
      {controls}
      {!child.detached && <>
      {target && <button type="button" className="terminal-tool-button ssh-session-settings" aria-haspopup="dialog"
        title={`${target.name} SSH 세션 설정 · ${encodingLabel(tab.encoding)}`}
        aria-label={`${target.name} SSH 세션 설정`} onClick={() => onOpenSettings(target)}>
        <SlidersHorizontal size={14} aria-hidden /><span>{encodingLabel(tab.encoding)} · 세션 설정</span>
      </button>}
      {ringing && appearance.visualBell && <span className="terminal-bell" role="status"><Bell size={14} aria-hidden />터미널 알림</span>}
      {!tab.startup && tab.shell !== "custom" && <button className="terminal-tool-button terminal-history-trigger" aria-haspopup="dialog" aria-label="터미널 명령 기록"
        title={historyEnabled ? "터미널 명령 기록 사용 중" : "터미널 명령 기록"} data-enabled={historyEnabled}
        onClick={() => setHistoryOpen(true)}><History size={14} aria-hidden /><span>명령 기록</span></button>}
      <button className="terminal-tool-button terminal-output-trigger" aria-haspopup="dialog" data-status={tab.logStatus}
        aria-label={tab.logStatus === "recording" ? "기록 중" : tab.logStatus === "full" ? "로그 가득 참" : "출력 저장"}
        title="출력 저장 · 인쇄 · 시간 로그" onClick={() => { setSavedOutput(null); setOutputDialog(true); }}>
        <FileDown size={14} aria-hidden />
        <span>{tab.logStatus === "recording" ? "기록 중" : tab.logStatus === "full" ? "로그 가득 참" : "출력 저장"}</span>
      </button>
      <button className="terminal-tool-button terminal-search-trigger" aria-expanded={searchOpen} aria-label={("출력 찾기 " + shortcuts.terminalSearch).trim()}
        aria-keyshortcuts={shortcutAria(shortcuts.terminalSearch)} title={shortcutTitle("출력 찾기", shortcuts.terminalSearch)}
        onClick={() => { if (searchOpen) closeSearch(); else { setSearchOpen(true); requestAnimationFrame(() => searchInput.current?.focus()); } }}>
        <Search size={14} aria-hidden /><span>출력 찾기</span>{shortcuts.terminalSearch && <span>{shortcuts.terminalSearch}</span>}
      </button>
      <button className="terminal-tool-button" aria-haspopup="dialog" onClick={onOpenAppearance}
        aria-label="터미널 화면 설정" title="터미널 화면 설정"><Settings size={14} aria-hidden /></button>
      <button type="button" className="terminal-tool-button" disabled={detachBlocked}
        title="별도 창으로 분리" aria-label="별도 창으로 분리" onClick={() => { setSearchOpen(false); void child.open(); }}>
        <PictureInPicture2 size={15} aria-hidden />
      </button>
      </>}
    </div>
    {searchOpen && <form className="terminal-search" role="search" aria-label={`${tabName(tab)} 출력 검색`}
      onSubmit={event => { event.preventDefault(); find("next"); }}
      onKeyDown={event => {
        if (!event.nativeEvent.isComposing && event.key === "Escape") { event.preventDefault(); closeSearch(); }
      }}>
      <div className="terminal-search-box">
        <Search size={14} aria-hidden />
        <input aria-label="터미널 출력 검색어" ref={searchInput} type="search" maxLength={512} autoComplete="off"
          spellCheck={false} value={searchText} onChange={event => { setSearchText(event.target.value); clearSearch(); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.key !== "Enter") return;
            event.preventDefault();
            find(event.shiftKey ? "previous" : "next");
          }} placeholder="스크롤백에서 찾기" />
        <span className="terminal-search-status" role="status">
          {matches && (matches.resultCount > 0 ? <>
            <span className="sr-only">일치하는 내용을 선택했습니다.</span>
            <span title={matches.resultCount >= highlightLimit ? `처음 ${highlightLimit}개까지 강조합니다.` : undefined}>
              {matches.resultIndex >= 0 && `${matches.resultIndex + 1} / `}{matches.resultCount}{matches.resultCount >= highlightLimit ? "+" : ""}
            </span>
          </> : <><span className="sr-only">일치하는 내용이 없습니다.</span><span aria-hidden>결과 없음</span></>)}
        </span>
      </div>
      <div className="terminal-search-controls">
        <label className="terminal-search-case"><input type="checkbox" checked={caseSensitive}
          onChange={event => { setCaseSensitive(event.target.checked); clearSearch(); }} /> 대소문자 구분</label>
        <button type="button" className="terminal-filter-trigger" aria-haspopup="dialog" title="정규식 필터"
          aria-label="정규식 필터" onClick={() => setFilterOpen(true)}><ListFilter size={15} aria-hidden /><span>정규식 필터</span></button>
        <button type="button" className="terminal-filter-trigger" aria-haspopup="dialog" title="출력 강조"
          data-enabled={highlightEnabled && !highlightError} aria-label="출력 강조" onClick={() => setHighlightOpen(true)}>
          <Highlighter size={15} aria-hidden /><span>강조</span>
        </button>
        <button type="button" aria-label="이전 결과" title="이전 결과 (Shift+Enter)" disabled={!searchText} onClick={() => find("previous")}><ChevronUp size={16} /></button>
        <button type="submit" aria-label="다음 결과" title="다음 결과 (Enter)" disabled={!searchText}><ChevronDown size={16} /></button>
        <button type="button" aria-label="검색 닫기" title="검색 닫기 (Esc)" onClick={closeSearch}><X size={16} /></button>
      </div>
    </form>}
    {historyOpen && visible && <TerminalHistoryDialog store={history} scopeKey={historyKey} session={tab.id}
      scopeLabel={target ? target.name : tab.shell === "ssh" ? "이 SSH 탭" : tab.launch.kind === "configured" ? tabName(tab) : shellName(tab.shell)}
      target={tabName(tab)} production={tab.environment === "PROD"} available={!tab.exit && acceptingInput()}
      onInsert={insertHistory} onClose={() => setHistoryOpen(false)} />}
    {review && visible && !tab.exit && <TerminalPasteDialog target={tabName(tab)} review={review} initialDelay={inputSettings.pasteDelay}
      onClose={() => finishPaste(false)} onConfirm={() => finishPaste(true)} />}
    {filterOpen && visible && <TerminalFilterDialog tab={tabName(tab)} capture={captureFilterText} initialPattern={searchText}
      initialCaseSensitive={caseSensitive} onClose={() => setFilterOpen(false)} />}
    {link && visible && <TerminalLinkDialog url={link} onClose={() => {
      setLink(null);
      requestAnimationFrame(() => { if (activeRef.current && !document.querySelector("dialog[open]")) terminal.current?.focus(); });
    }} />}
    {highlightOpen && visible && <TerminalHighlightDialog settings={highlights}
      onApply={next => { onHighlights({ ...next }); closeHighlights(); }}
      onClose={closeHighlights} />}
    {highlightError && <div role="alert" className="terminal-error terminal-highlight-error">
      {highlightError}
      <button type="button" className="secondary small" onClick={() => setHighlightOpen(true)}>강조 설정</button>
    </div>}
    {tab.startup && !tab.exit && <div className="terminal-exit" role="status">시작 명령 실행 중 · {tab.startup === "keep" || tab.pinned ? "종료 후 탭 유지" : "성공하면 탭 닫기"}</div>}
    {tab.exit?.transport_lost ? <SshRecoveryNotice recovery={tab.recovery} attempts={tab.reconnect_attempts}
      onStop={onStopRecovery} onManual={onReconnect} blocked={reconnectBlocked} />
      : tab.exit && <div className="terminal-exit" role="status">{tab.exit.error ?? `셸이 종료되었습니다. 종료 코드: ${tab.exit.code ?? "확인 불가"}`} {tab.startupNotice}</div>}
    {tab.credential_warning && <div className="terminal-exit" role="status">{tab.credential_warning}</div>}
    {savedOutput && <div className="terminal-exit terminal-output-saved" role="status"><span>출력을 저장했습니다.</span> <span>{savedOutput.path} · {savedOutput.bytes.toLocaleString("ko-KR")} bytes</span></div>}
    {error && <div className="terminal-error" role="alert">{error}</div>}
    {child.detached && <div className="terminal-detached-placeholder">
      <AppWindow size={26} aria-hidden />
      <strong>{tabName(tab)}</strong>
      <span>별도 창에서 열려 있습니다.</span>
      <div>
        <button type="button" className="primary small" onClick={child.focus}><AppWindow size={14} aria-hidden /> 창으로 이동</button>
        <button type="button" className="secondary small" onClick={child.reattach}><PanelTopClose size={14} aria-hidden /> 탭으로 복귀</button>
      </div>
    </div>}
    <div className="terminal-screen" hidden={child.detached} ref={container} data-ligatures={appearance.ligatures}
      data-bell={ringing && appearance.visualBell || undefined} aria-label={`${tabName(tab)} 터미널 화면`} />
    {outputDialog && visible && logRef.current && <TerminalOutputDialog tab={tabName(tab)} capture={captureOutput}
      log={logRef.current} canRecord={outputOpen.current && !tab.exit && tab.startup !== "closeOnSuccess"}
      allowEvents={!tab.startup && tab.shell !== "custom"}
      onClose={closeOutput} onSaved={(path, bytes) => { setSavedOutput({ path, bytes }); closeOutput(); }} />}
  </div>;
}

function SshDialog({ profile, target, initialAuthentication = "automatic", initialFiles = true, groupStep, onRoute, onClose, onOpened, onOpeningChange, onOpenSettings, encoding }: {
  profile: SshProfile | null;
  encoding?: SshTerminalEncoding;
  onOpenSettings: (target: SettingsTarget) => void;
  target?: SshEndpoint;
  initialAuthentication?: SshAuthenticationMode;
  initialFiles?: boolean;
  groupStep?: GroupStep;
  onRoute?: (withFiles: boolean) => void;
  onClose: () => void;
  onOpened: (terminal: TerminalInfo, launch: TerminalLaunch) => void;
  onOpeningChange: (opening: boolean) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [host, setHost] = useState(profile?.host ?? target?.host ?? "");
  const [port, setPort] = useState(String(profile?.port ?? target?.port ?? 22));
  const [username, setUsername] = useState(profile?.username ?? target?.username ?? "");
  const [authentication, setAuthentication] = useState(initialAuthentication);
  const [withFiles, setWithFiles] = useState(initialFiles);
  const [fileMethod, setFileMethod] = useState<NativeSshMethod>(
    initialAuthentication === "keyboard_interactive" || nativeOnly(initialAuthentication) ? initialAuthentication : "password");
  const interactive = useSshInteractive();
  const [attempts, setAttempts] = useState(0);
  const [fileSecret, setFileSecret] = useState("");
  const [identityPaths, setIdentityPaths] = useState([""]);
  const [info, setInfo] = useState<SshHost | null>(null);
  const [fingerprint, setFingerprint] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [prodConfirmation, setProdConfirmation] = useState("");
  const [diagnostic, setDiagnostic] = useState<NetworkDiagnostics | null>(null);
  const [connectionTest, setConnectionTest] = useState<SshDiagnostic | null>(null);
  const [busy, setBusy] = useState<"" | "file" | "diagnose" | "test" | "inspect" | "trust" | "open">("");
  const [error, setError] = useState("");
  const profilePassword = !withFiles && authentication === "profile_password";
  const native = withFiles || profilePassword || nativeOnly(authentication);
  const method = withFiles ? fileMethod : nativeOnly(authentication) ? authentication : "password";
  const askServer = method === "keyboard_interactive";
  const first = firstFactor(method);
  const passwordMode = first === "password";
  const agent = useSshAgentKeys(first === "agent" && info?.status === "trusted");
  const [agentFingerprint, setAgentFingerprint] = useState("");
  const allowRetry = native && method === "password" && info?.status === "trusted" && profile?.environment !== "PROD";
  const reconnectAttempts = allowRetry && attempts ? attempts : null;
  useEffect(() => { setAttempts(0); setAgentFingerprint(""); }, [info, withFiles, authentication, fileMethod]);
  const password = useSshPassword(profile && native && passwordMode ? profile : null, info?.status === "trusted" ? info.keys[0]?.fingerprint : undefined);
  const credentialsReady = !native || askServer || (passwordMode ? password.useSaved || Boolean(fileSecret)
    : first === "agent" ? agent.has(agentFingerprint) : Boolean(identityPaths[0].trim()));
  const prodReady = profile?.environment !== "PROD" || prodConfirmation === "PROD";
  useEffect(() => { dialog.current?.showModal(); }, []);

  function updateIdentity(index: number, path: string) {
    setIdentityPaths(current => current.map((value, position) => position === index ? path : value));
  }

  async function chooseIdentity(index: number) {
    if (busy) return;
    setBusy("file"); setError("");
    try {
      const chosen = await call<string | null>("choose_ssh_identity_file");
      if (chosen) updateIdentity(index, chosen);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(""); }
  }

  async function diagnose() {
    if (busy) return;
    setBusy("diagnose"); setDiagnostic(null); setConnectionTest(null); setError("");
    try { setDiagnostic(await call<NetworkDiagnostics>("diagnose_ssh_network", { host, port: Number(port) })); }
    catch (e) { setError(errorText(e)); }
    finally { setBusy(""); }
  }

  async function inspect(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy("inspect"); setConnectionTest(null); setError("");
    try {
      const result = await call<SshHost>("inspect_ssh_host", { host, port: Number(port) });
      setInfo(result); setFingerprint(""); setConfirmation("");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(""); }
  }

  async function trust() {
    if (!info?.token || !fingerprint || busy) return;
    setBusy("trust"); setError("");
    try { setInfo(await call<SshHost>("trust_ssh_host", { token: info.token, fingerprint, confirmation })); }
    catch (e) { setInfo(null); setError(`${errorText(e)} 다시 지문을 확인하세요.`); }
    finally { setBusy(""); }
  }

  async function reinspect() {
    if (!info || info.status !== "trusted" || busy) return;
    setBusy("inspect"); setConnectionTest(null); setError("");
    try {
      setInfo(await call<SshHost>("reinspect_ssh_host", { host: info.host, port: info.port }));
      setFingerprint(""); setConfirmation("");
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(""); }
  }

  function nativeCredentials(verified: SshHost) {
    const prompts = interactive.begin(method, profile ?? { host: verified.host, port: verified.port, username });
    if (askServer) return prompts;
    if (passwordMode) return { ...password.argumentsFor(fileSecret), ...prompts };
    if (first === "agent") return { authentication: { kind: "agent" as const, fingerprint: agentFingerprint }, ...prompts };
    return { authentication: { kind: "private_key" as const, path: identityPaths[0], passphrase: fileSecret }, ...prompts };
  }

  async function testConnection() {
    if (!native || !info || info.status !== "trusted" || busy || password.clearing || !credentialsReady || !prodReady) return;
    setBusy("test"); setDiagnostic(null); setConnectionTest(null); setError("");
    try {
      const endpoint = profile ?? { host: info.host, port: info.port, username };
      setConnectionTest(await testSshConnection(endpoint, prodConfirmation, withFiles ? "sftp" : "ssh", nativeCredentials(info)));
    } catch (e) { setError(errorText(e)); }
    finally { interactive.finish(); setBusy(""); }
  }

  async function connect() {
    if (!info || info.status !== "trusted" || busy || password.clearing || !credentialsReady || !prodReady) return;
    if (!withFiles && authentication === "key_files" && identityPaths.some(path => !path.trim())) { setError("모든 SSH 키 파일 경로를 입력하거나 빈 줄을 삭제하세요."); return; }
    setBusy("open"); onOpeningChange(true); setError("");
    try {
      const selectedAuthentication = authentication === "key_files" ? { kind: authentication, paths: identityPaths } : { kind: authentication };
      const credentials = native ? nativeCredentials(info) : { authentication: selectedAuthentication };
      setFileSecret("");
      let terminal: TerminalInfo;
      if (profile) {
        terminal = await call<TerminalInfo>(native ? "open_saved_native_ssh_terminal" : "open_saved_ssh_terminal", {
          profile, confirmation: prodConfirmation, ...credentials, rows: 24, cols: 80, ...(native ? { withFiles, reconnectAttempts } : {}),
        });
      } else {
        terminal = await call<TerminalInfo>(native ? "open_direct_native_ssh_terminal" : "open_ssh_terminal", {
          host: info.host, port: info.port, username, ...credentials, rows: 24, cols: 80, ...(native ? { withFiles, reconnectAttempts } : {}),
        });
      }
      const mode = withFiles ? (nativeOnly(fileMethod) || fileMethod === "keyboard_interactive" ? fileMethod : "automatic") : authentication;
      const launch: TerminalLaunch = profile
        ? { kind: "saved_ssh", projectId: profile.project_id, profileId: profile.id, name: profile.name, revision: profile.revision, authentication: mode, withFiles }
        : { kind: "direct_ssh", target: { host: info.host, port: info.port, username }, authentication: mode, withFiles };
      onOpened(terminal, launch);
    } catch (e) { setError(errorText(e)); }
    finally { interactive.finish(); onOpeningChange(false); setBusy(""); }
  }

  return <><dialog ref={dialog} className="dialog ssh-dialog" aria-labelledby="ssh-session-title" onClose={onClose} onCancel={event => { if (busy) event.preventDefault(); }}>
    <div className="dialog-heading"><h2 id="ssh-session-title">SSH 연결</h2><button className="icon-button" aria-label="닫기" disabled={Boolean(busy)} onClick={onClose}><X size={18} /></button></div>
    <form onSubmit={inspect} aria-busy={Boolean(busy)}>
      <div className="ssh-connection-body">
      {groupStep && <div className="form-note ssh-group-progress">
        <span role="status">SSH 그룹 접속 {groupStep.position} / {groupStep.total}</span>
        {groupStep.edit && !info && <>
          {groupStep.remembered && <span>저장한 순서</span>}
          <button type="button" className="secondary small" aria-haspopup="dialog" disabled={Boolean(busy)}
            onClick={groupStep.edit}>접속 순서</button>
        </>}
      </div>}
      {profile && <p className="ssh-profile-context"><strong>{profile.name}</strong> <span className={`environment ${profile.environment.toLowerCase()}`}>{profile.environment}</span>
        <button type="button" className="secondary small" aria-haspopup="dialog" disabled={Boolean(busy)}
          onClick={() => onOpenSettings({ projectId: profile.project_id, profileId: profile.id, name: profile.name })}>
          <Settings size={13} aria-hidden />세션 설정
        </button>
        {onRoute && <button type="button" className="secondary small" disabled={Boolean(busy)} onClick={() => onRoute(withFiles)}>경유 서버 사용</button>}
      </p>}
      {encoding && <p className="form-note">{native ? `터미널 인코딩 · ${encodingLabel(encoding)}`
        : `Windows OpenSSH에서는 UTF-8을 사용합니다. ${encodingLabel(encoding)} 연결은 파일 탐색을 함께 열거나 프로필 암호를 선택하세요.`}</p>}
      <label className="files-check"><input type="checkbox" checked={withFiles} disabled={Boolean(busy)} onChange={event => {
        if (event.target.checked && nativeOnly(authentication)) setFileMethod(authentication);
        if (!event.target.checked && nativeOnly(fileMethod)) setAuthentication(fileMethod);
        setWithFiles(event.target.checked); setFileSecret(""); password.resetChoice(); setConnectionTest(null); setError("");
      }} /> 파일 탐색 함께 열기</label>
      <div className="ssh-login-address" data-files={withFiles}>
      <div className="ssh-connection-fields ssh-endpoint">
        <label className="field">호스트 또는 IP<input autoFocus={!profile} required disabled={Boolean(profile) || Boolean(info) || Boolean(busy)} value={host} onChange={event => { setHost(event.target.value); setDiagnostic(null); }} placeholder="예: server.example.com" /></label>
        <label className="field">포트<input required type="number" min="1" max="65535" step="1" disabled={Boolean(profile) || Boolean(info) || Boolean(busy)} value={port} onChange={event => { setPort(event.target.value); setDiagnostic(null); }} /></label>
      </div>
      <div className="ssh-connection-fields">
        <label className="field">사용자 이름<input required pattern="[A-Za-z0-9_.][A-Za-z0-9._-]*" disabled={Boolean(profile) || Boolean(info) || Boolean(busy)} value={username} onChange={event => setUsername(event.target.value)} placeholder="SSH 사용자" /></label>
        {!withFiles && <label className="field">SSH 인증 방식<select autoFocus={Boolean(profile)} disabled={Boolean(busy)} value={authentication} onChange={event => { setAuthentication(event.target.value as SshAuthenticationMode); setFileSecret(""); password.resetChoice(); setConnectionTest(null); setError(""); }}>
          <option value="automatic">자동</option>
          <option value="key_files">지정한 키 파일</option>
          <option value="agent">SSH 에이전트</option>
          <option value="password">암호</option>
          {profile && <option value="profile_password">프로필 암호</option>}
          <option value="keyboard_interactive">서버 대화형 인증</option>
          <AdditionalAuthOptions />
        </select></label>}
      </div>
      </div>
      {!withFiles && authentication === "key_files" && <div className="ssh-identity-fields">
        {identityPaths.map((path, index) => <div className="ssh-identity-row" key={index}>
          <label className="field">SSH 키 파일 {index + 1} 경로
            <input required disabled={Boolean(busy)} value={path} onChange={event => updateIdentity(index, event.target.value)} placeholder="개인 키 또는 에이전트에 등록된 공개 키의 절대 경로" autoComplete="off" />
          </label>
          <button type="button" className="secondary" aria-label={`SSH 키 파일 ${index + 1} 찾아보기`} disabled={Boolean(busy)} onClick={() => void chooseIdentity(index)}>찾아보기</button>
          {identityPaths.length > 1 && <button type="button" className="icon-button" aria-label={`SSH 키 파일 ${index + 1} 삭제`} disabled={Boolean(busy)} onClick={() => setIdentityPaths(current => current.filter((_, position) => position !== index))}><X size={16} /></button>}
        </div>)}
        <button type="button" className="secondary small" disabled={Boolean(busy) || identityPaths.length >= 8} onClick={() => setIdentityPaths(current => [...current, ""])}><Plus size={14} /> 키 파일 추가</button>
        <p className="form-note">지정한 키만 사용합니다. 필요한 키 암호는 연결 후 터미널에 입력하세요.</p>
      </div>}
      {!withFiles && authentication === "keyboard_interactive" && <p className="form-note">연결한 뒤 터미널에서 서버의 질문에 답하세요. 각 답변의 화면 표시 여부는 서버가 지정합니다.</p>}
      <div className="ssh-diagnostic-actions"><button type="button" className="secondary small" disabled={Boolean(busy) || !host.trim() || !port} onClick={() => void diagnose()}>DNS·TCP 진단</button><span>네트워크 연결을 시도하며 로그인하지 않습니다.</span></div>
      {diagnostic && <NetworkDiagnosticResult result={diagnostic} ssh />}
      {!info && <p className="form-note">먼저 서버의 호스트 키 지문을 확인합니다. {withFiles ? "인증 방식을 선택하고 터미널과 파일 탐색을 함께 엽니다." : profilePassword ? "프로필 암호는 지문을 확인한 뒤 입력하거나 저장한 암호를 선택합니다." : first === "agent" ? "지문을 확인한 뒤 SSH 에이전트에서 사용할 키를 선택하세요." : "연결 후 터미널에서 필요한 인증 정보를 입력합니다."}{!profile && " 직접 입력한 연결에는 환경이 지정되지 않습니다."}</p>}
      {info && <div className="ssh-verification">
        <strong>{info.host.includes(":") ? `[${info.host}]` : info.host}:{info.port} · {info.status === "trusted" ? "저장된 호스트 키" : info.status === "replacement" ? "호스트 키 재확인" : "확인이 필요한 호스트 키"}</strong>
        {info.status !== "trusted" ? <>{info.previous && <div className="ssh-previous"><span>기존에 신뢰한 지문</span><code>{info.previous.fingerprint}</code></div>}<p>이 지문은 서버가 제공한 값입니다. 서버 관리자에게 받은 지문과 별도의 경로로 비교한 후 신뢰할 키를 선택하세요.{info.previous && " 교체 후 새 연결에서는 기존 키가 차단되며, 이미 열린 세션은 유지됩니다."}</p><fieldset><legend>서버 지문 선택</legend>{info.keys.map(key => <label className="ssh-key" key={key.fingerprint}><input type="radio" name="ssh-key" value={key.fingerprint} disabled={Boolean(busy) || key.fingerprint === info.previous?.fingerprint} checked={fingerprint === key.fingerprint} onChange={() => setFingerprint(key.fingerprint)} /><span><strong>{key.algorithm}{key.fingerprint === info.previous?.fingerprint ? " · 현재 신뢰 키" : ""}</strong><code>{key.fingerprint}</code></span></label>)}</fieldset>{info.status === "replacement" && <label className="field ssh-confirm">키를 바꾸려면 교체 입력<input disabled={Boolean(busy)} value={confirmation} onChange={event => setConfirmation(event.target.value)} placeholder="교체" /></label>}</> : <><p>실제 접속에서는 저장된 키만 허용합니다. 서버 키가 달라지면 연결이 차단됩니다.</p>{info.keys.map(key => <div className="ssh-key-value" key={key.fingerprint}><strong>{key.algorithm}</strong><code>{key.fingerprint}</code></div>)}<button type="button" className="secondary small ssh-reinspect" disabled={Boolean(busy)} onClick={() => void reinspect()}>다른 호스트 키 확인</button></>}
      </div>}
      {native && info?.status === "trusted" && <fieldset className="ssh-identity-fields ssh-native-auth" disabled={Boolean(busy) || password.clearing}>
        <legend>{withFiles ? "터미널 및 SFTP 인증" : profilePassword ? "프로필 암호 인증" : method === "agent" ? "SSH 에이전트 인증" : "SSH 추가 인증"}</legend>
        {withFiles && <label className="field">SSH 인증 방식<select value={fileMethod} onChange={event => {
          setFileMethod(event.target.value as typeof fileMethod); setFileSecret(""); password.resetChoice(); setConnectionTest(null); setError("");
        }}><NativeAuthOptions password="암호" /></select></label>}
        {askServer && <p className="form-note ssh-interactive-hint">서버가 요청하는 암호와 인증 코드를 직접 입력합니다. 자동 재연결은 사용하지 않습니다.</p>}
        {first === "agent" && <SshAgentKeyField agent={agent} fingerprint={agentFingerprint} onChange={value => {
          setAgentFingerprint(value); setConnectionTest(null); setError("");
        }} />}
        {first === "private_key" && <div className="ssh-identity-row">
          <label className="field">개인 키 파일 경로<input value={identityPaths[0]} onChange={event => updateIdentity(0, event.target.value)} autoComplete="off" /></label>
          <button type="button" className="secondary" onClick={() => void chooseIdentity(0)}>키 선택</button>
        </div>}
        {(passwordMode || first === "private_key") && !password.useSaved && <label className="field">{passwordMode ? "SSH 암호" : "개인 키 암호 (선택)"}
          <input type="password" autoComplete="off" maxLength={4096} disabled={password.clearing} value={fileSecret} onChange={event => setFileSecret(event.target.value)} />
        </label>}
        {profile && passwordMode && <SshPasswordOptions credentials={password} clearPassword={() => setFileSecret("")} />}
        {combinedLogin(method) && <AdditionalAuthHint terminal />}
        {allowRetry && <SshRecoveryOption attempts={attempts} onChange={setAttempts} saved={password.useSaved || password.remember} />}
      </fieldset>}
      {info?.status === "trusted" && profile?.environment === "PROD" && <label className="field ssh-prod-confirm">운영 환경 확인: PROD 입력<input disabled={Boolean(busy)} value={prodConfirmation} onChange={event => setProdConfirmation(event.target.value)} autoComplete="off" placeholder="PROD" /></label>}
      {connectionTest && <SshDiagnosticResult result={connectionTest} />}
      </div>
      {error && <p className="form-error" role="alert">{error}</p>}
      {busy && <p className="form-note" role="status">{busy === "file" ? "키 파일을 선택하는 중…" : busy === "diagnose" ? "DNS와 TCP 연결을 확인하는 중…" : busy === "test" ? "연결과 접근 권한을 테스트하는 중…" : busy === "inspect" ? "서버 지문을 조회하는 중…" : busy === "trust" ? "확인한 키를 저장하는 중…" : "SSH 세션을 여는 중…"}</p>}
      <div className="dialog-actions ssh-connection-actions">
        {groupStep && <><button type="button" className="secondary" disabled={Boolean(busy)} onClick={onClose}>그룹 접속 중단</button>
          <button type="button" className="secondary" disabled={Boolean(busy)} onClick={groupStep.skip}>이 연결 건너뛰기</button></>}
        {(info || !groupStep) && <button type="button" className="secondary" disabled={Boolean(busy)} onClick={info ? () => { setInfo(null); setFingerprint(""); setConfirmation(""); setProdConfirmation(""); setFileSecret(""); setConnectionTest(null); setError(""); } : onClose}>{info ? "다시 입력" : "취소"}</button>}
        {native && info?.status === "trusted" && <button type="button" className="secondary" disabled={Boolean(busy) || password.clearing || !credentialsReady || !prodReady}
          onClick={() => void testConnection()}>연결 테스트</button>}
        {!info ? <button type="submit" className="primary" disabled={Boolean(busy)}>지문 확인</button> : info.status !== "trusted" ?
          <button type="button" className={info.status === "replacement" ? "danger" : "primary"} disabled={Boolean(busy) || !fingerprint || (info.status === "replacement" && confirmation !== "교체")} onClick={() => void trust()}>{info.status === "replacement" ? "확인한 키로 교체" : "지문을 확인하고 신뢰"}</button> :
          <button type="button" className="primary" disabled={Boolean(busy) || password.clearing || !credentialsReady || !prodReady} onClick={() => void connect()}>연결</button>}
      </div>
    </form>
  </dialog>{interactive.dialog}</>;
}

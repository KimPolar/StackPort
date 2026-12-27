type Entry = {
  title: string; group: string; keys: string; context: string; keywords?: string; desktop?: boolean;
};

export const shortcutActions = {
  palette: { title: "명령 팔레트", group: "작업 공간", keys: "Ctrl+Shift+P", context: "도구, 연결, 저장한 명령 검색", keywords: "command palette" },
  quickConnect: { title: "빠른 연결", group: "작업 공간", keys: "Ctrl+Shift+Q", context: "주소로 연결 열기", keywords: "quick connect", desktop: true },
  shortcuts: { title: "키보드 단축키", group: "작업 공간", keys: "F1", context: "단축키 검색 및 변경", keywords: "help 도움말 keyboard shortcuts" },
  settings: { title: "화면 설정", group: "작업 공간", keys: "", context: "테마와 화면 밀도 설정", keywords: "appearance settings" },
  explorer: { title: "탐색기 접기·펼치기", group: "작업 공간", keys: "", context: "집중 모드에서 제외", keywords: "explorer sidebar" },
  explorerSearch: { title: "탐색기 검색", group: "작업 공간", keys: "Ctrl+Shift+E", context: "탐색기를 열고 검색창으로 이동", keywords: "explorer sidebar filter 연결 세션" },
  focus: { title: "집중 모드", group: "작업 공간", keys: "", context: "도구 모음과 탐색기 숨기기·복원", keywords: "focus" },
  quickTerminal: { title: "빠른 터미널", group: "터미널", keys: "Ctrl+\x60", context: "앱 안에서 팝업 전환", keywords: "quick popup backquote 백틱", desktop: true },
  terminalSearch: { title: "출력 찾기", group: "터미널", keys: "Ctrl+Shift+F", context: "선택한 터미널의 출력 검색", keywords: "find search", desktop: true },
  nextTab: { title: "다음 탭", group: "탭 관리", keys: "Ctrl+Tab", context: "현재 터미널, SQL 문서 또는 DB 연결 탭", keywords: "next tab", desktop: true },
  previousTab: { title: "이전 탭", group: "탭 관리", keys: "Ctrl+Shift+Tab", context: "현재 터미널, SQL 문서 또는 DB 연결 탭", keywords: "previous tab", desktop: true },
  workspace: { title: "데이터베이스", group: "도구 전환", keys: "", context: "DB 연결과 SQL 편집기", keywords: "database sql" },
  terminal: { title: "터미널", group: "도구 전환", keys: "", context: "로컬 셸과 SSH", keywords: "terminal powershell cmd", desktop: true },
  files: { title: "파일 탐색", group: "도구 전환", keys: "", context: "로컬 및 원격 파일", keywords: "files sftp", desktop: true },
  rdp: { title: "원격 화면", group: "도구 전환", keys: "", context: "원격 데스크톱", keywords: "rdp desktop" },
  network: { title: "네트워크", group: "도구 전환", keys: "", context: "연결 진단과 터널", keywords: "network", desktop: true },
  models: { title: "모델", group: "도구 전환", keys: "", context: "데이터 모델링", keywords: "model erd", desktop: true },
} satisfies Record<string, Entry>;

export type ShortcutAction = keyof typeof shortcutActions;
export type ShortcutMap = Readonly<Record<ShortcutAction, string>>;
export const actionIds = Object.keys(shortcutActions) as ShortcutAction[];
export const defaultShortcuts: ShortcutMap = Object.freeze(Object.fromEntries(
  actionIds.map(id => [id, shortcutActions[id].keys]),
) as Record<ShortcutAction, string>);

const storageKey = "stackport.shortcuts.v1";
const protectedKeys = new Map([
  ["Ctrl+Shift+C", "터미널 복사"], ["Ctrl+Shift+V", "터미널 붙여넣기"],
  ["Ctrl+Shift+L", "파일 탐색 경로 이동"], ["Ctrl+Shift+S", "파일 저장"],
  ["Ctrl+Shift+Z", "다시 실행"], ["Ctrl+Shift+Insert", "붙여넣기"],
  ["Ctrl+Alt+F", "SQL 서식"], ["Ctrl+Alt+T", "전역 빠른 터미널"],
  ["Ctrl+Shift+Enter", "현재 SQL 문장 실행"], ["Ctrl+Enter", "SQL 실행"],
  ["Ctrl+Alt+Enter", "SQL 문서 실행"], ["F11", "전체 화면"],
  ["Ctrl+F3", "다음 일치 항목"], ["Ctrl+Shift+F3", "이전 일치 항목"], ["Ctrl+Shift+F10", "탭 관리"],
  ["Ctrl+F", "편집기 찾기"], ["Ctrl+H", "바꾸기"], ["Ctrl+S", "파일 저장"],
  ["Ctrl+C", "복사 또는 터미널 중단"], ["Ctrl+V", "붙여넣기"],
]);

// Do not take printable input, shell controls, AltGr, text editing, SQL run
// keys or Windows system combinations away from the focused application.
function supported(keys: string) {
  return !protectedKeys.has(keys) && /^(?:F1|Ctrl\+(?:Shift\+)?(?:Tab|\x60|[0-9]|F(?:[1-9]|1[0-2]))|Ctrl\+Shift\+[A-Z]|Alt\+[0-9])$/.test(keys);
}

export function shortcutProblem(bindings: ShortcutMap, action: ShortcutAction, keys: string) {
  if (!keys) return;
  const owner = actionIds.find(id => id !== action && bindings[id] === keys);
  if (owner) return shortcutActions[owner].title + "에서 사용 중입니다. 먼저 해당 단축키를 해제하세요.";
  const reserved = protectedKeys.get(keys);
  if (reserved) return reserved + "에 쓰는 키입니다. 다른 조합을 누르세요.";
  if (!supported(keys)) return "Ctrl+Shift+영문자, Ctrl+숫자, Alt+숫자 또는 Ctrl+기능 키를 사용하세요.";
}

type Stroke = Pick<KeyboardEvent, "code" | "key" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "isComposing" | "defaultPrevented" | "keyCode">;

export function shortcutKeys(event: Stroke) {
  if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || event.ctrlKey && event.metaKey) return "";
  const code = event.code;
  const key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit[0-9]$/.test(code) ? code.slice(5)
    : code === "Backquote" ? "\x60" : event.key?.length === 1 ? event.key.toUpperCase() : event.key;
  if (!key || /^(?:Control|Meta|Alt|Shift|AltGraph|Process|Dead|Unidentified)$/.test(key)) return "";
  return (event.ctrlKey || event.metaKey ? "Ctrl+" : "") + (event.altKey ? "Alt+" : "") +
    (event.shiftKey ? "Shift+" : "") + key;
}

export function shortcutFor(event: Stroke, bindings: ShortcutMap) {
  if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key !== "F1") return;
  const keys = shortcutKeys(event);
  if (!keys) return;
  const action = actionIds.find(id => bindings[id] === keys);
  // Retain the Command-key aliases on the two existing workspace dialogs.
  if (event.metaKey && action !== "palette" && action !== "quickConnect") return;
  return action;
}

export function shortcutAria(keys: string) {
  return keys ? keys.replace(/^Ctrl\+/, "Control+") : undefined;
}

export function shortcutTitle(title: string, keys: string) {
  return keys ? title + " (" + keys + ")" : title;
}

export function shortcutMatches(query: string, ...fields: (string | undefined)[]) {
  function normalize(text: string) {
    return text.normalize("NFKC").toLowerCase().replace(/control/g, "ctrl").replace(/\s*\+\s*/g, "+");
  }
  const haystack = normalize(fields.join(" "));
  return normalize(query).trim().split(/\s+/).every(term => haystack.includes(term));
}

function parseMap(value: unknown): ShortcutMap | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const bindings = { ...defaultShortcuts };
  for (const id of actionIds) {
    const field = Object.getOwnPropertyDescriptor(value, id);
    if (field) {
      if (typeof field.value !== "string") return null;
      bindings[id] = field.value;
    }
  }
  // Profiles saved before explorer search could already assign Ctrl+Shift+E.
  if (!Object.hasOwn(value, "explorerSearch") && actionIds.some(id =>
    id !== "explorerSearch" && bindings[id] === bindings.explorerSearch)) bindings.explorerSearch = "";
  return actionIds.some(id => shortcutProblem(bindings, id, bindings[id])) ? null : bindings;
}

export function readShortcuts(): ShortcutMap {
  try { return parseMap(JSON.parse(localStorage.getItem(storageKey) ?? "null")) ?? defaultShortcuts; }
  catch { return defaultShortcuts; }
}

export function saveShortcuts(value: ShortcutMap) {
  const bindings = parseMap(value);
  if (!bindings) return false;
  try {
    const changed = actionIds.filter(id => bindings[id] !== defaultShortcuts[id]);
    if (!changed.length) localStorage.removeItem(storageKey);
    else localStorage.setItem(storageKey, JSON.stringify(Object.fromEntries(changed.map(id => [id, bindings[id]]))));
    return true;
  } catch { return false; }
}

import { redactHistoryCommand } from "./terminalHistory";

export type ToolSelection = { revision: string; ids: string[] };
export type LocalOptions = {
  shell: "cmd" | "powershell" | "git-bash" | "wsl" | "custom";
  executable: string | null;
  distribution: string | null;
  directory: string | null;
  pathEntries: string[];
  environment: { name: string; value: string }[];
  tools?: ToolSelection;
};
export type LocalCatalog = { gitBash: string | null; wslDistributions: string[] };
export type ConfiguredLaunch = { kind: "configured"; shell: LocalOptions["shell"] };

export const localShellNames = {
  cmd: "CMD", powershell: "PowerShell", "git-bash": "Git Bash", wsl: "WSL", custom: "사용자 지정",
} as const;

export function emptyLocalOptions(shell: LocalOptions["shell"]): LocalOptions {
  return { shell, executable: null, distribution: null, directory: null, pathEntries: [], environment: [] };
}

const unsafeText = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd]/u;
const reservedFile = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/i;
const pathError = "C:\\작업처럼 드라이브에서 시작하는 절대 경로를 입력하세요.";

// Only drive mounts have a one-to-one mapping. Do not resolve current directories,
// shell metacharacters, network shares or a distro's private filesystem here.
function drivePath(value: string): string {
  if (typeof value !== "string" || !/^[a-z]:[\\/]/i.test(value) || unsafeText.test(value)) throw new Error(pathError);
  const pieces = value.slice(3).split(/[\\/]/);
  for (const [index, piece] of pieces.entries()) {
    if ((!piece && index !== pieces.length - 1) || /[<>:"|?*]|[. ]$/.test(piece) || reservedFile.test(piece)) {
      throw new Error("경로에 빈 폴더 이름, 상위 경로 또는 Windows에서 사용할 수 없는 이름이 있습니다.");
    }
  }
  return value[0].toUpperCase() + ":\\" + pieces.join("\\");
}

export function convertDrivePath(value: string, style: "git-bash" | "wsl"): string {
  if (style !== "git-bash" && style !== "wsl") throw new Error("변환할 셸을 선택하세요.");
  if (value.startsWith("/")) {
    const prefix = style === "wsl" ? /^\/mnt\/([a-z])(?:\/|$)/ : /^\/([a-z])(?:\/|$)/;
    const match = prefix.exec(value);
    if (!match || value.includes("\\")) {
      throw new Error(style === "wsl" ? "/mnt/c/작업처럼 WSL 드라이브 경로를 입력하세요."
        : "/c/작업처럼 Git Bash 드라이브 경로를 입력하세요.");
    }
    return drivePath(match[1] + ":/" + value.slice(match[0].length));
  }
  const path = drivePath(value);
  return (style === "wsl" ? "/mnt/" : "/") + path[0].toLowerCase() + path.slice(2).replaceAll("\\", "/");
}

export function validateLocalOptions(input: LocalOptions): LocalOptions {
  try {
    const { shell, distribution, environment, pathEntries } = input;
    if (!Object.hasOwn(localShellNames, shell)) throw new Error("로컬 셸을 선택하세요.");
    const directory = input.directory ? drivePath(input.directory) : null;
    if (shell === "wsl") {
      if (!distribution || distribution !== distribution.trim() || unsafeText.test(distribution) || distribution.startsWith("-")) {
        throw new Error("설치된 WSL 배포판을 선택하세요.");
      }
      if (environment.length || pathEntries.length) throw new Error("WSL은 배포판의 환경 변수와 PATH를 사용합니다.");
    } else if (distribution) throw new Error("셸과 배포판 설정이 일치하지 않습니다.");
    const executable = input.executable ? drivePath(input.executable) : null;
    if (shell === "custom" && (!executable || !/\.exe$/i.test(executable))) {
      throw new Error("이 PC에 설치된 셸 실행 파일(.exe)을 선택하세요.");
    }
    if (executable && shell !== "custom" && shell !== "git-bash") throw new Error("선택한 셸의 실행 파일을 확인하세요.");
    if (pathEntries.length > 32 || environment.length > 64) {
      throw new Error("PATH 폴더는 최대 32개, 환경 변수는 최대 64개까지 지정하세요.");
    }
    const paths = new Set<string>();
    const pathList = pathEntries.map(value => {
      const path = drivePath(value);
      const key = path.toLowerCase().replace(/\\$/, "");
      if (paths.has(key)) throw new Error("PATH에 같은 폴더가 두 번 있습니다.");
      if (path.includes(";")) throw new Error("PATH 폴더에는 세미콜론을 사용할 수 없습니다.");
      paths.add(key);
      return path;
    });
    const names = new Set<string>();
    const variables = environment.map(({ name, value }) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
        throw new Error("환경 변수 이름은 영문 또는 밑줄로 시작하고 영문·숫자·밑줄을 사용해 64자 이내로 입력하세요.");
      }
      const key = name.toUpperCase();
      if (names.has(key)) throw new Error("같은 이름의 환경 변수가 있습니다. 대소문자는 구분하지 않습니다.");
      if (key === "PATH") throw new Error("PATH는 폴더 목록에서 지정하세요.");
      if (typeof value !== "string" || unsafeText.test(value) || new TextEncoder().encode(value).length > 4095) {
        throw new Error("환경 변수 값은 제어 문자 없이 4,095바이트 이내로 입력하세요.");
      }
      if (redactHistoryCommand(name + "=", false) === null || redactHistoryCommand(value.trim(), false) === null) {
        throw new Error("암호나 토큰으로 보이는 환경 변수는 전달할 수 없습니다.");
      }
      names.add(key);
      return { name, value };
    });
    const checked: LocalOptions = { shell, executable, distribution: distribution || null, directory, environment: variables, pathEntries: pathList };
    if (input.tools) {
      const { revision, ids } = input.tools;
      if (shell === "wsl" || shell === "custom" || !/^[a-f0-9]{64}$/.test(revision) ||
          !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
          ids.some(id => typeof id !== "string" || !/^[a-z][a-z0-9_-]{0,47}$/.test(id))) {
        throw new Error("이 탭에서 사용할 도구 패키지를 다시 선택하세요.");
      }
      checked.tools = { revision, ids: [...ids] };
    }
    return checked;
  } finally {
    /(?:)/.test("");
  }
}

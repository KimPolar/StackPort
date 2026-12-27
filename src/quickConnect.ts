type SqlKind = "postgres" | "mysql" | "sqlServer";
type NetworkKind = "ssh" | "sftp" | "ftp" | "rdp" | SqlKind | "redis" | "mongo" | "oracle" | "snowflake";
export type NetworkAddress = { host: string; port: number; username: string };
export type QuickSftpTarget = NetworkAddress & { kind: "sftp"; path: string };
export type FtpSecurity = "ftp" | "explicit_tls" | "implicit_tls";
export type QuickFtpTarget = NetworkAddress & { kind: "ftp"; path: string; security: FtpSecurity };
export type QuickTarget = (NetworkAddress & { kind: "ssh" }) | (NetworkAddress & { kind: "rdp" })
  | QuickSftpTarget | QuickFtpTarget
  | (NetworkAddress & { kind: SqlKind; database: string })
  | (NetworkAddress & { kind: "oracle"; service: string; transport?: "tcp" | "tcps" })
  | (NetworkAddress & { kind: "redis"; database: number | null; tls?: boolean })
  | { kind: "mongo"; uri: string; username: string }
  | { kind: "snowflake"; host: string; database: string }
  | { kind: "sqlite"; path: string; name: string };
export type QuickDatabaseTarget = Exclude<QuickTarget, { kind: "ssh" | "sftp" | "ftp" | "rdp" | "sqlite" }>;

const schemes = new Map<string, NetworkKind>([
  ["ssh", "ssh"], ["sftp", "sftp"], ["rdp", "rdp"], ["postgres", "postgres"], ["postgresql", "postgres"],
  ["ftp", "ftp"], ["ftpes", "ftp"], ["ftps", "ftp"],
  ["mysql", "mysql"], ["mariadb", "mysql"], ["sqlserver", "sqlServer"], ["mssql", "sqlServer"],
  ["redis", "redis"], ["rediss", "redis"], ["mongodb", "mongo"], ["mongodb+srv", "mongo"],
  ["oracle", "oracle"], ["oracle+tcp", "oracle"], ["oracle+tcps", "oracle"], ["snowflake", "snowflake"],
]);
export const defaultPorts = { ssh: 22, sftp: 22, rdp: 3389, postgres: 5432, mysql: 3306, sqlServer: 1433,
  redis: 6379, mongo: 27017, oracle: 2484, snowflake: 443 };
const inferredPorts = new Map<number, Exclude<NetworkKind, "sftp" | "ftp">>([
  [3389, "rdp"], [5432, "postgres"], [3306, "mysql"], [1433, "sqlServer"], [6379, "redis"],
  [27017, "mongo"], [1521, "oracle"], [2484, "oracle"],
]);
const controls = /[\u0000-\u001f\u007f]/;
const sshUsername = /^[a-z0-9_.][a-z0-9._-]{0,127}$/i;
const snowflakeSuffix = ".snowflakecomputing.com";

function component(value: string) {
  try {
    const decoded = decodeURIComponent(value);
    if (!controls.test(decoded)) return decoded;
  } catch {
    // Malformed percent escapes are invalid in a connection address.
  }
  throw new Error("주소의 문자 인코딩을 확인하세요.");
}

function networkHost(value: string) {
  if (value.includes(":")) {
    try {
      return new URL(`http://[${value}]`).hostname.slice(1, -1);
    } catch {
      throw new Error("IPv6 주소 형식을 확인하세요.");
    }
  }
  const labels = value.replace(/\.$/, "").split(".");
  if (value.length > 253 || labels.some(label => !/^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error("호스트 이름 또는 IP 주소를 확인하세요.");
  }
  if (/^[\d.]+$/.test(value) && (labels.length !== 4 || labels.some(label => !/^(0|[1-9]\d{0,2})$/.test(label) || Number(label) > 255))) {
    throw new Error("IPv4 주소는 0부터 255까지의 숫자 네 부분으로 입력하세요.");
  }
  return value.toLowerCase();
}

function parseEndpoint(endpoint: string, allowBareIpv6: boolean) {
  const hostPort = /^(?:\[([^\]]+)\]|([^:[\]]+))(?::(\d+))?$/.exec(endpoint);
  const bareIpv6 = allowBareIpv6 && !endpoint.startsWith("[") && endpoint.split(":").length > 2;
  if (!hostPort && !bareIpv6) throw new Error("호스트와 포트를 확인하세요. IPv6에 포트를 붙일 때는 [주소]:포트를 사용하세요.");
  if (hostPort?.[1] && !hostPort[1].includes(":")) throw new Error("대괄호 안에는 IPv6 주소를 입력하세요.");
  const host = networkHost(hostPort?.[1] ?? hostPort?.[2] ?? endpoint);
  const port = hostPort?.[3] === undefined ? null : Number(hostPort[3]);
  if (port !== null && (port < 1 || port > 65535)) throw new Error("포트는 1부터 65535까지 입력하세요.");
  return { host, port };
}

function mongoTarget(protocol: "mongodb" | "mongodb+srv", endpoints: string, database: string, username: string): QuickTarget {
  if (new TextEncoder().encode(database).length > 63 || /[/\\. "$*<>:|?]/.test(database)) {
    throw new Error("MongoDB 데이터베이스 이름을 확인하세요.");
  }
  const hosts = endpoints.split(",").map(endpoint => parseEndpoint(endpoint, false));
  if (protocol === "mongodb+srv") {
    const first = hosts[0];
    if (hosts.length !== 1 || first.port !== null || !first.host.includes(".") || /^[\d.]+$/.test(first.host)) {
      throw new Error("MongoDB SRV 주소에는 포트 없이 DNS 호스트 이름 하나를 입력하세요.");
    }
  }
  const authority = protocol === "mongodb+srv" ? hosts[0].host :
    hosts.map(({ host, port }) => networkAddressText({ host, port: port ?? defaultPorts.mongo })).join(",");
  return { kind: "mongo", username, uri: `${protocol}://${authority}${database ? "/" + encodeURIComponent(database) : ""}` };
}

export function parseQuickTarget(input: string): QuickTarget {
  const text = input.trim();
  if (!text || controls.test(text)) throw new Error("연결 주소를 한 줄로 입력하세요.");
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(text);
  const protocol = scheme?.[1].toLowerCase();
  const sqliteUrl = protocol === "sqlite";
  if (sqliteUrl || /^[a-z]:[\\/]|^\/(?!\/)/i.test(text)) {
    const raw = sqliteUrl ? text.slice("sqlite://".length) : text;
    if (sqliteUrl && (!raw.startsWith("/") || /[?#]/.test(raw))) throw new Error("sqlite:/// 뒤에 SQLite 파일의 절대 경로를 입력하세요.");
    let path = sqliteUrl ? component(raw).replace(/^\/(?=[a-z]:\/)/i, "") : raw;
    if (/^[a-z]:\//i.test(path)) path = path.replaceAll("/", "\\");
    const name = path.split(/[\\/]/).at(-1);
    if (!name || name === "." || name === ".." || (sqliteUrl && path.startsWith("//"))) {
      throw new Error("SQLite 파일의 절대 경로를 입력하세요.");
    }
    return { kind: "sqlite", path, name };
  }
  const explicit = protocol ? schemes.get(protocol) : undefined;
  if (protocol && !explicit) throw new Error("지원 주소 형식에서 연결 방식과 주소를 확인하세요.");
  const address = scheme ? text.slice(scheme[0].length) : text;
  if (/[?#\\\s]/.test(address)) throw new Error("주소에서 공백, URL 옵션 또는 조각을 제거하세요.");
  const slash = address.indexOf("/");
  const authority = slash < 0 ? address : address.slice(0, slash);
  const path = slash < 0 ? "" : address.slice(slash + 1);
  const at = authority.indexOf("@");
  const user = at < 0 ? "" : authority.slice(0, at);
  const endpoint = at < 0 ? authority : authority.slice(at + 1);
  if (at >= 0 && (!user || user.includes(":") || endpoint.includes("@"))) {
    throw new Error("주소에는 사용자 이름만 넣으세요. 암호는 연결 화면에서 입력합니다.");
  }
  const username = component(user);
  if (username.includes(":")) throw new Error("암호 없이 사용자 이름만 입력하세요.");
  if (explicit === "sftp") {
    if (username && !sshUsername.test(username)) {
      throw new Error("SSH 사용자 이름에는 영문, 숫자, 점, 밑줄, 하이픈을 사용하세요.");
    }
    const { host, port } = parseEndpoint(endpoint, false);
    return { kind: "sftp", host, port: port ?? defaultPorts.sftp, username, path: slash < 0 ? "" : component("/" + path) };
  }
  if (explicit === "ftp") {
    const { host, port } = parseEndpoint(endpoint, false);
    const security = protocol === "ftps" ? "implicit_tls" : protocol === "ftpes" ? "explicit_tls" : "ftp";
    return { kind: "ftp", host, port: port ?? (security === "implicit_tls" ? 990 : 21), username, security,
      path: slash < 0 ? "" : component("/" + path) };
  }
  if (path.includes("/")) throw new Error("주소 경로에는 데이터베이스 이름 또는 서비스 하나를 입력하세요.");
  const database = component(path);
  if (protocol === "mongodb" || protocol === "mongodb+srv") return mongoTarget(protocol, endpoint, database, username);
  const { host, port } = parseEndpoint(endpoint, !scheme);
  const snowflakeHost = (port === null || port === 443) && host.replace(/\.$/, "").endsWith(snowflakeSuffix);
  const kind = explicit ?? (snowflakeHost ? "snowflake" : inferredPorts.get(port ?? 0) ?? "ssh");
  const target = { host, port: port ?? defaultPorts[kind], username };

  switch (kind) {
    case "ssh":
    case "rdp":
      if (database) throw new Error("SSH·RDP 주소에는 호스트와 포트만 입력하세요.");
      if (kind === "ssh" && username && !sshUsername.test(username)) {
        throw new Error("SSH 사용자 이름에는 영문, 숫자, 점, 밑줄, 하이픈을 사용하세요.");
      }
      return { kind, ...target };
    case "redis":
      if (database && (!/^\d+$/.test(database) || Number(database) > 0xffffffff)) {
        throw new Error("Redis 데이터베이스 번호는 0부터 4294967295까지 입력하세요.");
      }
      return { kind, ...target, database: database ? Number(database) : null,
        tls: protocol === "rediss" ? true : protocol === "redis" ? false : undefined };
    case "oracle": {
      const transport = protocol === "oracle+tcp" ? "tcp" : protocol === "oracle+tcps" ? "tcps" : undefined;
      return { kind, ...target, port: port ?? (transport === "tcp" ? 1521 : defaultPorts.oracle), service: database, transport };
    }
    case "mongo":
      return mongoTarget("mongodb", networkAddressText(target), database, username);
    case "snowflake": {
      if (username || target.port !== 443 || host.includes(":") || /^[\d.]+$/.test(host)) {
        throw new Error("Snowflake 계정 주소와 선택적 데이터베이스 이름을 입력하세요. 토큰은 연결 창에서 입력합니다.");
      }
      const account = host.replace(/\.$/, "").replaceAll("_", "-");
      const accountHost = account.endsWith(snowflakeSuffix) ? account : account + snowflakeSuffix;
      networkHost(accountHost);
      return { kind, host: accountHost, database };
    }
    default:
      return { kind, ...target, database };
  }
}

export function networkAddressText({ host, port }: Pick<NetworkAddress, "host" | "port">) {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

export function matchesNetworkAddress(target: NetworkAddress, saved: Omit<NetworkAddress, "username"> & { username: string | null }) {
  return target.port === saved.port && (!target.username || target.username === saved.username)
    && target.host === (saved.host.includes(":") ? networkHost(saved.host) : saved.host.toLowerCase());
}

export function matchesMongoAddress(target: Extract<QuickTarget, { kind: "mongo" }>, saved: { uri: string; username: string | null }) {
  if (target.username && target.username !== saved.username) return false;
  try {
    const parsed = parseQuickTarget(saved.uri.split("?", 1)[0]);
    if (parsed.kind !== "mongo") return false;
    const [protocol, address] = target.uri.split("://");
    const [savedProtocol, savedAddress] = parsed.uri.split("://");
    const [hosts, database] = address.split("/");
    const [savedHosts, savedDatabase] = savedAddress.split("/");
    return protocol === savedProtocol && hosts === savedHosts && (!database || database === savedDatabase);
  } catch {
    return false;
  }
}

export function quickTargetAddress(target: QuickTarget) {
  if (target.kind === "sqlite") return target.path;
  if (target.kind === "mongo") return target.uri + (target.username ? ` · ${target.username}` : "");
  if (target.kind === "snowflake") return target.host + (target.database ? `/${target.database}` : "");
  const address = (target.username ? `${target.username}@` : "") + networkAddressText(target);
  if (target.kind === "sftp" || target.kind === "ftp") return address + target.path;
  const location = "service" in target ? target.service : "database" in target ? target.database : "";
  return address + (location !== null && location !== "" ? `/${location}` : "");
}

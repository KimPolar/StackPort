import type { NetworkAddress } from "./quickConnect";

export type SshProfile = {
  id: string;
  project_id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  environment: "DEV" | "STAGING" | "PROD";
  revision: number;
};

export type SshOpenRequest = ({ profile: SshProfile } | { target: NetworkAddress } |
  { group: { projectId: string; profiles: SshProfile[] } }) & { sequence: number };

export function resolveSshRoute(profiles: SshProfile[], targetId: string, hopIds: string[]) {
  const profile = profiles.find(item => item.id === targetId);
  if (!profile) throw new Error("저장된 SSH 연결을 찾을 수 없습니다.");
  const endpoints = [profile, ...hopIds.map(id => profiles.find(item => item.id === id))];
  if (endpoints.some(item => !item) || new Set(endpoints.map(item => `${item?.host}:${item?.port}`)).size !== endpoints.length) {
    throw new Error("이전 경유 연결을 사용할 수 없습니다. 저장된 연결에서 경유 서버를 다시 선택하세요.");
  }
  return profile;
}

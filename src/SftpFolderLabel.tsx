import type { RemoteFolder } from "./sftpPair";

export function SftpFolderLabel({ folder }: { folder: RemoteFolder }) {
  return <span className="sftp-folder-label">
    <span>
      {folder.environment && <span className={`environment ${folder.environment.toLowerCase()}`}>{folder.environment}</span>}
      <strong>{folder.label}</strong>
    </span>
    {folder.endpoint && <span>{folder.endpoint}</span>}
  </span>;
}

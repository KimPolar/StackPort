import { formatBackupTime } from "./BackupPlanDialog";
import { displayFilePath } from "./fileBrowse";

export type BackupBatchPreview = {
  name: string;
  previewed_at: number;
  requires_production_confirmation: boolean;
  max_parallelism: number;
  workspace_limit: number;
  effective_parallelism: number;
  retry_failed_steps: boolean;
  steps: {
    profile_id: string; plan_revision: number; profile_name: string; project_name: string;
    engine: string; environment: string; depends_on: string[]; on_failure_of: string[];
    requires_desktop_tunnel: boolean; timeout_seconds: number; server_destination: boolean;
    retry_limit: number; retry_delay_minutes: number;
    destination_example: string; prefix_from_run: string | null;
  }[];
};

export function BackupBatchPreviewPanel({ preview }: { preview: BackupBatchPreview }) {
  const planNames = new Map(preview.steps.map(step => [step.profile_id, step.profile_name]));
  const label = (id: string) => planNames.get(id) ?? id;
  return <section className="backup-history-detail" aria-labelledby="batch-preview-heading">
    <h3 id="batch-preview-heading">배치 실행 미리보기</h3>
    <p className="form-note" role="status">{preview.name} · {preview.steps.length}개 계획 · 동시 실행 최대 {preview.effective_parallelism}개
      {preview.max_parallelism > preview.workspace_limit && ` (배치 설정 ${preview.max_parallelism}개, 작업 공간 한도 ${preview.workspace_limit}개)`}</p>
    <p className="form-note">{formatBackupTime(preview.previewed_at)} 기준입니다. 실제 파일 이름의 시각과 실행 ID는 배치가 시작된 뒤 정해집니다.
      {preview.requires_production_confirmation && " 실행할 때 운영 환경 확인이 필요합니다."}</p>
    <ol className="audit-list">
      {preview.steps.map(step => <li key={step.profile_id} className="backup-history-entry">
        <div><strong>{step.profile_name}</strong><p>{step.project_name} · {step.engine} · {step.environment} · 버전 {step.plan_revision}</p></div>
        <p>{step.depends_on.length > 0 && `성공 후 실행 · ${step.depends_on.map(label).join(", ")}`}
          {step.depends_on.length > 0 && step.on_failure_of.length > 0 && " · "}
          {step.on_failure_of.length > 0 && `실패 시 실행 · ${step.on_failure_of.map(label).join(", ")}`}
          {step.depends_on.length === 0 && step.on_failure_of.length === 0 && "선행 조건 없음"}
          {step.requires_desktop_tunnel && " · 데스크톱 SSH 터널 필요"}
          {step.timeout_seconds > 0 && ` · 최대 ${step.timeout_seconds}초`}
          {preview.retry_failed_steps && (step.retry_limit > 0
            ? ` · 재시도 최대 ${step.retry_limit}회, ${step.retry_delay_minutes}분 간격` : " · 재시도 없음")}</p>
        <p className="form-note">{step.server_destination ? "서버 저장 경로 예시" : "로컬 저장 경로 예시"}
          {step.prefix_from_run && ` · ${label(step.prefix_from_run)} 실행 ID가 접두어로 적용됩니다.`}</p>
        <code>{displayFilePath(step.destination_example)}</code>
      </li>)}
    </ol>
  </section>;
}

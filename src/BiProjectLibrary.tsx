import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { SqlParameterFields, type SqlParameter, type SqlParameterValue } from "./SqlParameterFields";
import { sqliteStatCell } from "./gridStatistics";
import { BiLibrary } from "./BiLibrary";
import BiDashboard from "./BiDashboard";
import { snapshot, type BiSource } from "./biData";
import { classifyReply, DatasetFlight, interruption, type Reading } from "./biRefresh";
import { restoreLayout } from "./biLayout";
import { queryDataset, readMasks, runDashboard, type BiProject, type DashboardProfile, type SavedDashboard } from "./biStorage";

type Review = { saved: SavedDashboard; profile: DashboardProfile; label: string };

export default function BiProjectLibrary({ project, close }: { project: BiProject; close: () => void }) {
  const [review, setReview] = useState<Review>();
  const [parameters, setParameters] = useState<SqlParameter[]>();
  const [source, setSource] = useState<BiSource>();
  const [opening, setOpening] = useState<Reading>();
  // After mount, the dashboard owns the snapshot. Keep no extra reference
  // to the original query result after later refreshes replace it.
  useEffect(() => { if (source) setOpening(undefined); }, [source]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [flight] = useState(() => new DatasetFlight());
  const [cancelling, setCancelling] = useState(false);
  const projectId = project.id;

  useEffect(() => () => flight.dispose(), [flight]);

  async function choose(saved: SavedDashboard) {
    const ref = saved.source;
    if (ref.kind === "result") throw new Error("결과 표에서 이 구성을 적용하세요.");
    const profiles = await invoke<DashboardProfile[]>("list_profiles", { projectId });
    const profile = profiles.find(item => item.id === ref.profile_id && item.project_id === projectId);
    if (!profile) throw new Error("이 프로젝트에서 원본 연결을 찾을 수 없습니다. 다른 결과 표에 구성을 적용할 수 있습니다.");
    let label: string;
    if (ref.kind === "sqlite_template") {
      const templates = await invoke<{ id: string; name: string; revision: number }[]>("list_sql_templates", { projectId });
      const template = templates.find(item => item.id === ref.template_id && item.revision === ref.template_revision);
      if (!template) throw new Error("SQL 템플릿이 변경되었거나 삭제되었습니다. 새 결과 표에서 구성을 적용하세요.");
      label = "SQL 템플릿 · " + template.name + " · v" + template.revision;
    } else label = "테이블 또는 뷰 · " + ref.object;
    setError("");
    setReview({ saved, profile, label });
  }

  function run(review: Review, values?: SqlParameterValue[]) {
    if (flight.busy) return;
    setBusy(true);
    setError("");
    return flight.run(signal => openSource(signal, review, values));
  }

  async function openSource(signal: AbortSignal, { saved, profile, label }: Review, values?: SqlParameterValue[]) {
    let received = false;
    try {
      const request = { projectId, profile, id: saved.id, revision: saved.revision, parameters: values };
      const masks = await readMasks();
      if (!flight.owns(signal)) return;
      if (signal.aborted) {
        setError("조회 시작 전에 취소했습니다.");
        return;
      }
      const start = performance.now();
      const reply = await queryDataset(signal, token => runDashboard(token, request));
      if (!flight.owns(signal)) return;
      received = true;
      const status = classifyReply(reply.status, signal.aborted);
      if (status !== "completed" && status !== "failed") {
        setError(interruption[status]);
        return;
      }
      if (reply.status === "parameters_required") {
        setParameters(reply.parameters);
        return;
      }
      if (reply.status !== "completed") return;
      const page = reply.result;
      if (page.has_more || page.page !== 0) throw new Error("전체 조회 결과가 필요합니다.");
      const loaded = { title: [profile.name, profile.environment, label].join(" · "), columns: page.columns,
        count: page.rows.length, masked: page.masked_columns };
      const data = snapshot({ ...loaded, read: (row, col) => sqliteStatCell(page.rows[row][col]) }, "dataset", masks);
      const measured = performance.now();
      const initial = { saved, ...await restoreLayout(saved.layout, data.columns, masks) };
      if (!flight.owns(signal)) return;
      if (signal.aborted) {
        setError(interruption.discarded);
        return;
      }
      setOpening({ data, measured, attempt: { at: data.captured, trigger: "open", status: "completed",
        duration: Math.round(measured - start), metrics: page.metrics } });
      setSource({ ...loaded, linked: { request, initial, masks } });
      setReview(undefined);
      setParameters(undefined);
    } catch (reason) {
      if (flight.owns(signal)) setError(signal.aborted ? received ? interruption.discarded : interruption.unknown
        : reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (flight.owns(signal)) {
        setCancelling(false);
        setBusy(false);
      }
    }
  }

  function back() {
    setError("");
    setParameters(undefined);
    setReview(undefined);
  }
  function cancel() {
    if (flight.busy) {
      setCancelling(true);
      flight.cancel();
    }
  }
  if (source) return <BiDashboard source={source} opening={opening} close={close} />;
  return <>
    <BiLibrary projectId={projectId} projectName={project.name} mode="open" close={close} choose={choose} />
    {review && !parameters && <Dialog title="대시보드 원본 확인" className="bi-reopen" onClose={back} busy={busy}>
      <div className="bi-confirm">
        <strong>{review.saved.name} · v{review.saved.revision}</strong>
        <p>{review.profile.name} · {review.profile.environment}</p>
        <p>{review.label}</p>
        <p className="form-note">{review.profile.path}</p>
        <p className="form-note">읽기 전용으로 전체 결과를 조회합니다. 공통 필터 값은 다시 선택하세요. 자동 갱신은 꺼진 상태로 시작합니다.</p>
        {error && <p className="form-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary small" disabled={cancelling} onClick={busy ? cancel : back}>
            {busy ? cancelling ? "중단 요청 중" : "조회 중단" : "취소"}</button>
          <button type="button" className="primary small" disabled={busy} onClick={() => void run(review)}>조회 후 열기</button>
        </div>
      </div>
    </Dialog>}
    {review && parameters && <Dialog title="대시보드 매개변수" className="bi-parameters" onClose={back} busy={busy}>
      {error && <p className="bi-notice form-error" role="alert">{error}</p>}
      <fieldset disabled={busy}>
        <SqlParameterFields parameters={parameters} dismiss={back} submit={values => void run(review, values)} />
      </fieldset>
      {busy && <div className="bi-confirm bi-inline">
        <span role="status">{cancelling ? "조회 중단 여부를 확인하고 있습니다." : "입력한 조건으로 조회 중입니다."}</span>
        <button type="button" className="secondary small" disabled={cancelling} onClick={cancel}>{cancelling ? "중단 요청 중" : "조회 중단"}</button>
      </div>}
    </Dialog>}
  </>;
}

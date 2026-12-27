import { useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, Download, FolderOpen } from "lucide-react";
import { Dialog } from "./Dialog";
import type { ExportReport } from "./ResultExportDialog";
import type { Rollup, Point } from "./biAggregate";
import { paired, statistical, type ChartKind } from "./biKinds";
import { plotNodes } from "./biScene";

type Summary = { kind: ChartKind; dimension: string | null; axis: string | null; measure: string | null; rollup: Rollup; groups: Point[] };
export type ExportChart = { title: string; subtitle: string; total: string; svg: SVGSVGElement; summary: Summary };
export type BiExportRequest = { name: string; charts: ExportChart[]; scope: string; captured: string; dark: boolean; dashboard: boolean };

function caption(request: BiExportRequest) {
  return request.scope + " · " + request.captured;
}

function saveSummary(destination: string, format: "csv" | "xlsx", { kind, dimension, axis, measure, rollup, groups }: Summary) {
  if (paired(kind) || statistical(kind)) {
    const rows = groups.map(({ label, value, rows, approximate, x, y, box }) => {
      const { outlierValues: _points, ...stats } = box ?? {};
      return { label, value, count: rows.length, approximate, x, y, box: box && stats };
    });
    return invoke<ExportReport>("save_analysis_" + format, { destination, input: { kind, dimension, axis, measure, rollup, rows } });
  }
  const rows = groups.map(point => [point.label, point.value, point.rows.length, point.approximate]);
  return invoke<ExportReport>("save_chart_" + format, { destination, dimension, measure, rollup, rows });
}

function imageUrl(chart: ExportChart) {
  const svg = chart.svg.cloneNode(true) as SVGSVGElement;
  svg.style.removeProperty("height");
  svg.setAttribute("width", "1120");
  svg.setAttribute("height", "560");
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
}

async function drawChart(canvas: CanvasRenderingContext2D, chart: ExportChart, x: number, y: number, dark: boolean) {
  const image = new Image();
  image.src = imageUrl(chart);
  await image.decode();
  canvas.fillStyle = dark ? "#202b29" : "#fff";
  canvas.fillRect(x, y, 560, 344);
  canvas.drawImage(image, x, y + 64, 560, 280);
  canvas.fillStyle = dark ? "#edf5f0" : "#213733";
  canvas.font = 'bold 17px "Malgun Gothic", sans-serif';
  canvas.fillText(chart.title, x + 18, y + 26, 524);
  canvas.font = '13px "Malgun Gothic", sans-serif';
  canvas.fillText(chart.subtitle, x + 18, y + 50, 524);
}

async function encodeDashboard(request: BiExportRequest) {
  const { charts, dark } = request;
  const canvas = document.createElement("canvas");
  const columns = Math.min(charts.length, 2);
  canvas.width = (columns * 576 + 16) * 2;
  canvas.height = (Math.ceil(charts.length / columns) * 360 + 48) * 2;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("차트를 이미지로 변환할 수 없습니다.");
  ctx.scale(2, 2);
  ctx.fillStyle = dark ? "#16211f" : "#eef4f1";
  ctx.fillRect(0, 0, canvas.width / 2, canvas.height / 2);
  ctx.font = '14px "Malgun Gothic", sans-serif';
  ctx.fillStyle = dark ? "#d9eeea" : "#33544b";
  ctx.fillText(caption(request), 16, 29, canvas.width / 2 - 32);
  for (const [index, chart] of charts.entries()) {
    await drawChart(ctx, chart, 16 + (index % columns) * 576, 48 + Math.floor(index / columns) * 360, dark);
  }
  return canvas.toDataURL("image/png").split(",")[1];
}

export function BiExport({ request, close }: { request: BiExportRequest; close: () => void }) {
  const { charts, dashboard } = request;
  const { summary, title } = charts[0];
  const previews = useMemo(() => charts.map(imageUrl), [charts]);
  const drawable = charts.every(chart => !chart.svg.dataset.chartError);
  const [format, setFormat] = useState(dashboard || drawable || !summary.groups.length ? "png" : "csv");
  const label = format.toUpperCase();
  const table = format === "csv" || format === "xlsx";
  const canSave = table ? !!summary.groups.length : drawable;
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");

  function edit(value: string) { setDestination(value); setResult(""); setError(""); }
  async function run(choose: boolean) {
    if (pending.current || (!choose && (!canSave || result || !destination.trim()))) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (choose) {
        const path = await invoke<string | null>("choose_chart_export_path", { format, dashboard });
        if (path) edit(path);
      } else if (format === "png") {
        const png = await encodeDashboard(request);
        await invoke("export_diagram_png", { destination, png });
        setResult("PNG 저장 완료");
      } else if (format === "csv" || format === "xlsx") {
        const report = await saveSummary(destination, format, summary);
        setResult(label + " 저장 완료 · " + report.rows + "행" +
          (report.protected_fields ? " · 수식 보호 " + report.protected_fields + "개" : "") +
          (report.masked_fields ? " · 마스킹 " + report.masked_fields + "개" : ""));
      } else {
        const artwork = {
          name: request.name, caption: caption(request), dark: request.dark,
          charts: charts.map(({ title, subtitle, total, summary, svg }) => ({
            title, subtitle, total, nodes: plotNodes(svg),
            columns: [summary.dimension, summary.axis, summary.measure].filter(name => name !== null),
          })),
        };
        await invoke("export_bi_artwork", { destination, format, artwork });
        setResult(label + " 저장 완료");
      }
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title={dashboard ? "대시보드 내보내기" : "차트 내보내기"} className="bi-export" busy={busy} onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void run(false); }}>
      <div className="bi-export-summary">
        <div className="bi-export-preview" aria-hidden style={{ gridTemplateColumns: "repeat(" + Math.min(2, charts.length) + ", 1fr)" }}>
          {previews.map((url, i) => <img src={url} key={i} alt="" />)}
        </div>
        <div>
          <strong>{dashboard ? request.name + " · 차트 " + charts.length + "개" : title}</strong>
          <p className="form-note">{request.scope}<br />{request.captured}</p>
        </div>
      </div>
      <label className="field">파일 형식
        <select aria-label="파일 형식" disabled={busy} value={format} onChange={event => { setFormat(event.target.value); edit(""); }}>
          <option value="png" disabled={!drawable}>PNG 이미지</option>
          {dashboard ? <option value="pdf" disabled={!drawable}>PDF 문서</option> : <>
            <option value="svg" disabled={!drawable}>SVG 벡터 이미지</option>
            <option value="csv" disabled={!summary.groups.length}>CSV 집계표</option>
            <option value="xlsx" disabled={!summary.groups.length}>Excel 집계표 (.xlsx)</option>
          </>}
        </select>
        <span className="form-note">{table
          ? "표시된 그룹 " + summary.groups.length + "개의 집계값을 저장합니다. " + (format === "csv"
            ? "수식으로 읽힐 수 있는 텍스트 앞에 작은따옴표를 붙입니다." : "15자리를 넘는 숫자는 텍스트로 보존합니다.")
          : format === "pdf" ? "A4 가로 " + Math.ceil(charts.length / 4) + "쪽 · 한 쪽에 차트를 최대 4개씩 배치합니다."
          : format === "svg" ? "확대해도 선명한 벡터 이미지로 저장합니다."
          : "현재 표시된 " + (dashboard ? "차트를 한 장의 이미지" : "차트를 이미지") + "로 저장합니다."}</span>
      </label>
      <div className="field">
        <label htmlFor="bi-export-path">새 {label} 파일 경로</label>
        <span className="file-input">
          <input id="bi-export-path" value={destination} placeholder="저장할 파일을 선택하거나 경로 입력" required disabled={busy} onChange={event => edit(event.target.value)} />
          <button className="secondary small" aria-label="저장 경로 선택" type="button" disabled={busy} onClick={() => void run(true)}>
            <FolderOpen size={15} aria-hidden /> <span>찾아보기</span>
          </button>
        </span>
      </div>
      {!canSave && <p role="alert" className="form-error">데이터가 없거나 그릴 수 없는 차트가 있습니다.</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {result ? <p role="status"><CheckCircle2 size={15} aria-hidden /> {result}</p>
        : <p className="form-note">그룹 이름과 값에 민감한 정보가 없는지 확인하세요.</p>}
      <div className="dialog-actions">
        <button className="secondary small" type="button" disabled={busy} onClick={close}>{result ? "완료" : "취소"}</button>
        {!result && <button className="primary small" disabled={busy || !destination.trim() || !canSave}>
          <Download size={15} aria-hidden /> {label} 저장</button>}
      </div>
    </form>
  </Dialog>;
}

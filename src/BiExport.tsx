import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { FolderOpen } from "lucide-react";
import { Dialog } from "./Dialog";
import type { ExportReport } from "./ResultExportDialog";
import type { Rollup, Point } from "./biAggregate";
import { paired, statistical, type ChartKind } from "./biKinds";

type Summary = { kind: ChartKind; dimension: string | null; axis: string | null; measure: string | null; rollup: Rollup; groups: Point[] };
export type ExportChart = { title: string; subtitle: string; svg: SVGSVGElement; summary: Summary };
export type BiExportRequest = { charts: ExportChart[]; caption: string; dark: boolean; dashboard: boolean };

function saveSummary(destination: string, { kind, dimension, axis, measure, rollup, groups }: Summary) {
  if (paired(kind) || statistical(kind)) {
    const rows = groups.map(({ label, value, rows, approximate, x, y, box }) => {
      const { outlierValues: _points, ...stats } = box ?? {};
      return { label, value, count: rows.length, approximate, x, y, box: box && stats };
    });
    return invoke<ExportReport>("save_analysis_csv", { destination, input: { kind, dimension, axis, measure, rollup, rows } });
  }
  const rows = groups.map(point => [point.label, point.value, point.rows.length, point.approximate]);
  return invoke<ExportReport>("save_chart_csv", { destination, dimension, measure, rollup, rows });
}

async function drawChart(canvas: CanvasRenderingContext2D, chart: ExportChart, x: number, y: number, dark: boolean) {
  const svg = chart.svg.cloneNode(true) as SVGSVGElement;
  svg.style.removeProperty("height");
  svg.setAttribute("width", "1120");
  svg.setAttribute("height", "560");
  const image = new Image();
  image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(new XMLSerializer().serializeToString(svg));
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

async function encodeDashboard({ charts, caption, dark }: BiExportRequest) {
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
  ctx.fillText(caption, 16, 29, canvas.width / 2 - 32);
  for (const [index, chart] of charts.entries()) {
    await drawChart(ctx, chart, 16 + (index % columns) * 576, 48 + Math.floor(index / columns) * 360, dark);
  }
  return canvas.toDataURL("image/png").split(",")[1];
}

export function BiExport({ request, close }: { request: BiExportRequest; close: () => void }) {
  const { charts, dashboard } = request;
  const { summary, title } = charts[0];
  const pngAvailable = charts.every(chart => !chart.svg.dataset.chartError);
  const [format, setFormat] = useState(dashboard || pngAvailable || !summary.groups.length ? "png" : "csv");
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [result, setResult] = useState("");
  const [error, setError] = useState("");

  function edit(value: string) { setDestination(value); setResult(""); setError(""); }
  async function run(choose: boolean) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      if (choose) {
        const path = await invoke<string | null>("choose_chart_export_path", { format });
        if (path) edit(path);
      } else if (format === "png") {
        const png = await encodeDashboard(request);
        await invoke("export_diagram_png", { destination, png });
        setResult("PNG 저장 완료");
      } else {
        const report = await saveSummary(destination, summary);
        setResult("CSV 저장 완료 · " + report.rows + "행 · 수식 보호 " + report.protected_fields + "개");
      }
    } catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title={dashboard ? "대시보드 내보내기" : "차트 내보내기"} className="bi-export" busy={busy} onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void run(false); }}>
      <strong>{dashboard ? "차트 " + charts.length + "개" : title}</strong>
      <p className="form-note">{request.caption}</p>
      {!dashboard && <label className="field">파일 형식
        <select disabled={busy} value={format} onChange={event => { setFormat(event.target.value); edit(""); }}>
          <option value="png" disabled={!pngAvailable}>PNG 이미지</option>
          <option value="csv" disabled={!summary.groups.length}>CSV 집계표</option>
        </select>
      </label>}
      <label className="field">새 {format.toUpperCase()} 파일 경로
        <span className="file-input">
          <input value={destination} required disabled={busy} onChange={event => edit(event.target.value)} />
          <button className="secondary small" aria-label="저장 경로 선택" type="button" disabled={busy} onClick={() => void run(true)}>
            <FolderOpen size={15} aria-hidden />
          </button>
        </span>
      </label>
      <p className="form-note">{format === "csv"
        ? "표시된 " + summary.groups.length + "개 그룹의 집계값을 저장합니다. 수식처럼 보이는 텍스트는 작은따옴표로 보호합니다."
        : "현재 표시한 차트와 그룹 이름이 이미지에 포함됩니다. 내보내기 전에 민감한 정보가 있는지 확인하세요."}</p>
      {format === "png" && !pngAvailable && <p role="alert" className="form-error">데이터가 없거나 그릴 수 없는 차트가 있습니다.</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {result && <p role="status">{result}</p>}
      <div className="dialog-actions">
        <button className="secondary small" type="button" disabled={busy} onClick={close}>{result ? "완료" : "취소"}</button>
        <button className="primary small" disabled={busy || !destination.trim() || !!result ||
          (format === "png" ? !pngAvailable : !summary.groups.length)}>{format.toUpperCase()} 저장</button>
      </div>
    </form>
  </Dialog>;
}

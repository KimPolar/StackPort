import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { CheckCircle2, Download, Files, FolderOpen } from "lucide-react";
import { Dialog } from "./Dialog";
import type { ExportReport } from "./ResultExportDialog";
import { paired, statistical } from "./biKinds";
import type { ChartSummary, ExportChart, ReportSnapshot } from "./BiReport";
import { printPlan, type PrintRange } from "./biPrint";
import { artwork, printArtwork } from "./biPrintRender";

export type BiExportRequest = {
  name: string; charts: ExportChart[]; scope: string; captured: string; dark: boolean; dashboard: boolean;
  pageLabel: string; book?: ReportSnapshot;
};

function caption(request: BiExportRequest, includePage = true) {
  return [includePage && request.pageLabel, request.scope, request.captured].filter(Boolean).join(" · ");
}

function saveSummary(destination: string, format: "csv" | "xlsx", { kind, dimension, axis, measure, rollup, groups }: ChartSummary) {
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
  const { charts, dashboard, book } = request;
  const { summary, title } = charts[0];
  const previews = useMemo(() => charts.map(imageUrl), [charts]);
  const invalid = charts.find(chart => chart.svg.dataset.chartError);
  const drawable = !invalid;
  const [format, setFormat] = useState(dashboard || drawable || !summary.groups.length ? "png" : "csv");
  const label = format.toUpperCase();
  const table = format === "csv" || format === "xlsx";
  const [range, setRange] = useState<PrintRange>("current");
  const [picked, setPicked] = useState(() => new Set([book?.page ?? 0]));
  const pages = book?.sheets.map(sheet => ({ name: sheet.name, count: sheet.charts.length })) ?? [];
  const plan = format === "pdf" && book ? printPlan(pages, book.page, range, picked) : undefined;
  const multiple = plan && pages.length > 1;
  const list = multiple && range !== "current";
  const empty = plan?.entries.length === 0;
  const canSave = table ? !!summary.groups.length : plan && book
    ? !empty && (drawable || !plan.entries.some(entry => entry.index === book.page)) : drawable;
  const [destination, setDestination] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const preparing = useRef<AbortController | null>(null);
  const [progress, setProgress] = useState("");
  const [canCancel, setCanCancel] = useState(false);
  useEffect(() => () => preparing.current?.abort(), []);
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
        const header = { name: request.name, caption: caption(request, !plan), dark: request.dark };
        let payload;
        if (plan && book) {
          const controller = new AbortController();
          preparing.current = controller;
          setCanCancel(true);
          payload = await printArtwork(book, charts, request.dark, plan, async (name, at) => {
            setProgress(name + " · 차트 준비 " + at + " / " + plan.chartCount);
            await new Promise(resolve => window.setTimeout(resolve, 0));
          }, controller.signal);
          controller.signal.throwIfAborted();
          preparing.current = null;
          setCanCancel(false);
          setProgress("PDF를 생성하고 있습니다.");
        } else payload = { charts: charts.map(artwork) };
        await invoke("export_bi_artwork", { destination, format, artwork: { ...header, ...payload } });
        setResult(label + " 저장 완료");
      }
    } catch (cause) {
      if (!preparing.current?.signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      preparing.current = null;
      setCanCancel(false);
      setProgress("");
      pending.current = false;
      setBusy(false);
    }
  }

  return <Dialog title={dashboard ? "대시보드 내보내기" : "차트 내보내기"} className="bi-export" busy={busy} onClose={close}>
    <form onSubmit={event => { event.preventDefault(); void run(false); }}>
      <div className="bi-export-summary" data-list={!!list}>
        {list ? <span className="bi-document-icon"><Files size={22} aria-hidden /></span> :
        <div className="bi-export-preview" aria-hidden style={{ gridTemplateColumns: "repeat(" + Math.min(2, charts.length) + ", 1fr)" }}>
          {previews.map((url, i) => <img src={url} key={i} alt="" />)}
        </div>}
        <div>
          <strong>{dashboard ? request.name + " · 차트 " + (plan?.chartCount ?? charts.length) + "개" : title}</strong>
          <p className="form-note">{!list && request.pageLabel && request.pageLabel + " · "}{request.scope}<br />{request.captured}</p>
        </div>
      </div>
      <div className="bi-export-controls">
      <label className="field">파일 형식
        <select aria-label="파일 형식" disabled={busy} value={format} onChange={event => { setFormat(event.target.value); edit(""); }}>
          <option value="png" disabled={!drawable}>PNG 이미지</option>
          {dashboard ? <option value="pdf" disabled={!drawable && pages.length <= 1}>PDF 문서</option> : <>
            <option value="svg" disabled={!drawable}>SVG 벡터 이미지</option>
            <option value="csv" disabled={!summary.groups.length}>CSV 집계표</option>
            <option value="xlsx" disabled={!summary.groups.length}>Excel 집계표 (.xlsx)</option>
          </>}
        </select>
      </label>
      {multiple && <label className="field">페이지 범위
        <select aria-label="페이지 범위" value={range} disabled={busy} onChange={event => {
          setRange(event.target.value as PrintRange);
          edit("");
        }}>
          <option value="current">현재 페이지</option>
          <option value="all">전체 페이지</option>
          <option value="selected">페이지 선택</option>
        </select>
      </label>}
      </div>
      {list && <div className="bi-print-pages" role="group" aria-label="인쇄할 페이지">
        {pages.map(({ name, count }, index) => {
          const entry = plan.entries.find(item => item.index === index);
          return <label key={name} data-included={!!entry}>
            {range === "selected" && <input type="checkbox" aria-label={name} checked={picked.has(index)} disabled={busy}
              onChange={event => {
                const next = new Set(picked);
                if (event.target.checked) next.add(index);
                else next.delete(index);
                setPicked(next);
                edit("");
              }} />}
            <strong>{name}</strong><span>차트 {count}개</span>
            <span>{entry ? (entry.start === entry.end ? entry.start : entry.start + "–" + entry.end) + "쪽" : "제외"}</span>
          </label>;
        })}
      </div>}
      <p className="form-note bi-print-note">{table
          ? "표시된 그룹 " + summary.groups.length + "개의 집계값을 저장합니다. " + (format === "csv"
            ? "수식으로 읽힐 수 있는 텍스트 앞에 작은따옴표를 붙입니다." : "15자리를 넘는 숫자는 텍스트로 보존합니다.")
          : format === "pdf" ? empty ? "내보낼 페이지를 하나 이상 선택하세요."
            : "A4 가로 " + (plan?.sheetCount ?? Math.ceil(charts.length / 4)) + "쪽 · " +
              (list ? "탭 순서대로 각 페이지를 새 쪽에서 시작합니다." : "한 쪽에 차트가 최대 4개씩 들어갑니다.")
          : format === "svg" ? "확대해도 선명한 벡터 이미지로 저장합니다."
          : dashboard && pages.length > 1 ? "현재 페이지만 저장합니다. 여러 페이지를 담으려면 PDF를 선택하세요."
          : "현재 표시된 " + (dashboard ? "차트를 한 장의 이미지" : "차트를 이미지") + "로 저장합니다."}</p>
      <div className="field">
        <label htmlFor="bi-export-path">새 {label} 파일 경로</label>
        <span className="file-input">
          <input id="bi-export-path" value={destination} placeholder="저장할 파일을 선택하거나 경로 입력" required disabled={busy} onChange={event => edit(event.target.value)} />
          <button className="secondary small" aria-label="저장 경로 선택" type="button" disabled={busy} onClick={() => void run(true)}>
            <FolderOpen size={15} aria-hidden /> <span>찾아보기</span>
          </button>
        </span>
      </div>
      {!canSave && !empty && <p role="alert" className="form-error">{book && invalid
        ? "‘" + book.sheets[book.page].name + "’ 페이지의 ‘" + invalid.title + "’ 차트를 그릴 수 없습니다. "
          + (multiple ? "페이지 선택에서 이 탭을 제외할 수 있습니다." : "데이터와 필터를 확인하세요.")
        : "데이터가 없거나 그릴 수 없는 차트가 있습니다."}</p>}
      {error && <p role="alert" className="form-error">{error}</p>}
      {progress ? <p role="status">{progress}</p> : result ? <p role="status"><CheckCircle2 size={15} aria-hidden /> {result}</p>
        : <p className="form-note">원본 권한이 없어도 파일의 내용을 볼 수 있습니다. 공유 전에 제목, 그룹 이름과 값을 확인하세요.</p>}
      <div className="dialog-actions">
        <button className="secondary small" type="button" disabled={busy && !canCancel} onClick={() => {
          if (preparing.current) preparing.current.abort();
          else if (!pending.current) close();
        }}>{canCancel ? "준비 취소" : result ? "완료" : "취소"}</button>
        {!result && <button className="primary small" disabled={busy || !destination.trim() || !canSave}>
          <Download size={15} aria-hidden /> {label} 저장</button>}
      </div>
    </form>
  </Dialog>;
}

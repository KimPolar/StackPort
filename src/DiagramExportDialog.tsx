import { useEffect, useId, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import type { DiagramExportData } from "./diagramExport";
import "./documentExport.css";

const formats = { svg: "SVG 벡터", png: "PNG 이미지", pdf: "PDF 인쇄용" } as const;
const scales = [1, 2, 3, 4];
type Format = keyof typeof formats;
type Artwork = { svg: string; width: number; height: number; nodes: number; edges: number; pages: number };

function pngFits({ width, height }: Artwork, scale: number) {
  return width * scale <= 16384 && height * scale <= 16384 && width * height * scale ** 2 <= 32_000_000;
}

const svgUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

async function encodePng(artwork: Artwork, scale: number) {
  const width = artwork.width * scale;
  const height = artwork.height * scale;
  const svg = artwork.svg.replace(`width="${artwork.width}" height="${artwork.height}"`, `width="${width}" height="${height}"`);
  const image = new Image();
  image.src = svgUrl(svg);
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const drawing = canvas.getContext("2d");
  if (!drawing) throw new Error("PNG를 그릴 수 없습니다.");
  drawing.drawImage(image, 0, 0, canvas.width, canvas.height);
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error("PNG를 생성할 수 없습니다.")), "image/png");
  });
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(new Error("PNG 데이터를 읽을 수 없습니다."));
    reader.readAsDataURL(png);
  });
}

export function DiagramExportDialog({ data, current, onClose }: { data: DiagramExportData; current?: string; onClose: () => void }) {
  const id = useId();
  const currentLabel = data.nodes.find(node => node.id === current)?.label;
  const [useSavedLayout, setUseSavedLayout] = useState(Boolean(data.layout));
  const [page, setPage] = useState("");
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const [artwork, setArtwork] = useState<Artwork | null>(null);
  const [error, setError] = useState("");
  const [previewError, setPreviewError] = useState("");
  const [format, setFormat] = useState<Format>("svg");
  const [scale, setScale] = useState(2);
  const [natural, setNatural] = useState(false);
  const [destination, setDestination] = useState("");
  const [saved, setSaved] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const layout = useSavedLayout ? data.layout : undefined;
  const request = useMemo(() => ({
    data: { ...data, layout, layout_page: layout && page ? page : undefined },
    scope: !layout && onlyCurrent ? current ?? null : null,
  }), [data, layout, page, onlyCurrent, current]);

  useEffect(() => {
    let live = true;
    void invoke<Artwork>("preview_diagram_export", request).then(next => {
      if (live) setArtwork(next);
    }).catch(cause => { if (live) setPreviewError(String(cause)); });
    return () => { live = false; };
  }, [request]);

  const source = useMemo(() => artwork ? svgUrl(artwork.svg) : "", [artwork]);
  const pngAllowed = !artwork || pngFits(artwork, scale);
  const loading = !artwork && !previewError;

  function clearResult() {
    setError("");
    setSaved(null);
  }

  function resetPreview() {
    setArtwork(null);
    setPreviewError("");
    clearResult();
  }

  async function run(operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    clearResult();
    try { await operation(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  return <Dialog title="관계도 내보내기" className="document-export-dialog" onClose={onClose} busy={busy}>
    <div className="document-export-browser">
      <form className="document-export-settings" aria-label="관계도 저장" onSubmit={event => {
        event.preventDefault();
        if (!artwork || !destination.trim() || (format === "png" && !pngAllowed)) return;
        void run(async () => {
          const path = destination.trim();
          if (format === "png") {
            const png = await encodePng(artwork, scale);
            setSaved(await invoke<number>("export_diagram_png", { destination: path, png }));
          } else {
            setSaved(await invoke<number>("export_diagram", { ...request, format, destination: path }));
          }
        });
      }}>
        {data.layout && <label className="field"><span id={`${id}-layout`}>관계도 배치</span>
          <select aria-labelledby={`${id}-layout`} value={useSavedLayout ? "saved" : "auto"} disabled={busy} onChange={event => {
            setUseSavedLayout(event.target.value === "saved");
            resetPreview();
          }}>
            <option value="saved">저장한 배치</option>
            <option value="auto" disabled={!data.nodes.length}>자동 배치</option>
          </select>
        </label>}
        {layout && <label className="field"><span id={`${id}-page`}>출력 페이지</span>
          <select aria-labelledby={`${id}-page`} value={page} disabled={busy} onChange={event => {
            setPage(event.target.value);
            resetPreview();
          }}>
            <option value="">전체 페이지</option>
            {layout.pages.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label>}
        {!layout && currentLabel && <label className="field"><span id={`${id}-scope`}>관계도 범위</span>
          <select aria-labelledby={`${id}-scope`} value={onlyCurrent ? "selected" : "all"} disabled={busy} onChange={event => {
            setOnlyCurrent(event.target.value === "selected");
            resetPreview();
          }}>
            <option value="all">전체 테이블</option>
            <option value="selected">{currentLabel} 및 연결된 테이블</option>
          </select>
        </label>}
        <label className="field"><span id={`${id}-format`}>파일 형식</span>
          <select aria-labelledby={`${id}-format`} value={format} disabled={busy} onChange={event => {
            const next = event.target.value as Format;
            setFormat(next);
            setDestination(path => path.replace(/\.(svg|png|pdf)$/i, `.${next}`));
            clearResult();
          }}>
            {Object.entries(formats).map(([key, label]) => <option key={key} value={key}>{label} (.{key})</option>)}
          </select>
        </label>
        {format === "png" && <label className="field"><span id={`${id}-scale`}>PNG 배율</span>
          <select aria-labelledby={`${id}-scale`} value={scale} disabled={busy} onChange={event => { setScale(Number(event.target.value)); clearResult(); }}>
            {scales.map(step => <option key={step} value={step} disabled={!!artwork && !pngFits(artwork, step)}>{step}×
              {artwork && ` · ${artwork.width * step} × ${artwork.height * step} px`}</option>)}
          </select>
        </label>}
        {format === "png" && !pngAllowed && <p className="form-error">PNG 배율을 낮추거나 관계도 범위를 줄이세요.</p>}
        {format === "pdf" && artwork && <p className="form-note">인쇄용 벡터 관계도 · {artwork.pages}페이지</p>}
        <div className="field">
          <label htmlFor={`${id}-path`}>새 파일 경로</label>
          <div className="file-input">
            <input id={`${id}-path`} required value={destination} disabled={busy} placeholder="새 파일의 절대 경로"
              onChange={event => { setDestination(event.target.value); clearResult(); }} />
            <button className="secondary small" type="button" disabled={busy} onClick={() => void run(async () => {
              const path = await invoke<string | null>("choose_diagram_export_path", { format });
              if (path !== null) setDestination(path);
            })}>찾아보기</button>
          </div>
        </div>
        {error && <p className="form-error" role="alert">{error}</p>}
        {saved !== null && <div className="success-banner" role="status">
          <strong>관계도를 저장했습니다.</strong><span>{destination.trim()}</span>
        </div>}
        <button type="submit" className="primary" disabled={busy || !artwork || !destination.trim() || (format === "png" && !pngAllowed)}>
          {busy ? "처리 중…" : "새 파일에 저장"}
        </button>
      </form>
      <section className="document-export-preview" aria-label="관계도 미리보기" aria-busy={loading}>
        {loading && <p className="form-note" role="status">관계도 미리보기를 준비하는 중…</p>}
        {previewError && <p className="form-error" role="alert">{previewError}</p>}
        {artwork && <>
          <div className="diagram-export-preview-bar">
            <p className="form-note" role="status">테이블 {artwork.nodes}개 · 관계 {artwork.edges}개 · {artwork.width} × {artwork.height} px</p>
            <button className="secondary small" type="button" aria-pressed={natural} onClick={() => setNatural(value => !value)}>실제 크기</button>
          </div>
          <div className="diagram-export-canvas" data-natural={natural} tabIndex={0} aria-label="관계도 이미지 스크롤 영역">
            <img src={source} alt={`${data.title} 관계도`} />
          </div>
        </>}
      </section>
    </div>
  </Dialog>;
}

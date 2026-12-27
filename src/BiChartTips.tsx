import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Report } from "./BiInspector";

type Tip = { group: string; value: string; outlier?: string; x: number; y: number };

// A dashboard shares one tip. The anchor and the display text come from the
// rendered mark, never raw rows or column references in the source grid.
export function BiChartTips({ board, reports }: { board: RefObject<HTMLDivElement | null>; reports: Report[] }) {
  const [tip, setTip] = useState<Tip>();
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const root = board.current;
    if (!root) return;
    setTip(undefined);
    let anchor: Element | null = null;
    let pointer: { x: number; y: number } | undefined;
    function hide() {
      if (anchor) setTip(undefined);
      anchor = null;
      pointer = undefined;
    }
    function show(event: FocusEvent | PointerEvent) {
      if (!(event.target instanceof Element)) return;
      const mark = event.target.closest<SVGGElement>("g[data-tip]");
      if (!mark) return hide();
      if (event instanceof FocusEvent && !mark.matches(":focus-visible")) return;
      const outlier = event.target.closest<SVGElement>("[data-outlier]");
      const target = outlier ?? mark;
      pointer = event instanceof PointerEvent ? { x: event.clientX, y: event.clientY } : undefined;
      if (target === anchor) return;
      const label = mark.getAttribute("aria-label") ?? "";
      const length = Number(mark.dataset.tip);
      const bounds = target.getBoundingClientRect();
      anchor = target;
      setTip({ group: label.slice(0, length), value: label.slice(length + 3), outlier: outlier?.dataset.outlier,
        x: pointer?.x ?? bounds.left + bounds.width / 2,
        y: pointer?.y ?? bounds.top + Math.min(20, bounds.height / 2) });
    }
    function scrolled() {
      if (!anchor) return;
      // Scroll events may arrive after pointer motion or keyboard focus.
      // Keep the tip if the same point is still underneath the pointer.
      if (pointer) {
        if (!anchor.contains(document.elementFromPoint(pointer.x, pointer.y))) hide();
        return;
      }
      const bounds = anchor.getBoundingClientRect();
      const frame = root!.getBoundingClientRect();
      const top = Math.max(0, frame.top, bounds.top);
      const bottom = Math.min(innerHeight, frame.bottom, bounds.bottom);
      if (bottom <= top) return hide();
      setTip(current => current && { ...current, x: bounds.left + bounds.width / 2, y: Math.min(top + 20, bottom) });
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || !anchor || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      hide();
    }
    const controller = new AbortController();
    const opt = { signal: controller.signal };
    root.addEventListener("focusin", show, opt);
    root.addEventListener("focusout", hide, opt);
    // Closing a modal can cause a synthetic pointerover on a chart without
    // user movement. Do not intercept the next Escape in that case.
    root.addEventListener("pointermove", show, opt);
    root.addEventListener("pointerleave", hide, opt);
    root.addEventListener("pointerdown", hide, opt);
    window.addEventListener("keydown", escape, { ...opt, capture: true });
    window.addEventListener("scroll", scrolled, { ...opt, capture: true });
    window.addEventListener("resize", hide, opt);
    window.addEventListener("blur", hide, opt);
    return () => controller.abort();
  }, [board, reports]);

  useLayoutEffect(() => {
    const node = box.current;
    if (!tip || !node) return;
    const { width, height } = node.getBoundingClientRect();
    const above = tip.y - height - 12;
    const top = above >= 8 ? above : tip.y + 14;
    node.style.left = Math.max(8, Math.min(tip.x - width / 2, innerWidth - width - 8)) + "px";
    node.style.top = Math.max(8, Math.min(top, innerHeight - height - 8)) + "px";
  }, [tip]);

  return tip && <div ref={box} role="tooltip" className="bi-point-tip">
    <strong>{tip.group}</strong>
    <span>{tip.value}</span>
    {tip.outlier && <span>이상치 {tip.outlier}</span>}
  </div>;
}

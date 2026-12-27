// Copy only the plot. Rust validates geometry and supplies the document, heading and page layout.
type PlotNode = { tag: string; attrs?: Record<string, string>; children?: PlotNode[]; text?: string };

const drawing = new Set(["g", "rect", "circle", "line", "path", "polyline", "polygon", "text", "title"]);
const interactive = new Set(["tabindex", "style", "pointer-events", "role", "focusable", "font-family", "xmlns"]);

export function plotNodes(parent: SVGElement): PlotNode[] {
  const children: PlotNode[] = [];
  for (const node of Array.from(parent.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (parent.localName === "title" || parent.localName === "text") {
        children.push({ tag: "#text", text: node.textContent ?? "" });
      }
      continue;
    }
    if (node.nodeType === Node.COMMENT_NODE) continue;
    if (!(node instanceof SVGElement) || !drawing.has(node.localName)) {
      throw new Error("차트에 내보낼 수 없는 요소가 있습니다.");
    }
    const tag = node.localName;
    if (parent.localName === "svg" && tag === "title") continue;
    const attrs = Object.fromEntries(Array.from(node.attributes)
      .filter(({ name }) => !interactive.has(name) && !name.startsWith("aria-") && !name.startsWith("data-"))
      .map(({ name, value }) => [name, value]));
    children.push({ tag, attrs, children: plotNodes(node) });
  }
  return children;
}

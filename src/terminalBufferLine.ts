import type { IBuffer } from "@xterm/xterm";

type CellRange = { row: number; x: number; width: number };
export type TerminalBufferLine = {
  text: string;
  startRow: number;
  endRow: number;
  ranges: (start: number, end: number) => CellRange[];
};

// Buffer rows are zero-based. Translate a UTF-16 match [start, end) back to
// cells, keeping wide characters and combining sequences whole across wraps.
export function readTerminalBufferLine(buffer: IBuffer, row: number, cols: number): TerminalBufferLine | null {
  if (row < 0 || row >= buffer.length || cols < 1) return null;
  let startRow = row;
  let endRow = row;
  while (buffer.getLine(startRow)?.isWrapped) {
    if (startRow === 0 || row - startRow >= 31) return null;
    startRow--;
  }
  while (endRow + 1 < buffer.length && buffer.getLine(endRow + 1)?.isWrapped) {
    if (endRow - startRow >= 31) return null;
    endRow++;
  }
  if ((endRow - startRow + 1) * cols > 16384) return null;

  const rows: { row: number; offset: number; starts: number[]; ends: number[] }[] = [];
  let text = "";
  let trimmedLength = 0;
  const scratch = buffer.getNullCell();
  for (let y = startRow; y <= endRow; y++) {
    const line = buffer.getLine(y);
    if (!line) return null;
    const starts: number[] = [];
    const ends: number[] = [];
    rows.push({ row: y, offset: text.length, starts, ends });
    let limit = Math.min(line.length, cols);
    // xterm leaves a null cell when a double-width glyph cannot fit.
    if (y < endRow && line.getCell(limit - 1)?.getCode() === 0 &&
        buffer.getLine(y + 1)?.getCell(0)?.getWidth() === 2) limit--;
    for (let x = 0; x < limit; x++) {
      const cell = line.getCell(x, scratch);
      if (!cell || cell.isInvisible()) return null;
      const width = cell.getWidth();
      if (!width) continue;
      const chars = cell.getChars();
      text += chars || " ";
      if (text.length > 32768) return null;
      if (chars) trimmedLength = text.length;
      for (let i = 0; i < (chars.length || 1); i++) {
        starts.push(x);
        ends.push(x + width);
      }
    }
  }
  return {
    text: text.slice(0, trimmedLength), startRow, endRow,
    ranges(start, end) {
      const ranges: CellRange[] = [];
      if (start < 0 || end > trimmedLength || start >= end) return ranges;
      for (const { row, offset, starts, ends } of rows) {
        const first = Math.max(0, start - offset);
        const after = Math.min(ends.length, end - offset);
        if (first < after) ranges.push({ row, x: starts[first], width: ends[after - 1] - starts[first] });
      }
      return ranges;
    },
  };
}

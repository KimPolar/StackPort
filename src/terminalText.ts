import type { IBuffer } from "@xterm/xterm";

export function terminalText(buffer: IBuffer, columns: number, conpty: boolean): string;
export function terminalText(buffer: IBuffer, columns: number, conpty: boolean, maxLength: number, omitConcealed?: boolean): string | null;
export function terminalText(buffer: IBuffer, columns: number, conpty: boolean, maxLength = Infinity, omitConcealed = false) {
  const lines: string[] = [];
  let logicalLine = "";
  let length = 0;
  let concealed = false;
  const scratch = omitConcealed ? buffer.getNullCell() : undefined;
  for (let index = 0; index < buffer.length; index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const next = buffer.getLine(index + 1);
    let endColumn = columns;
    if (next?.isWrapped && next.getCell(0)?.getWidth() === 2 && line.getCell(columns - 1)?.getCode() === 0) {
      // A full-width character starts on the next row when only one cell fits here.
      endColumn--;
    }
    // SGR 8 characters are still present in translateToString(). Omit the
    // entire logical line, including any parts on adjacent wrapped rows.
    if (scratch && !concealed) {
      for (let x = 0; x < endColumn; x++) {
        if (line.getCell(x, scratch)?.isInvisible()) { concealed = true; break; }
      }
    }
    let text = concealed ? "" : line.translateToString(!next?.isWrapped, 0, endColumn);
    // ConPTY can clear the rest of a row by writing literal spaces, which xterm's
    // trimRight keeps. Only discard padding reaching the edge of a final row.
    if (conpty && !next?.isWrapped && text.endsWith(" ") && line.getCell(columns - 1)?.getCode() === 32) {
      text = text.replace(/ +$/, "");
    }
    logicalLine = concealed ? "[숨김 내용 제외]" : logicalLine + text;
    if (length + logicalLine.length > maxLength) return null;
    if (!next?.isWrapped) {
      lines.push(logicalLine);
      length += logicalLine.length + 2;
      logicalLine = "";
      concealed = false;
    }
  }
  while (lines.length && lines.at(-1) === "") lines.pop();
  return lines.length ? `${lines.join("\r\n")}\r\n` : "";
}

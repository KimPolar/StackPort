export const blobByteLimit = 8192;
export const blobLimitMessage = "BLOB은 최대 8,192바이트까지 편집할 수 있습니다.";

const hexAlphabet = "0123456789ABCDEF";

export function bytesToHex(bytes: Uint8Array) {
  if (bytes.length > blobByteLimit) throw new Error(blobLimitMessage);
  let result = "";
  for (const byte of bytes) result += hexAlphabet[byte >> 4] + hexAlphabet[byte & 15];
  return result;
}

// Only remove whitespace between bytes. Never reinterpret "A B" as "AB",
// normalize arbitrary Unicode to ASCII, or truncate a pasted value.
export function normalizeBlobHex(input: string) {
  if (input.length > blobByteLimit * 8) throw new Error(blobLimitMessage);
  const groups = input.trim().split(/[ \t\r\n]+/);
  const clean = groups[0] && groups.every((part, index) => index === groups.length - 1 || part.length % 2 === 0)
    && !/[^0-9a-fA-F \t\r\n]/.test(input) ? groups.join("") : input;
  if (clean.length > blobByteLimit * 2) throw new Error(blobLimitMessage);
  return clean.replace(/[a-f]/g, digit => digit.toUpperCase());
}

export function blobHexError(value: string) {
  if (value.length > blobByteLimit * 2) return blobLimitMessage;
  if (/[^0-9a-fA-F]/.test(value)) return "0~9와 A~F를 사용하세요. 공백은 바이트 사이에만 넣을 수 있습니다.";
  if (value.length % 2) return "마지막 바이트의 HEX 숫자 한 자리를 더 입력하세요.";
  return "";
}

export async function readBlobFile(file: Pick<File, "size" | "arrayBuffer">) {
  if (file.size > blobByteLimit) throw new Error(blobLimitMessage);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.length !== file.size) throw new Error("파일 크기가 달라졌습니다. 다시 선택하세요.");
  return bytesToHex(bytes);
}

// As in core/png_preview.rs, only raster and transparency chunks reach the
// browser. Ignore optional metadata without asking the decoder to inflate it.
export function staticPngSource(hex: string): string | null {
  if (!/^89504e470d0a1a0a/i.test(hex) || blobHexError(hex)) return null;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  const view = new DataView(bytes.buffer);
  const safe = [...bytes.subarray(0, 8)];
  let hasData = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = view.getUint32(pos);
    const end = pos + 12 + length;
    if (end > bytes.length) return null;
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    if (pos === 8) {
      if (type !== "IHDR" || length !== 13) return null;
      const width = view.getUint32(pos + 8);
      const height = view.getUint32(pos + 12);
      if (!width || !height || width > 2048 || height > 2048) return null;
    } else if (type === "IDAT") {
      if (length) hasData = true;
    } else if (type === "IEND") {
      if (length || !hasData || end !== bytes.length) return null;
    } else if (type === "acTL" || type === "fcTL" || type === "fdAT") {
      return null;
    } else if (type !== "PLTE" && type !== "tRNS") {
      if (!/^[a-z][A-Za-z]{3}$/.test(type)) return null;
      pos = end;
      continue;
    }
    safe.push(...bytes.subarray(pos, end));
    if (type === "IEND") return "data:image/png;base64," + btoa(String.fromCharCode(...safe));
    pos = end;
  }
  return null;
}

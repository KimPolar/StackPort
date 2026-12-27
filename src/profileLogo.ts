const prefix = "data:image/png;base64,";
const side = 72;
const limit = 2 * 1024 * 1024;
const invalid = "올바른 PNG 파일을 선택하세요.";

// Strip ancillary data before decoding, including compressed text and profiles.
// A logo never needs a second frame or an external resource.
function raster(bytes: Uint8Array<ArrayBuffer>, stored: boolean) {
  const view = new DataView(bytes.buffer);
  if (bytes.length < 57 || view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a) throw new Error(invalid);
  let write = 8;
  let data = 0;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const length = view.getUint32(pos);
    const end = pos + length + 12;
    if (end > bytes.length) throw new Error(invalid);
    const type = String.fromCharCode(...bytes.subarray(pos + 4, pos + 8));
    if (pos === 8) {
      if (type !== "IHDR" || length !== 13) throw new Error(invalid);
      const width = view.getUint32(pos + 8), height = view.getUint32(pos + 12);
      if (!width || !height || (stored && (width !== side || height !== side))) throw new Error(invalid);
      if (width > 2048 || height > 2048) throw new Error("로고의 가로와 세로는 각각 2,048픽셀 이하여야 합니다.");
    } else if (type === "IDAT") {
      data += length;
    } else if (type === "IEND") {
      if (data < 8 || length || end !== bytes.length) throw new Error(invalid);
    } else if (type === "acTL" || type === "fcTL" || type === "fdAT") {
      throw new Error("움직이지 않는 PNG 파일을 선택하세요.");
    } else if (type !== "PLTE" && type !== "tRNS") {
      if (!/^[a-z][A-Za-z]{3}$/.test(type)) throw new Error(invalid);
      pos = end;
      continue;
    }
    let crc = -1;
    for (let i = pos + 4; i < end - 4; i++) {
      crc ^= bytes[i];
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    if ((~crc >>> 0) !== view.getUint32(end - 4)) throw new Error(invalid);
    bytes.copyWithin(write, pos, end);
    write += end - pos;
    if (type === "IEND") return bytes.subarray(0, write);
    pos = end;
  }
  throw new Error(invalid);
}

// Managed and stored images also pass through the metadata filter before
// being handed to an <img>, even when they originated outside the picker.
export function normalizedProfileLogo(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 65536 || !value.startsWith(prefix)) return null;
  try {
    const decoded = atob(value.slice(prefix.length));
    if (prefix + btoa(decoded) !== value) return null;
    const bytes = raster(Uint8Array.from(decoded, character => character.charCodeAt(0)), true);
    return prefix + btoa(String.fromCharCode(...bytes));
  } catch { return null; }
}

export async function readProfileLogo(file: File): Promise<string> {
  if (file.size > limit) throw new Error("2 MiB 이하의 PNG 파일을 선택하세요.");
  const buffer = await file.arrayBuffer().catch(() => { throw new Error("로고 파일을 읽을 수 없습니다."); });
  if (buffer.byteLength !== file.size) throw new Error("파일 크기가 달라졌습니다. 다시 선택하세요.");
  const bytes = raster(new Uint8Array(buffer), false);
  const image = await createImageBitmap(new Blob([bytes], { type: "image/png" }))
    .catch(() => { throw new Error(invalid); });
  try {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = side;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("로고 이미지를 만들 수 없습니다.");
    const scale = side / Math.max(image.width, image.height);
    const width = image.width * scale, height = image.height * scale;
    context.imageSmoothingQuality = "high";
    context.drawImage(image, (side - width) / 2, (side - height) / 2, width, height);
    const value = normalizedProfileLogo(canvas.toDataURL("image/png"));
    if (!value) throw new Error("로고 이미지를 저장할 수 없습니다.");
    return value;
  } finally { image.close(); }
}

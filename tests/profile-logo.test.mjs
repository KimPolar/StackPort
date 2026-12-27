import test from "node:test";
import assert from "node:assert/strict";
import { crc32, deflateSync } from "node:zlib";
import { readProfileLogo, normalizedProfileLogo } from "../src/profileLogo.ts";

function integer(number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(number);
  return bytes;
}
function chunk(tag, content = Buffer.alloc(0)) {
  const bytes = Buffer.concat([Buffer.from(tag), content]);
  return Buffer.concat([integer(content.length), bytes, integer(crc32(bytes))]);
}
function png(width = 72, height = 72, extra = Buffer.alloc(0)) {
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", Buffer.concat([integer(width), integer(height), Buffer.from([8, 6, 0, 0, 0])])),
    extra,
    chunk("IDAT", deflateSync(Buffer.alloc(height * (1 + 4 * width)))),
    chunk("IEND"),
  ]);
}
const image = bytes => new File([bytes], "logo.png", { type: "image/png" });
const url = bytes => "data:image/png;base64," + bytes.toString("base64");

test("stored logos accept a bounded 72px PNG and reject links, SVG and corrupt values", () => {
  const bytes = png();
  assert.equal(normalizedProfileLogo(url(bytes)), url(bytes));
  assert.equal(normalizedProfileLogo(url(png(72, 72, chunk("tEXt", Buffer.from("metadata"))))), url(bytes));
  const damaged = Buffer.from(bytes);
  damaged[45] ^= 1;
  for (const input of [null, {}, "", "https://example.org/logo.png", "file:///logo.png", "data:image/svg+xml,<svg/>",
    "data:image/png;base64,%", url(Buffer.from("<svg/>")), url(png(72, 71)), url(png(73, 72)),
    url(bytes) + " ", url(bytes.subarray(0, -1)), url(damaged), url(Buffer.concat([bytes, bytes])), url(Buffer.alloc(50000))]) {
    assert.equal(normalizedProfileLogo(input), null);
  }
});

test("invalid, oversized and animated input never reaches the browser decoder", async () => {
  await assert.rejects(readProfileLogo({ size: 2 * 1024 * 1024 + 1 }), /2 MiB/);
  await assert.rejects(readProfileLogo(image(png(2049, 1))), /2,048/);
  await assert.rejects(readProfileLogo(image(png(1, 2049))), /2,048/);
  for (const tag of ["acTL", "fcTL", "fdAT"]) {
    await assert.rejects(readProfileLogo(image(png(72, 72, chunk(tag)))), /움직이지/);
  }
  for (const bytes of [Buffer.from("<svg/>"), png(0, 1), png().subarray(0, -3), png(72, 72, chunk("IHDR"))]) {
    await assert.rejects(readProfileLogo(image(bytes)), /PNG/);
  }
});

test("logo decoding drops metadata and centers a proportional raster on a transparent canvas", async () => {
  const output = url(png());
  const decoded = [];
  const drawn = [];
  let closed = false;
  const canvas = { getContext: () => ({ drawImage: (_, ...args) => drawn.push(args) }), toDataURL: () => output };
  globalThis.createImageBitmap = async source => {
    decoded.push(Buffer.from(await source.arrayBuffer()));
    return { width: 160, height: 80, close() { closed = true; } };
  };
  globalThis.document = { createElement: () => canvas };
  try {
    const input = png(160, 80, chunk("tEXt", Buffer.from("private text")));
    assert.equal(await readProfileLogo(image(input)), output);
    assert.deepEqual(decoded, [png(160, 80)]);
    assert.deepEqual(drawn, [[0, 18, 72, 36]]);
    assert.deepEqual([canvas.width, canvas.height], [72, 72]);
    assert.equal(closed, true);
  } finally {
    delete globalThis.createImageBitmap;
    delete globalThis.document;
  }
});

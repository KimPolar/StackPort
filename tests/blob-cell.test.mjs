import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blobByteLimit, blobHexError, bytesToHex, normalizeBlobHex, readBlobFile, staticPngSource,
} from "../src/blobCell.ts";

test("HEX canonicalization preserves byte order, leading zeros and empty BLOBs", () => {
  assert.equal(bytesToHex(Uint8Array.of(0, 1, 15, 255)), "00010FFF");
  assert.equal(normalizeBlobHex(" 00 01\r\n0F\tff "), "00010FFF");
  assert.equal(normalizeBlobHex("abcdEf"), "ABCDEF");
  assert.equal(normalizeBlobHex("00 aa b"), "00AAB");
  assert.equal(blobHexError(""), "");
  assert.equal(blobHexError("00010FFF"), "");
  assert.equal(normalizeBlobHex("ff ".repeat(blobByteLimit)), "FF".repeat(blobByteLimit));
});

test("invalid HEX never becomes valid through lossy paste or truncation", () => {
  for (const input of ["a", "a b", "00a f", " \n ", "0xFF", "01:FF", "00\u00A0AB", "AAßB", "FF00ZZ", "GG", "00\0FF"]) {
    const next = normalizeBlobHex(input);
    assert.notEqual(blobHexError(next), "");
  }
  assert.throws(() => normalizeBlobHex("AB".repeat(blobByteLimit) + "C"), /8,192/);
  assert.throws(() => normalizeBlobHex(" ".repeat(blobByteLimit * 8 + 1)), /8,192/);
  assert.throws(() => bytesToHex(new Uint8Array(blobByteLimit + 1)), /8,192/);
});

test("file import enforces the byte limit before reading and verifies the result", async () => {
  assert.equal(await readBlobFile(new Blob([])), "");
  assert.equal(await readBlobFile(new Blob([Uint8Array.of(0, 255)])), "00FF");
  assert.equal(await readBlobFile(new Blob([new Uint8Array(blobByteLimit)])), "00".repeat(blobByteLimit));
  let touched = false;
  await assert.rejects(readBlobFile({ size: blobByteLimit + 1, arrayBuffer() { touched = true; } }), /8,192/);
  assert.equal(touched, false);
  await assert.rejects(readBlobFile({ size: 5, arrayBuffer: async () => new ArrayBuffer(8) }), /달라졌습니다/);
});

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMIqIgCAAI+ASOK5tZ4AAAAAElFTkSuQmCC", "base64");
const preview = bytes => staticPngSource(bytes.toString("hex"));
function withChunk(kind) {
  const chunk = Buffer.alloc(13);
  chunk.writeUInt32BE(1);
  chunk.write(kind, 4);
  return Buffer.concat([png.subarray(0, 33), chunk, png.subarray(33)]);
}

test("PNG preview strips metadata and rejects animations, active formats and unknown critical chunks", () => {
  const url = "data:image/png;base64," + png.toString("base64");
  assert.equal(preview(png), url);
  for (const chunk of ["iCCP", "eXIf", "zTXt"]) assert.equal(preview(withChunk(chunk)), url);
  for (const chunk of ["acTL", "fcTL", "fdAT", "IHDR", "IEND", "UNKN"]) assert.equal(preview(withChunk(chunk)), null);
  assert.equal(preview(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
});

test("PNG preview bounds dimensions, encoded size, chunk lengths and end marker", () => {
  for (const [offset, value] of [[16, 2049], [20, 2049], [16, 0], [20, 0], [33, 0xffffffff]]) {
    const bad = Buffer.from(png);
    bad.writeUInt32BE(value, offset);
    assert.equal(preview(bad), null);
  }
  for (let i = 0; i < png.length; i++) assert.equal(preview(png.subarray(0, i)), null);
  assert.equal(preview(Buffer.concat([png.subarray(0, 33), png.subarray(-12)])), null);
  assert.equal(preview(Buffer.concat([png, Buffer.of(0)])), null);
  assert.equal(staticPngSource(png.toString("hex") + "00".repeat(blobByteLimit)), null);
});

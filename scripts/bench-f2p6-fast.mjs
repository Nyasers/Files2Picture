// 旧实现 vs 新实现（字节布局相同，只比吞吐）
// 用法: node scripts/bench-f2p6-fast.mjs [MB]

import { deriveEncKey, aesEncrypt } from "../src/lib/f2p-core.js";
import {
  precomputeSegments,
  prepareIndexParams,
  encodeIndexSegment,
  buildFileIndex,
} from "../src/lib/coders/f2p6-encode.js";
import { decodeIndexSegment, extractFileData } from "../src/lib/coders/f2p6-decode.js";
import {
  precomputeSegments as origPre,
  encodeIndexSegment as origEncIndex,
  buildFileEntriesFromFiles as origEntries,
} from "../tests/legacy/f2p6-orig-encode.js";
import {
  decodeIndexSegment as origDecIndex,
  extractFileData as origExtract,
} from "../tests/legacy/f2p6-orig-decode.js";

const MB = Number(process.argv[2] || 64);
const bytes = MB * 1024 * 1024;

const raw = new Uint8Array(bytes);
let s = 0x12345678;
for (let i = 0; i < bytes; i++) {
  s = (s * 1664525 + 1013904223) >>> 0;
  raw[i] = s >>> 24;
}
const blob = new Blob([raw]);
Object.defineProperty(blob, "name", { value: "bench.bin" });
const files = [blob];
const specs = [{ name: "bench.bin", size: bytes }];

async function collect(fn) {
  const parts = [];
  await fn((c) => parts.push(c));
  return new Blob(parts);
}
function row(name, ms, tag) {
  console.log(
    `${name.padEnd(26)} ${ms.toFixed(0).padStart(6)} ms ${(MB / (ms / 1000)).toFixed(1).padStart(8)} MB/s ${tag || ""}`,
  );
}

const mark = (v) => new Uint8Array([0x46, 0x32, 0x50, 0x36, v, v, v, v]);
const key8 = (n, fill) => new Uint8Array(n).fill(fill);

// ── 旧实现 ──
{
  const segInfo = origPre(specs, 0);
  const segSalt = key8(16, 1);
  const indexSalt = key8(16, 2);
  const encKey = await deriveEncKey("pw", segSalt, 1000);
  const encMagic = (await aesEncrypt(mark(0), encKey, segSalt, 0, 128)).subarray(0, 4);
  const job = {
    files, encKey, segSalt, iter: 1000, indexSalt, encMagic,
    fileEntries: origEntries(specs, segInfo.nameBufs), segInfo, chunkSize: 64,
  };
  const seg = segInfo.segments[0];
  const t = performance.now();
  const out = await collect((p) => origEncIndex(seg, job, p, () => {}, {}));
  row("旧 编码", performance.now() - t, `size=${(out.size / 1048576).toFixed(1)}MB`);

  let t2 = performance.now();
  const info = await origDecIndex(out, "pw", 64);
  const th = performance.now() - t2;
  t2 = performance.now();
  const data = await origExtract(info, [], 0);
  row("旧 解码", th + (performance.now() - t2));
  let ok = data.length === bytes;
  for (let i = 0; ok && i < bytes; i += 65536) if (data[i] !== raw[i]) ok = false;
  if (!ok) console.log("  旧实现往返 FAIL");
}

// ── 新实现 ──
{
  const segInfo = precomputeSegments(specs, 0);
  const params = await prepareIndexParams(specs, "pw", segInfo, segInfo.nameBufs);
  const job = { files, ...params, fileIndex: buildFileIndex(files), chunkSize: 4 * 1048576 };
  const seg = segInfo.segments[0];
  const t = performance.now();
  const out = await collect((p) => encodeIndexSegment(seg, job, p, () => {}, {}));
  row("新 编码", performance.now() - t, `size=${(out.size / 1048576).toFixed(1)}MB`);

  let t2 = performance.now();
  const info = await decodeIndexSegment(out, "pw", 4096);
  const th = performance.now() - t2;
  t2 = performance.now();
  const data = await extractFileData(info, [], 0);
  row("新 解码", th + (performance.now() - t2));
  let ok = data.length === bytes;
  for (let i = 0; ok && i < bytes; i += 65536) if (data[i] !== raw[i]) ok = false;
  console.log("  新实现往返 " + (ok ? "OK" : "FAIL"));
}

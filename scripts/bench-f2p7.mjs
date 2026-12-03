// F2P6 vs F2P7 端到端对比
// 用法: node scripts/bench-f2p7.mjs [MB]

import { deriveEncKey, aesEncrypt } from "../src/lib/f2p-core.js";
import {
  precomputeSegments as pre6,
  encodeIndexSegment as enc6Index,
} from "../src/lib/coders/f2p6-encode.js";
import {
  decodeIndexSegment as dec6,
  extractFileData as ext6,
} from "../src/lib/coders/f2p6-decode.js";
import {
  precomputeSegments7 as pre7,
  prepareEncodeParams7,
  encodeIndexSegment7,
  buildFileIndex,
  INDEX_HEADER_SIZE,
} from "../src/lib/coders/f2p7-encode.js";
import {
  decodeIndexSegment7,
  extractFileData7,
} from "../src/lib/coders/f2p7-decode.js";

const MB = Number(process.argv[2] || 32);
const bytes = MB * 1024 * 1024;

function mkData(n) {
  const a = new Uint8Array(n);
  let s = 0x12345678;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    a[i] = s >>> 24;
  }
  return a;
}

const raw = mkData(bytes);
const blob = new Blob([raw]);
Object.defineProperty(blob, "name", { value: "bench.bin" });
const files = [blob];
const specs = [{ name: "bench.bin", size: bytes }];

async function collect(fn) {
  const parts = [];
  await fn((c) => parts.push(c));
  return new Blob(parts);
}

function row(name, ms, extra = "") {
  const mbs = bytes / 1048576 / (ms / 1000);
  console.log(
    `${name.padEnd(30)} ${ms.toFixed(0).padStart(6)} ms ${mbs.toFixed(1).padStart(8)} MB/s ${extra}`,
  );
}

console.log(`=== ${MB} MB 单文件 ===\n`);

// ── F2P6 ──
const segInfo6 = pre6(specs, 0);
const segSalt6 = crypto.getRandomValues(new Uint8Array(16));
const encKey6 = await deriveEncKey("pw", segSalt6, 10000);
const indexSalt6 = crypto.getRandomValues(new Uint8Array(16));
const fileEntries6 = (await import("../src/lib/coders/f2p6-encode.js")).buildFileEntriesFromFiles(specs);
const job6 = {
  files,
  encKey: encKey6,
  segSalt: segSalt6,
  iter: 10000,
  indexSalt: indexSalt6,
  encMagic: (await aesEncrypt(new Uint8Array([0x46, 0x32, 0x50, 0x36]), encKey6, segSalt6, 0, 128)).subarray(0, 4),
  fileEntries: fileEntries6,
  segInfo: segInfo6,
  chunkSize: 64,
};

let t = performance.now();
const out6 = await collect((push) => enc6Index(segInfo6.segments[0], job6, push, () => {}));
const enc6Ms = performance.now() - t;
row("F2P6 编码", enc6Ms, `chunks=?, size=${(out6.size / 1048576).toFixed(1)}MB`);

t = performance.now();
const info6 = await dec6(out6, "pw", 64);
const dec6HeadMs = performance.now() - t;
t = performance.now();
const data6 = await ext6(info6, [], 0);
const dec6Ms = performance.now() - t;
row("F2P6 解码(索引头)", dec6HeadMs);
row("F2P6 解码(提取数据)", dec6Ms, `实际 ${dec6Ms + dec6HeadMs} ms 合计`);

// ── F2P7 ──
for (const chunkKB of [64, 1024, 4096]) {
  const segInfo7 = pre7(specs, 0);
  const job7 = {
    files,
    ...(await prepareEncodeParams7(specs, "pw", segInfo7)),
    chunkSize: chunkKB * 1024,
  };
  job7.fileIndex = buildFileIndex(files);

  t = performance.now();
  const out7 = await collect((push) => encodeIndexSegment7(segInfo7.segments[0], job7, push, {}));
  const enc7Ms = performance.now() - t;
  row(`F2P7 编码 chunk=${chunkKB}KB`, enc7Ms, `size=${(out7.size / 1048576).toFixed(1)}MB`);

  t = performance.now();
  const info7 = await decodeIndexSegment7(out7, "pw", 65536);
  const dec7HeadMs = performance.now() - t;
  t = performance.now();
  const data7 = await extractFileData7(info7, [], 0, 65536);
  const dec7Ms = performance.now() - t;
  row(`F2P7 解码 chunk=${chunkKB}KB`, dec7HeadMs + dec7Ms);

  // 大块区间读
  t = performance.now();
  const data7b = await extractFileData7(info7, [], 0, 4 * 1024 * 1024);
  const dec7bMs = performance.now() - t;
  row(`F2P7 解码 4MB 块`, dec7HeadMs + dec7bMs);

  let ok = data7.length === bytes && data7b.length === bytes;
  for (let i = 0; ok && i < bytes; i += 8192) {
    if (data7[i] !== raw[i] || data7b[i] !== raw[i] || data6[i] !== raw[i]) ok = false;
  }
  console.log(`  校验 F2P6/F2P7 ${ok ? "OK" : "FAIL"}\n`);
}

console.log(`F2P7 索引头常量 ${INDEX_HEADER_SIZE}B`);

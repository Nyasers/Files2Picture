// ═══════════════════════════════════════════════
// F2P7 编码入口测试
// 覆盖 lib/f2p-encode.js 的导出面，以及 serveEncodeSegmentStream
// 依赖的文件长度公式 Content-Length = bfOffBits + C
// ═══════════════════════════════════════════════
"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

if (!globalThis.crypto || !globalThis.crypto.subtle) {
  globalThis.crypto = webcrypto;
}

import * as entry from "../src/lib/f2p-encode.js";
import * as coder from "../src/lib/coders/f2p7-encode.js";
import { decodeAll } from "../src/lib/coders/f2p7-decode.js";

function mkBlob(name, size, seed = 1) {
  const buf = new Uint8Array(size);
  let s = seed >>> 0;
  for (let i = 0; i < size; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    buf[i] = s >>> 24;
  }
  const blob = new Blob([buf]);
  Object.defineProperty(blob, "name", { value: name });
  return blob;
}

test("入口导出的实现与 F2P7 coder 是同一份", () => {
  const names = [
    "precomputeSegments",
    "encodeIndexSegment",
    "encodeDataSegment",
    "encodeAll",
    "buildFileTable",
    "dataCipherLen",
    "chooseGeometry",
  ];
  for (const name of names) {
    assert.equal(typeof entry[name], "function", name + " 应导出为函数");
    assert.equal(entry[name], coder[name], name + " 应指向 f2p7-encode 的同一引用");
  }
});

test("入口不再暴露 F2P6 的编码函数", () => {
  const legacy = [
    "prepareIndexParams",
    "writeIndexPayload",
    "writeDataPayload",
    "buildFileIndex",
  ];
  for (const name of legacy) {
    assert.equal(entry[name], undefined, name + " 属于 F2P6 归档，不应从入口导出");
  }
});

test("单卷文件长度 = bfOffBits + C", async () => {
  for (const size of [0, 1, 300, 1024, 1024 * 1024 + 777]) {
    const blob = mkBlob("a.bin", size, 7 + size);
    const { blobs, segInfo } = await entry.encodeAll([blob], "", 0);
    assert.equal(blobs.length, 1, "size=" + size + " 应只出一卷");
    const seg = segInfo.segments[0];
    assert.equal(
      blobs[0].length,
      seg.bfOffBits + seg.C,
      "size=" + size + " 的长度应符合 Content-Length 公式",
    );
  }
});

test("多文件单卷同样满足公式，并能解回原文", async () => {
  const a = mkBlob("a.txt", 300, 11);
  const b = mkBlob("b.bin", 5000, 12);
  const { blobs, segInfo } = await entry.encodeAll([a, b], "pw", 0);
  assert.equal(blobs[0].length, segInfo.segments[0].bfOffBits + segInfo.segments[0].C);

  const r = await decodeAll(blobs, "pw");
  assert.deepEqual(
    r.entries.map((e) => e.name),
    ["a.txt", "b.bin"],
  );
  assert.deepEqual(
    r.files.map((f) => f.size),
    [300, 5000],
  );
});

test("多卷时每卷各自满足公式", async () => {
  const big = mkBlob("big.bin", 3 * 1024 * 1024, 21);
  const { blobs, segInfo } = await entry.encodeAll([big], "", 1024 * 1024);
  assert.ok(blobs.length > 1, "应切出多卷");
  assert.equal(blobs.length, segInfo.segments.length);
  for (let i = 0; i < blobs.length; i++) {
    const seg = segInfo.segments[i];
    assert.equal(blobs[i].length, seg.bfOffBits + seg.C, "seg " + i);
  }
});

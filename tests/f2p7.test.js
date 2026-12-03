// F2P7 往返与边界测试
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  precomputeSegments7,
  prepareEncodeParams7,
  encodeIndexSegment7,
  encodeDataSegment7,
  buildFileIndex,
  entrySize7,
} from "../src/lib/coders/f2p7-encode.js";
import {
  decodeIndexSegment7,
  verifyDataSegment7,
  extractFileData7,
  extractFileDataRange7,
  readF2P7Header,
} from "../src/lib/coders/f2p7-decode.js";

function mkFile(name, n, seed = 1) {
  const a = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    a[i] = s >>> 24;
  }
  const blob = new Blob([a]);
  Object.defineProperty(blob, "name", { value: name });
  return { blob, data: a };
}

async function encode(files, password, targetBmpSize = 0) {
  const specs = files.map((f) => ({ name: f.blob.name, size: f.blob.size }));
  const segInfo = precomputeSegments7(specs, targetBmpSize);
  const job = {
    files: files.map((f) => f.blob),
    ...(await prepareEncodeParams7(specs, password, segInfo)),
    chunkSize: 65536,
  };
  job.fileIndex = buildFileIndex(files.map((f) => f.blob));

  const blobs = [];
  for (const seg of segInfo.segments) {
    const parts = [];
    const emit = (c) => parts.push(c);
    if (seg.segID === 0) await encodeIndexSegment7(seg, job, emit, {});
    else await encodeDataSegment7(seg, job, emit, {});
    blobs.push(new Blob(parts));
  }
  return { segInfo, segBlobs: blobs };
}

async function decode(segInfo, segBlobs, password) {
  const indexInfo = await decodeIndexSegment7(segBlobs[0], password, 65536);
  const dataSegs = [];
  for (let i = 1; i < segBlobs.length; i++)
    dataSegs.push(await verifyDataSegment7(segBlobs[i], indexInfo.key, indexInfo.indexSalt));
  return { indexInfo, dataSegs };
}

function eqBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const NAMES = ["a", "ab", "abc", "abcd", "abcde", "中文名", "emoji-🎉", "x".repeat(255)];

for (const name of NAMES) {
  test(`F2P7 往返 name=${JSON.stringify(name.slice(0, 8))} len=${name.length}`, async () => {
    const files = [mkFile(name, 1000, 7)];
    const { segInfo, segBlobs } = await encode(files, "pw");
    const { indexInfo, dataSegs } = await decode(segInfo, segBlobs, "pw");
    assert.equal(indexInfo.entries.length, 1);
    assert.equal(indexInfo.entries[0].name, name);
    const out = await extractFileData7(indexInfo, dataSegs, 0);
    assert.ok(eqBytes(out, files[0].data), "数据不一致");
  });
}

test("F2P7 多文件 + 空文件 + 单字节", async () => {
  const files = [
    mkFile("empty.bin", 0, 3),
    mkFile("one.bin", 1, 4),
    mkFile("big.bin", 300000, 5),
    mkFile("mid.bin", 4097, 6),
  ];
  const { segInfo, segBlobs } = await encode(files, "p@ss");
  const { indexInfo, dataSegs } = await decode(segInfo, segBlobs, "p@ss");
  assert.equal(indexInfo.entries.length, 4);
  for (let i = 0; i < files.length; i++) {
    const out = await extractFileData7(indexInfo, dataSegs, i);
    assert.ok(eqBytes(out, files[i].data), "文件 " + i + " 不一致");
  }
});

test("F2P7 空文件列表", async () => {
  const { segInfo, segBlobs } = await encode([], "pw");
  const { indexInfo } = await decode(segInfo, segBlobs, "pw");
  assert.equal(indexInfo.entries.length, 0);
});

test("F2P7 分卷 + 区间读取", async () => {
  const files = [mkFile("big.bin", 2000000, 11)];
  const target = 512 * 1024;
  const { segInfo, segBlobs } = await encode(files, "pw", target);
  assert.ok(segBlobs.length > 1, "应产生多个分卷，实得 " + segBlobs.length);
  for (const b of segBlobs) assert.ok(b.size <= target, "分卷 " + b.size + " > " + target);
  const { indexInfo, dataSegs } = await decode(segInfo, segBlobs, "pw");
  const out = await extractFileData7(indexInfo, dataSegs, 0);
  assert.ok(eqBytes(out, files[0].data), "跨分卷数据不一致");

  for (const [s, l] of [[0, 1], [0, 16], [15, 17], [999999, 2], [1999999, 1], [1000, 65537]]) {
    const part = await extractFileDataRange7(indexInfo, dataSegs, 0, s, l, 65536);
    assert.ok(eqBytes(part, files[0].data.subarray(s, s + l)), `区间 ${s}+${l} 不一致`);
  }
});

test("F2P7 空密码仍走 PBKDF2 派生，往返正常", async () => {
  const files = [mkFile("plain.bin", 5000, 9), mkFile("b.txt", 1, 10)];
  const { segInfo, segBlobs } = await encode(files, "");
  const { indexInfo, dataSegs } = await decode(segInfo, segBlobs, "");
  for (let i = 0; i < files.length; i++) {
    const out = await extractFileData7(indexInfo, dataSegs, i);
    assert.ok(eqBytes(out, files[i].data), "空密码文件 " + i + " 不一致");
  }
  // 空密码与任意非空密码必须得到不同的密文布局：
  // 若实现跳过加密，两边的 header 长度不会一样，且数据区会直接可读。
  const buf = new Uint8Array(await segBlobs[0].arrayBuffer());
  assert.notDeepEqual(
    Array.from(files[0].data.subarray(0, 16)),
    Array.from(buf.subarray(54 + indexInfo.metaSize + 36, 54 + indexInfo.metaSize + 52)),
    "空密码下数据区不应该是明文",
  );
  await assert.rejects(() => decode(segInfo, segBlobs, "x"), /密码错误/);
});

test("F2P7 密码错误必须失败", async () => {
  const files = [mkFile("a.bin", 999, 2)];
  const { segInfo, segBlobs } = await encode(files, "right");
  await assert.rejects(() => decode(segInfo, segBlobs, "wrong"), /密码错误/);
});

test("F2P7 截断文件必须失败", async () => {
  const files = [mkFile("a.bin", 9000, 2)];
  const { segInfo, segBlobs } = await encode(files, "pw");
  const full = segBlobs[0];
  const cut = new Blob([await full.arrayBuffer()]);
  const buf = new Uint8Array(await cut.arrayBuffer()).subarray(0, cut.size - 1000);
  await assert.rejects(() => decodeIndexSegment7(new Blob([buf]), "pw", 65536));
});

test("F2P7 头部 magic 校验", async () => {
  const files = [mkFile("a.bin", 100, 2)];
  const { segBlobs } = await encode(files, "pw");
  const buf = new Uint8Array(await segBlobs[0].arrayBuffer());
  buf[54] = 0x00;
  await assert.rejects(() => readF2P7Header(new Blob([buf])), /不是 F2P7/);
});

test("F2P7 条目长度计算", () => {
  for (let n = 0; n < 20; n++) assert.equal(entrySize7(n) % 4, 0);
  assert.equal(entrySize7(0), 12);
  assert.equal(entrySize7(1), 16);
  assert.equal(entrySize7(4), 16);
  assert.equal(entrySize7(5), 20);
});

// ═══════════════════════════════════════════════
// 旧格式（F2P1–F2P5）解码器审计
//
// 样本由 harness-legacy.js 手工构造：按各解码器的读取语义写入像素，
// 不依赖已废弃的旧编码器（它们已改为 32-bit，与 24-bit 解码器不匹配）。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import { readPayload, aesDecrypt } from "../../src/lib/f2p-core.js";
import { decodeContainer, quickDetect } from "../../src/lib/f2p-decode.js";
import {
  precomputeBmp as pc1,
  createBmpWriter as cw1,
  writeF2P1Header,
  writeF2P1Data,
} from "../../src/lib/coders/f2p1-encode.js";
import { buildLegacy, writeBmp, encodeF2P1History } from "./harness-legacy.js";

const CHMAPS = { 1: [2, 1, 0], 2: [2, 1, 0], 3: [2, 1, 0, 3], 4: null, 5: null };
const VERSIONS = [1, 2, 3, 4, 5];

const FILES = [
  { name: "empty.txt", data: new Uint8Array(0) },
  { name: "one.bin", data: new Uint8Array([0xa0]) },
  { name: "中文名.bin", data: new Uint8Array(1000).map((_, i) => (i * 37 + 11) & 0xff) },
];

function ctr16(nonce12) {
  const c = new Uint8Array(16);
  c.set(nonce12 || [], 0);
  return c;
}

/** 按解码器期望的读法取回文件数据（解码器内部路径） */
async function decodeAndRead(v, blob, pwd) {
  const dec = await decodeContainer(blob, pwd);
  const chMap = CHMAPS[v];
  const out = [];
  for (const e of dec.entries) {
    let data = await readPayload(dec.meta, e.offset, e.size, chMap);
    if (dec.key) {
      const ctr = e.counter ? new Uint8Array(e.counter) : ctr16(e.nonceData);
      const bits = e.bits || 32;
      data = await aesDecrypt(data, dec.key, ctr, 0, bits);
    }
    out.push({ name: e.name, size: e.size, data });
  }
  return out;
}

/** 精确模拟 DecodePanel.downloadFile + serveDecodeStream 的读取路径 */
async function downloadPath(v, blob, pwd) {
  const dec = await decodeContainer(blob, pwd);
  const out = [];
  for (const e of dec.entries) {
    // DecodePanel 只认 ent.counter 与 ent.bits
    const counter = e.counter ? Array.from(e.counter) : null;
    const bits = e.bits || 0;
    // serveDecodeStream: readPayload 带上解码器返回的 chMap
    const data = await readPayload(dec.meta, e.offset, e.size, dec.chMap || undefined);
    let real = data;
    if (dec.key && counter)
      real = await aesDecrypt(data, dec.key, new Uint8Array(counter), 0, bits);
    out.push({ name: e.name, data: real });
  }
  return out;
}

for (const v of VERSIONS) {
  const nameEncOptions = v <= 3 ? [true, false] : [true];
  for (const nameEnc of nameEncOptions) {
    const password = v === 1 ? "" : "pw-" + v;
    test(`L1 F2P${v} roundtrip（nameEnc=${nameEnc}）`, async () => {
      const blob = await buildLegacy(v, FILES, password, { nameEnc });
      const got = await decodeAndRead(v, blob, password);
      assert.equal(got.length, FILES.length);
      for (let i = 0; i < FILES.length; i++) {
        assert.equal(got[i].name, FILES[i].name, `file ${i} name`);
        assert.equal(got[i].size, FILES[i].data.length, `file ${i} size`);
        assert.deepEqual(got[i].data, FILES[i].data, `file ${i} data`);
      }
    });
  }
}

for (const v of VERSIONS) {
  test(`L2 quickDetect 识别 F2P${v}`, async () => {
    const password = v === 1 ? "" : "pw";
    const blob = await buildLegacy(v, [{ name: "a.bin", data: new Uint8Array([1]) }], password, { nameEnc: true });
    const det = await quickDetect(blob);
    assert.ok(det && det.includes("F2P" + v), "detected: " + det);
  });
}

for (const v of [2, 3, 4, 5]) {
  test(`L3 F2P${v} 错误密码必须拒绝`, async () => {
    const password = "correct";
    const blob = await buildLegacy(v, [{ name: "a.bin", data: new Uint8Array([1]) }], password, { nameEnc: true });
    await assert.rejects(() => decodeContainer(blob, ""), /密码错误/);
    await assert.rejects(() => decodeContainer(blob, "wrong"), /密码错误/);
  });
}

test("L4 下载路径：F2P4/F2P5 正确", async () => {
  for (const v of [4, 5]) {
    const password = "pw";
    const blob = await buildLegacy(v, FILES, password, { nameEnc: true });
    const got = await downloadPath(v, blob, password);
    for (let i = 0; i < FILES.length; i++) {
      assert.equal(got[i].name, FILES[i].name);
      assert.deepEqual(got[i].data, FILES[i].data, `F2P${v} file ${i}`);
    }
  }
});

test("L4.F1 下载路径：F2P1 24-bit 数据必须逐字节正确", async () => {
  const blob = await buildLegacy(1, FILES, "", {});
  const got = await downloadPath(1, blob, "");
  const bad = got.map((g, i) => ({ i, ok: g.data.length === FILES[i].data.length && g.data.every((b, k) => b === FILES[i].data[k]) }));
  assert.ok(bad.every((b) => b.ok), "F2P1 下载路径数据不一致: " + JSON.stringify(bad));
});

test("L4.F2 下载路径：F2P2/F2P3 必须解密", async () => {
  for (const v of [2, 3]) {
    const password = "pw";
    const blob = await buildLegacy(v, FILES, password, { nameEnc: true });
    const got = await downloadPath(v, blob, password);
    const bad = got.map((g, i) => ({ i, ok: g.data.length === FILES[i].data.length && g.data.every((b, k) => b === FILES[i].data[k]) }));
    assert.ok(bad.every((b) => b.ok), `F2P${v} 下载路径数据不一致: ` + JSON.stringify(bad));
  }
});

test("L5 nameLen 越过实际数据必须拒绝", async () => {
  // 24-bit F2P1：fileCount=1，nameLen=0xFFFF，实际只给 10 字节
  const logical = [
    0x46, 0x32, 0x50, 0x31,
    0x00, 0x00, 0x00, 0x01,
    0xff, 0xff,
    ...new Array(10).fill(0x41),
  ];
  const blob = writeBmp(10, 10, 24, logical, [2, 1, 0]);
  await assert.rejects(() => decodeContainer(blob, ""), /元数据越界/);
});

test("L7 历史 24-bit 编码器生成的 F2P1 样本 roundtrip", async () => {
  const blob = await encodeF2P1History(FILES);
  const dec = await decodeContainer(blob, "");
  assert.equal(dec.entries.length, FILES.length);
  assert.deepEqual(dec.chMap, [2, 1, 0]);
  for (let i = 0; i < FILES.length; i++) {
    const e = dec.entries[i];
    assert.equal(e.name, FILES[i].name, `file ${i} name`);
    assert.equal(e.size, FILES[i].data.length, `file ${i} size`);
    const data = await readPayload(dec.meta, e.offset, e.size, dec.chMap);
    assert.deepEqual(data, FILES[i].data, `file ${i} data`);
  }
});

test("L8 旧编码器（24-bit）生成的 F2P1 样本能被 decodeContainer 解回", async () => {
  const files = FILES.map((f) => new File([f.data], f.name));
  const desc = FILES.map((f) => ({ name: f.name, size: f.data.length }));
  const layout = pc1(desc);
  const rows = [];
  const bmp = cw1(layout, (r) => rows.push(r));
  await writeF2P1Header(bmp, desc);
  for (const f of files) await writeF2P1Data(bmp, f);
  bmp.pad();
  await bmp.flushAll();
  const out = new Uint8Array(54 + rows.reduce((s, r) => s + r.length, 0));
  out.set(bmp.header, 0);
  let o = 54;
  for (const r of rows) {
    out.set(r, o);
    o += r.length;
  }
  const blob = new Blob([out]);
  const det = await quickDetect(blob);
  assert.ok(det && det.includes("24-bit"), "detected: " + det);
  const dec = await decodeContainer(blob, "");
  assert.deepEqual(dec.chMap, [2, 1, 0]);
  assert.equal(dec.entries.length, FILES.length);
  for (let i = 0; i < FILES.length; i++) {
    const e = dec.entries[i];
    assert.equal(e.name, FILES[i].name, `file ${i} name`);
    const data = await readPayload(dec.meta, e.offset, e.size, dec.chMap);
    assert.deepEqual(data, FILES[i].data, `file ${i} data`);
  }
});

test("L6 fileCount 为负（0xFFFFFFFF）必须拒绝", async () => {
  const logical = [
    0x46, 0x32, 0x50, 0x31,
    0xff, 0xff, 0xff, 0xff,
    ...new Array(10).fill(0x41),
  ];
  const blob = writeBmp(10, 10, 24, logical, [2, 1, 0]);
  await assert.rejects(() => decodeContainer(blob, ""), /文件数量异常/);
});

test("L6b fileCount 超大必须在解析前拒绝，不得挂起", async () => {
  const logical = [
    0x46, 0x32, 0x50, 0x31,
    0x7f, 0xff, 0xff, 0xff,
    ...new Array(10).fill(0x41),
  ];
  const blob = writeBmp(10, 10, 24, logical, [2, 1, 0]);
  const t0 = Date.now();
  await assert.rejects(() => decodeContainer(blob, ""), /文件数量异常/);
  assert.ok(Date.now() - t0 < 1000, "解码耗时过长: " + (Date.now() - t0) + "ms");
});

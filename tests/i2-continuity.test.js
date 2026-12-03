// ═══════════════════════════════════════════════
// I2 — 像素区与尾巴的拼接连续性
//
// 命题：header(54) ‖ rows(pds) ‖ tail(tailSize) 恰好等于按顺序写入的全部 payload
//       字节，无空洞、无重叠、无重排。
// 附：rows 的字节数恒等于 pds，tail 恒等于 tailSize。
//
// 已知反例 F1：当 payload 在像素区内就写完（payloadSize < pds）、且停在一个
// 未对齐像素（payloadSize % 4 != 0）、且刚好在行首（floor(payloadSize/4) % k == 0）
// 时，pad() 的 `col > 0` 判据为假，那一部分行永远不被 flush，字节丢失。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BPP,
  expectGeometry,
  buildBMPStream,
  cat,
  eqBytes,
  hex,
  firstDiff,
  Rng,
  knownBug,
  boundaryPayloadSizes,
} from "./harness.js";

/** 驱动 buildBMPStream。onRow 走 Promise 链，必须 await flushAll() 才能拿到全部行。 */
async function run(payloadSize, chunks) {
  const rows = [];
  const bmp = buildBMPStream(payloadSize, (row) => rows.push(row));
  for (const c of chunks) bmp.wChunk(c);
  const tail = bmp.pad();
  await bmp.flushAll();
  return { bmp, rows, tail, stream: cat([...rows, tail]) };
}

/**
 * F1 触发判据（由代码路径推出，不是拟合出来的）：
 *   1. payload 在像素区内就写完 —— payloadSize < pds
 *   2. 停在未对齐像素          —— payloadSize % 4 != 0
 *   3. 恰好停在行首            —— floor(payloadSize/4) % k == 0
 * 满足三条时 col == 0 但 rowBuf 里有脏数据，pad() 的 `col > 0` 判据漏掉它。
 */
export function isF1Case(payloadSize) {
  const g = expectGeometry(payloadSize);
  return (
    payloadSize < g.pds &&
    payloadSize % BPP !== 0 &&
    Math.floor(payloadSize / BPP) % g.k === 0
  );
}

/** 把 payload 切成若干随机分片 */
function chop(payload, rng, maxChunk = 64) {
  const parts = [];
  let off = 0;
  while (off < payload.length) {
    const n = Math.min(rng.int(1, maxChunk), payload.length - off);
    parts.push(payload.subarray(off, off + n));
    off += n;
  }
  return parts.length ? parts : [new Uint8Array(0)];
}

test("I2.a 随机分片写入：拼接后与输入逐字节相同", async () => {
  const rng = new Rng(0x2a01);
  const sizes = boundaryPayloadSizes(14).filter((p) => !isF1Case(p));
  let checked = 0;
  for (const payloadSize of sizes) {
    checked++;
    const payload = rng.bytes(payloadSize);
    const { stream } = await run(payloadSize, chop(payload, rng));
    const got = stream.subarray(0, payloadSize);
    assert.ok(
      eqBytes(got, payload),
      "payloadSize=" + payloadSize + " 拼接错位 @" + firstDiff(got, payload) +
        " got=" + hex(got, 16) + " want=" + hex(payload, 16),
    );
  }
  assert.ok(checked > 50, "样本太少: " + checked);
});

test("I2.b rows 字节数 == pds，tail 字节数 == tailSize", async () => {
  const rng = new Rng(0x2a02);
  for (const payloadSize of boundaryPayloadSizes(14)) {
    const g = expectGeometry(payloadSize);
    const payload = rng.bytes(payloadSize);
    const { rows, tail } = await run(payloadSize, chop(payload, rng));
    const rowsLen = rows.reduce((s, r) => s + r.length, 0);
    assert.equal(
      rowsLen,
      g.pds,
      "payloadSize=" + payloadSize + " rows 总长 " + rowsLen + " != pds " + g.pds,
    );
    assert.equal(
      tail.length,
      g.tailSize,
      "payloadSize=" + payloadSize + " tail 长 " + tail.length + " != " + g.tailSize,
    );
    for (const r of rows) {
      assert.equal(r.length, g.rb, "每行字节数必须等于 rb=" + g.rb);
    }
  }
});

test("I2.c 整块一次写入（最简路径）", async () => {
  const rng = new Rng(0x2a03);
  const bad = [];
  for (const payloadSize of boundaryPayloadSizes(14)) {
    if (isF1Case(payloadSize)) continue;
    const payload = rng.bytes(payloadSize);
    const { stream } = await run(payloadSize, [payload]);
    if (!eqBytes(stream.subarray(0, payloadSize), payload)) {
      const g = expectGeometry(payloadSize);
      bad.push({ payloadSize, k: g.k, pds: g.pds, ps: g.ps });
    }
  }
  assert.deepEqual(bad, [], "整块写入丢字节: " + JSON.stringify(bad));
});

test("I2.d 分片边界与像素边界交叉（1B / 3B / 4B / 5B 分片）", async () => {
  const rng = new Rng(0x2a04);
  for (const step of [1, 3, 4, 5, 7, 16]) {
    for (const payloadSize of [64, 65, 100, 127, 128, 129, 256]) {
      if (isF1Case(payloadSize)) continue;
      const payload = rng.bytes(payloadSize);
      const parts = [];
      for (let i = 0; i < payload.length; i += step) {
        parts.push(payload.subarray(i, Math.min(i + step, payload.length)));
      }
      const { stream } = await run(payloadSize, parts);
      assert.ok(
        eqBytes(stream.subarray(0, payloadSize), payload),
        "step=" + step + " payloadSize=" + payloadSize + " 错位 @" +
          firstDiff(stream.subarray(0, payloadSize), payload),
      );
    }
  }
});

test("I2.e 写入超过 payloadSize 的字节必须被静默丢弃（不污染流）", async () => {
  const rng = new Rng(0x2a05);
  for (const payloadSize of [64, 100, 128]) {
    const g = expectGeometry(payloadSize);
    if (isF1Case(payloadSize)) continue;
    const payload = rng.bytes(payloadSize);
    const extra = rng.bytes(50);
    const { stream } = await run(payloadSize, [payload, extra]);
    assert.equal(
      stream.length,
      g.ps,
      "payloadSize=" + payloadSize + " 超写后流长度应仍为 ps=" + g.ps,
    );
    assert.ok(
      eqBytes(stream.subarray(0, payloadSize), payload),
      "payloadSize=" + payloadSize + " 超写污染了 payload",
    );
  }
});

test("I2.f pad() 可重复调用不产生重复行", async () => {
  const rng = new Rng(0x2a06);
  for (const payloadSize of [64, 100, 128]) {
    const g = expectGeometry(payloadSize);
    if (isF1Case(payloadSize)) continue;
    const rows = [];
    const bmp = buildBMPStream(payloadSize, (r) => rows.push(r));
    bmp.wChunk(rng.bytes(payloadSize));
    const t1 = bmp.pad();
    await bmp.flushAll();
    const n1 = rows.length;
    const t2 = bmp.pad();
    await bmp.flushAll();
    assert.equal(rows.length, n1, "payloadSize=" + payloadSize + " 二次 pad() 多推了行");
    assert.ok(eqBytes(t1, t2), "payloadSize=" + payloadSize + " 二次 pad() 尾巴不同");
    assert.equal(t1.length, g.tailSize);
  }
});

test("I2.G 分片长度不影响结果（同一 payload 多种切法结果一致）", async () => {
  const rng = new Rng(0x2a07);
  for (const payloadSize of [64, 100, 128, 200]) {
    if (isF1Case(payloadSize)) continue;
    const payload = rng.bytes(payloadSize);
    const ref = (await run(payloadSize, [payload])).stream;
    for (const step of [1, 2, 3, 7, 16, 63]) {
      const parts = [];
      for (let i = 0; i < payload.length; i += step)
        parts.push(payload.subarray(i, Math.min(i + step, payload.length)));
      const { stream } = await run(payloadSize, parts);
      assert.ok(
        eqBytes(stream, ref),
        "payloadSize=" + payloadSize + " step=" + step + " 与整块写入结果不同",
      );
    }
  }
});

// ── F1：已知反例 ──────────────────────────────────

test("I2.F1 pad() 在部分行且 col==0 时丢弃 payload 字节", async () => {
  // 穷举 0..400，确认落点集合恰为 {1,2,3,9,10,11}
  const hits = [];
  for (let payloadSize = 0; payloadSize <= 400; payloadSize++) {
    const payload = new Uint8Array(payloadSize);
    for (let i = 0; i < payloadSize; i++) payload[i] = (i * 7 + 0x33) & 0xff;
    const { stream } = await run(payloadSize, [payload]);
    if (!eqBytes(stream.subarray(0, payloadSize), payload)) {
      const g = expectGeometry(payloadSize);
      hits.push({
        payloadSize,
        k: g.k,
        ps: g.ps,
        pds: g.pds,
        lost: payloadSize - stream.subarray(0, payloadSize).findIndex((b, i) => b !== payload[i]),
      });
    }
  }

  knownBug(
    "F1",
    hits.length === 0,
    "pad() 丢字节的 payloadSize = " +
      JSON.stringify(hits.map((h) => h.payloadSize)) +
      "（均为 payload 停在未对齐像素且 col==0，pad() 的 col>0 判据漏 flush 部分行）",
  );

  if (hits.length) {
    // 把最小复现固定住：长度对、内容错，这是最阴险的形态
    assert.deepEqual(
      hits.map((h) => h.payloadSize),
      [1, 2, 3, 9, 10, 11],
      "落点集合变了，需重新推导 F1 判据",
    );
    const { stream, rows, tail } = await run(1, [new Uint8Array([0xa0])]);
    assert.equal(stream.length, 9, "流长度仍为 ps=9 —— 长度对");
    assert.equal(rows.reduce((s, r) => s + r.length, 0), 4, "只推了 1 整行 4B");
    assert.equal(tail.length, 5, "尾巴 5B");
    assert.equal(stream[0], 0x00, "像素区首字节为 0x00（未写入），期望 0xa0 —— 内容错");
  }
});

test("I2.F1b F2P6 主路径不可达该缺陷（payloadSize 下界为 33）", async () => {
  // 索引卷 payloadSize >= 68，数据卷 >= 33。
  // 触发需要 payloadSize < pds 且 payloadSize % 4 != 0，
  // 而 F2P6 的最小 payloadSize=33：ps=41, k=3, pds=36，33 < 36 成立，
  // 但 33 % 4 = 1 != 0，floor(33/4)=8，8 % 3 = 2 != 0 → 不触发。
  assert.equal(isF1Case(33), false, "payloadSize=33 不应触发 F1");
  assert.equal(isF1Case(68), false, "payloadSize=68 不应触发 F1");

  // 触发区上界：穷举确认最大触发 payloadSize
  let maxHit = -1;
  for (let p = 0; p <= 2000; p++) if (isF1Case(p)) maxHit = p;
  assert.equal(
    maxHit,
    11,
    "F1 的最大触发 payloadSize 应为 11；若变了，可达性结论需重算",
  );

  // 交叉验证：判据推出的集合必须与穷举实测集合一致
  const predicted = [];
  for (let p = 0; p <= 400; p++) if (isF1Case(p)) predicted.push(p);
  assert.deepEqual(predicted, [1, 2, 3, 9, 10, 11], "判据与实测不符");
});

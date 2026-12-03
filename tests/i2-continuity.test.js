// ═══════════════════════════════════════════════
// I2 — 像素区与尾巴的拼接连续性
//
// 命题：header(54) ‖ rows(pds) ‖ tail(tailSize) 恰好等于按顺序写入的全部 payload
//       字节，无空洞、无重叠、无重排。
// 附：rows 的字节数恒等于 pds，tail 恒等于 tailSize。
//
// F1（已修复）：曾当 payload 在像素区内就写完（payloadSize < pds）、停在未对齐像素
// （payloadSize % 4 != 0）、且刚好在行首（floor(payloadSize/4) % k == 0）时，
// pad() 的 `col > 0` 判据为假，那一部分行永远不被 flush，字节丢失。
// 修复点 src/lib/f2p-core.js：引入 rowDirty 标志（像素区写入时置位、flushRow 时清零），
// pad() 改用 `rowDirty && onRow`。回归用例 I2.F1 / F1a / F1b / F1c。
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
 * F1 的**历史**触发判据（描述修复前的 `col > 0` 判据为何失效）：
 *   1. payload 在像素区内就写完 —— payloadSize < pds
 *   2. 停在未对齐像素          —— payloadSize % 4 != 0
 *   3. 恰好停在行首            —— floor(payloadSize/4) % k == 0
 * 满足三条时 col == 0 但 rowBuf 里有脏数据，旧判据漏掉它。
 *
 * F1 已修复（pad 改用 rowDirty），此函数现在只用于：
 *   - 在正向用例里挑选"曾经会失败"的参数；
 *   - 钉住历史触发集合，防止有人把 pad 改回 `col > 0` 而无人察觉。
 */
export function wasF1Case(payloadSize) {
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
  const sizes = boundaryPayloadSizes(14);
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

// ── F1：已修复（pad() 用 rowDirty 判据）─────────────

test("I2.F1 pad() 必须 flush 未对齐的残缺行（原 6 个落点）", async () => {
  // F1 修复前：payloadSize ∈ {1,2,3,9,10,11} 时 pad() 的 `col > 0` 判据漏掉
  // "col 已归零但 rowBuf 有脏字节" 的部分行，流长度对、内容错。
  // 修复后：这 6 个 payloadSize 的整段必须与输入逐字节一致。
  const F1_CASES = [1, 2, 3, 9, 10, 11];

  for (const payloadSize of F1_CASES) {
    const payload = new Uint8Array(payloadSize);
    for (let i = 0; i < payloadSize; i++) payload[i] = 0xa0 + i;
    const { stream, rows, tail } = await run(payloadSize, [payload]);
    const g = expectGeometry(payloadSize);

    assert.equal(stream.length, g.ps, "payloadSize=" + payloadSize + " 流长度应为 ps=" + g.ps);
    assert.equal(
      rows.reduce((s, r) => s + r.length, 0),
      g.pds,
      "payloadSize=" + payloadSize + " rows 总长应为 pds=" + g.pds,
    );
    assert.equal(tail.length, g.tailSize, "payloadSize=" + payloadSize + " 尾巴长度");
    assert.ok(
      eqBytes(stream.subarray(0, payloadSize), payload),
      "payloadSize=" + payloadSize + " 整段与输入不符 @" +
        firstDiff(stream.subarray(0, payloadSize), payload) +
        " got=" + hex(stream.subarray(0, payloadSize), 16) +
        " want=" + hex(payload, 16),
    );
  }

  // 最小复现原样固定：payloadSize=1 时流首字节必须是 0xa0（修复前是 0x00）
  const { stream } = await run(1, [new Uint8Array([0xa0])]);
  assert.equal(stream.length, 9, "流长度 ps=9");
  assert.equal(stream[0], 0xa0, "像素区首字节必须为 0xa0（修复前为 0x00）");
  assert.equal(stream[1], 0x00, "未写入的像素字节应为 0");
});

test("I2.F1a 穷举 0..400：任何 payloadSize 都不得丢字节", async () => {
  // 这条把 F1 的完整射程钉住：不再只测 6 个已知落点，
  // 而是穷举确认修复对**所有** payloadSize 都成立。
  const hits = [];
  for (let payloadSize = 0; payloadSize <= 400; payloadSize++) {
    const payload = new Uint8Array(payloadSize);
    for (let i = 0; i < payloadSize; i++) payload[i] = (i * 7 + 0x33) & 0xff;
    const { stream } = await run(payloadSize, [payload]);
    const got = stream.subarray(0, payloadSize);
    if (!eqBytes(got, payload)) {
      const g = expectGeometry(payloadSize);
      hits.push({
        payloadSize,
        k: g.k,
        ps: g.ps,
        pds: g.pds,
        diff: firstDiff(got, payload),
      });
    }
  }
  assert.deepEqual(hits, [], "仍有 payloadSize 丢字节: " + JSON.stringify(hits.slice(0, 10)));
});

test("I2.F1c 修复不得误 flush 尾巴区（bp 进入尾巴后 rowDirty 不置位）", async () => {
  // 用户点名的陷阱：bp 已到 ps（尾巴区）时不能误 flush。
  // 用 tailSize 很大的用例：payloadSize 小、ps 远小于 pds 时尾巴最长。
  for (const payloadSize of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]) {
    const g = expectGeometry(payloadSize);
    const payload = new Uint8Array(payloadSize);
    for (let i = 0; i < payloadSize; i++) payload[i] = 0xc0 + i;
    const { stream, rows, tail } = await run(payloadSize, [payload]);
    // 行数必须恰为 h（不多不少）
    assert.equal(
      rows.length,
      g.h,
      "payloadSize=" + payloadSize + " 行数应为 h=" + g.h + "，实际 " + rows.length +
        "（多出来说明尾巴区被误 flush）",
    );
    assert.equal(tail.length, g.tailSize, "payloadSize=" + payloadSize + " 尾巴长度");
    assert.equal(stream.length, g.ps, "payloadSize=" + payloadSize + " 流长度");
    // 尾巴区的内容必须原样出现在流末尾
    assert.ok(
      eqBytes(stream.subarray(g.pds), tail),
      "payloadSize=" + payloadSize + " 流末尾应为尾巴",
    );
  }
});

test("I2.F1b 钉住历史触发集合（防止 pad 判据被改回 col > 0）", async () => {
  // F1 已修复，但这条保留：它把"旧判据在哪些参数下会失效"写死。
  // 若有人把 pad() 改回 `col > 0`，I2.F1 会红；这条则说明为什么是那 6 个参数。
  //
  // 旧判据失效条件：payload 在像素区内写完 (payloadSize < pds)、
  // 停在未对齐像素 (payloadSize % 4 != 0)、恰好停在行首 (floor(payloadSize/4) % k == 0)。
  assert.equal(wasF1Case(33), false, "payloadSize=33（F2P6 数据卷下界）不属历史触发集合");
  assert.equal(wasF1Case(68), false, "payloadSize=68（F2P6 索引卷下界）不属历史触发集合");

  let maxHit = -1;
  for (let p = 0; p <= 2000; p++) if (wasF1Case(p)) maxHit = p;
  assert.equal(maxHit, 11, "历史触发集合的最大 payloadSize 应为 11");

  const predicted = [];
  for (let p = 0; p <= 400; p++) if (wasF1Case(p)) predicted.push(p);
  assert.deepEqual(predicted, [1, 2, 3, 9, 10, 11], "历史触发集合应为 {1,2,3,9,10,11}");

  // 反向确认：这 6 个参数在**修复后**确实不再丢字节（与 I2.F1 互补）
  for (const p of predicted) {
    const payload = new Uint8Array(p);
    for (let i = 0; i < p; i++) payload[i] = 0x5a ^ i;
    const { stream } = await run(p, [payload]);
    assert.ok(
      eqBytes(stream.subarray(0, p), payload),
      "历史触发参数 payloadSize=" + p + " 修复后仍丢字节",
    );
  }
});

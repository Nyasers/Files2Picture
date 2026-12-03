// ═══════════════════════════════════════════════
// I11 — 分卷字节数与 payloadSize 严格对应
//
// 命题：每个分卷的产出字节数恰为 54 + 8 + seg.payloadSize，
//       且 encodeXxxSegment 必须调用 closeStream()。
// 附：precomputeSegments 的 payloadSize 与 buildBMPStream 的几何必须自洽。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  expectGeometry,
  precomputeSegments,
  payloadForTarget,
  eqBytes,
  Rng,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
  BMP_HEADER_SIZE,
  SLACK,
  minTargetFor,
} from "./harness.js";

test("I11.a 每个分卷字节数 == 54 + 8 + payloadSize", async () => {
  await withSeed(0x11a1, async (rng) => {
    const datas = [rng.bytes(10000), rng.bytes(500), rng.bytes(0)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [0, 700, 2000, 100000]) {
      const enc = await encodeFiles(files, "pw", target);
      assert.equal(
        enc.blobs.length,
        enc.segInfo.segCount,
        "target=" + target + " 分卷数不符",
      );
      for (let i = 0; i < enc.blobs.length; i++) {
        const seg = enc.segInfo.segments[i];
        const want = BMP_HEADER_SIZE + SLACK + seg.payloadSize;
        assert.equal(
          enc.blobs[i].length,
          want,
          "target=" + target + " seg" + i + "(" + seg.type + ") 长度 " +
            enc.blobs[i].length + " != " + want,
        );
      }
    }
  });
});

test("I11.b payloadSize 与几何公式自洽", async () => {
  // 注意：target 过小时 precomputeSegments 会拒绝（文件列表装不下），
  // 所以这里只取足够大的 target。
  for (const target of [700, 2000, 65536, 1048576, 4 * 1024 ** 3]) {
    const segInfo = precomputeSegments([{ name: "a", size: 1000 }], target);
    for (const seg of segInfo.segments) {
      const g = expectGeometry(seg.payloadSize);
      assert.equal(g.fs, BMP_HEADER_SIZE + SLACK + seg.payloadSize);
      assert.ok(g.tailSize >= 0, "payloadSize=" + seg.payloadSize + " tailSize<0");
    }
  }
});

test("I11.c payloadForTarget 边界", async () => {
  // ps = target - 54；ps <= 8 时返回 0；否则 ps - 8
  for (const [target, want] of [
    [0, 0],
    [54, 0],
    [62, 0],
    [63, 1],
    [70, 8],
    [71, 9],
    [100, 38],
    [1048576, 1048576 - 62],
  ]) {
    assert.equal(
      payloadForTarget(target),
      want,
      "payloadForTarget(" + target + ") = " + payloadForTarget(target) + " != " + want,
    );
  }
});

test("I11.d targetBmpSize <= 0 时单卷，payloadSize = 68 + fileListSize + totalData", async () => {
  await withSeed(0x11a2, async (rng) => {
    const datas = [rng.bytes(1000), rng.bytes(2000)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [0, -1, -1000]) {
      const segInfo = precomputeSegments(
        files.map((f) => ({ name: f.name, size: f.size })), target,
      );
      assert.equal(segInfo.segCount, 1, "target=" + target + " 应为单卷");
      assert.equal(
        segInfo.segments[0].payloadSize,
        INDEX_HEADER_SIZE + 32 + segInfo.fileListSize + segInfo.fileTotalData,
        "target=" + target + " payloadSize 公式不符",
      );
      // 实际产物长度也对得上
      const enc = await encodeFiles(files, "pw", target);
      assert.equal(
        enc.blobs[0].length,
        BMP_HEADER_SIZE + SLACK + segInfo.segments[0].payloadSize,
      );
    }
  });
});

test("I11.e 所有分卷 dataSize 之和 == fileTotalData", async () => {
  await withSeed(0x11a3, async (rng) => {
    const datas = [rng.bytes(5000), rng.bytes(1), rng.bytes(0)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [0, 500, 1000, 3000]) {
      const segInfo = precomputeSegments(
        files.map((f) => ({ name: f.name, size: f.size })), target,
      );
      const sum = segInfo.segments.reduce((s, x) => s + x.dataSize, 0);
      assert.equal(
        sum,
        segInfo.fileTotalData,
        "target=" + target + " dataSize 之和 " + sum + " != " + segInfo.fileTotalData,
      );
      // 每个数据卷的 dataOffset 连续
      let cum = 0;
      for (const seg of segInfo.segments) {
        assert.equal(
          seg.dataOffset,
          cum,
          "target=" + target + " seg" + seg.segID + " dataOffset " +
            seg.dataOffset + " != " + cum,
        );
        cum += seg.dataSize;
      }
    }
  });
});

test("I11.f 数据卷 payloadSize = 32 + dataSize，索引卷 = 36 + meta + data", async () => {
  await withSeed(0x11a4, async (rng) => {
    const files = [mkFile("a.bin", rng.bytes(8000))];
    const enc = await encodeFiles(files, "pw", 2000);
    const segInfo = enc.segInfo;
    const idx = segInfo.segments[0];
    assert.equal(
      idx.payloadSize,
      INDEX_HEADER_SIZE + 32 + segInfo.fileListSize + idx.dataSize,
      "索引卷 payloadSize 公式不符",
    );
    for (const seg of segInfo.segments.slice(1)) {
      assert.equal(
        seg.payloadSize,
        DATA_HEADER_SIZE + seg.dataSize,
        "seg" + seg.segID + " payloadSize 公式不符",
      );
    }
  });
});

test("I11.g closeStream 必须被调用（harness 已强制）", async () => {
  // encodeFiles 内部断言 closeStream 被调用；这里正向跑一遍确认
  await withSeed(0x11a5, async (rng) => {
    const enc = await encodeFiles([mkFile("a.bin", rng.bytes(100))], "pw", 0);
    assert.equal(enc.blobs.length, 1);
    assert.ok(enc.blobs[0].length > 54);
  });
});

test("I11.h 文件列表装不下时必须明确拒绝（真正的最小 target 是 68+fileListSize）", async () => {
  // 关键：能装下的最小 target 由**索引卷固定部分**决定，
  // 而不是"全部数据塞进索引卷"所需的大小。
  //   payloadForTarget(target) >= 68 + fileListSize
  //   ⇔ target >= 54 + 8 + 68 + fileListSize
  // 小于此值时 precomputeSegments 抛错；等于此值时 dataInIndex == 0（数据全进数据卷）。
  const name = "x".repeat(200);
  const files = [{ name, size: 1000 }];
  const base = precomputeSegments(files, 0);
  const minTarget = 54 + 8 + 68 + base.fileListSize;

  for (const target of [1, 54, 100, 200, minTarget - 1]) {
    assert.throws(
      () => precomputeSegments(files, target),
      /装不下|至少需要/,
      "target=" + target + " 应被拒绝",
    );
  }

  // 刚好装下：dataInIndex == 0
  const atMin = precomputeSegments(files, minTarget);
  assert.equal(
    atMin.segments[0].dataSize,
    0,
    "minTarget=" + minTarget + " 时 dataInIndex 应为 0",
  );
  assert.ok(atMin.segCount > 1, "数据应全部进数据卷");

  // 略大一点：dataInIndex 开始 > 0
  const above = precomputeSegments(files, minTarget + 1);
  assert.equal(above.segments[0].dataSize, 1, "minTarget+1 时 dataInIndex 应为 1");

  // 单卷所需的最小 target（全部数据塞进索引卷）
  const singleTarget = 54 + 8 + base.segments[0].payloadSize;
  const single = precomputeSegments(files, singleTarget);
  assert.equal(single.segCount, 1, "singleTarget=" + singleTarget + " 应为单卷");
  assert.equal(
    precomputeSegments(files, singleTarget - 1).segCount,
    2,
    "singleTarget-1 应分成 2 卷（不是被拒绝）",
  );
});

test("I11.i 分卷数随 target 单调不增", async () => {
  await withSeed(0x11a6, async (rng) => {
    const files = [mkFile("a.bin", rng.bytes(50000))];
    let prev = Infinity;
    const observed = [];
    for (const target of [400, 600, 1000, 2000, 5000, 10000, 50000, 200000, 0]) {
      const segInfo = precomputeSegments(
        files.map((f) => ({ name: f.name, size: f.size })), target,
      );
      observed.push({ target, segCount: segInfo.segCount });
      assert.ok(
        segInfo.segCount <= prev,
        "target=" + target + " segCount=" + segInfo.segCount + " 比上一个 " + prev + " 还多",
      );
      prev = segInfo.segCount;
    }
    assert.ok(observed[observed.length - 1].segCount === 1, "target=0 应为单卷");
  });
});

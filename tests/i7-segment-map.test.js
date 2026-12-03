// ═══════════════════════════════════════════════
// I7 — 分卷映射连续覆盖
//
// 命题：buildSegmentMap 产出的 [globalStart, globalEnd) 必须
//   1. 从 0 开始，段间首尾相接
//   2. 末段 globalEnd == 全部文件大小之和
//   3. 各段 dataSize 之和 == fileTotalData
//   4. segID 严格递增
//
// F4（已修复）：buildSegmentMap 曾在 sort 后直接按顺序累加，不检查 segID 重复。
// 重复的分卷被当成两段不同数据，把后续段的 globalStart 全部推后 → 文件静默错位。
// 现在在累加前校验：重复 / 断号 / 出现 0 一律 throw。回归用例 I7.F4 / F4b / F4c / F4d。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  eqBytes,
  firstDiff,
  hex,
  Rng,
  knownBug,
  referenceSegmentMap,
  precomputeSegments,
  readF2P6Header,
  verifyDataSegment,
  decodeIndexSegment,
  extractFileData,
  toBlob,
} from "./harness.js";

/** 断言映射连续覆盖 [0, total) */
function assertContiguous(map, total, ctx) {
  let cum = 0;
  for (const s of map) {
    assert.equal(
      s.globalStart,
      cum,
      ctx + " seg" + s.segID + " globalStart=" + s.globalStart + " 期望 " + cum + "（有空洞或重叠）",
    );
    assert.ok(
      s.globalEnd >= s.globalStart,
      ctx + " seg" + s.segID + " globalEnd < globalStart",
    );
    cum = s.globalEnd;
  }
  assert.equal(cum, total, ctx + " 映射末端=" + cum + " 期望 total=" + total);
}

test("I7.a 正常输入：映射从 0 连续覆盖到 totalData", async () => {
  await withSeed(0x7a01, async (rng) => {
    const datas = [rng.bytes(9000), rng.bytes(7000), rng.bytes(1), rng.bytes(0)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [0, 700, 1000, 2000, 5000, 100000]) {
      const enc = await encodeFiles(files, "pw", target);
      const dec = await decodeAll(enc.blobs, "pw");
      const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);
      const total = dec.entries.reduce((s, e) => s + e.size, 0);
      assertContiguous(map, total, "target=" + target + " segs=" + enc.segInfo.segCount);
    }
  });
});

test("I7.b segID 严格递增，且数据卷 dataSize 之和 == fileTotalData - dataInIndex", async () => {
  await withSeed(0x7a02, async (rng) => {
    const datas = [rng.bytes(20000), rng.bytes(300)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [500, 1500, 4000]) {
      const enc = await encodeFiles(files, "pw", target);
      const dec = await decodeAll(enc.blobs, "pw");
      const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);

      for (let i = 1; i < map.length; i++) {
        assert.ok(
          map[i].segID > map[i - 1].segID,
          "segID 未严格递增: " + map.map((s) => s.segID).join(","),
        );
      }
      const dataSum = dec.dataSegments.reduce((s, x) => s + x.dataSize, 0);
      assert.equal(
        dataSum,
        enc.segInfo.fileTotalData - enc.segInfo.segments[0].dataSize,
        "数据卷 dataSize 之和与 precomputeSegments 不符",
      );
      // 各卷 dataSize 之和 == fileTotalData
      const allSum = enc.segInfo.segments.reduce((s, x) => s + x.dataSize, 0);
      assert.equal(
        allSum,
        enc.segInfo.fileTotalData,
        "所有分卷 dataSize 之和 != fileTotalData",
      );
    }
  });
});

test("I7.c 解码器推算的 dataInIndex 与 precomputeSegments 一致", async () => {
  await withSeed(0x7a03, async (rng) => {
    const datas = [rng.bytes(4000), rng.bytes(1000)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    for (const target of [0, 2000, 5000]) {
      const segInfo = precomputeSegments(
        files.map((f) => ({ name: f.name, size: f.size })), target,
      );
      const enc = await encodeFiles(files, "pw", target);
      const dec = await decodeAll(enc.blobs, "pw");
      assert.equal(
        dec.indexInfo.dataInIndex,
        segInfo.segments[0].dataSize,
        "target=" + target + " dataInIndex 推算不符",
      );
      assert.equal(
        dec.indexInfo.indexDataPayloadOffset,
        36 + 32 + segInfo.fileListSize,
        "target=" + target + " indexDataPayloadOffset 推算不符",
      );
    }
  });
});

test("I7.d dataInIndex == 0 时映射从第一数据卷开始", async () => {
  await withSeed(0x7a04, async (rng) => {
    // dataInIndex == 0 只在 payloadForTarget == 68 + fileListSize 这一个点上成立：
    //   dataInIndex > 0 的条件是 payloadForTarget - 36 > 32 + fileListSize
    //   兜底检查要求        payloadForTarget >= 68 + fileListSize
    // 两者夹出唯一解 payloadForTarget = 68 + fileListSize。
    const datas = [rng.bytes(4000), rng.bytes(50)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    const base = precomputeSegments(
      files.map((f) => ({ name: f.name, size: f.size })), 0,
    );
    const target = 54 + 8 + 68 + base.fileListSize;

    const segInfo = precomputeSegments(
      files.map((f) => ({ name: f.name, size: f.size })), target,
    );
    assert.equal(
      segInfo.segments[0].dataSize,
      0,
      "构造失败：target=" + target + " 时 dataInIndex 应为 0，实际 " +
        segInfo.segments[0].dataSize,
    );

    const enc = await encodeFiles(files, "pw", target);
    const dec = await decodeAll(enc.blobs, "pw");
    const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);
    const total = dec.entries.reduce((s, e) => s + e.size, 0);

    assertContiguous(map, total, "target=" + target);
    assert.equal(map[0].segID, 1, "dataInIndex=0 时首段应为 segID=1");
    assert.equal(map[0].globalStart, 0, "首段 globalStart 应为 0");
    for (let i = 0; i < files.length; i++) {
      assert.ok(
        eqBytes(dec.files[i].data, datas[i]),
        "target=" + target + " file" + i + " 内容不符 diff@" +
          firstDiff(dec.files[i].data, datas[i]),
      );
    }

    // 再验：target 比这个点小 1 → 应被拒绝；大 1 → dataInIndex 变 1
    assert.throws(
      () => precomputeSegments(files.map((f) => ({ name: f.name, size: f.size })), target - 1),
      /装不下/,
      "target-1 应被拒绝",
    );
    const bigger = precomputeSegments(
      files.map((f) => ({ name: f.name, size: f.size })), target + 1,
    );
    assert.equal(bigger.segments[0].dataSize, 1, "target+1 时 dataInIndex 应为 1");
  });
});

test("I7.e 分卷乱序输入仍能拼回", async () => {
  await withSeed(0x7a05, async (rng) => {
    const data = rng.bytes(8000);
    const files = [mkFile("a.bin", data)];
    const enc = await encodeFiles(files, "pw", 1500);
    assert.ok(enc.segInfo.segCount >= 3, "需要多分卷，实际 " + enc.segInfo.segCount);

    for (let trial = 0; trial < 6; trial++) {
      const order = rng.shuffle(enc.blobs.map((_, i) => i));
      const shuffled = order.map((i) => enc.blobs[i]);
      const dec = await decodeAll(shuffled, "pw");
      assert.ok(
        eqBytes(dec.files[0].data, data),
        "乱序 " + JSON.stringify(order) + " 拼回不符 diff@" +
          firstDiff(dec.files[0].data, data),
      );
    }
  });
});

test("I7.f 单文件跨越索引卷 + 多个数据卷", async () => {
  await withSeed(0x7a06, async (rng) => {
    const data = rng.bytes(30000);
    const enc = await encodeFiles([mkFile("big.bin", data)], "pw", 2000);
    const dec = await decodeAll(enc.blobs, "pw");
    const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);
    assert.ok(map.length >= 4, "需要至少 4 段，实际 " + map.length);
    // 索引卷承载了数据（dataInIndex > 0）
    assert.ok(map[0].segID === 0, "首段应为索引卷");
    assert.ok(
      eqBytes(dec.files[0].data, data),
      "跨多卷文件不符 diff@" + firstDiff(dec.files[0].data, data),
    );
  });
});

test("I7.G 缺分卷必须被明确拒绝（不得静默短读）", async () => {
  await withSeed(0x7a07, async (rng) => {
    const data = rng.bytes(8000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 1500);
    for (let drop = 1; drop < enc.blobs.length; drop++) {
      const partial = enc.blobs.filter((_, i) => i !== drop);
      await assert.rejects(
        () => decodeAll(partial, "pw"),
        /缺少数据分卷/,
        "丢掉 segID=" + drop + " 应报缺少分卷",
      );
    }
  });
});

// ── F4：已修复（buildSegmentMap 校验 segID）────────────

test("I7.F4 重复 segID 必须被拒绝（不再构造重叠映射）", async () => {
  await withSeed(0x7a08, async (rng) => {
    const a = rng.bytes(3000);
    const b = rng.bytes(3000);
    const files = [mkFile("a.bin", a), mkFile("b.bin", b)];
    const enc = await encodeFiles(files, "pw", 2000);
    assert.ok(enc.segInfo.segCount >= 3, "需要多分卷");

    // 基线：正常分卷必须仍然完全正确（修复不能误伤正常路径）
    const clean = await decodeAll(enc.blobs, "pw");
    assert.ok(
      eqBytes(clean.files[0].data, a) && eqBytes(clean.files[1].data, b),
      "基线解码就错了，本用例无意义",
    );

    // 重复塞入 segID=1 → 必须显式抛错，且消息里点名重复的 id
    await assert.rejects(
      () => decodeAll([...enc.blobs, enc.blobs[1]], "pw"),
      (e) => {
        assert.match(e.message, /segID 重复/);
        assert.match(e.message, /\b1\b/);
        return true;
      },
      "重复 segID=1 必须被拒绝，不得返回内容错位的文件",
    );

    // 重复索引分卷之外的任意数据卷也一样
    await assert.rejects(
      () => decodeAll([...enc.blobs, enc.blobs[2]], "pw"),
      /segID 重复/,
      "重复 segID=2 也必须被拒绝",
    );
  });
});

test("I7.F4b segID 断号必须被拒绝", async () => {
  await withSeed(0x7a09, async (rng) => {
    const data = rng.bytes(6000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 1500);
    assert.ok(enc.segInfo.segCount >= 3, "需要多分卷");

    // 丢掉中间一个数据卷 → segID 出现断号
    const gap = enc.blobs.filter((_, i) => i !== 1);
    await assert.rejects(
      () => decodeAll(gap, "pw"),
      /segID 不连续|缺少数据分卷/,
      "segID 断号必须被拒绝",
    );
  });
});

test("I7.F4c 数据分卷 segID=0 必须被拒绝（0 保留给索引卷）", async () => {
  await withSeed(0x7a0b, async (rng) => {
    const enc = await encodeFiles([mkFile("a.bin", rng.bytes(100))], "pw", 0);
    const idxInfo = await decodeIndexSegment(toBlob(enc.blobs[0]), "pw", 64);
    // 手工构造一个 segID=0 的"数据分卷"描述
    const bogus = [{
      segID: 0,
      segSalt: new Uint8Array(16),
      dataSize: 10,
      dataOffset: 32,
      bmpMeta: idxInfo.bmpMeta,
    }];
    await assert.rejects(
      () => extractFileData(idxInfo, bogus, 0),
      /segID 不能为 0/,
      "dataSegments 里出现 segID=0 必须被拒绝",
    );
  });
});

test("I7.F4d 元数据仍完好解析（拒绝发生在映射构建时）", async () => {
  await withSeed(0x7a0c, async (rng) => {
    const datas = [rng.bytes(2000), rng.bytes(2000)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    const enc = await encodeFiles(files, "pw", 1500);
    const clean = await decodeAll(enc.blobs, "pw");

    // 索引卷本身仍然解析得出来（重复分卷不影响索引卷）
    const dupIdx = await decodeIndexSegment(toBlob(enc.blobs[0]), "pw", 64);
    assert.deepEqual(
      dupIdx.entries.map((e) => [e.name, e.size]),
      clean.entries.map((e) => [e.name, e.size]),
      "索引卷条目解析不应受重复数据卷影响",
    );

    // 但整体解码必须失败（buildSegmentMap 在 extractFileData 里抛）
    await assert.rejects(
      () => decodeAll([...enc.blobs, enc.blobs[1]], "pw"),
      /segID 重复/,
      "整体解码必须失败",
    );
  });
});

test("I7.H 重复索引分卷必须被拒绝", async () => {
  await withSeed(0x7a0a, async (rng) => {
    const enc = await encodeFiles([mkFile("a.bin", rng.bytes(100))], "pw", 0);
    await assert.rejects(
      () => decodeAll([enc.blobs[0], enc.blobs[0]], "pw"),
      /多个索引分卷/,
      "两个索引卷应被拒绝",
    );
  });
});

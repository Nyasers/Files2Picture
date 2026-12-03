// ═══════════════════════════════════════════════
// Fuzz — 固定 seed 的属性 fuzz（≥10000 组）
//
// 每组随机：文件数、各文件大小、文件名、密码、targetBmpSize、chunkSize。
// 断言：往返逐字节一致 + 映射连续 + 分卷字节数正确 + 两条提取路径一致。
// 失败时断言消息带 seed 与全部参数，可直接复现。
//
// 规模控制：F2P_FUZZ_N 可调（默认 10000）。
//   PBKDF2(iter=10000) 约 1.6ms/次，编码+解码每轮 2 次派生。
//   为把 10000 组压进可接受时间，fuzz 用 iter=1（不影响任何被测逻辑，
//   PBKDF2 迭代数只是 KDF 成本参数，与编解码正确性无关），
//   另有一组 iter=10000 的抽样做真实参数校验。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withSeed,
  Rng,
  mkFile,
  encodeFiles,
  decodeAll,
  extractFileData,
  extractFileDataRange,
  eqBytes,
  firstDiff,
  hex,
  describeFiles,
  precomputeSegments,
  referenceSegmentMap,
  expectGeometry,
  minTargetFor,
  BMP_HEADER_SIZE,
  SLACK,
  TARGET_DEFAULT,
} from "./harness.js";

const N = parseInt(process.env.F2P_FUZZ_N || "10000", 10);
const FUZZ_SEED = 0xf2b6_0001;

/** 名字池：ASCII / 中文 / emoji / 空 / 长 */
const NAMES = [
  "", "a", "a.txt", "file.bin", "中文名.dat", "日本語.txt", "🎉.bin",
  "with space.txt", "a/b/c.txt", "x".repeat(63), "x".repeat(200),
  "中".repeat(50), "🔐🔐🔐.key",
];

/** 大小池：含所有小尺寸边界 + 大尺寸 */
const SIZES = [
  0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 31, 32, 33, 63, 64, 65,
  100, 255, 256, 1000, 1023, 1024, 1025, 4095, 4096, 4097,
  65535, 65536, 65537, 100000,
];

const PWD_POOL = ["", "a", "pw", "密码", "🔐", "x".repeat(100), "  sp  ", "\u0000"];

const TARGETS = [
  0, -1, 700, 1000, 1500, 2000, 4000, 10000, 65536, 100000, TARGET_DEFAULT,
];

const CHUNKS = [1, 2, 4, 16, 64];

/** 构造一组随机文件 */
function genFiles(rng, trial) {
  const n = rng.int(0, 5);
  const files = [];
  const datas = [];
  for (let i = 0; i < n; i++) {
    const size = rng.pick(SIZES);
    const d = rng.bytes(size);
    datas.push(d);
    // 名字去重（同名不影响正确性，但便于阅读）
    const base = rng.pick(NAMES);
    files.push(mkFile(base === "" ? "" : base + (n > 1 ? "_" + i : ""), d));
  }
  return { files, datas };
}

test("FUZZ.a 主循环：" + N + " 组随机往返", async () => {
  let trials = 0;
  let skippedTooSmall = 0;
  let multiSeg = 0;
  let zeroFiles = 0;
  let maxSegs = 0;
  let bytesTotal = 0;

  await withSeed(FUZZ_SEED, async (rng) => {
    for (let trial = 0; trial < N; trial++) {
      const { files, datas } = genFiles(rng, trial);
      const pwd = rng.pick(PWD_POOL);
      const target = rng.pick(TARGETS);
      const chunkSize = rng.pick(CHUNKS);
      const iter = 1; // fuzz 用低成本 KDF，见文件头说明

      const params = {
        trial,
        target,
        chunkSize,
        iter,
        pwd: JSON.stringify(pwd),
        files: files.map((f) => [f.name, f.size]),
      };
      const tag =
        "seed=" + FUZZ_SEED + " trial=" + trial +
        " target=" + target + " chunk=" + chunkSize +
        " pwd=" + JSON.stringify(pwd).slice(0, 20) +
        " files=" + describeFiles(files);

      let enc;
      try {
        enc = await encodeFiles(files, pwd, target, { iter, chunkSize });
      } catch (e) {
        // 文件列表装不下索引卷 —— 合法拒绝
        if (/装不下|至少需要/.test(e.message)) {
          skippedTooSmall++;
          continue;
        }
        assert.fail(tag + " 编码意外抛错: " + e.message);
      }
      trials++;
      bytesTotal += enc.blobs.reduce((s, b) => s + b.length, 0);
      if (enc.segInfo.segCount > 1) multiSeg++;
      maxSegs = Math.max(maxSegs, enc.segInfo.segCount);
      if (files.length === 0) zeroFiles++;

      // 1. 分卷字节数
      assert.equal(
        enc.blobs.length,
        enc.segInfo.segCount,
        tag + " 分卷数不符",
      );
      for (let i = 0; i < enc.blobs.length; i++) {
        const seg = enc.segInfo.segments[i];
        const want = BMP_HEADER_SIZE + SLACK + seg.payloadSize;
        assert.equal(
          enc.blobs[i].length,
          want,
          tag + " seg" + i + " 长度 " + enc.blobs[i].length + " != " + want,
        );
      }

      // 2. 解码
      let dec;
      try {
        dec = await decodeAll(enc.blobs, pwd, { chunkSizeKB: rng.pick([1, 4, 64]) });
      } catch (e) {
        assert.fail(tag + " 解码意外抛错: " + e.message);
      }

      // 3. 往返一致
      assert.equal(dec.entries.length, files.length, tag + " 文件数不符");
      for (let i = 0; i < files.length; i++) {
        assert.equal(
          dec.entries[i].name,
          files[i].name,
          tag + " 文件 " + i + " 名称不符: " + JSON.stringify(dec.entries[i].name),
        );
        assert.equal(
          dec.entries[i].size,
          datas[i].length,
          tag + " 文件 " + i + " 声明大小不符",
        );
        assert.ok(
          eqBytes(dec.files[i].data, datas[i]),
          tag + " 文件 " + i + " 数据不符 len=" + dec.files[i].data.length +
            "/" + datas[i].length + " diff@" + firstDiff(dec.files[i].data, datas[i]) +
            " got=" + hex(dec.files[i].data, 16) + " want=" + hex(datas[i], 16),
        );
      }

      // 4. 映射连续覆盖
      const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);
      const total = dec.entries.reduce((s, e) => s + e.size, 0);
      let cum = 0;
      for (const s of map) {
        assert.equal(
          s.globalStart,
          cum,
          tag + " 映射 seg" + s.segID + " globalStart=" + s.globalStart + " != " + cum,
        );
        cum = s.globalEnd;
      }
      assert.equal(cum, total, tag + " 映射末端 " + cum + " != total " + total);

      // 5. 两条提取路径抽样一致（每轮只抽一个文件，控制耗时）
      if (files.length > 0) {
        const fi = rng.int(0, files.length - 1);
        const size = dec.entries[fi].size;
        if (size > 0) {
          const rs = rng.int(0, size - 1);
          const rl = rng.int(1, size - rs);
          const full = await extractFileData(dec.indexInfo, dec.dataSegments, fi);
          const part = await extractFileDataRange(
            dec.indexInfo, dec.dataSegments, fi, rs, rl,
          );
          const want = full.subarray(rs, rs + rl);
          assert.ok(
            eqBytes(part, want),
            tag + " file" + fi + " range=" + rs + "+" + rl + " 两条路径不一致",
          );
        }
      }
    }
  });

  // 汇总输出，便于人工核对覆盖面
  console.log(
    "  [fuzz] 执行 " + trials + " 组（拒绝 " + skippedTooSmall + " 组 target 过小）" +
      "，多分卷 " + multiSeg + " 组，0 文件 " + zeroFiles +
      " 组，最大分卷数 " + maxSegs + "，累计产出 " + bytesTotal + " 字节",
  );
  assert.ok(trials >= N * 0.9, "有效组数太少: " + trials + "/" + N);
});

test("FUZZ.b 真实参数抽样（iter=10000）：" + 100 + " 组", async () => {
  await withSeed(FUZZ_SEED + 1, async (rng) => {
    for (let trial = 0; trial < 100; trial++) {
      const { files, datas } = genFiles(rng, trial);
      const pwd = rng.pick(PWD_POOL);
      const target = rng.pick([0, 2000, 10000, TARGET_DEFAULT]);
      const tag =
        "seed=" + (FUZZ_SEED + 1) + " trial=" + trial +
        " target=" + target + " files=" + describeFiles(files);
      let enc;
      try {
        enc = await encodeFiles(files, pwd, target); // 默认 iter=10000
      } catch (e) {
        if (/装不下|至少需要/.test(e.message)) continue;
        assert.fail(tag + " 编码抛错: " + e.message);
      }
      const dec = await decodeAll(enc.blobs, pwd);
      for (let i = 0; i < files.length; i++) {
        assert.ok(
          eqBytes(dec.files[i].data, datas[i]),
          tag + " 文件 " + i + " 数据不符 diff@" + firstDiff(dec.files[i].data, datas[i]),
        );
        assert.equal(dec.entries[i].name, files[i].name, tag + " 名称不符");
      }
    }
  });
});

test("FUZZ.c 分片策略 fuzz：随机切分 payload 驱动 buildBMPStream", async () => {
  // 专测 I2：用随机切法写同一 payload，结果必须与整块写入一致。
  const { buildBMPStream, cat } = await import("./harness.js");
  const rng = new Rng(FUZZ_SEED + 2);
  // 避开 F1 触发区（pds > ps 且未对齐）
  const sizes = [];
  for (let p = 0; p <= 3000; p++) {
    const g = expectGeometry(p);
    const f1 = p < g.pds && p % 4 !== 0 && Math.floor(p / 4) % g.k === 0;
    if (!f1) sizes.push(p);
  }

  for (let trial = 0; trial < 2000; trial++) {
    const payloadSize = rng.pick(sizes);
    const payload = rng.bytes(payloadSize);

    // 参考：整块写入
    const rowsRef = [];
    const bmpRef = buildBMPStream(payloadSize, (r) => rowsRef.push(r));
    bmpRef.wChunk(payload);
    const tailRef = bmpRef.pad();
    await bmpRef.flushAll();
    const ref = cat([...rowsRef, tailRef]);

    // 随机切分
    const parts = [];
    let off = 0;
    while (off < payload.length) {
      const n = Math.min(rng.int(1, 97), payload.length - off);
      parts.push(payload.subarray(off, off + n));
      off += n;
    }
    const rows = [];
    const bmp = buildBMPStream(payloadSize, (r) => rows.push(r));
    for (const p of parts) bmp.wChunk(p);
    const tail = bmp.pad();
    await bmp.flushAll();
    const got = cat([...rows, tail]);

    assert.ok(
      eqBytes(got, ref),
      "seed=" + (FUZZ_SEED + 2) + " trial=" + trial +
        " payloadSize=" + payloadSize + " 切分策略改变了结果" +
        " diff@" + firstDiff(got, ref),
    );
    assert.equal(got.length, expectGeometry(payloadSize).ps, "流长度应为 ps");
  }
});

test("FUZZ.d 损坏 fuzz：随机单字节翻转必须被检测或改变结果", async () => {
  await withSeed(FUZZ_SEED + 3, async (rng) => {
    let checked = 0;
    for (let trial = 0; trial < 200; trial++) {
      const data = rng.bytes(rng.int(1, 3000));
      const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0, { iter: 1 });
      const blob = enc.blobs[0];
      // 只翻转文件数据区（跳过头部与元数据）
      const metaEnd = 54 + 68 + enc.segInfo.fileListSize;
      const slackStart = blob.length - 8;
      if (slackStart <= metaEnd) continue;
      const pos = rng.int(metaEnd, slackStart - 1);
      const bad = Uint8Array.from(blob);
      bad[pos] ^= 0xff;
      checked++;
      let dec = null;
      try {
        dec = await decodeAll([bad], "pw");
      } catch {
        continue; // 拒绝 = 合格
      }
      assert.ok(
        !eqBytes(dec.files[0]?.data ?? new Uint8Array(0), data),
        "seed=" + (FUZZ_SEED + 3) + " trial=" + trial +
          " pos=" + pos + " 数据区翻转后仍返回相同数据",
      );
    }
    assert.ok(checked > 150, "有效组数太少: " + checked);
  });
});

test("FUZZ.e 分卷子集 fuzz：缺任一分卷必须被拒绝", async () => {
  await withSeed(FUZZ_SEED + 4, async (rng) => {
    for (let trial = 0; trial < 60; trial++) {
      const data = rng.bytes(rng.int(3000, 15000));
      const target = rng.pick([700, 1000, 1500, 2000]);
      let enc;
      try {
        enc = await encodeFiles([mkFile("a.bin", data)], "pw", target, { iter: 1 });
      } catch {
        continue;
      }
      if (enc.segInfo.segCount < 2) continue;
      // 随机丢掉一个数据卷
      const drop = rng.int(1, enc.blobs.length - 1);
      const partial = enc.blobs.filter((_, i) => i !== drop);
      await assert.rejects(
        () => decodeAll(partial, "pw"),
        /缺少数据分卷/,
        "seed=" + (FUZZ_SEED + 4) + " trial=" + trial +
          " segCount=" + enc.segInfo.segCount + " 丢掉 segID=" + drop + " 未被拒绝",
      );
    }
  });
});

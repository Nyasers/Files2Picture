// ═══════════════════════════════════════════════
// I4 — 两条提取路径一致
//
// 命题：对同一 indexInfo / dataSegments / 文件：
//   extractFileData(...)[rangeStart, rangeStart+rangeLen) == extractFileDataRange(..., rangeStart, rangeLen)
//
// HISTORY.md 2026-07-03 记过一次违反：readStart / fileEnd 漏加 entry.globalOffset，
// 导致流式路径所有文件都从全局偏移 0 读。这条不变量正是那次 bug 的判据。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  extractFileData,
  extractFileDataRange,
  eqBytes,
  firstDiff,
  hex,
  Rng,
  referenceSegmentMap,
} from "./harness.js";

/** 构造一个多文件、多分卷的场景 */
async function fixture(rng, { target = 3000, sizes = [20000, 5000, 10, 0] } = {}) {
  const datas = sizes.map((s) => rng.bytes(s));
  const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
  const enc = await encodeFiles(files, "pw", target);
  const dec = await decodeAll(enc.blobs, "pw");
  return { datas, files, enc, dec };
}

test("I4.a 全量：extractFileData 与 extractFileDataRange(0, size) 一致", async () => {
  await withSeed(0x4a01, async (rng) => {
    const { datas, dec } = await fixture(rng);
    for (let i = 0; i < dec.entries.length; i++) {
      const full = await extractFileData(dec.indexInfo, dec.dataSegments, i);
      const viaRange = await extractFileDataRange(
        dec.indexInfo, dec.dataSegments, i, 0, dec.entries[i].size,
      );
      assert.ok(
        eqBytes(full, viaRange),
        "file" + i + " size=" + dec.entries[i].size +
          " 全量路径不一致 len=" + full.length + "/" + viaRange.length +
          " diff@" + firstDiff(full, viaRange),
      );
      assert.ok(eqBytes(full, datas[i]), "file" + i + " 全量与原始数据不符");
    }
  });
});

test("I4.b 任意区间：rangeStart/rangeLen 全枚举", async () => {
  await withSeed(0x4a02, async (rng) => {
    const { datas, dec } = await fixture(rng, { target: 3000, sizes: [5000, 300, 0] });
    for (let i = 0; i < dec.entries.length; i++) {
      const size = dec.entries[i].size;
      const full = await extractFileData(dec.indexInfo, dec.dataSegments, i);
      const starts = [
        0, 1, 15, 16, 17, size - 2, size - 1, size, size + 1,
        rng.int(0, Math.max(0, size - 1)),
      ].filter((s) => s >= 0);
      const lens = [0, 1, 15, 16, 17, 32, size, size + 1, rng.int(1, Math.max(1, size))];
      for (const rs of starts) {
        for (const rl of lens) {
          const got = await extractFileDataRange(
            dec.indexInfo, dec.dataSegments, i, rs, rl,
          );
          const want = full.subarray(rs, Math.min(rs + rl, full.length));
          assert.ok(
            eqBytes(got, want),
            "file" + i + " range=" + rs + "+" + rl +
              " got len=" + got.length + " want len=" + want.length +
              " diff@" + firstDiff(got, want),
          );
        }
      }
    }
  });
});

test("I4.c 逐字节流式读取（每次 1 字节）拼回完整文件", async () => {
  await withSeed(0x4a03, async (rng) => {
    const { datas, dec } = await fixture(rng, { target: 2000, sizes: [3000, 100] });
    for (let i = 0; i < dec.entries.length; i++) {
      const size = dec.entries[i].size;
      const out = new Uint8Array(size);
      for (let off = 0; off < size; off++) {
        const b = await extractFileDataRange(
          dec.indexInfo, dec.dataSegments, i, off, 1,
        );
        assert.equal(b.length, 1, "file" + i + " off=" + off + " 单字节读返回 " + b.length);
        out[off] = b[0];
      }
      assert.ok(
        eqBytes(out, datas[i]),
        "file" + i + " 逐字节拼回不符 diff@" + firstDiff(out, datas[i]),
      );
    }
  });
});

test("I4.d 按 64KB 块流式读取（模拟 sw.js 的下载循环）", async () => {
  await withSeed(0x4a04, async (rng) => {
    const { datas, dec } = await fixture(rng, { target: 5000, sizes: [70000, 1000] });
    for (let i = 0; i < dec.entries.length; i++) {
      const size = dec.entries[i].size;
      const CHUNK = 65536;
      const parts = [];
      let off = 0;
      while (off < size) {
        const take = Math.min(CHUNK, size - off);
        const c = await extractFileDataRange(
          dec.indexInfo, dec.dataSegments, i, off, take,
        );
        assert.ok(c.length > 0, "file" + i + " off=" + off + " 返回空块，循环会卡住");
        parts.push(c);
        off += c.length;
      }
      const out = new Uint8Array(off);
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      assert.ok(
        eqBytes(out, datas[i]),
        "file" + i + " 64KB 流式拼回不符 diff@" + firstDiff(out, datas[i]),
      );
    }
  });
});

test("I4.e 区间超出文件末尾必须被裁剪，不越界读到别的文件", async () => {
  await withSeed(0x4a05, async (rng) => {
    const { datas, dec } = await fixture(rng, { target: 3000, sizes: [2000, 2000] });
    for (let i = 0; i < dec.entries.length; i++) {
      const size = dec.entries[i].size;
      const got = await extractFileDataRange(
        dec.indexInfo, dec.dataSegments, i, 0, size + 5000,
      );
      assert.equal(got.length, size, "file" + i + " 越界读应裁剪到 size=" + size);
      assert.ok(eqBytes(got, datas[i]), "file" + i + " 越界读内容不符");
    }
  });
});

test("I4.F globalOffset 回归：文件 i 的结果不得等于文件 0 的开头", async () => {
  // 直接复现 HISTORY.md 记的症状：readStart 漏加 globalOffset 时，
  // 所有文件都会从全局偏移 0 读，于是 file[i] 的内容 == file[0] 的前 size[i] 字节。
  await withSeed(0x4a06, async (rng) => {
    // 用可区分的数据：每个文件用不同填充值
    const mk = (n, v) => new Uint8Array(n).fill(v);
    const datas = [mk(3000, 0x11), mk(2000, 0x22), mk(1000, 0x33)];
    const files = datas.map((d, i) => mkFile("d" + i + ".bin", d));
    const enc = await encodeFiles(files, "pw", 2000);
    const dec = await decodeAll(enc.blobs, "pw");

    assert.ok(dec.entries.length === 3, "应有 3 个文件");
    for (let i = 0; i < 3; i++) {
      const full = await extractFileData(dec.indexInfo, dec.dataSegments, i);
      const ranged = await extractFileDataRange(
        dec.indexInfo, dec.dataSegments, i, 0, datas[i].length,
      );
      // 两条路径都必须给出本文件的内容
      assert.ok(
        eqBytes(full, datas[i]),
        "extractFileData file" + i + " 内容错: " + hex(full, 8),
      );
      assert.ok(
        eqBytes(ranged, datas[i]),
        "extractFileDataRange file" + i + " 内容错: " + hex(ranged, 8),
      );
      // 且不得等于文件 0 的开头（i>0 时）
      if (i > 0) {
        const prefixOfFile0 = datas[0].subarray(0, datas[i].length);
        assert.ok(
          !eqBytes(ranged, prefixOfFile0),
          "file" + i + " 读到了 file0 的开头 —— globalOffset 漏加回归！",
        );
      }
    }
  });
});

test("I4.G 区间起点落在分卷边界 ±1 处", async () => {
  await withSeed(0x4a07, async (rng) => {
    const { datas, dec } = await fixture(rng, { target: 1500, sizes: [6000, 3000] });
    const map = referenceSegmentMap(dec.indexInfo, dec.dataSegments);
    // 收集所有分卷边界（全局坐标）
    const bounds = new Set([0]);
    for (const s of map) {
      bounds.add(s.globalStart);
      bounds.add(s.globalEnd);
    }
    const allFiles = dec.entries;
    let acc = 0;
    for (let i = 0; i < allFiles.length; i++) {
      const fileStart = acc;
      const fileSize = allFiles[i].size;
      acc += fileSize;
      const full = await extractFileData(dec.indexInfo, dec.dataSegments, i);
      for (const b of bounds) {
        for (const delta of [-1, 0, 1]) {
          const localStart = b - fileStart + delta;
          if (localStart < 0 || localStart >= fileSize) continue;
          const rl = Math.min(64, fileSize - localStart);
          if (rl <= 0) continue;
          const got = await extractFileDataRange(
            dec.indexInfo, dec.dataSegments, i, localStart, rl,
          );
          const want = full.subarray(localStart, localStart + rl);
          assert.ok(
            eqBytes(got, want),
            "file" + i + " 分卷边界 " + b + (delta >= 0 ? "+" : "") + delta +
              " 处区间不一致 diff@" + firstDiff(got, want),
          );
        }
      }
    }
  });
});

test("I4.H 跨分卷文件：区间横跨多个分卷", async () => {
  await withSeed(0x4a08, async (rng) => {
    const data = rng.bytes(15000);
    const files = [mkFile("cross.bin", data)];
    const enc = await encodeFiles(files, "pw", 1200);
    assert.ok(enc.segInfo.segCount >= 4, "需要多分卷，实际 " + enc.segInfo.segCount);
    const dec = await decodeAll(enc.blobs, "pw");
    const full = await extractFileData(dec.indexInfo, dec.dataSegments, 0);
    assert.ok(eqBytes(full, data), "全量不符");
    // 从中间跨多个分卷读
    for (const [rs, rl] of [[0, 15000], [100, 5000], [7000, 7000], [14999, 1]]) {
      const got = await extractFileDataRange(dec.indexInfo, dec.dataSegments, 0, rs, rl);
      const want = data.subarray(rs, Math.min(rs + rl, data.length));
      assert.ok(
        eqBytes(got, want),
        "range=" + rs + "+" + rl + " 跨分卷不一致 diff@" + firstDiff(got, want),
      );
    }
  });
});

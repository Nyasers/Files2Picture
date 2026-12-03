// ═══════════════════════════════════════════════
// I3 — 往返一致性
//
// 命题：任意文件集 + 任意密码，encode → decode 后每个文件的 name 与 data
//       逐字节相同。
// 覆盖：文件数 0/1/多、大小 0/1/3/4/5/7/8/9/16/17/64k/64k+1、文件名 ASCII/
//       非 ASCII/emoji/空/255B、密码 空/短/长/emoji、targetBmpSize 0/最小/默认/超大。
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
  describeFiles,
  minTargetFor,
  TARGET_DEFAULT,
  TARGET_HUGE,
  Rng,
} from "./harness.js";

const SIZES = [0, 1, 3, 4, 5, 7, 8, 9, 15, 16, 17, 63, 64, 65, 1000, 65536, 65537, 200000];

async function readAll(files) {
  return Promise.all(
    files.map(async (f) => new Uint8Array(await f.arrayBuffer())),
  );
}

function assertRoundTrip(files, wants, dec, ctx) {
  assert.equal(
    dec.entries.length,
    files.length,
    ctx + " 文件数不符: 期望 " + files.length + " 实际 " + dec.entries.length,
  );
  for (let i = 0; i < files.length; i++) {
    assert.equal(
      dec.entries[i].name,
      files[i].name,
      ctx + " 文件 " + i + " 名称不符",
    );
    assert.equal(
      dec.entries[i].size,
      wants[i].length,
      ctx + " 文件 " + i + " 声明大小不符",
    );
    assert.ok(
      eqBytes(dec.files[i].data, wants[i]),
      ctx + " 文件 " + i + " 数据不符 len=" + dec.files[i].data.length +
        "/" + wants[i].length + " diff@" + firstDiff(dec.files[i].data, wants[i]) +
        " got=" + hex(dec.files[i].data, 16) + " want=" + hex(wants[i], 16),
    );
  }
}

test("I3.a 单文件 × 全部边界大小 × 单卷", async () => {
  await withSeed(0x3a01, async (rng) => {
    for (const size of SIZES) {
      const data = rng.bytes(size);
      const files = [mkFile("f.bin", data)];
      const enc = await encodeFiles(files, "pw", 0);
      const dec = await decodeAll(enc.blobs, "pw");
      assertRoundTrip(files, [data], dec, "size=" + size);
    }
  });
});

test("I3.b 文件数 0 / 1 / 2 / 5（含空文件混合）", async () => {
  await withSeed(0x3a02, async (rng) => {
    for (const n of [0, 1, 2, 5]) {
      const datas = [];
      const files = [];
      for (let i = 0; i < n; i++) {
        const size = i === 0 ? 0 : rng.int(0, 300);
        const d = rng.bytes(size);
        datas.push(d);
        files.push(mkFile("f" + i + ".bin", d));
      }
      const enc = await encodeFiles(files, "pw", 0);
      const dec = await decodeAll(enc.blobs, "pw");
      assertRoundTrip(files, datas, dec, "n=" + n);
    }
  });
});

test("I3.c 文件名：ASCII / 非 ASCII / emoji / 空 / 255B / 1000B", async () => {
  await withSeed(0x3a03, async (rng) => {
    const names = [
      "a.txt",
      "目录/файл.bin",
      "🎉🎉.bin",
      "",
      "x".repeat(255),
      "x".repeat(1000),
      "  空格  ",
      "a/b/../c",
      "nul\u0000mid",
      "日本語のファイル名.dat",
    ];
    for (const name of names) {
      const data = rng.bytes(rng.int(0, 200));
      const files = [mkFile(name, data)];
      const enc = await encodeFiles(files, "pw", 0);
      const dec = await decodeAll(enc.blobs, "pw");
      assertRoundTrip(files, [data], dec, "name=" + JSON.stringify(name).slice(0, 40));
    }
  });
});

test("I3.d 密码：空 / 1 字符 / 长 / emoji / 含 NUL / 含空格", async () => {
  await withSeed(0x3a04, async (rng) => {
    const pwds = ["", "a", "x".repeat(1000), "🔐🔐🔐", "\u0000\u0000", " ", "  padded  "];
    for (const pwd of pwds) {
      const data = rng.bytes(500);
      const files = [mkFile("a.bin", data)];
      const enc = await encodeFiles(files, pwd, 0);
      const dec = await decodeAll(enc.blobs, pwd);
      assertRoundTrip(files, [data], dec, "pwd=" + JSON.stringify(pwd).slice(0, 20));
    }
  });
});

test("I3.e targetBmpSize：0 / 最小可装下 / 默认 10MB / 超大 4GB", async () => {
  await withSeed(0x3a05, async (rng) => {
    const datas = [rng.bytes(5000), rng.bytes(3000), rng.bytes(1)];
    const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
    const minT = minTargetFor(files);
    for (const target of [0, minT, minT + 1, TARGET_DEFAULT, TARGET_HUGE]) {
      const enc = await encodeFiles(files, "pw", target);
      const dec = await decodeAll(enc.blobs, "pw");
      assertRoundTrip(files, datas, dec, "target=" + target + " segs=" + enc.segInfo.segCount);
    }
  });
});

test("I3.f 多分卷：单文件跨越索引卷与全部数据卷", async () => {
  await withSeed(0x3a06, async (rng) => {
    const data = rng.bytes(20000);
    const files = [mkFile("big.bin", data), mkFile("small.bin", rng.bytes(10))];
    for (const target of [300, 500, 1500, 4000]) {
      const enc = await encodeFiles(files, "pw", target);
      assert.ok(
        enc.segInfo.segCount > 1,
        "target=" + target + " 应产生多分卷，实际 " + enc.segInfo.segCount,
      );
      const dec = await decodeAll(enc.blobs, "pw");
      assertRoundTrip(files, [data, new Uint8Array(await files[1].arrayBuffer())], dec,
        "target=" + target + " segs=" + enc.segInfo.segCount);
    }
  });
});

test("I3.g 每个文件大小 0..40 的全覆盖（小尺寸不留死角）", async () => {
  await withSeed(0x3a07, async (rng) => {
    const files = [];
    const datas = [];
    for (let size = 0; size <= 40; size++) {
      const d = rng.bytes(size);
      datas.push(d);
      files.push(mkFile("s" + size + ".bin", d));
    }
    const enc = await encodeFiles(files, "pw", 0);
    const dec = await decodeAll(enc.blobs, "pw");
    assertRoundTrip(files, datas, dec, "sizes 0..40 全量");
  });
});

test("I3.h 随机文件集 × 随机密码 × 随机 target（固定 seed）", async () => {
  await withSeed(0x3a08, async (rng) => {
    for (let trial = 0; trial < 40; trial++) {
      const n = rng.int(0, 4);
      const files = [];
      const datas = [];
      for (let i = 0; i < n; i++) {
        const d = rng.bytes(rng.pick([0, 1, 7, 17, 100, 1000, rng.int(0, 5000)]));
        datas.push(d);
        files.push(mkFile("t" + trial + "_" + i + ".bin", d));
      }
      const pwd = rng.pick(["", "p", "pass", "长密码" + trial, "x".repeat(rng.int(1, 200))]);
      const target = rng.pick([0, 0, 400, 1000, 5000, TARGET_DEFAULT]);
      let enc;
      try {
        enc = await encodeFiles(files, pwd, target);
      } catch (e) {
        // 文件列表装不下索引卷是合法拒绝
        assert.match(e.message, /装不下|至少需要/, "trial=" + trial + " 意外抛错: " + e.message);
        continue;
      }
      const dec = await decodeAll(enc.blobs, pwd);
      assertRoundTrip(files, datas, dec,
        "trial=" + trial + " target=" + target + " segs=" + enc.segInfo.segCount +
        " files=" + describeFiles(files));
    }
  });
});

test("I3.i 相同输入两次编码产生不同密文（随机 salt 生效）", async () => {
  await withSeed(0x3a09, async (rng) => {
    const data = rng.bytes(500);
    const files = [mkFile("a.bin", data)];
    const e1 = await encodeFiles(files, "pw", 0);
    const e2 = await encodeFiles(files, "pw", 0);
    assert.ok(
      !eqBytes(e1.blobs[0], e2.blobs[0]),
      "两次编码结果相同，salt 未生效",
    );
    // 但两次都要能解回来
    for (const e of [e1, e2]) {
      const dec = await decodeAll(e.blobs, "pw");
      assert.ok(eqBytes(dec.files[0].data, data));
    }
  });
});

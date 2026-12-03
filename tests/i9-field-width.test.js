// ═══════════════════════════════════════════════
// I9 — 8 字节字段的 Big-Endian 编解码一致性
//
// 命题：buildFileEntriesFromFiles 写入的 8 字节 dataLen，必须能被解码侧
//       用同样的 Big-Endian 语义读回原值。
//
// 已知反例 F2：写入用 `sz >>> (j*8)`，读取用 `v = (v<<8) | byte`，两侧都是
// JS 的 32-bit 运算。`sz >>> 56` 等价于 `sz >>> 24`（移位量对 32 取模），
// 于是 [1, 2^32) 的 size 被写成 [hi32][hi32] 而不是 [0][lo32]。
// 两侧"错得对称"，小文件因此能跑通；一旦任一侧修正，旧文件全部失效。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildFileEntriesFromFiles,
  eqBytes,
  hex,
  knownBug,
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  Rng,
} from "./harness.js";

/** 正确的 8 字节 Big-Endian 读取 */
function readBE8(buf, off) {
  let v = 0n;
  for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(buf[off + i]);
  return v;
}

/** 解码器的读法（f2p6-decode.js:123-125 的等价复刻） */
function readBE8AsDecoder(buf, off) {
  let v = 0;
  for (let i = 0; i < 8; i++) v = (v << 8) | buf[off + i];
  return v;
}

/** 写入器的写法（f2p6-encode.js:347-350 的等价复刻） */
function writeSizeAsEncoder(size) {
  const out = new Uint8Array(8);
  for (let j = 7, k = 0; j >= 0; j--, k++) out[k] = (size >>> (j * 8)) & 0xff;
  return out;
}

const SIZES = [
  0, 1, 2, 255, 256, 65535, 65536, 16777215, 16777216,
  2 ** 31 - 1, 2 ** 31, 2 ** 31 + 1, 2 ** 32 - 2, 2 ** 32 - 1,
  2 ** 32, 2 ** 32 + 1, 2 ** 40, 2 ** 53 - 1,
];

test("I9.a 写入的 8 字节字段按 Big-Endian 读回 == 原 size", async () => {
  const bad = [];
  for (const size of SIZES) {
    const buf = buildFileEntriesFromFiles([{ name: "a", size }]);
    // [2B nameLen][8B size][1B name]
    const field = buf.subarray(2, 10);
    const back = readBE8(field, 0);
    if (back !== BigInt(size)) {
      bad.push({ size, field: hex(field, 8), back: back.toString() });
    }
  }
  knownBug(
    "F2",
    bad.length === 0,
    "8B size 字段编码错误: " + JSON.stringify(bad.slice(0, 6)) +
      " —— `sz >>> (j*8)` 中 j*8 >= 32 时移位量对 32 取模，高位被写两遍",
  );
});

test("I9.b 编解码两侧用同一种 32-bit 错误语义（对称性）", async () => {
  // 这条把"为什么小文件能跑通"写清楚：两侧错得一样。
  for (const size of [0, 1, 255, 65536, 2 ** 31 - 1, 2 ** 32 - 1]) {
    const field = writeSizeAsEncoder(size);
    const asDecoder = readBE8AsDecoder(field, 0);
    // 编码侧的"本意"是把 size 写进去；解码侧读回 asDecoder。
    // 只要 asDecoder === size（在 32-bit 范围内），往返就成立。
    if (size < 2 ** 31) {
      assert.equal(
        asDecoder,
        size,
        "size=" + size + " 在 32-bit 有符号范围内，往返应成立；" +
          "field=" + hex(field, 8),
      );
    }
  }
  // 一旦 size >= 2^31，解码侧读回负数
  const field31 = writeSizeAsEncoder(2 ** 31);
  assert.equal(
    readBE8AsDecoder(field31, 0),
    -2147483648,
    "size=2^31 读回负数 —— 这正是 F2 的可见症状",
  );
});

test("I9.c 字段在真实编码产物中的位置与内容", async () => {
  await withSeed(0x9a01, async (rng) => {
    const sizes = [0, 1, 300, 70000];
    const files = sizes.map((s, i) => mkFile("f" + i + ".bin", rng.bytes(s)));
    const enc = await encodeFiles(files, "pw", 0);
    // 解密索引卷元数据，直接看 fileEntries
    const dec = await decodeAll(enc.blobs, "pw");
    assert.deepEqual(
      dec.entries.map((e) => e.size),
      sizes,
      "小 size 往返正常（因为两侧同样错）",
    );
    // 用独立写入函数确认字段形态
    for (const s of [1, 300, 70000]) {
      const buf = buildFileEntriesFromFiles([{ name: "x", size: s }]);
      const field = buf.subarray(2, 10);
      // 小 size 的高 4 字节应为 0，但实际等于低 4 字节
      const hi = readBE8(field, 0) >> 32n;
      const lo = readBE8(field, 0) & 0xffffffffn;
      if (s > 0) {
        assert.equal(
          hi.toString(),
          lo.toString(),
          "size=" + s + " 时高 4 字节应重复低 4 字节（F2 症状）",
        );
      }
    }
  });
});

test("I9.d 编码等价于 [lo32][lo32]：只有 size 是 (2^32+1) 的倍数时才碰巧正确", async () => {
  // F2 的精确数学刻画：
  //   写入 = [lo][lo]，其中 lo = size mod 2^32
  //   按 BE8 读回 = lo × 2^32 + lo = lo × (2^32 + 1)
  // 所以往返成立 ⇔ size ≡ lo × (2^32+1) ⇔ size 是 (2^32+1) 的倍数。
  const K = 2n ** 32n + 1n;
  const roundTrips = [];
  const fails = [];
  for (const size of [0, 1, 2, 255, 65536, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, 2 ** 40, 2 ** 53 - 1]) {
    const field = writeSizeAsEncoder(size);
    const back = readBE8(field, 0);
    if (back === BigInt(size)) roundTrips.push(size);
    else fails.push(size);
    // 无论成败，字段都必须是 [lo][lo]
    const lo = BigInt(size) % 2n ** 32n;
    assert.equal(
      back,
      lo * K,
      "size=" + size + " 读回值应恰为 lo×(2^32+1)，实际 " + back.toString(),
    );
  }

  // 碰巧正确的：0 与 2^32+1（后者的 lo=1，恰好 lo×K = 2^32+1）
  assert.deepEqual(
    roundTrips,
    [0, 2 ** 32 + 1],
    "只有 0 与 2^32+1 能碰巧往返；若集合变了说明 F2 的数学刻画需更新",
  );
  assert.ok(fails.length >= 8, "应有多数 size 编码错误");

  // 关键后果：2^32 与 0 的字段完全相同 → 不可区分
  assert.equal(hex(writeSizeAsEncoder(2 ** 32), 8), "0000000000000000",
    "size=2^32 被写成全 0，与 size=0 无法区分");
  assert.equal(hex(writeSizeAsEncoder(2 ** 32 + 1), 8), "0000000100000001",
    "size=2^32+1 与 size=1 的字段完全相同（都是 0000000100000001）");
  assert.ok(
    eqBytes(writeSizeAsEncoder(1), writeSizeAsEncoder(2 ** 32 + 1)),
    "size=1 与 size=2^32+1 的字段必须完全相同 —— 这正是碰撞",
  );
});

test("I9.e w64 写入路径（BMP 流）的大端编码正确", async () => {
  // buildBMPStream.w64 用的是 Math.floor(v / 2^32) 取高位，**没有** 32-bit 移位问题。
  // 这条把两条路径的差异钉住：w64 是对的，buildFileEntriesFromFiles 是错的。
  const { buildBMPStream, cat } = await import("./harness.js");
  for (const v of [0, 1, 255, 256, 65536, 2 ** 31, 2 ** 32, 2 ** 32 + 1, 2 ** 40]) {
    const rows = [];
    const bmp = buildBMPStream(8, (r) => rows.push(r));
    bmp.w64(v);
    const tail = bmp.pad();
    await bmp.flushAll();
    const stream = cat([...rows, tail]);
    const field = stream.subarray(0, 8);
    const back = readBE8(field, 0);
    assert.equal(
      back,
      BigInt(v),
      "w64(" + v + ") 编码错误: " + hex(field, 8),
    );
  }
});

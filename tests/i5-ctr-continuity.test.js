// ═══════════════════════════════════════════════
// I5 — CTR 计数器连续性
//
// 命题：同一分卷内第 i 个 chunk 的 blockOff = 1 + floor(offset/16)，
//       且各 chunk 密文按序拼接 == 整段一次性加密的密文。
//
// 隐含前提（本文件要把它显式化）：CHUNK 必须是 16 的倍数。
// 否则后续 chunk 的 blockOff 会落回前一个 chunk 用过的计数器块 → keystream 复用。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  aesEncrypt,
  aesDecrypt,
  deriveEncKey,
  eqBytes,
  firstDiff,
  hex,
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  Rng,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
  precomputeSegments,
} from "./harness.js";

/** 按 encodeDataSegment 的方式分块加密 */
async function chunkedEncrypt(plain, key, counter, chunkSize, baseBlockOff = 1) {
  const parts = [];
  let off = 0;
  while (off < plain.length) {
    const take = Math.min(chunkSize, plain.length - off);
    const blockOff = baseBlockOff + Math.floor(off / 16);
    parts.push(await aesEncrypt(plain.subarray(off, off + take), key, counter, blockOff, 128));
    off += take;
  }
  const out = new Uint8Array(plain.length);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

test("I5.a 生产可选 chunkSize 下，分块加密 == 一次性加密", async () => {
  await withSeed(0x5a01, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    // 与 src/composables/useSettings.js 的 CHUNK_SIZES 对齐
    for (const kb of [64, 256, 1024, 2048, 4096]) {
      const chunkSize = kb * 1024;
      for (const total of [1, 15, 16, 17, 31, 32, 33, 100, 1000, chunkSize - 1, chunkSize, chunkSize + 1]) {
        const plain = rng.bytes(total);
        const oneShot = await aesEncrypt(plain, key, salt, 1, 128);
        const chunked = await chunkedEncrypt(plain, key, salt, chunkSize);
        assert.ok(
          eqBytes(oneShot, chunked),
          "kb=" + kb + " total=" + total + " 分块与一次性不等 diff@" +
            firstDiff(oneShot, chunked),
        );
      }
    }
  });
});

test("I5.b 解密可逆：分块加密 → 分块解密 → 原文", async () => {
  await withSeed(0x5a02, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    for (const total of [1, 16, 17, 1000, 70000]) {
      const plain = rng.bytes(total);
      const chunkSize = 4096;
      const enc = await chunkedEncrypt(plain, key, salt, chunkSize);
      const parts = [];
      let off = 0;
      while (off < enc.length) {
        const take = Math.min(chunkSize, enc.length - off);
        const blockOff = 1 + Math.floor(off / 16);
        parts.push(await aesDecrypt(enc.subarray(off, off + take), key, salt, blockOff, 128));
        off += take;
      }
      const out = new Uint8Array(total);
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      assert.ok(eqBytes(out, plain), "total=" + total + " 分块解密不可逆");
    }
  });
});

test("I5.C 前提：非 16 倍数 CHUNK 必然破坏等价性（前提的证明）", async () => {
  // 这条不是 bug 断言，而是把"CHUNK 必须是 16 的倍数"这个隐含前提
  // 变成可执行的证据：一旦前提被破坏，等价性立刻不成立。
  await withSeed(0x5a03, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    const plain = rng.bytes(1000);
    const oneShot = await aesEncrypt(plain, key, salt, 1, 128);
    const broken = [];
    for (const CHUNK of [17, 20, 24, 100, 999]) {
      const chunked = await chunkedEncrypt(plain, key, salt, CHUNK);
      if (!eqBytes(oneShot, chunked)) broken.push(CHUNK);
    }
    assert.deepEqual(
      broken,
      [17, 20, 24, 100, 999],
      "非 16 倍数 CHUNK 应全部破坏等价性；若有不破坏的，说明 CHUNK 与 blockOff 的关系变了",
    );
    // 反证：16 的倍数都不破坏
    for (const CHUNK of [16, 32, 48, 64, 1008]) {
      const chunked = await chunkedEncrypt(plain, key, salt, CHUNK);
      assert.ok(eqBytes(oneShot, chunked), "CHUNK=" + CHUNK + "（16 的倍数）不应破坏等价性");
    }
  });
});

test("I5.d 索引分卷：metaSize % 16 != 0 时 prePad 对齐仍等价", async () => {
  await withSeed(0x5a04, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    for (const metaSize of [32, 33, 40, 47, 48, 55, 100]) {
      for (const dataLen of [0, 1, 15, 16, 17, 100, 1000]) {
        const meta = rng.bytes(metaSize);
        const data = rng.bytes(dataLen);
        const whole = new Uint8Array(metaSize + dataLen);
        whole.set(meta, 0);
        whole.set(data, metaSize);
        const oneShot = await aesEncrypt(whole, key, salt, 1, 128);

        // 复刻 encodeIndexSegment：元数据一次加密，数据按 prePad 对齐分块
        const metaEnc = await aesEncrypt(meta, key, salt, 1, 128);
        const prePad = metaSize % 16;
        const baseBlockOff = 1 + Math.floor(metaSize / 16);
        const parts = [metaEnc];
        if (dataLen > 0) {
          const padded = new Uint8Array(prePad + dataLen);
          padded.set(data, prePad);
          const enc = await aesEncrypt(padded, key, salt, baseBlockOff, 128);
          parts.push(enc.subarray(prePad));
        }
        const merged = new Uint8Array(metaSize + dataLen);
        let o = 0;
        for (const p of parts) {
          merged.set(p, o);
          o += p.length;
        }
        assert.ok(
          eqBytes(oneShot, merged),
          "metaSize=" + metaSize + " dataLen=" + dataLen + " prePad 对齐不等价 diff@" +
            firstDiff(oneShot, merged),
        );
      }
    }
  });
});

test("I5.e 端到端：真实编码产物的数据区与独立复算的密文一致", async () => {
  await withSeed(0x5a05, async (rng) => {
    const data = rng.bytes(5000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 2500, { chunkSize: 1 });
    // chunkSize=1KB，远小于数据量，确保真的走了多 chunk 路径
    assert.ok(enc.segInfo.segCount > 1, "需要多分卷");

    const dec = await decodeAll(enc.blobs, "pw");
    assert.ok(eqBytes(dec.files[0].data, data), "多 chunk 编码后解码不符");

    // 索引卷数据区：从 blob 里直接取密文，用 segSalt 解密，与原文比较
    const idx = enc.segInfo.segments[0];
    const metaSize = 32 + idx.encryptedMetaSize - 32; // = 32 + fileListSize
    const fileListSize = enc.segInfo.fileListSize;
    const mSize = 32 + fileListSize;
    const dataInIndex = idx.dataSize;
    if (dataInIndex > 0) {
      const prePad = mSize % 16;
      const baseBlockOff = 1 + Math.floor(mSize / 16);
      const start = 54 + INDEX_HEADER_SIZE + mSize;
      const raw = enc.blobs[0].subarray(start, start + dataInIndex);
      // 独立按 prePad 规则解一次
      const padded = new Uint8Array(prePad + dataInIndex);
      padded.set(raw, prePad);
      const dec2 = await aesDecrypt(padded, enc.job.encKey, enc.job.segSalt, baseBlockOff, 128);
      assert.ok(
        eqBytes(dec2.subarray(prePad), data.subarray(0, dataInIndex)),
        "索引卷数据区独立解密不符 diff@" +
          firstDiff(dec2.subarray(prePad), data.subarray(0, dataInIndex)),
      );
    }
  });
});

test("I5.f chunkSize 从 1KB 到 4MB 的端到端一致性", async () => {
  await withSeed(0x5a06, async (rng) => {
    const data = rng.bytes(200000);
    const ref = await encodeFiles([mkFile("a.bin", data)], "pw", 0, { chunkSize: 64 });
    const refDec = await decodeAll(ref.blobs, "pw");
    assert.ok(eqBytes(refDec.files[0].data, data));
    for (const kb of [1, 2, 16, 256, 4096]) {
      const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0, { chunkSize: kb });
      const dec = await decodeAll(enc.blobs, "pw");
      assert.ok(
        eqBytes(dec.files[0].data, data),
        "chunkSize=" + kb + "KB 往返不符 diff@" + firstDiff(dec.files[0].data, data),
      );
    }
  });
});

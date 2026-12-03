// ═══════════════════════════════════════════════
// I6 — 位宽截断不进位到 nonce 区
//
// 命题：buildCtr(counter, blockOff, bits) 在 bits < 128 时，加法溢出必须被
//       截断在 counter 位宽内，不得进位到 nonce 区
//       （counter 的前 16 − ceil(bits/8) 字节）。
//
// buildCtr 不是导出函数，只能经 aesEncrypt/aesDecrypt 观测：
// AES-CTR 下 C = P ⊕ K，取 P = 全 0 则 C 就是 keystream K，
// 从而"counter block 相同" ⇔ "keystream 相同"。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  aesEncrypt,
  deriveEncKey,
  eqBytes,
  firstDiff,
  hex,
  withSeed,
  Rng,
  expectedCtrBlock,
} from "./harness.js";

const BITS = [1, 7, 8, 9, 15, 16, 17, 31, 32, 63, 64, 65, 95, 96, 97, 111, 112, 120, 127, 128];

/** 某 counter block 的 keystream */
async function ks(key, counter, blockOff, bits, len = 32) {
  return aesEncrypt(new Uint8Array(len), key, counter, blockOff, bits);
}

test("I6.a counter 区全 FF + blockOff=1：进位被截断，不进 nonce 区", async () => {
  await withSeed(0x6a01, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);

    for (const bits of BITS) {
      const cBytes = Math.ceil(bits / 8);
      const start = 16 - cBytes;
      const partial = bits % 8;

      // counter 区全 0xFF；nonce 区填特征值 0xAA
      const counter = new Uint8Array(16).fill(0xaa);
      for (let i = start; i < 16; i++) counter[i] = 0xff;
      // 非整字节时，最高 counter 字节的高位属于 nonce，保持 0xAA 的那些位
      if (partial) {
        const nonceMask = ~((1 << partial) - 1) & 0xff;
        counter[start] = (0xaa & nonceMask) | (0xff & ((1 << partial) - 1));
      }

      // 期望：counter 区归零（模 2^bits 后 0xFF…FF + 1 = 0），nonce 区保持不变
      const zeroed = Uint8Array.from(counter);
      for (let i = start; i < 16; i++) zeroed[i] = 0;
      if (partial) {
        const m = (1 << partial) - 1;
        zeroed[start] = counter[start] & ~m;
      }

      const wrapped = await ks(key, counter, 1, bits);
      const expected = await ks(key, zeroed, 0, bits);
      assert.ok(
        eqBytes(wrapped, expected),
        "bits=" + bits + " 进位泄漏进 nonce 区 diff@" + firstDiff(wrapped, expected) +
          " counter=" + hex(counter) + " expectedCounter=" + hex(zeroed),
      );
    }
  });
});

test("I6.b 与独立复算的 expectedCtrBlock 语义一致", async () => {
  await withSeed(0x6a02, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);

    for (const bits of BITS) {
      for (const blockOff of [0, 1, 2, 15, 16, 17, 255, 256, 65535, 65536]) {
        const counter = rng.bytes(16);
        const want = expectedCtrBlock(counter, blockOff, bits);
        const got = await ks(key, counter, blockOff, bits);
        const wantKs = await ks(key, want, 0, 128); // 已算好的 block，用 128bit 且 blockOff=0 复现
        // 注意：want 是完整 16B block，但 WebCrypto 仍会按 bits 掩码 counter 区，
        // 因此只有在 want 的 counter 区高位（超出 bits 的部分）已归零时才能直接比。
        // 这里改为比较"两个不同 counter 是否产生相同 keystream"来间接验证。
        assert.equal(want.length, 16, "bits=" + bits + " expectedCtrBlock 长度");
        // 直接断言：用 want 作为 counter、blockOff=0、bits=128 得到的 keystream
        // 应与原调用一致（因为 want 已经是运算后的 block，且其 counter 区在 bits 宽度内）
        const cBytes = Math.ceil(bits / 8);
        const start = 16 - cBytes;
        const partial = bits % 8;
        // want 的 counter 区在 bits 宽度外应当与原 counter 一致（nonce 保留）
        for (let i = 0; i < start; i++) {
          assert.equal(
            want[i],
            counter[i],
            "bits=" + bits + " blockOff=" + blockOff + " nonce 字节 " + i + " 被改动",
          );
        }
        if (partial) {
          const nonceMask = ~((1 << partial) - 1) & 0xff;
          assert.equal(
            want[start] & nonceMask,
            counter[start] & nonceMask,
            "bits=" + bits + " blockOff=" + blockOff + " nonce 高位被改动",
          );
        }
        // 观测侧：实际 keystream 应与"把 want 的 counter 区原样喂回、blockOff=0"一致
        // 但 WebCrypto 会对 want 再掩码一次；由于 want 的 counter 区已在 bits 内，掩码无副作用
        const observed = await ks(key, want, 0, bits);
        assert.ok(
          eqBytes(got, observed),
          "bits=" + bits + " blockOff=" + blockOff + " 与 expectedCtrBlock 不符",
        );
      }
    }
  });
});

test("I6.c 不溢出时 counter 单调递增（不同 blockOff 产生不同 keystream）", async () => {
  await withSeed(0x6a03, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);

    for (const bits of [64, 96, 128]) {
      const counter = new Uint8Array(16); // 全 0
      const seen = new Map();
      for (let blockOff = 0; blockOff < 64; blockOff++) {
        const k = hex(await ks(key, counter, blockOff, bits, 16), 16);
        assert.ok(
          !seen.has(k),
          "bits=" + bits + " blockOff=" + blockOff + " 与 blockOff=" + seen.get(k) +
            " 产生相同 keystream —— 计数器回绕/重叠",
        );
        seen.set(k, blockOff);
      }
    }
  });
});

test("I6.d 2^bits 回绕：blockOff = 2^bits 时回到 blockOff=0", async () => {
  await withSeed(0x6a04, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    const counter = rng.bytes(16);

    for (const bits of [8, 16, 32, 64]) {
      const wrap = Math.pow(2, bits);
      if (!Number.isSafeInteger(wrap)) continue;
      const a = await ks(key, counter, 0, bits);
      const b = await ks(key, counter, wrap, bits);
      assert.ok(
        eqBytes(a, b),
        "bits=" + bits + " blockOff=2^bits 应回绕到 blockOff=0",
      );
      const c = await ks(key, counter, 1, bits);
      assert.ok(
        !eqBytes(a, c),
        "bits=" + bits + " blockOff=1 不应与 blockOff=0 相同",
      );
    }
  });
});

test("I6.e bits 归一化：`bits || 128` 后 clamp 到 [1,128]", async () => {
  await withSeed(0x6a05, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    const counter = rng.bytes(16);

    // normalizeBits = Math.max(1, Math.min(128, bits || 128))
    //   falsy(undefined/0/null/NaN) → 128
    //   负数 → clamp 到 1（注意：不是 128）
    //   >128 → clamp 到 128
    const cases = [
      [undefined, 128],
      [0, 128],
      [-1, 1],
      [-100, 1],
      [1, 1],
      [8, 8],
      [127, 127],
      [128, 128],
      [129, 128],
      [200, 128],
      [1e9, 128],
    ];
    for (const [bits, want] of cases) {
      const got = await ks(key, counter, 5, bits);
      const ref = await ks(key, counter, 5, want);
      assert.ok(
        eqBytes(got, ref),
        "bits=" + bits + " 应归一化为 " + want,
      );
    }
    // bits=1 与 bits=8 在 counter 全 0 且 blockOff 很小时应产生不同 keystream
    const c1 = new Uint8Array(16);
    const k1 = await ks(key, c1, 1, 1);
    const k8 = await ks(key, c1, 1, 8);
    assert.ok(!eqBytes(k1, k8), "bits=1 与 bits=8 不应产生相同 keystream");
  });
});

test("I6.f 非整字节 bits：counter 区全 1 回绕到 0，nonce 高位原样保留", async () => {
  await withSeed(0x6a06, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);

    // 非整字节时，最高 counter 字节只有低 partial 位属于 counter，
    // 高 (8−partial) 位属于 nonce，必须原样保留。
    for (const bits of [9, 10, 12, 15, 17, 20, 31, 33]) {
      const partial = bits % 8;
      if (partial === 0) continue;
      const cBytes = Math.ceil(bits / 8);
      const start = 16 - cBytes;
      const nonceMask = (~((1 << partial) - 1)) & 0xff;
      const nonceBits = 0xa0 & nonceMask; // 特征 nonce 值

      // counter 区全 1（在 bits 宽度内取到最大值 2^bits − 1）
      const counter = new Uint8Array(16);
      for (let i = start + 1; i < 16; i++) counter[i] = 0xff;
      counter[start] = nonceBits | ((1 << partial) - 1);

      const wrapped = await ks(key, counter, 1, bits);

      // 期望：counter 位全部回绕到 0，nonce 位保持不变
      const expectCounter = new Uint8Array(16);
      expectCounter[start] = nonceBits;
      const expected = await ks(key, expectCounter, 0, bits);

      assert.ok(
        eqBytes(wrapped, expected),
        "bits=" + bits + " 回绕错误 counter=" + hex(counter) +
          " expect=" + hex(expectCounter),
      );

      // 反证：若 nonce 位被错误清零，keystream 会不同
      const wrongCounter = new Uint8Array(16);
      wrongCounter[start] = 0x00;
      const wrong = await ks(key, wrongCounter, 0, bits);
      assert.ok(
        !eqBytes(wrapped, wrong),
        "bits=" + bits + " nonce 位疑似被清零 —— 该用例无法区分，需换特征值",
      );
    }
  });
});

test("I6.g bits=128 时 blockOff 可跨 32 位边界（无截断）", async () => {
  await withSeed(0x6a07, async (rng) => {
    const salt = rng.bytes(16);
    const key = await deriveEncKey("pw", salt, 1000);
    const counter = new Uint8Array(16);
    // 128-bit counter 下，2^32 与 2^40 都应产生不同 keystream
    const seen = new Set();
    for (const blockOff of [0, 1, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 40]) {
      const k = hex(await ks(key, counter, blockOff, 128, 16), 16);
      assert.ok(!seen.has(k), "blockOff=" + blockOff + " 与前面的值冲突");
      seen.add(k);
    }
  });
});

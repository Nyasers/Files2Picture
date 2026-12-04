// 「不加密只增熵」的候选实现成本对照
// 目标：验证「AES-CTR 是否已经是 JS 侧最便宜的增熵手段」
import { webcrypto as crypto } from "node:crypto";

const MB = 1048576;
const TOTAL = 64 * MB;
const data = new Uint8Array(TOTAL);
{
  const seed = new Uint8Array(65536);
  crypto.getRandomValues(seed);
  for (let i = 0; i < TOTAL; i += seed.length) data.set(seed, i);
}

function xoshiro128(s0, s1, s2, s3) {
  return function next() {
    const r = (Math.imul(s1, 5) << 7) | (Math.imul(s1, 5) >>> 25);
    const res = Math.imul(s0 + s3, 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t;
    s3 = (s3 << 11) | (s3 >>> 21);
    return res;
  };
}
const _r0 = 0;

async function timeIt(name, fn) {
  await fn();
  let best = Infinity;
  for (let r = 0; r < 3; r++) {
    const t = performance.now();
    await fn();
    best = Math.min(best, performance.now() - t);
  }
  console.log(
    name.padEnd(26) + String(best.toFixed(1)).padStart(7) + " ms   " +
    String((TOTAL / MB / (best / 1000)).toFixed(0)).padStart(7) + " MB/s",
  );
  return best;
}

// 1) AES-CTR 2MB 块（现状增熵手段）
const keyRaw = crypto.getRandomValues(new Uint8Array(32));
const key = await crypto.subtle.importKey("raw", keyRaw, "AES-CTR", false, ["encrypt"]);
const ctrMs = await timeIt("AES-CTR 2MB/blk", async () => {
  const ctr = new Uint8Array(16);
  const C = 2 * MB;
  for (let off = 0; off < TOTAL; off += C) {
    await crypto.subtle.encrypt(
      { name: "AES-CTR", counter: ctr, length: 128 },
      key,
      data.subarray(off, Math.min(off + C, TOTAL)),
    );
  }
});

// 2) xoshiro128** 逐 16 字节 XOR（纯 JS，最省的一种）
await timeIt("xoshiro 16B/轮 XOR", async () => {
  const next = xoshiro128(0x9e3779b9, 0x243f6a88, 0xb7e15162, 0x1a2b3c4d);
  const out = new Uint32Array(data.buffer, data.byteOffset, TOTAL >>> 2);
  const n = out.length;
  for (let i = 0; i < n; i += 4) {
    out[i] ^= next();
    out[i + 1] ^= next();
    out[i + 2] ^= next();
    out[i + 3] ^= next();
  }
});

// 3) xoshiro 批量预生成 4KB 流再 XOR（减少循环开销）
await timeIt("xoshiro 预生成流 XOR", async () => {
  const next = xoshiro128(0x9e3779b9, 0x243f6a88, 0xb7e15162, 0x1a2b3c4d);
  const KS = 4096;
  const ks = new Uint32Array(KS >>> 2);
  const out = new Uint32Array(data.buffer, data.byteOffset, TOTAL >>> 2);
  for (let base = 0; base < out.length; base += (KS >>> 2)) {
    for (let i = 0; i < (KS >>> 2); i += 4) {
      ks[i] = next(); ks[i + 1] = next(); ks[i + 2] = next(); ks[i + 3] = next();
    }
    const lim = Math.min(KS >>> 2, out.length - base);
    for (let i = 0; i < lim; i++) out[base + i] ^= ks[i];
  }
});

// 4) 纯填充（填充区随机化，不动数据）
await timeIt("getRandomValues 64KB×n", async () => {
  const buf = new Uint8Array(65536);
  for (let off = 0; off < TOTAL; off += buf.length) crypto.getRandomValues(buf);
});

console.log("");
console.log("CTR 基准: " + ctrMs.toFixed(1) + " ms");

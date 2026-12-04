// 校验和成本：JS CRC32C vs WebCrypto SHA-256
// 目的：决定校验粒度（每文件还是每卷）以及用哪种算法
import { webcrypto as crypto } from "node:crypto";

const MB = 1048576;
const TOTAL = 64 * MB;
const data = new Uint8Array(TOTAL);
for (let i = 0; i < TOTAL; i++) data[i] = (i * 2654435761) >>> 24;

// ── CRC32C 单表 ──
const T1 = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32c(src) {
  let c = 0xffffffff;
  for (let i = 0; i < src.length; i++) c = T1[(c ^ src[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ── CRC32C slicing-by-8 ──
const T8 = (() => {
  const t = new Uint32Array(8 * 256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    let c = t[i];
    for (let k = 1; k < 8; k++) {
      c = t[c & 0xff] ^ (c >>> 8);
      t[k * 256 + i] = c >>> 0;
    }
  }
  return t;
})();

function crc32c8(src) {
  const n = src.length;
  const dv = new DataView(src.buffer, src.byteOffset, n);
  let c = 0xffffffff;
  let i = 0;
  const words = n & ~7;
  while (i < words) {
    const a = c ^ dv.getUint32(i, true);
    const b = dv.getUint32(i + 4, true);
    c =
      T8[7 * 256 + (a & 0xff)] ^
      T8[6 * 256 + ((a >>> 8) & 0xff)] ^
      T8[5 * 256 + ((a >>> 16) & 0xff)] ^
      T8[4 * 256 + (a >>> 24)] ^
      T8[3 * 256 + (b & 0xff)] ^
      T8[2 * 256 + ((b >>> 8) & 0xff)] ^
      T8[1 * 256 + ((b >>> 16) & 0xff)] ^
      T8[b >>> 24];
    i += 8;
  }
  for (; i < n; i++) c = T8[(c ^ src[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function timeIt(name, fn) {
  await fn();
  let best = Infinity;
  for (let r = 0; r < 3; r++) {
    const t = performance.now();
    await fn();
    best = Math.min(best, performance.now() - t);
  }
  console.log(
    name.padEnd(24) + String(best.toFixed(1)).padStart(7) + " ms   " +
    String((TOTAL / MB / (best / 1000)).toFixed(0)).padStart(6) + " MB/s",
  );
  return best;
}

const a = await timeIt("CRC32C 单表", async () => crc32c(data));
const b = await timeIt("CRC32C slicing-8", async () => crc32c8(data));
const c = await timeIt("SHA-256", async () => crypto.subtle.digest("SHA-256", data));

console.log("");
console.log("crc32c-8 / sha256 = " + (b / c).toFixed(2) + "x");
// 正确性抽查
console.log("一致性: " + (crc32c(data.subarray(0, 65536)) === crc32c8(data.subarray(0, 65536))));

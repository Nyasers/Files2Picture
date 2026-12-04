// AES-CTR / AES-GCM / 纯搬运 在真实编码分块尺寸下的成本对照
// 目的：给「块级 AEAD 是否值得进格式」提供实测数字
import { webcrypto as crypto } from "node:crypto";

const MB = 1048576;
const TOTAL = 64 * MB;
const CHUNK = 2 * MB;
const ROUNDS = 3;

const data = new Uint8Array(TOTAL);
const seed = new Uint8Array(65536);
crypto.getRandomValues(seed);
for (let i = 0; i < TOTAL; i += seed.length) data.set(seed, i);

const keyRaw = crypto.getRandomValues(new Uint8Array(32));
const key = await crypto.subtle.importKey("raw", keyRaw, "AES-CTR", false, ["encrypt"]);
const keyGcm = await crypto.subtle.importKey("raw", keyRaw, "AES-GCM", false, ["encrypt"]);
const salt = crypto.getRandomValues(new Uint8Array(16));

async function timeIt(name, fn) {
  await fn(); // warmup
  const runs = [];
  for (let r = 0; r < ROUNDS; r++) {
    const t = performance.now();
    await fn();
    runs.push(performance.now() - t);
  }
  const best = Math.min(...runs);
  return { name, ms: best, mbps: TOTAL / MB / (best / 1000) };
}

// 1) PBKDF2 10000 iter（每次编码都要付一次）
const pb = await timeIt("PBKDF2 10000", async () => {
  const pk = await crypto.subtle.importKey("raw", new TextEncoder().encode("pw"), "PBKDF2", false, ["deriveKey"]);
  await crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 10000, hash: "SHA-256" },
    pk,
    { name: "AES-CTR", length: 256 },
    false,
    ["encrypt"],
  );
});

// 2) 纯搬运（sink 的 buf.set）
const out = new Uint8Array(CHUNK);
const memcpy = await timeIt("memcpy", async () => {
  let off = 0;
  while (off < TOTAL) {
    out.set(data.subarray(off, off + CHUNK));
    off += CHUNK;
  }
});

// 3) AES-CTR，2MB 块，counter 连续推进（现状）
const ctr = await timeIt("AES-CTR 2MB", async () => {
  let off = 0;
  while (off < TOTAL) {
    const ctrBuf = new Uint8Array(16);
    const blockOff = off / 16;
    let v = BigInt(blockOff);
    for (let i = 15; i >= 0; i--) { ctrBuf[i] = Number(v & 0xffn); v >>= 8n; }
    await crypto.subtle.encrypt(
      { name: "AES-CTR", counter: ctrBuf, length: 128 },
      key,
      data.subarray(off, off + CHUNK),
    );
    off += CHUNK;
  }
});

// 4) AES-GCM，2MB 块，每块独立 nonce，tag 16B（建议的块级 AEAD）
const gcm = await timeIt("AES-GCM 2MB/blk", async () => {
  let off = 0;
  let seq = 0;
  while (off < TOTAL) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, seq++);
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, tagLength: 128 },
      keyGcm,
      data.subarray(off, off + CHUNK),
    );
    off += CHUNK;
  }
});

// 5) AES-GCM，256KB 块（小块的 tag 开销与调用开销）
const gcmSmall = await timeIt("AES-GCM 256KB/blk", async () => {
  const C = 256 * 1024;
  let off = 0;
  let seq = 0;
  while (off < TOTAL) {
    const iv = new Uint8Array(12);
    new DataView(iv.buffer).setUint32(8, seq++);
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, tagLength: 128 },
      keyGcm,
      data.subarray(off, off + C),
    );
    off += C;
  }
});

const rows = [pb, memcpy, ctr, gcm, gcmSmall];
console.log("size = 64 MiB, rounds = " + ROUNDS + ", best of " + ROUNDS);
for (const r of rows) {
  console.log(
    r.name.padEnd(20) + String(r.ms.toFixed(1)).padStart(8) + " ms   " +
    String(r.mbps.toFixed(1)).padStart(8) + " MB/s",
  );
}
console.log("");
const base = ctr.ms;
for (const r of [gcm, gcmSmall]) {
  console.log(r.name.padEnd(20) + " vs CTR: " + (r.ms / base).toFixed(3) + "x  (+" + (r.ms - base).toFixed(1) + " ms)");
}
console.log("plaintext path (no AES) saves: " + (ctr.ms + pb.ms).toFixed(1) + " ms of " + (ctr.ms + pb.ms + 173).toFixed(1) + " ms budget");

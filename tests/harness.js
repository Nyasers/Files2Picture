// ═══════════════════════════════════════════════
// F2P6 属性测试脚手架（零依赖，node:test + node:assert）
//
// 目标：把 f2p6 编解码栈当成黑盒，用固定 seed 的可复现随机源驱动它。
// 不 import 任何 npm 包，不修改 src/。
//
// 约定：
//   - 所有随机性都走 Rng(seed)，seed 出现在每条断言消息里
//   - 所有 async 断言都带 params 对象，失败即可复现
// ═══════════════════════════════════════════════
"use strict";

import assert from "node:assert/strict";

import {
  buildBMPStream,
  readBmpHeader,
  readPayload,
  aesEncrypt,
  aesDecrypt,
  deriveEncKey,
  fmt,
} from "../src/lib/f2p-core.js";
import {
  precomputeSegments,
  encodeIndexSegment,
  encodeDataSegment,
  buildFileEntriesFromFiles,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
  payloadForTarget,
} from "../src/lib/coders/f2p6-encode.js";
import {
  readF2P6Header,
  decodeIndexSegment,
  verifyDataSegment,
  extractFileData,
  extractFileDataRange,
} from "../src/lib/coders/f2p6-decode.js";

export {
  buildBMPStream,
  readBmpHeader,
  readPayload,
  aesEncrypt,
  aesDecrypt,
  deriveEncKey,
  fmt,
  precomputeSegments,
  buildFileEntriesFromFiles,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
  payloadForTarget,
  readF2P6Header,
  decodeIndexSegment,
  verifyDataSegment,
  extractFileData,
  extractFileDataRange,
};

export const BPP = 4;
export const BMP_HEADER_SIZE = 54;
/** buildBMPStream 的 ps = 8 + payloadSize：payload 区尾部恒有 8 字节余量 */
export const SLACK = 8;
/** 解码器在 32-bit 线性读时依赖这 8 字节余量吸收 AES-CTR 的 16B 对齐溢出 */

/**
 * 默认模式：把已确认的缺陷当作"预期失败"钉住，套件整体为绿。
 * 设 F2P_EXPECT_BUGS=0 可切成严格模式，直接看红。
 */
export const EXPECT_BUGS = process.env.F2P_EXPECT_BUGS !== "0";

// ── 可复现随机源（mulberry32）────────────────────

export class Rng {
  constructor(seed) {
    if (!Number.isFinite(seed)) throw new Error("seed 必须是有限数");
    this.seed = seed >>> 0;
    this.s = this.seed;
  }
  u32() {
    this.s = (this.s + 0x6d2b79f5) >>> 0;
    let t = this.s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  }
  /** [lo, hi] 闭区间整数 */
  int(lo, hi) {
    if (hi < lo) throw new Error("int(lo,hi) 区间非法: " + lo + ".." + hi);
    const span = hi - lo + 1;
    return lo + Math.floor((this.u32() / 0x100000000) * span);
  }
  bool(p = 0.5) {
    return this.u32() / 0x100000000 < p;
  }
  pick(arr) {
    return arr[this.int(0, arr.length - 1)];
  }
  bytes(n) {
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.u32() & 0xff;
    return out;
  }
  shuffle(arr) {
    const a = [...arr];
    for (let i = a.length - 1; i > 0; i--) {
      const j = this.int(0, i);
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
}

/**
 * 把 globalThis.crypto.getRandomValues 换成固定 seed 实现。
 * crypto.subtle 仍是真实实现，所以 PBKDF2 / AES-CTR 走真代码路径。
 * @returns {() => void} 还原函数
 */
export function installSeededCrypto(seed) {
  const prev = globalThis.crypto;
  const rng = new Rng(seed >>> 0);
  const shim = {
    subtle: prev.subtle,
    getRandomValues(arr) {
      const buf = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
      buf.set(rng.bytes(arr.byteLength));
      return arr;
    },
    randomUUID: () => prev.randomUUID(),
  };
  Object.defineProperty(globalThis, "crypto", {
    value: shim,
    configurable: true,
    writable: true,
  });
  return () => {
    Object.defineProperty(globalThis, "crypto", {
      value: prev,
      configurable: true,
      writable: true,
    });
  };
}

// ── 字节工具 ─────────────────────────────────────

export function cat(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

export function eqBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 首个不同字节的偏移；完全相同返回 -1 */
export function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return a.length === b.length ? -1 : n;
}

export function hex(u8, max = 48) {
  const n = Math.min(u8.length, max);
  let s = "";
  for (let i = 0; i < n; i++) s += u8[i].toString(16).padStart(2, "0");
  return s + (u8.length > max ? "…(" + u8.length + "B)" : "");
}

export function mkFile(name, data) {
  return new File([data], name);
}

export function toBlob(u8) {
  return new Blob([u8]);
}

/** 描述文件集，用于断言消息 */
export function describeFiles(files) {
  return (
    "[" +
    files
      .map((f) => JSON.stringify(f.name) + ":" + f.size)
      .join(", ") +
    "]"
  );
}

// ── I1：几何公式的独立复算（不调用被测代码）──────

export function expectGeometry(payloadSize) {
  const ps = SLACK + payloadSize;
  const k = Math.max(1, Math.floor(Math.sqrt(Math.floor(ps / BPP))));
  const pds = k * k * BPP;
  return {
    ps,
    k,
    w: k,
    h: k,
    rb: k * BPP,
    pds,
    tailSize: ps - pds,
    bfSize: BMP_HEADER_SIZE + pds,
    biSizeImage: pds,
    fs: BMP_HEADER_SIZE + SLACK + payloadSize,
  };
}

/** 由 BMP 头 + 文件长度反解出的实际几何 */
export function actualGeometry(file) {
  const v = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const hRaw = v.getInt32(22, true);
  return {
    bfSize: v.getUint32(2, true),
    po: v.getUint32(10, true),
    w: v.getInt32(18, true),
    h: Math.abs(hRaw),
    hRaw,
    bpp: v.getUint16(28, true),
    biSizeImage: v.getUint32(34, true),
    fs: file.byteLength,
  };
}

/**
 * 需求点名的边界 payloadSize，外加每个 k 的 k²×4−1 / k²×4 / k²×4+1。
 * 两种读法都覆盖：既把 4k²±1 当作 payloadSize，也当作 ps（= 8 + payloadSize）。
 */
export function boundaryPayloadSizes(maxK = 40) {
  const out = new Set([0, 1, 3, 4, 5, 7, 8, 9]);
  for (let k = 1; k <= maxK; k++) {
    const pds = BPP * k * k;
    for (const v of [pds - 1, pds, pds + 1]) {
      // 读法一：v 是 payloadSize
      if (v >= 0) out.add(v);
      // 读法二：v 是 ps，payloadSize = v - 8
      if (v - SLACK >= 0) out.add(v - SLACK);
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** F2P6 实际能产生的 payloadSize 下界（索引分卷 68，数据分卷 33） */
export const F2P6_MIN_INDEX_PAYLOAD = INDEX_HEADER_SIZE + 32;
export const F2P6_MIN_DATA_PAYLOAD = DATA_HEADER_SIZE + 1;

/**
 * 在固定 seed 下执行 fn，结束（含抛错）后还原 crypto。
 * 每个 test 都必须走这里，保证用例之间不串味。
 */
export async function withSeed(seed, fn) {
  const restore = installSeededCrypto(seed);
  try {
    return await fn(new Rng(seed));
  } finally {
    restore();
  }
}

// ── buildBMPStream 直接驱动（I1 / I2）─────────────

/**
 * 用给定 payload 分片驱动 buildBMPStream。
 * 注意：onRow 走 Promise 链，必须 await flushAll() 才能拿到全部行。
 * @returns {Promise<{bmp, rows, tail, stream, rowsSync}>}
 */
export async function driveStream(payloadSize, chunks) {
  const rows = [];
  const bmp = buildBMPStream(payloadSize, (row) => rows.push(row));
  for (const c of chunks) bmp.wChunk(c);
  const rowsSync = rows.length; // 同步可见的行数（应为 0 或很少，取决于微任务）
  const tail = bmp.pad();
  await bmp.flushAll();
  const stream = cat([...rows, tail]);
  return { bmp, rows, tail, stream, rowsSync };
}

/**
 * 构造一张"原始"BMP：把 payload 原样写进像素区+尾巴，不做任何加密。
 * 用于验证 I2（像素区与尾巴拼接）和 readPayload 的线性读语义。
 */
export async function buildRawBmp(payloadSize, payload) {
  if (payload.length !== payloadSize)
    throw new Error("payload 长度与 payloadSize 不符");
  const { bmp, rows, tail } = await driveStream(payloadSize, [payload]);
  const header = bmp.header;
  return {
    file: cat([header, ...rows, tail]),
    bmp,
    rows,
    tail,
    header,
  };
}

// ── F2P6 编码（镜像 src/sw.js runEncode）─────────

/**
 * @param {File[]} files
 * @param {string} password
 * @param {number} targetBmpSize  0/负数 = 单 BMP（不分卷）
 * @param {{iter?:number, chunkSize?:number, segSalt?:Uint8Array, indexSalt?:Uint8Array}} [opts]
 */
export async function encodeFiles(files, password, targetBmpSize, opts = {}) {
  const iter = opts.iter ?? 10000;
  const chunkSize = opts.chunkSize ?? 64;

  const segInfo = precomputeSegments(
    files.map((f) => ({ name: f.name, size: f.size })),
    targetBmpSize,
  );

  const segSalt = opts.segSalt ?? crypto.getRandomValues(new Uint8Array(16));
  const encKey = await deriveEncKey(password, segSalt, iter);
  const indexSalt = opts.indexSalt ?? crypto.getRandomValues(new Uint8Array(16));

  const encMagic = (
    await aesEncrypt(
      new Uint8Array([0x46, 0x32, 0x50, 0x36]),
      encKey,
      segSalt,
      0,
      128,
    )
  ).subarray(0, 4);
  const fileEntries = buildFileEntriesFromFiles(files, segInfo.nameBufs);

  const job = {
    files,
    password,
    targetBmpSize,
    chunkSize,
    segInfo,
    encKey,
    segSalt,
    iter,
    indexSalt,
    encMagic,
    fileEntries,
  };

  const blobs = [];
  const pushes = [];
  for (const seg of segInfo.segments) {
    const chunks = [];
    const push = (d) => chunks.push(d);
    let closed = false;
    const closeStream = () => {
      closed = true;
    };
    if (seg.segID === 0) {
      await encodeIndexSegment(seg, job, push, closeStream, {});
    } else {
      await encodeDataSegment(seg, job, push, closeStream, {});
    }
    if (!closed)
      throw new Error("编码器未调用 closeStream, segID=" + seg.segID);
    const out = cat(chunks);
    const want = BMP_HEADER_SIZE + SLACK + seg.payloadSize;
    if (out.length !== want)
      throw new Error(
        "分卷字节数不符: segID=" +
          seg.segID +
          " 期望 " +
          want +
          " 实际 " +
          out.length,
      );
    blobs.push(out);
    pushes.push(chunks);
  }
  return { blobs, segInfo, job, pushes };
}

// ── F2P6 解码（镜像 src/components/DecodePanel.vue）──

/**
 * @param {(Uint8Array|Blob)[]} blobs
 * @param {string} password
 * @param {{chunkSizeKB?:number, ignoreMissing?:boolean}} [opts]
 */
export async function decodeAll(blobs, password, opts = {}) {
  const chunkSizeKB = opts.chunkSizeKB ?? 64;
  const bs = blobs.map((b) => (b instanceof Blob ? b : toBlob(b)));

  let indexBlob = null;
  const dataBlobs = [];
  for (const blob of bs) {
    const hdr = await readF2P6Header(blob);
    if (hdr.segID === 0) {
      if (indexBlob) throw new Error("出现多个索引分卷");
      indexBlob = blob;
    } else {
      dataBlobs.push({ segID: hdr.segID, blob });
    }
  }
  if (!indexBlob) throw new Error("未找到索引分卷 (segID=0)");

  const indexInfo = await decodeIndexSegment(indexBlob, password, chunkSizeKB);

  const dataSegments = [];
  for (const db of dataBlobs) {
    const info = await verifyDataSegment(
      db.blob,
      indexInfo.key,
      indexInfo.indexSalt,
    );
    dataSegments.push({ ...info, blob: db.blob });
  }
  dataSegments.sort((a, b) => a.segID - b.segID);

  if (!opts.ignoreMissing && indexInfo.segCount > 1) {
    const missing = [];
    for (let i = 1; i < indexInfo.segCount; i++)
      if (!dataSegments.some((s) => s.segID === i)) missing.push(i);
    if (missing.length) throw new Error("缺少数据分卷: " + missing.join(", "));
  }

  const files = [];
  for (let i = 0; i < indexInfo.entries.length; i++) {
    const data = await extractFileData(indexInfo, dataSegments, i);
    files.push({
      name: indexInfo.entries[i].name,
      size: indexInfo.entries[i].size,
      data,
    });
  }
  return { entries: indexInfo.entries, files, indexInfo, dataSegments };
}

export async function roundTrip(files, password, targetBmpSize, opts = {}) {
  const enc = await encodeFiles(files, password, targetBmpSize, opts);
  const dec = await decodeAll(enc.blobs, password, opts);
  return { enc, dec };
}

// ── 参考实现：buildSegmentMap（docs/DRAFT-6.md §3）──

/**
 * 按 DRAFT-6 的规则独立复算全局映射，用来对照被测代码暴露出来的
 * dataInIndex / indexDataPayloadOffset / dataSize。
 */
export function referenceSegmentMap(indexInfo, dataSegments) {
  const { dataInIndex, indexDataPayloadOffset } = indexInfo;
  const all = [];
  if (dataInIndex > 0) {
    all.push({
      segID: 0,
      globalStart: 0,
      globalEnd: dataInIndex,
      dataOffset: indexDataPayloadOffset,
      isIndex: true,
    });
  }
  const sorted = [...dataSegments].sort((a, b) => a.segID - b.segID);
  let cum = dataInIndex;
  for (const seg of sorted) {
    all.push({
      segID: seg.segID,
      globalStart: cum,
      globalEnd: cum + seg.dataSize,
      dataOffset: seg.dataOffset,
      isIndex: false,
    });
    cum += seg.dataSize;
  }
  return all;
}

// ── AES-CTR 工具（I5 / I6）───────────────────────

export async function makeKey(bytes) {
  return crypto.subtle.importKey("raw", bytes, "AES-CTR", false, [
    "encrypt",
    "decrypt",
  ]);
}

/** 某计数器块产生的 keystream：AES-CTR 下 C = P ⊕ K，P=0 时 C 即 K */
export async function keystream(key, counter, blockOff, bits, len = 16) {
  return aesEncrypt(new Uint8Array(len), key, counter, blockOff, bits);
}

/** 按 DRAFT-6 语义独立复算 counter block（I6 对照用） */
export function expectedCtrBlock(counter, blockOff, bits) {
  const cBits = Math.max(1, Math.min(128, bits || 128));
  const cBytes = Math.ceil(cBits / 8);
  const start = 16 - cBytes;
  const block = Uint8Array.from(counter);
  let val = 0n;
  for (let i = start; i < 16; i++) val = (val << 8n) | BigInt(block[i]);
  const mask = cBits < 128 ? (1n << BigInt(cBits)) - 1n : (1n << 128n) - 1n;
  val = (val + BigInt(Math.trunc(blockOff))) & mask;
  for (let i = 15; i >= start; i--) {
    block[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  const partial = cBits % 8;
  if (partial) {
    const m = (1 << partial) - 1;
    block[start] = (counter[start] & ~m) | (block[start] & m);
  }
  return block;
}

// ── 失败信息格式化 ───────────────────────────────

/**
 * 已知反例断言。
 *
 * 默认模式（F2P_EXPECT_BUGS 未设或不为 "0"）：断言缺陷**确实存在**。
 *   → 套件保持绿色，缺陷被钉死；谁修好了它，这里会立刻变红并指向 FINDINGS。
 * 严格模式（F2P_EXPECT_BUGS=0）：断言不变量**成立**。
 *   → 套件变红，红的就是反例证据本身。
 *
 * @param {string} id       FINDINGS 里的编号，如 "F1"
 * @param {boolean} invariantHolds  不变量是否成立（true = 没 bug）
 * @param {string} detail   期望 vs 实际
 */
export function knownBug(id, invariantHolds, detail) {
  if (EXPECT_BUGS) {
    assert.equal(
      invariantHolds,
      false,
      "[" + id + "] 缺陷似乎已被修复：不变量现在成立了。" +
        "请更新 tests/FINDINGS.md 与 tests/INVARIANTS.md，并把这条改成正向断言。" +
        (detail ? " | " + detail : ""),
    );
  } else {
    assert.equal(
      invariantHolds,
      true,
      "[" + id + "] 反例（F2P_EXPECT_BUGS=0 严格模式）：" + detail,
    );
  }
}

/** 一行可复现串，失败时直接贴进 FINDINGS */
export function repro(tag, params) {
  return (
    "[repro] " +
    tag +
    " " +
    JSON.stringify(params, (k, v) => {
      if (k === "seed") return undefined;
      if (v instanceof Uint8Array) return "<" + v.length + "B>";
      if (typeof v === "function") return "<fn>";
      return v;
    }) +
    (params && params.seed != null ? " seed=" + params.seed : "")
  );
}

// ── 最小文件集 / 目标尺寸辅助 ─────────────────────

/**
 * 索引分卷能装下该文件集的最小 targetBmpSize。
 *
 * 由 precomputeSegments 的兜底检查推出：
 *   payloadForTarget(target) >= 68 + fileListSize
 *   ⇔ target >= 54 + 8 + 68 + fileListSize
 * 注意这**不是**"全部数据塞进索引卷"所需的大小 —— 那个更大。
 */
export function minTargetFor(files) {
  const segInfo = precomputeSegments(
    files.map((f) => ({ name: f.name, size: f.size })),
    0,
  );
  return BMP_HEADER_SIZE + SLACK + F2P6_MIN_INDEX_PAYLOAD + segInfo.fileListSize;
}

/** "全部数据塞进索引卷"所需的最小 targetBmpSize（单卷下界） */
export function singleSegmentTargetFor(files) {
  const segInfo = precomputeSegments(
    files.map((f) => ({ name: f.name, size: f.size })),
    0,
  );
  return BMP_HEADER_SIZE + SLACK + segInfo.segments[0].payloadSize;
}

export const TARGET_DEFAULT = 10 * 1024 * 1024;
export const TARGET_HUGE = 4 * 1024 * 1024 * 1024;

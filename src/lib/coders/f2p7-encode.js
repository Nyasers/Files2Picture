// ═══════════════════════════════════════════════
// F2P7 编码器
// ═══════════════════════════════════════════════
//
//  文件 = [54B BMP 头][文件表密文（整段一次 GCM）][像素区 4wh][尾巴]
//
//  · 表段：偏移 54 起，长 bfOffBits − 54，整段一次 GCM，nonce 序号固定
//          0xFFFFFFFF，长度不受块大小约束。
//  · 数据段：bfOffBits 起，每块 blockSize（v0 512 KiB / v1 1 MiB），块序号 0..n−1，nonce 序号域独立。
//  · 零拷贝写入器：先放 54 字节头，之后密文字节直接 set 进输出块并 push，
//    像素区之后若还有尾巴则继续写，不截断。
// ═══════════════════════════════════════════════
"use strict";

import { deriveEncKeyGcm, readChunk } from "../f2p-core.js";

import {
  F2P7_MARK,
  F2P7_VERSION,
  BLOCK_SIZE,
  BLOCK_CIPHER,
  BMP_HEADER_SIZE,
  VERSION_PARAMS,
  MAX_FILE_COUNT,
  encodeVarint,
  deflateRaw,
} from "./f2p7-const.js";

const DEFAULT_CHUNK_CAP = 4 * 1048576;

/** 表段 nonce 序号（固定） */
export const TABLE_NONCE_INDEX = 0xffffffff;

// ── 密码学小工具（AES-GCM）─────────────────────

/** 12 字节 nonce = material[0..8] || u32BE(域内序号) */
export function buildNonce(material, counterIndex) {
  const n = new Uint8Array(12);
  n.set(material.subarray(0, 8), 0);
  const idx = counterIndex >>> 0;
  n[8] = (idx >>> 24) & 0xff;
  n[9] = (idx >>> 16) & 0xff;
  n[10] = (idx >>> 8) & 0xff;
  n[11] = idx & 0xff;
  return n;
}

export async function aesGcmEncrypt(plain, key, material, counterIndex) {
  const nonce = buildNonce(material, counterIndex);
  return new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      key,
      plain,
    ),
  );
}

export async function aesGcmDecrypt(cipher, key, material, counterIndex) {
  const nonce = buildNonce(material, counterIndex);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: nonce, tagLength: 128 },
      key,
      cipher,
    ),
  );
}

// ── 通用字节工具 ────────────────────────────────

export function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function randomBytes(n) {
  return crypto.getRandomValues(new Uint8Array(n));
}

function randomU32() {
  const b = crypto.getRandomValues(new Uint8Array(4));
  return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
}

// ── 数据量 ↔ 密文长 ─────────────────────────────

/**
 * 一段明文数据（dataLen 字节）按 blockSize 切块做 GCM 后的密文总长。
 *   每块 +16 字节 tag，块数 = ceil(dataLen / blockSize)。
 */
export function dataCipherLen(dataLen, blockSize = BLOCK_SIZE) {
  // 数据段最少一块：dataLen=0 时也输出一个空明文块，密文 = 16 字节 tag
  if (dataLen <= 0) return 16;
  return dataLen + 16 * Math.ceil(dataLen / blockSize);
}

/** 给定密文预算 budget，能承载的最大明文数据量 */
export function plainForCipherBudget(budget, blockSize = BLOCK_SIZE) {
  if (budget < 16) return 0; // 装不下任何一个数据块（最小 16 字节 tag）
  let lo = 0;
  let hi = budget; // 明文不会超过预算
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (dataCipherLen(mid, blockSize) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// ── 像素区几何 ──────────────────────────────────

/** BMP 边长上限，与解码端 biHeight 校验同值 */
const MAX_SIDE = 65535;

/**
 * 由密文总长 C 选 w / h：像素区取装得下的最大正方形（SPEC §6）。
 *   k = max(1, floor(sqrt(floor(C / 4)))),  w = h = k,  尾巴 = C − 4k²
 * @returns {{ w: number, h: number, tail: number }}
 */
export function chooseGeometry(C) {
  // C 最小为 16（数据段一个空块）：k ≥ 2，4k² ≤ C 恒成立，尾巴非负
  const k = Math.max(1, Math.floor(Math.sqrt(Math.floor(C / 4))));
  if (k > MAX_SIDE)
    throw new Error(
      "C=" + C + " 需要边长 " + k + "，超出 BMP 边长上限 " + MAX_SIDE,
    );
  return { w: k, h: k, tail: C - 4 * k * k };
}

// ── BMP 头 ──────────────────────────────────────

/**
 * 构造 54 字节 F2P7 BMP 头。
 * @param {{w:number,h:number,bfSize:number,bfOffBits:number,batchId:number,segID:number,material:Uint8Array,version?:number}} p
 */
export function buildBmp7Header(p) {
  const hdr = new Uint8Array(BMP_HEADER_SIZE);
  const v = new DataView(hdr.buffer);
  v.setUint8(0, 0x42);
  v.setUint8(1, 0x4d);
  // bfSize 是 32 位字段，超过 4 GiB 截断为 0xFFFFFFFF（解码端不看它）
  v.setUint32(2, p.bfSize > 0xffffffff ? 0xffffffff : p.bfSize >>> 0, true);
  v.setUint16(6, F2P7_MARK, true);
  v.setUint16(8, p.version ?? F2P7_VERSION, true);
  v.setUint32(10, p.bfOffBits >>> 0, true);
  v.setUint32(14, 40, true);
  v.setInt32(18, p.w, true);
  v.setInt32(22, p.h, true);
  v.setUint16(26, 1, true);
  v.setUint16(28, 32, true);
  v.setUint32(30, 0, true);
  v.setUint32(34, p.batchId >>> 0, true);
  // material 的 8 字节正好落在 offset 38..46（biXPelsPerMeter + biYPelsPerMeter）
  hdr.set(p.material.subarray(0, 8), 38);
  v.setUint32(46, 0, true);
  v.setUint32(50, p.segID >>> 0, true);
  return hdr;
}

// ── 零拷贝写入器 ────────────────────────────────

/**
 * 先写入 54 字节 BMP 头，之后 write() 的字节直接落进输出块，块满即 push。
 * 不做任何截断/补零：写入多少就有多少，尾巴也会照常输出。
 * @param {Uint8Array} headerBytes
 * @param {(chunk: Uint8Array) => void} push
 * @param {number} [chunkCap]
 */
export function createBmp7Sink(headerBytes, push, chunkCap) {
  const cap = Math.max(65536, chunkCap || DEFAULT_CHUNK_CAP);
  // 缓冲按需分配：全走 writeBlock 时只在头/表那一次占用，flush 后释放
  let buf = new Uint8Array(cap);
  let off = headerBytes.length;
  buf.set(headerBytes, 0);
  let total = headerBytes.length;
  let done = false;

  function flush() {
    if (off === 0) return;
    push(off === buf.length ? buf : buf.subarray(0, off));
    buf = null;
    off = 0;
  }

  return {
    get written() {
      return total;
    },
    write(src) {
      if (done) throw new Error("BMP 流已结束");
      if (!buf) buf = new Uint8Array(cap);
      let i = 0;
      const n = src.length;
      while (i < n) {
        if (off === buf.length) {
          flush();
          buf = new Uint8Array(cap);
        }
        const room = buf.length - off;
        const take = room < n - i ? room : n - i;
        if (take === n && i === 0) buf.set(src, off);
        else buf.set(src.subarray(i, i + take), off);
        off += take;
        i += take;
        total += take;
      }
    },
    /** 整块直推：先把缓冲里的小段（头/表）吐出去，之后密文块不复制直接 push */
    writeBlock(src) {
      if (done) throw new Error("BMP 流已结束");
      if (off > 0) flush();
      push(src);
      total += src.length;
    },
    finish() {
      if (done) return;
      done = true;
      flush();
    },
  };
}

// ── 文件表明文 ──────────────────────────────────

/**
 * 生成文件表（v1 起压缩）：
 *   v0: [varint fileCount] ( [varint flags][varint size][varint pathLen][path] )*
 *   v1: [varint fileCount] ( [varint size][path][0x00] )*，整表 deflate-raw
 * @param {{name:string,size:number}[]} files
 * @param {number} [version] 默认当前版本，测试可用 0 生成旧布局
 */
export async function buildFileTable(files, version = F2P7_VERSION) {
  const params = VERSION_PARAMS[version];
  if (!params) throw new Error("未知版本 0x" + version.toString(16));
  const enc = new TextEncoder();
  const parts = [encodeVarint(files.length)];
  const NUL = new Uint8Array(1);
  for (const f of files) {
    const path = enc.encode(f.name);
    if (params.entryFlags) parts.push(encodeVarint(0));
    parts.push(encodeVarint(f.size));
    if (params.pathLen) parts.push(encodeVarint(path.length));
    if (!params.pathLen && path.includes(0))
      throw new Error("文件名含 NUL，无法用终止符布局: " + JSON.stringify(f.name));
    parts.push(path);
    if (!params.pathLen) parts.push(NUL);
  }
  const raw = concatBytes(parts);
  return params.tableCompressed ? deflateRaw(raw) : raw;
}

// ── 全局文件数据读取（按全局偏移跨文件读）──────

function buildStarts(files) {
  const starts = new Float64Array(files.length + 1);
  for (let i = 0; i < files.length; i++) starts[i + 1] = starts[i] + files[i].size;
  return starts;
}

async function readGlobalData(files, starts, offset, length) {
  // 定位起点（前缀和二分）
  let lo = 0;
  let hi = files.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  const segs = [];
  let remaining = length;
  let off = offset;
  let i = lo;
  while (remaining > 0 && i < files.length) {
    const fileStart = off - starts[i];
    if (fileStart >= files[i].size) {
      i++;
      continue;
    }
    const take = Math.min(files[i].size - fileStart, remaining);
    segs.push({ file: files[i], start: fileStart, end: fileStart + take, take });
    remaining -= take;
    off += take;
    i++;
  }
  if (remaining > 0) throw new Error("读取文件数据不足: 仍缺 " + remaining + " 字节");
  if (segs.length === 1) {
    const s = segs[0];
    return readChunk(s.file, s.start, s.end, s.take);
  }
  // 跨多文件并发读（小块文件多时串行 await 会成为瓶颈）
  const parts = await Promise.all(
    segs.map((s) => readChunk(s.file, s.start, s.end, s.take)),
  );
  return concatBytes(parts);
}

// ── 分卷划分 ────────────────────────────────────

/**
 * 规划分卷。
 * @param {{name:string,size:number}[]} files
 * @param {number} targetBmpSize  0/负数 = 单卷
 * @returns {{segments:Array,fileTable:Uint8Array,fileTotalData:number,tableCipherLen:number,version:number}}
 */
export async function precomputeSegments(files, targetBmpSize, version = F2P7_VERSION) {
  if (files.length > MAX_FILE_COUNT)
    throw new Error(
      "文件数 " + files.length + " 超过上限 " + MAX_FILE_COUNT + "（解码端同值）",
    );
  const fileTable = await buildFileTable(files, version);
  const tableCipherLen = fileTable.length + 16;
  const fileTotalData = files.reduce((s, f) => s + f.size, 0);
  const fixed = BMP_HEADER_SIZE + tableCipherLen;
  const blockSize = VERSION_PARAMS[version].blockSize;

  function finishSegment(seg) {
    const C = dataCipherLen(seg.dataSize, blockSize);
    const geo = chooseGeometry(C);
    const bfOffBits = seg.isIndex ? fixed : BMP_HEADER_SIZE;
    // C >= 16 恒成立，像素区 4wh 写入 bfSize
    const bfSize = bfOffBits + 4 * geo.w * geo.h;
    return {
      ...seg,
      C,
      w: geo.w,
      h: geo.h,
      tail: geo.tail,
      bfOffBits,
      bfSize,
      tableCipherLen: seg.isIndex ? tableCipherLen : 0,
    };
  }

  if (targetBmpSize <= 0) {
    const seg = finishSegment({
      segID: 0,
      isIndex: true,
      dataOffset: 0,
      dataSize: fileTotalData,
    });
    return { segments: [seg], fileTable, fileTotalData, tableCipherLen, version };
  }

  const T = targetBmpSize;
  if (fixed > T) {
    throw new Error(
      "文件表装不下索引卷：固定开销 " +
        fixed +
        " 字节已超过目标分卷 " +
        T +
        " 字节",
    );
  }

  const indexDataBudget = T - fixed; // 索引卷数据段的密文预算
  let dataInIndex = Math.min(plainForCipherBudget(indexDataBudget, blockSize), fileTotalData);

  const dataVolBudget = T - BMP_HEADER_SIZE; // 数据卷数据段密文预算
  const dataVolCapacity = plainForCipherBudget(dataVolBudget, blockSize);
  const remaining = fileTotalData - dataInIndex;
  if (remaining > 0 && dataVolCapacity <= 0) {
    throw new Error("目标分卷太小，无法承载数据卷");
  }

  const segments = [
    finishSegment({
      segID: 0,
      isIndex: true,
      dataOffset: 0,
      dataSize: dataInIndex,
    }),
  ];

  let gOff = dataInIndex;
  let segID = 1;
  while (gOff < fileTotalData) {
    const ds = Math.min(fileTotalData - gOff, dataVolCapacity);
    segments.push(
      finishSegment({
        segID,
        isIndex: false,
        dataOffset: gOff,
        dataSize: ds,
      }),
    );
    gOff += ds;
    segID++;
  }

  // 复核：每卷实际文件大小不超过 T
  for (const s of segments) {
    const actual = BMP_HEADER_SIZE + s.tableCipherLen + s.C;
    if (actual > T) {
      throw new Error(
        "分卷 " + s.segID + " 实际大小 " + actual + " 超过目标 " + T,
      );
    }
  }

  return { segments, fileTable, fileTotalData, tableCipherLen, version };
}

// ── 编码 ────────────────────────────────────────

/**
 * 编码索引卷（segID=0）。
 * job 至少包含：{ files, fileTable, password, chunkCap? }
 * 编码后会把 key / batchId / material 写回 job 供数据卷复用。
 */
export async function encodeIndexSegment(seg, job, push, closeStream, opts) {
  if (seg.segID !== 0) throw new Error("encodeIndexSegment 只接受索引分卷 (segID=0)");
  const { files, fileTable, password } = job;
  const starts = job.starts ?? (job.starts = buildStarts(files));

  const material = job.material || randomBytes(8);
  const batchId = job.batchId != null ? job.batchId : randomU32();
  const version = job.version ?? F2P7_VERSION;
  const iter = VERSION_PARAMS[version].iter;
  const key = job.key || (await deriveEncKeyGcm(password, material, iter));

  // 表段密文（整段一次 GCM，nonce 序号 0xFFFFFFFF）
  const tableCipher = await aesGcmEncrypt(fileTable, key, material, TABLE_NONCE_INDEX);
  if (tableCipher.length !== seg.tableCipherLen) {
    throw new Error(
      "表段密文长度不符: " + tableCipher.length + " vs " + seg.tableCipherLen,
    );
  }

  const header = buildBmp7Header({
    w: seg.w,
    h: seg.h,
    bfSize: seg.bfSize,
    bfOffBits: seg.bfOffBits,
    batchId,
    segID: 0,
    material,
    version,
  });
  const sink = createBmp7Sink(header, push, job.chunkCap);

  sink.write(tableCipher);
  opts?.onProgress?.(0.05);

  // 数据段：块序号从 0 起
  await writeDataBlocks(
    sink, files, starts, seg, key, material, opts, 0.05, 0.95,
    VERSION_PARAMS[version].blockSize,
  );

  sink.finish();
  closeStream?.();

  // 回写共享参数（数据卷要复制 batchId、复用 key）
  job.key = key;
  job.batchId = batchId;
  job.indexMaterial = material;
  job.iter = iter;
  job.version = version;
  opts?.onProgress?.(1);
}

/**
 * 编码数据卷（segID>0）。
 * job 必须已有 key / batchId（由索引卷编码产生）。
 */
export async function encodeDataSegment(seg, job, push, closeStream, opts) {
  if (seg.segID === 0) throw new Error("encodeDataSegment 不接受索引分卷");
  const { files } = job;
  const starts = job.starts ?? (job.starts = buildStarts(files));
  if (!job.key) throw new Error("编码数据卷前必须先编码索引卷（缺 key）");

  const material = randomBytes(8); // 数据卷各自独立 material，不参与 KDF
  const batchId = job.batchId >>> 0;
  const version = job.version ?? F2P7_VERSION;

  const header = buildBmp7Header({
    w: seg.w,
    h: seg.h,
    bfSize: seg.bfSize,
    bfOffBits: seg.bfOffBits,
    batchId,
    segID: seg.segID,
    material,
    version,
  });
  const sink = createBmp7Sink(header, push, job.chunkCap);

  await writeDataBlocks(
    sink, files, starts, seg, job.key, material, opts, 0, 1,
    VERSION_PARAMS[version].blockSize,
  );

  sink.finish();
  closeStream?.();
  opts?.onProgress?.(1);
}

/** 块级并发度：读块与 GCM 并行，写 sink 仍按块序 */
export const BLOCK_CONCURRENCY = 4;

/** 逐块加密并写入一段文件数据（段内块序号从 0 起，最多 concurrency 块并行） */
async function writeDataBlocks(
  sink, files, starts, seg, key, material, opts, progLo, progSpan, blockSize = BLOCK_SIZE,
) {
  const total = seg.dataSize;
  if (total <= 0) {
    // 数据段最少一块：dataLen=0 也写一个空明文块（密文即 16 字节 tag）
    const cipher = await aesGcmEncrypt(new Uint8Array(0), key, material, 0);
    sink.writeBlock(cipher);
    opts?.onProgress?.(progLo + progSpan);
    return;
  }
  const concurrency = Math.max(1, Math.min(opts?.concurrency ?? BLOCK_CONCURRENCY, 16));
  let nextOff = 0;
  let nextBlock = 0;
  let written = 0;
  const inFlight = []; // { p, take }

  const launch = () => {
    while (inFlight.length < concurrency && nextOff < total) {
      const blockIndex = nextBlock++;
      const off = nextOff;
      const take = Math.min(blockSize, total - off);
      nextOff += take;
      const p = (async () => {
        const data = await readGlobalData(files, starts, seg.dataOffset + off, take);
        if (data.length < take) throw new Error("读取文件数据不足 @" + off);
        return aesGcmEncrypt(data, key, material, blockIndex);
      })();
      p.catch(() => {}); // 错误在 await 时抛出，这里只避免未处理拒绝
      inFlight.push({ p, take });
    }
  };

  launch();
  while (inFlight.length) {
    const { p, take } = inFlight.shift();
    const cipher = await p;
    if (opts?.isCancelled?.()) return;
    // 背压：消费端没拉走就不继续写，避免整卷攒在流队列里
    await opts?.backpressure?.();
    if (opts?.isCancelled?.()) return;
    sink.writeBlock(cipher);
    written += take;
    opts?.onProgress?.(progLo + progSpan * (written / total));
    launch();
  }
}

// ── 便捷：一次编码全部卷 ────────────────────────

/**
 * 把 files 编码成 F2P7 的所有分卷。
 * @returns {Promise<{blobs:Uint8Array[], segInfo:object}>}
 */
export async function encodeAll(files, password, targetBmpSize, opts = {}) {
  const version = opts.version ?? F2P7_VERSION;
  const segInfo = await precomputeSegments(files, targetBmpSize, version);
  const job = {
    files,
    fileTable: segInfo.fileTable,
    password,
    chunkCap: opts.chunkCap,
    version,
  };
  const blobs = [];
  for (const seg of segInfo.segments) {
    const chunks = [];
    const push = (d) => chunks.push(d);
    let closed = false;
    const closeStream = () => {
      closed = true;
    };
    if (seg.isIndex) await encodeIndexSegment(seg, job, push, closeStream, opts);
    else await encodeDataSegment(seg, job, push, closeStream, opts);
    if (!closed) throw new Error("编码器未调用 closeStream, segID=" + seg.segID);
    blobs.push(concatBytes(chunks));
  }
  return { blobs, segInfo, job };
}

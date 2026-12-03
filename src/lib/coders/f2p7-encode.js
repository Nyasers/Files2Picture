// ═══════════════════════════════════════════════
// F2P7 编码器 — 零拷贝直写
// ═══════════════════════════════════════════════
//
// 与 F2P6 相比只改三处：
//
//  1. payload 整段连续写入 BMP。32-bit 无行填充，文件偏移 54+i 恒等于
//     payload 第 i 字节，所以不需要按像素/按行重组，一次 memcpy 就够。
//  2. 文件条目 nameLen 由 2B 改为 4B，条目按 4B 对齐。
//  3. 索引加密区多一个 payloadSize(8) 字段，解码时与文件长度交叉校验；
//     元数据补齐到 16B，数据区起点天然落在 AES-CTR 块边界上。
//
// 分卷头结构与 F2P6 相同（36B 索引 / 32B 数据），AES-CTR 语义不变。
// ═══════════════════════════════════════════════
"use strict";

import {
  bmpLayout7,
  createBmpSink,
  aesEncrypt,
  deriveEncKey,
  readChunk,
  F2P7,
} from "../f2p-core.js";

export const F2P7_MAGIC = F2P7;
export const INDEX_HEADER_SIZE = 36; // magic(4)+encMagic(4)+segID(8)+segSalt(16)+iter(4)
export const DATA_HEADER_SIZE = 32; // magic(4)+encMagic(4)+segID(8)+encryptedSegSalt(16)
export const META_FIXED_SIZE = 40; // indexSalt(16)+segCount(8)+fileCount(8)+payloadSize(8)
export const ENTRY_FIXED_SIZE = 12; // nameLen(4)+dataLen(8)
export const DEFAULT_CHUNK_SIZE = 4 * 1048576;

const BMP_HEADER_SIZE = 54;

const align16 = (n) => (n + 15) & ~15;

/** 单条文件条目的字节数（含 4B 对齐填充） */
export function entrySize7(nameLen) {
  return ENTRY_FIXED_SIZE + nameLen + ((4 - (nameLen & 3)) & 3);
}

/** 目标 BMP 文件大小 → 可承载的 payload 字节数 */
export function payloadForTarget(targetBmpSize) {
  const ps = targetBmpSize - BMP_HEADER_SIZE;
  return ps > 0 ? ps : 0;
}

// ── 文件索引：把「全局偏移 → 文件内偏移」从 O(n) 降到 O(log n) ──

export function buildFileIndex(files) {
  const starts = new Float64Array(files.length + 1);
  for (let i = 0; i < files.length; i++) starts[i + 1] = starts[i] + files[i].size;
  return { files, starts, total: starts[files.length] };
}

/** 前缀和二分：返回第一个 starts[i+1] > off 的 i */
function locate(index, off) {
  const { starts } = index;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (starts[mid + 1] <= off) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 读取全局偏移区间 [offset, offset+length) 的原始文件数据。
 * 一次定位到起始文件，之后顺序推进，跨文件次数决定读次数。
 */
export async function readFileDataRange(index, offset, length) {
  const { files, starts } = index;
  const parts = [];
  let remaining = length;
  let i = locate(index, offset);
  while (remaining > 0 && i < files.length) {
    const fileStart = offset - starts[i];
    const take = Math.min(files[i].size - fileStart, remaining);
    parts.push(await readChunk(files[i], fileStart, fileStart + take, take));
    remaining -= take;
    offset += take;
    i++;
  }
  if (remaining > 0)
    throw Error("读取文件数据不足: 仍缺 " + remaining + " 字节");
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ── 文件条目 ──

export function buildFileEntries7(files, nameBufs) {
  const nb = nameBufs || files.map((f) => new TextEncoder().encode(f.name));
  let total = 0;
  for (let i = 0; i < files.length; i++) {
    const nl = nb[i].length;
    // nameLen 现在是 4 字节字段，但仍设上限：条目表整体受索引分卷容量约束，
    // 而且 64K 之上的文件名在任何文件系统上都非法。
    if (nl > 0xffff)
      throw Error(
        "文件名过长: 第 " + i + " 个文件 UTF-8 长度 " + nl + " 字节，上限 65535",
      );
    total += entrySize7(nl);
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < files.length; i++) {
    const name = nb[i];
    const nl = name.length;
    const sz = files[i].size;
    buf[off] = (nl >>> 24) & 0xff;
    buf[off + 1] = (nl >>> 16) & 0xff;
    buf[off + 2] = (nl >>> 8) & 0xff;
    buf[off + 3] = nl & 0xff;
    const hi = Math.floor(sz / 0x100000000) >>> 0;
    const lo = sz >>> 0;
    buf[off + 4] = (hi >>> 24) & 0xff;
    buf[off + 5] = (hi >>> 16) & 0xff;
    buf[off + 6] = (hi >>> 8) & 0xff;
    buf[off + 7] = hi & 0xff;
    buf[off + 8] = (lo >>> 24) & 0xff;
    buf[off + 9] = (lo >>> 16) & 0xff;
    buf[off + 10] = (lo >>> 8) & 0xff;
    buf[off + 11] = lo & 0xff;
    buf.set(name, off + ENTRY_FIXED_SIZE);
    off += entrySize7(nl);
  }
  return buf;
}

// ── 分卷布局 ──

export function precomputeSegments7(files, targetBmpSize) {
  let fileListSize = 0;
  const nameBufs = [];
  const enc = new TextEncoder();
  for (const f of files) {
    const nb = enc.encode(f.name);
    nameBufs.push(nb);
    fileListSize += entrySize7(nb.length);
  }
  const fileTotalData = files.reduce((s, f) => s + f.size, 0);
  const metaSize = align16(META_FIXED_SIZE + fileListSize);

  if (targetBmpSize <= 0) {
    const payloadSize = INDEX_HEADER_SIZE + metaSize + fileTotalData;
    return {
      segCount: 1,
      fileListSize,
      metaSize,
      fileTotalData,
      targetBmpSize,
      nameBufs,
      segments: [
        {
          segID: 0,
          type: "index",
          payloadSize,
          headerSize: INDEX_HEADER_SIZE,
          metaSize,
          dataSize: fileTotalData,
          dataOffset: 0,
        },
      ],
    };
  }

  const cap = payloadForTarget(targetBmpSize);
  const indexFixed = INDEX_HEADER_SIZE + metaSize;
  if (indexFixed > cap)
    throw new Error(
      "文件列表装不下索引分卷，至少需要 " +
        Math.ceil((indexFixed + BMP_HEADER_SIZE) / 1048576) +
        " MB",
    );

  let dataInIndex = cap - indexFixed;
  if (dataInIndex > fileTotalData) dataInIndex = fileTotalData;

  const remaining = fileTotalData - dataInIndex;
  const dataPayload = Math.max(0, cap - DATA_HEADER_SIZE);
  if (remaining > 0 && dataPayload <= 0)
    throw new Error("目标 BMP 太小，无法承载数据分卷");

  const dataSegCount = remaining > 0 ? Math.ceil(remaining / dataPayload) : 0;
  const segments = [
    {
      segID: 0,
      type: "index",
      payloadSize: indexFixed + dataInIndex,
      headerSize: INDEX_HEADER_SIZE,
      metaSize,
      dataSize: dataInIndex,
      dataOffset: 0,
    },
  ];
  let gOff = dataInIndex;
  for (let i = 1; i <= dataSegCount; i++) {
    const ds = Math.min(fileTotalData - gOff, dataPayload);
    segments.push({
      segID: i,
      type: "data",
      payloadSize: DATA_HEADER_SIZE + ds,
      headerSize: DATA_HEADER_SIZE,
      metaSize: 0,
      dataSize: ds,
      dataOffset: gOff,
    });
    gOff += ds;
  }

  return {
    segCount: segments.length,
    fileListSize,
    metaSize,
    fileTotalData,
    targetBmpSize,
    nameBufs,
    segments,
  };
}

// ── 编码参数准备 ──

export async function prepareEncodeParams7(files, password, segInfo) {
  const segSalt = crypto.getRandomValues(new Uint8Array(16));
  const iter = 10000;
  const encKey = await deriveEncKey(password, segSalt, iter);
  const encMagic = (
    await aesEncrypt(new Uint8Array([0x46, 0x32, 0x50, 0x37]), encKey, segSalt, 0, 128)
  ).subarray(0, 4);
  const indexSalt = crypto.getRandomValues(new Uint8Array(16));
  const fileEntries = buildFileEntries7(files, segInfo.nameBufs);
  return {
    encKey,
    segSalt,
    iter,
    indexSalt,
    encMagic,
    fileEntries,
    segCount: segInfo.segCount,
    fileCount: files.length,
  };
}

function writeU64(buf, off, v) {
  const hi = Math.floor(v / 0x100000000) >>> 0;
  const lo = v >>> 0;
  buf[off] = (hi >>> 24) & 0xff;
  buf[off + 1] = (hi >>> 16) & 0xff;
  buf[off + 2] = (hi >>> 8) & 0xff;
  buf[off + 3] = hi & 0xff;
  buf[off + 4] = (lo >>> 24) & 0xff;
  buf[off + 5] = (lo >>> 16) & 0xff;
  buf[off + 6] = (lo >>> 8) & 0xff;
  buf[off + 7] = lo & 0xff;
}

// ── 分卷编码 ──

/**
 * 编码索引分卷。写入全部文件条目与索引分卷承载的数据。
 *
 * @param {object}   seg
 * @param {object}   job
 * @param {function} emit - (Uint8Array) => void
 * @param {object}   [opts] - { isCancelled, onProgress, chunkSize }
 */
export async function encodeIndexSegment7(seg, job, emit, opts) {
  if (seg.segID !== 0) throw Error("encodeIndexSegment7 只接受索引分卷");
  const { files, encKey, segSalt, indexSalt, encMagic, fileEntries, segCount } = job;
  const fileIndex = job.fileIndex || buildFileIndex(files);
  const layout = bmpLayout7(seg.payloadSize);
  const sink = createBmpSink(layout, emit, job.chunkCap);
  const chunkSize = Math.max(16, (job.chunkSize || DEFAULT_CHUNK_SIZE) >> 4 << 4);

  opts?.onProgress?.(0);

  // 48B 明文头
  sink.w32(F2P7_MAGIC);
  sink.wBytes(encMagic);
  sink.w64(0);
  sink.wBytes(segSalt);
  sink.w32(job.iter);

  // 加密元数据：indexSalt / segCount / fileCount / payloadSize / fileEntries / 补齐
  const metaPlain = new Uint8Array(seg.metaSize);
  metaPlain.set(indexSalt, 0);
  writeU64(metaPlain, 16, segCount);
  writeU64(metaPlain, 24, files.length);
  writeU64(metaPlain, 32, seg.payloadSize);
  metaPlain.set(fileEntries, META_FIXED_SIZE);
  sink.wBytes(await aesEncrypt(metaPlain, encKey, segSalt, 1, 128));

  if (opts?.isCancelled?.()) return false;
  opts?.onProgress?.(0.15);

  // 数据区：元数据 16B 对齐，blockOff 从 1+metaSize/16 起，无 prePad
  const baseBlock = 1 + (seg.metaSize >> 4);
  let off = 0;
  while (off < seg.dataSize) {
    if (opts?.isCancelled?.()) return false;
    const take = Math.min(chunkSize, seg.dataSize - off);
    const data = await readFileDataRange(fileIndex, off, take);
    const enc = await aesEncrypt(data, encKey, segSalt, baseBlock + (off >> 4), 128);
    sink.wBytes(enc);
    off += take;
    opts?.onProgress?.(0.15 + 0.8 * (off / seg.dataSize));
  }

  sink.finish();
  opts?.onProgress?.(1);
  return true;
}

/**
 * 编码数据分卷。
 */
export async function encodeDataSegment7(seg, job, emit, opts) {
  if (seg.segID === 0) throw Error("encodeDataSegment7 不接受索引分卷");
  const { files, encKey, indexSalt } = job;
  const fileIndex = job.fileIndex || buildFileIndex(files);
  const layout = bmpLayout7(seg.payloadSize);
  const sink = createBmpSink(layout, emit, job.chunkCap);
  const chunkSize = Math.max(16, (job.chunkSize || DEFAULT_CHUNK_SIZE) >> 4 << 4);

  opts?.onProgress?.(0);

  const segSalt = crypto.getRandomValues(new Uint8Array(16));
  const encryptedSegSalt = (
    await aesEncrypt(segSalt, encKey, indexSalt, 0, 128)
  ).subarray(0, 16);
  const encMagic = (
    await aesEncrypt(new Uint8Array([0x46, 0x32, 0x50, 0x37]), encKey, segSalt, 0, 128)
  ).subarray(0, 4);

  sink.w32(F2P7_MAGIC);
  sink.wBytes(encMagic);
  sink.w64(seg.segID);
  sink.wBytes(encryptedSegSalt);

  if (opts?.isCancelled?.()) return false;
  opts?.onProgress?.(0.05);

  // 数据区从 payload[32] 起，32 % 16 === 0，blockOff 从 1 起
  let off = 0;
  while (off < seg.dataSize) {
    if (opts?.isCancelled?.()) return false;
    const take = Math.min(chunkSize, seg.dataSize - off);
    const data = await readFileDataRange(fileIndex, seg.dataOffset + off, take);
    const enc = await aesEncrypt(data, encKey, segSalt, 1 + (off >> 4), 128);
    sink.wBytes(enc);
    off += take;
    opts?.onProgress?.(0.05 + 0.9 * (off / seg.dataSize));
  }

  sink.finish();
  opts?.onProgress?.(1);
  return true;
}

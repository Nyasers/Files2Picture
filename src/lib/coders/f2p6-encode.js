// ═══════════════════════════════════════════════
// F2P6 编码器 — 零拷贝直写
// ═══════════════════════════════════════════════
//
//  字节布局与历史实现完全一致，旧解码器可直接读这里产出的文件。
//  改动都在实现层：
//
//  1. payload 整段连续写入 BMP。32-bit 无行填充，文件偏移 54+i 恒等于
//     payload 第 i 字节，所以不需要按像素/按行重组，一次 memcpy 就够。
//  2. 输出块 4 MiB，写入走 Uint8Array.set，去掉逐字节循环与逐行分配。
//  3. 文件定位用前缀和二分，替代每块从首文件线性扫描。
//
//  payload 长度定义沿用 F2P6：ps = 8 + payloadSize，文件 = 54 + ps。
// ═══════════════════════════════════════════════
"use strict";

import {
  bmpLayout,
  createBmpSink,
  aesEncrypt,
  deriveEncKey,
  readChunk,
  F2P6,
} from "../f2p-core.js";

export const F2P6_MAGIC = F2P6;
export const INDEX_HEADER_SIZE = 36; // magic(4)+encMagic(4)+segID(8)+segSalt(16)+iter(4)
export const DATA_HEADER_SIZE = 32; // magic(4)+encMagic(4)+segID(8)+encryptedSegSalt(16)
const META_FIXED_SIZE = 32; // indexSalt(16)+segCount(8)+fileCount(8)
const ENTRY_FIXED_SIZE = 10; // nameLen(2)+dataLen(8)
const BMP_HEADER_SIZE = 54;
const TAIL_RESERVE = 8;
export const DEFAULT_CHUNK_SIZE = 4 * 1048576;

const F2P6_MARK = new Uint8Array([0x46, 0x32, 0x50, 0x36]);

/** 单条文件条目的字节数 */
export function entrySize(nameLen) {
  return ENTRY_FIXED_SIZE + nameLen;
}

/** 目标 BMP 文件大小 → 可承载的 payload 字节数 */
export function payloadForTarget(targetBmpSize) {
  const ps = targetBmpSize - BMP_HEADER_SIZE;
  if (ps <= TAIL_RESERVE) return 0;
  return ps - TAIL_RESERVE;
}

// ── 文件索引：把「全局偏移 → 文件内偏移」从 O(n) 降到 O(log n) ──

const fileIndexCache = new WeakMap();

export function buildFileIndex(files) {
  const starts = new Float64Array(files.length + 1);
  for (let i = 0; i < files.length; i++) starts[i + 1] = starts[i] + files[i].size;
  const idx = { files, starts, total: starts[files.length] };
  fileIndexCache.set(files, idx);
  return idx;
}

function getFileIndex(files) {
  return fileIndexCache.get(files) || buildFileIndex(files);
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
 * 一次定位到起始文件，之后顺序推进。
 */
export async function readFileDataRange(files, offset, length) {
  const index = getFileIndex(files);
  const { starts } = index;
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
  if (remaining > 0) throw Error("读取文件数据不足: 仍缺 " + remaining + " 字节");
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

export function buildFileEntriesFromFiles(files, nameBufs) {
  const nb = nameBufs || files.map((f) => new TextEncoder().encode(f.name));
  for (let i = 0; i < files.length; i++) {
    const nl = nb[i].length;
    if (nl > 0xffff)
      throw Error(
        "文件名过长: 第 " + i + " 个文件 UTF-8 长度 " + nl + " 字节，上限 65535（2 字节 nameLen 字段）",
      );
  }
  const total = nb.reduce((s, b) => s + ENTRY_FIXED_SIZE + b.length, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < files.length; i++) {
    const name = nb[i];
    const nl = name.length;
    const sz = files[i].size;
    buf[off] = (nl >>> 8) & 0xff;
    buf[off + 1] = nl & 0xff;
    // dataLen 的 8 字节字段实际只承载 32 位：历史实现的 `sz >>> (j*8)`
    // 移位量对 32 取模，把 32 位值写了两遍，解码侧又靠 32 位左移截断。
    // 两侧对称，所以小于 2^32 的 size 能跑通，≥ 2^32 会碰撞。
    // 这里显式写出同一结果，保持字节兼容，不靠移位回绕（见 FINDINGS F2）。
    const w = sz >>> 0;
    buf[off + 2] = (w >>> 24) & 0xff;
    buf[off + 3] = (w >>> 16) & 0xff;
    buf[off + 4] = (w >>> 8) & 0xff;
    buf[off + 5] = w & 0xff;
    buf[off + 6] = (w >>> 24) & 0xff;
    buf[off + 7] = (w >>> 16) & 0xff;
    buf[off + 8] = (w >>> 8) & 0xff;
    buf[off + 9] = w & 0xff;
    buf.set(name, off + ENTRY_FIXED_SIZE);
    off += ENTRY_FIXED_SIZE + nl;
  }
  return buf;
}

// ── 分卷布局 ──

export function precomputeSegments(files, targetBmpSize) {
  let fileListSize = 0;
  const nameBufs = [];
  const enc = new TextEncoder();
  for (const f of files) {
    const nb = enc.encode(f.name);
    nameBufs.push(nb);
    fileListSize += ENTRY_FIXED_SIZE + nb.length;
  }
  const fileTotalData = files.reduce((s, f) => s + f.size, 0);
  const metaSize = META_FIXED_SIZE + fileListSize;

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
        Math.ceil((indexFixed + BMP_HEADER_SIZE + TAIL_RESERVE) / 1048576) +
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

// ── 编码参数 ──

export async function prepareIndexParams(files, password, segInfo, nameBufs) {
  const segSalt = crypto.getRandomValues(new Uint8Array(16));
  const iter = 10000;
  const encKey = await deriveEncKey(password, segSalt, iter);
  const encMagic = (await aesEncrypt(F2P6_MARK, encKey, segSalt, 0, 128)).subarray(0, 4);
  const indexSalt = crypto.getRandomValues(new Uint8Array(16));
  return {
    encKey,
    segSalt,
    iter,
    indexSalt,
    encMagic,
    fileEntries: buildFileEntriesFromFiles(files, nameBufs || segInfo.nameBufs),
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

// ── 兼容层：直接往 sink 写 payload（不含 BMP 头）──

export async function writeIndexPayload(bmp, segInfo, segParams, extraData) {
  const { encKey, segSalt, iter, indexSalt, encMagic, fileEntries } = segParams;
  const segCount = segParams.segCount ?? segInfo?.segCount ?? 1;
  const fileCount = segParams.fileCount ?? 0;
  bmp.w32(F2P6_MAGIC);
  bmp.wChunk(encMagic);
  bmp.w64(0);
  bmp.wChunk(segSalt);
  bmp.w32(iter);

  const metaSize = META_FIXED_SIZE + fileEntries.length;
  const plain = new Uint8Array(metaSize + (extraData ? extraData.length : 0));
  plain.set(indexSalt, 0);
  writeU64(plain, 16, segCount);
  writeU64(plain, 24, fileCount);
  plain.set(fileEntries, META_FIXED_SIZE);
  if (extraData && extraData.length) plain.set(extraData, metaSize);
  bmp.wChunk(await aesEncrypt(plain, encKey, segSalt, 1, 128));
}

export async function writeDataPayload(bmp, segInfo, encKey, indexSalt, data) {
  const segSalt = crypto.getRandomValues(new Uint8Array(16));
  const encryptedSegSalt = (await aesEncrypt(segSalt, encKey, indexSalt, 0, 128)).subarray(0, 16);
  const encMagic = (await aesEncrypt(F2P6_MARK, encKey, segSalt, 0, 128)).subarray(0, 4);
  bmp.w32(F2P6_MAGIC);
  bmp.wChunk(encMagic);
  bmp.w64(segInfo.segID);
  bmp.wChunk(encryptedSegSalt);
  bmp.wChunk(await aesEncrypt(data, encKey, segSalt, 1, 128));
}

// ── 分卷编码 ──

/**
 * 编码索引分卷。
 *
 * @param {object}   seg
 * @param {object}   job          - { files, encKey, segSalt, iter, indexSalt, encMagic, fileEntries, segCount, chunkSize, chunkCap }
 * @param {function} push         - (Uint8Array) => void
 * @param {function} closeStream
 * @param {object}   [opts]       - { isCancelled, onProgress }
 */
export async function encodeIndexSegment(seg, job, push, closeStream, opts) {
  if (seg.segID !== 0) throw Error("encodeIndexSegment 只接受索引分卷 (segID=0)");
  const { files, encKey, segSalt, iter, indexSalt, encMagic, fileEntries } = job;
  // segCount 可能挂在 job 上，也可能只在 job.segInfo 里（旧调用方）
  const segCount = job.segCount ?? job.segInfo?.segCount ?? 1;
  const fileCount = job.fileCount ?? files.length;
  const layout = bmpLayout(seg.payloadSize);
  const sink = createBmpSink(layout, push, job.chunkCap);
  const chunkSize = Math.max(64 * 1024, job.chunkSize || DEFAULT_CHUNK_SIZE);

  opts?.onProgress?.(0);

  // 明文头
  sink.w32(F2P6_MAGIC);
  sink.wChunk(encMagic);
  sink.w64(0);
  sink.wChunk(segSalt);
  sink.w32(iter);

  const metaSize = META_FIXED_SIZE + fileEntries.length;
  if (metaSize !== seg.metaSize)
    throw Error("元数据长度与布局不符: " + metaSize + " vs " + seg.metaSize);
  const metaPlain = new Uint8Array(metaSize);
  metaPlain.set(indexSalt, 0);
  writeU64(metaPlain, 16, segCount);
  writeU64(metaPlain, 24, fileCount);
  metaPlain.set(fileEntries, META_FIXED_SIZE);
  sink.wChunk(await aesEncrypt(metaPlain, encKey, segSalt, 1, 128));

  if (opts?.isCancelled?.()) return;
  opts?.onProgress?.(0.15);

  // 数据区：metaSize 不是 16 的倍数时，每块前置 prePad 再截掉。
  // 缓冲复用：prePad 固定不变，只有数据部分每次要重写。
  const prePad = metaSize % 16;
  const baseBlockOff = 1 + Math.floor(metaSize / 16);
  const padded = prePad > 0 ? new Uint8Array(prePad + chunkSize) : null;
  let off = 0;
  while (off < seg.dataSize) {
    if (opts?.isCancelled?.()) return;
    const take = Math.min(chunkSize, seg.dataSize - off);
    const data = await readFileDataRange(files, off, take);
    if (data.length < take) throw Error("读取文件数据不足 @" + off);
    const blockOff = baseBlockOff + Math.floor(off / 16);
    if (prePad > 0) {
      padded.set(data, prePad);
      const enc = await aesEncrypt(
        padded.subarray(0, prePad + take),
        encKey,
        segSalt,
        blockOff,
        128,
      );
      sink.wChunk(enc.subarray(prePad));
    } else {
      sink.wChunk(await aesEncrypt(data, encKey, segSalt, blockOff, 128));
    }
    off += take;
    opts?.onProgress?.(0.15 + 0.8 * (off / seg.dataSize));
  }

  sink.finish();
  closeStream();
  opts?.onProgress?.(1);
}

/**
 * 编码数据分卷。
 */
export async function encodeDataSegment(seg, job, push, closeStream, opts) {
  if (seg.segID === 0) throw Error("encodeDataSegment 不接受索引分卷");
  const { files, encKey, indexSalt } = job;
  const layout = bmpLayout(seg.payloadSize);
  const sink = createBmpSink(layout, push, job.chunkCap);
  const chunkSize = Math.max(64 * 1024, job.chunkSize || DEFAULT_CHUNK_SIZE);

  opts?.onProgress?.(0);

  const segSalt = crypto.getRandomValues(new Uint8Array(16));
  const encryptedSegSalt = (await aesEncrypt(segSalt, encKey, indexSalt, 0, 128)).subarray(0, 16);
  const encMagic = (await aesEncrypt(F2P6_MARK, encKey, segSalt, 0, 128)).subarray(0, 4);

  sink.w32(F2P6_MAGIC);
  sink.wChunk(encMagic);
  sink.w64(seg.segID);
  sink.wChunk(encryptedSegSalt);

  if (opts?.isCancelled?.()) return;
  opts?.onProgress?.(0.05);

  // 数据区从 payload[32] 起，blockOff 从 1 开始
  let off = 0;
  while (off < seg.dataSize) {
    if (opts?.isCancelled?.()) return;
    const take = Math.min(chunkSize, seg.dataSize - off);
    const data = await readFileDataRange(files, seg.dataOffset + off, take);
    if (data.length < take) throw Error("读取文件数据不足 @" + off);
    sink.wChunk(await aesEncrypt(data, encKey, segSalt, 1 + Math.floor(off / 16), 128));
    off += take;
    opts?.onProgress?.(0.05 + 0.9 * (off / seg.dataSize));
  }

  sink.finish();
  closeStream();
  opts?.onProgress?.(1);
}

// ═══════════════════════════════════════════════
// F2P7 解码器 — 直读 + 单遍解析
// ═══════════════════════════════════════════════
//
// 解码侧的三条约束：
//  1. payload 与文件内容同构，读数据只有一次 slice，不做逐字节通道映射。
//  2. 元数据解析单遍完成，缓冲区按几何增长，不做「每块复制全部已读」的累积。
//  3. 任何越界、长度不符、magic 不符都必须显式失败，不返回半截数据。
// ═══════════════════════════════════════════════
"use strict";

import {
  readBmpHeader,
  readPayload7,
  bmpLayout7,
  deriveEncKey,
  aesDecrypt,
} from "../f2p-core.js";

import {
  F2P7_MAGIC,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
  META_FIXED_SIZE,
  ENTRY_FIXED_SIZE,
  DEFAULT_CHUNK_SIZE,
} from "./f2p7-encode.js";

const MAX_FILE_COUNT = 1000000;
const MAX_META_SIZE = 256 * 1048576;

/** 校验 BMP 外壳并返回直读所需信息 */
export async function openBmp7(blob) {
  const m = await readBmpHeader(blob);
  if (m.bpp !== 32) throw Error("F2P7 只支持 32-bit BMP，实得 " + m.bpp);
  if (m.po !== 54) throw Error("像素偏移异常: " + m.po);
  if (m.w <= 0 || m.h <= 0) throw Error("BMP 尺寸非法: " + m.w + "x" + m.h);
  if (m.w !== m.h) throw Error("F2P7 像素区必须为正方形，实得 " + m.w + "x" + m.h);

  const ps = blob.size - 54;
  if (ps < 4) throw Error("BMP 数据不足");
  const layout = bmpLayout7(ps);
  if (layout.w !== m.w || layout.ps !== ps)
    throw Error(
      "BMP 长度与头部不符: 头部声明 " + m.w + "²，文件给出 " + ps + " 字节 payload",
    );
  return { blob, ps: layout.ps, w: layout.w, pds: layout.pds, tailSize: layout.tailSize };
}

/** 读取明文头，判断分卷类型 */
export async function readF2P7Header(blob) {
  const env = await openBmp7(blob);
  if (env.ps < INDEX_HEADER_SIZE) throw Error("payload 过短，无法容纳分卷头");
  const hdr = await readPayload7(blob, 0, INDEX_HEADER_SIZE);

  const magic =
    ((hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]) >>> 0;
  if (magic !== F2P7_MAGIC) throw Error("不是 F2P7 格式");

  let segID = 0;
  for (let i = 8; i < 16; i++) segID = segID * 256 + hdr[i];

  if (segID === 0) {
    let iter = 0;
    for (let i = 32; i < 36; i++) iter = iter * 256 + hdr[i];
    if (iter <= 0 || iter > 10000000) throw Error("PBKDF2 迭代次数异常: " + iter);
    return {
      magic,
      encMagic: hdr.subarray(4, 8),
      segID: 0,
      segType: "index",
      segSalt: hdr.subarray(16, 32),
      encryptedSegSalt: null,
      iter,
      env,
    };
  }

  return {
    magic,
    encMagic: hdr.subarray(4, 8),
    segID,
    segType: "data",
    segSalt: null,
    encryptedSegSalt: hdr.subarray(16, 32),
    iter: null,
    env,
  };
}

// ── 元数据游标 ──

/** 只读游标：底层是可增长的解密缓冲区，按需继续解密 */
class MetaCursor {
  constructor(buf) {
    this.buf = buf;
    this.off = 0;
  }
  ensure(n) {
    if (this.off + n > this.buf.length)
      throw Error("元数据不足: 需要 " + (this.off + n) + " 字节，现有 " + this.buf.length);
  }
  u32() {
    this.ensure(4);
    const b = this.buf;
    const o = this.off;
    this.off += 4;
    return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  }
  u64() {
    this.ensure(8);
    const b = this.buf;
    const o = this.off;
    this.off += 8;
    let hi = 0;
    let lo = 0;
    for (let i = 0; i < 4; i++) hi = hi * 256 + b[o + i];
    for (let i = 0; i < 4; i++) lo = lo * 256 + b[o + 4 + i];
    return hi * 0x100000000 + lo;
  }
  bytes(n) {
    this.ensure(n);
    const s = this.buf.subarray(this.off, this.off + n);
    this.off += n;
    return s;
  }
}

/**
 * 解密索引分卷的加密区，直到文件条目全部解析完毕。
 * 返回解析结果与「元数据实际结束偏移」。
 */
async function readIndexMeta(blob, ps, key, segSalt, chunkSize) {
  const encStart = INDEX_HEADER_SIZE;
  const encLen = ps - encStart;
  if (encLen < 0) throw Error("索引分卷缺少加密区");

  const chunk = Math.max(4096, (chunkSize || DEFAULT_CHUNK_SIZE));
  let decrypted = new Uint8Array(0);
  let have = 0; // 已解密的加密区字节数
  let metaSize = 0; // 元数据总长（entries 结束后对齐到 16）

  const dec = new TextDecoder();
  const entries = [];
  let indexSalt = null;
  let segCount = 0;
  let fileCount = 0;
  let declaredPayload = 0;
  let parsed = 0;

  while (true) {
    // 先解一段，够解析就停
    if (decrypted.length < encLen && parsed < entries.length + 1) {
      const take = Math.min(chunk, encLen - have);
      if (take > 0) {
        const enc = await readPayload7(blob, encStart + have, take);
        const plain = await aesDecrypt(enc, key, segSalt, 1 + (have >> 4), 128);
        // 几何增长，避免每块复制全部已读数据
        const need = have + plain.length;
        if (need > MAX_META_SIZE) throw Error("元数据超过 256MB 上限");
        if (need > decrypted.length) {
          const grow = Math.max(need, decrypted.length * 2, 65536);
          const nb = new Uint8Array(Math.min(grow, Math.max(need, encLen)));
          nb.set(decrypted);
          decrypted = nb;
        }
        decrypted.set(plain, have);
        have = need;
        if (decrypted.length > have) {
          // 截断到实际有效长度，避免 subarray 带出旧内容
          decrypted = decrypted.subarray(0, have);
        }
      }
    }

    const cur = new MetaCursor(decrypted);
    try {
      if (indexSalt === null) {
        indexSalt = new Uint8Array(cur.bytes(16));
        segCount = cur.u64();
        fileCount = cur.u64();
        declaredPayload = cur.u64();
      } else {
        cur.off = parsed;
      }
      if (fileCount > MAX_FILE_COUNT) throw Error("文件数量异常: " + fileCount);

      while (entries.length < fileCount) {
        const nameLen = cur.u32();
        if (nameLen > 0xffff)
          throw Error("文件名长度异常: " + nameLen + "（第 " + entries.length + " 项）");
        const dataLen = cur.u64();
        const name = dec.decode(cur.bytes(nameLen));
        const pad = (4 - (nameLen & 3)) & 3;
        if (pad) cur.bytes(pad);
        entries.push({ name, size: dataLen });
      }
      parsed = cur.off;
      metaSize = (parsed + 15) & ~15;
      break;
    } catch (e) {
      // 数据不够，继续解密
      if (have >= encLen) throw e;
    }
  }

  if (declaredPayload !== ps)
    throw Error(
      "索引分卷长度不符: 头部声明 payload " +
        declaredPayload +
        " 字节，文件实有 " +
        ps +
        " 字节（文件可能被截断或拼接）",
    );

  return {
    entries,
    indexSalt,
    segCount,
    fileCount,
    metaSize,
    dataStart: encStart + metaSize,
  };
}

// ── 索引分卷解码 ──

export async function decodeIndexSegment7(blob, password, chunkSize) {
  const hdr = await readF2P7Header(blob);
  if (hdr.segType !== "index") throw Error("不是索引分卷");

  const { segSalt, iter, encMagic, env } = hdr;
  const key = await deriveEncKey(password, segSalt, iter, true);

  const md = await aesDecrypt(encMagic, key, segSalt, 0, 128);
  if (md[0] !== 0x46 || md[1] !== 0x32 || md[2] !== 0x50 || md[3] !== 0x37)
    throw Error("密码错误");

  const meta = await readIndexMeta(blob, env.ps, key, segSalt, chunkSize);

  // dataInIndex 由长度直接给出，不靠推断
  const dataInIndex = Math.max(0, env.ps - meta.dataStart);

  let acc = 0;
  for (const e of meta.entries) {
    e.globalOffset = acc;
    acc += e.size;
  }

  return {
    entries: meta.entries,
    key,
    indexSalt: meta.indexSalt,
    segSalt,
    iter,
    segCount: meta.segCount,
    fileCount: meta.fileCount,
    ps: env.ps,
    dataInIndex,
    metaSize: meta.metaSize,
    blob,
  };
}

// ── 数据分卷校验 ──

export async function verifyDataSegment7(blob, key, indexSalt) {
  const hdr = await readF2P7Header(blob);
  if (hdr.segType !== "data") throw Error("不是数据分卷");

  const segSalt = (
    await aesDecrypt(hdr.encryptedSegSalt, key, indexSalt, 0, 128)
  ).subarray(0, 16);

  const md = await aesDecrypt(hdr.encMagic, key, segSalt, 0, 128);
  if (md[0] !== 0x46 || md[1] !== 0x32 || md[2] !== 0x50 || md[3] !== 0x37)
    throw Error(
      "分卷校验失败: segID=" + hdr.segID + "，不属于同一批次或数据已损坏",
    );

  return {
    segID: hdr.segID,
    segSalt,
    dataSize: Math.max(0, hdr.env.ps - DATA_HEADER_SIZE),
    streamStart: DATA_HEADER_SIZE,
    streamBase: 0,
    blob,
  };
}

// ── 段映射 ──

export function buildSegmentMap7(indexInfo, dataSegments) {
  const segs = [];
  if (indexInfo.dataInIndex > 0) {
    segs.push({
      segID: 0,
      globalStart: 0,
      globalEnd: indexInfo.dataInIndex,
      streamStart: INDEX_HEADER_SIZE,
      streamBase: indexInfo.metaSize,
      segSalt: indexInfo.segSalt,
      blob: indexInfo.blob,
    });
  }

  const sorted = [...dataSegments].sort((a, b) => a.segID - b.segID);
  const seen = new Set();
  const dups = new Set();
  for (const s of sorted) {
    if (seen.has(s.segID)) dups.add(s.segID);
    seen.add(s.segID);
  }
  if (dups.size > 0)
    throw Error("数据分卷 segID 重复: " + [...dups].sort((a, b) => a - b).join(", "));
  if (seen.has(0)) throw Error("数据分卷 segID 不能为 0");
  const missing = [];
  for (let i = 1; i <= sorted.length; i++) if (!seen.has(i)) missing.push(i);
  if (missing.length > 0)
    throw Error("数据分卷 segID 不连续，缺少: " + missing.join(", "));

  let cum = indexInfo.dataInIndex;
  for (const s of sorted) {
    segs.push({
      segID: s.segID,
      globalStart: cum,
      globalEnd: cum + s.dataSize,
      streamStart: s.streamStart,
      streamBase: s.streamBase,
      segSalt: s.segSalt,
      blob: s.blob,
    });
    cum += s.dataSize;
  }
  return segs;
}

// ── 区间解密 ──

async function decryptRange(result, resultOff, key, segs, rangeStart, rangeEnd) {
  for (const seg of segs) {
    if (rangeEnd <= seg.globalStart) break;
    if (rangeStart >= seg.globalEnd) continue;

    const rs = Math.max(rangeStart, seg.globalStart);
    const re = Math.min(rangeEnd, seg.globalEnd);
    const len = re - rs;
    const streamOffset = seg.streamBase + (rs - seg.globalStart);
    const aligned = streamOffset & ~15;
    const prePad = streamOffset - aligned;
    const need = prePad + len;
    const alignedLen = (need + 15) & ~15;

    // 加密流在 payload 里的起点加上块对齐偏移，就是文件内绝对位置
    const absStart = seg.streamStart + aligned;
    const avail = seg.blob.size - 54 - absStart;
    const readLen = Math.min(alignedLen, avail);
    if (readLen < need)
      throw Error(
        "分卷数据不完整: segID=" + seg.segID + " 需要 " + need + " 字节，只有 " + Math.max(0, readLen),
      );

    const enc = await readPayload7(seg.blob, absStart, readLen);
    const plain = await aesDecrypt(enc, key, seg.segSalt, 1 + (aligned >> 4), 128);
    if (plain.length < need)
      throw Error("分卷解密长度不足: segID=" + seg.segID);

    result.set(plain.subarray(prePad, prePad + len), resultOff);
    resultOff += len;
  }
  return resultOff;
}

// ── 文件数据提取 ──

export async function extractFileData7(indexInfo, dataSegments, fileIdx, chunkSize) {
  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw Error("文件索引无效: " + fileIdx);
  if (entry.size === 0) return new Uint8Array(0);

  const segs = buildSegmentMap7(indexInfo, dataSegments);
  const total = indexInfo.dataInIndex + dataSegments.reduce((s, d) => s + d.dataSize, 0);
  if (entry.globalOffset + entry.size > total)
    throw Error(
      "文件超出容器容量: 索引 " + fileIdx + " (" + entry.name + ") 需要到 " +
        (entry.globalOffset + entry.size) + " 字节，容器只有 " + total,
    );

  const result = new Uint8Array(entry.size);
  const CHUNK = Math.max(4096, chunkSize || DEFAULT_CHUNK_SIZE);
  let done = 0;
  while (done < entry.size) {
    const take = Math.min(CHUNK, entry.size - done);
    const start = entry.globalOffset + done;
    const written = await decryptRange(result, done, indexInfo.key, segs, start, start + take);
    if (written !== done + take)
      throw Error("文件数据不完整: 索引 " + fileIdx + " (" + entry.name + ")");
    done += take;
  }
  return result;
}

export async function extractFileDataRange7(
  indexInfo,
  dataSegments,
  fileIdx,
  rangeStart,
  rangeLen,
  chunkSize,
) {
  if (rangeStart == null) return extractFileData7(indexInfo, dataSegments, fileIdx, chunkSize);

  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw Error("文件索引无效: " + fileIdx);
  if (rangeStart < 0) throw Error("区间起点为负: " + rangeStart);
  if (rangeLen == null) rangeLen = entry.size - rangeStart;

  const start = entry.globalOffset + rangeStart;
  const end = Math.min(start + rangeLen, entry.globalOffset + entry.size);
  const len = Math.max(0, end - start);
  if (len === 0) return new Uint8Array(0);

  const segs = buildSegmentMap7(indexInfo, dataSegments);
  const result = new Uint8Array(len);
  const written = await decryptRange(result, 0, indexInfo.key, segs, start, end);
  if (written !== len)
    throw Error("文件数据不完整: 索引 " + fileIdx + " (" + entry.name + ")");
  return result;
}

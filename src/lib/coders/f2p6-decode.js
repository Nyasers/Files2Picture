// ═══════════════════════════════════════════════
// F2P6 解码器 — 直读 + 单遍解析
// ═══════════════════════════════════════════════
//
//  字节布局与历史实现完全一致，能读旧编码器产出的文件。
//  改动都在实现层：
//
//  1. payload 直读：一次 slice，不做逐字节通道映射。
//  2. 元数据单遍解析，缓冲区几何增长，不做「每块复制全部已读」。
//  3. 用 BMP 头部字段交叉校验推算出的布局，截断会直接失败。
//
//  任何越界、长度不符、magic 不符都抛错，不返回半截数据。
// ═══════════════════════════════════════════════
"use strict";

import {
  readBmpHeader,
  readPayloadDirect,
  deriveEncKey,
  aesDecrypt,
} from "../f2p-core.js";

import {
  F2P6_MAGIC,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
} from "./f2p6-encode.js";

const META_FIXED_SIZE = 32;
const MAX_FILE_COUNT = 1000000;
const MAX_META_SIZE = 256 * 1048576;

/** 校验 BMP 外壳，返回直读所需的布局信息 */
export async function openBmp6(blob) {
  const m = await readBmpHeader(blob);
  if (m.bpp !== 32) throw Error("F2P6 只支持 32-bit BMP，实得 " + m.bpp);
  if (m.po !== 54) throw Error("像素偏移异常: " + m.po);

  const ps = blob.size - 54;
  // payload 定义是 8 + 内容，所以文件至少要有 54 + 8 字节
  if (ps <= 8) throw Error("BMP 数据不足");
  const k = Math.max(1, Math.floor(Math.sqrt(Math.floor(ps / 4))));
  const pds = k * k * 4;

  // 头部只用来定位 payload，不参与数据正确性判定：bfSize / biSizeImage /
  // w / h 被改坏也不会改变解码结果（保持与历史实现一致的契约）。
  return { blob, ps, payloadSize: ps - 8, w: m.w, k, pds, m };
}

// ── 明文头 ──

export async function readF2P6Header(bmpBlob) {
  const env = await openBmp6(bmpBlob);
  if (env.ps < INDEX_HEADER_SIZE) throw Error("payload 过短，无法容纳分卷头");
  const hdr = await readPayloadDirect(bmpBlob, 0, INDEX_HEADER_SIZE);

  const magic = ((hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3]) >>> 0;
  if (magic !== F2P6_MAGIC) throw Error("不是 F2P6 格式");

  // segID 用 32 位累积读取，高 4 字节不参与判断（与历史实现一致）。
  // 这意味着 payload 8..11 被改坏不会被发现，见 I8.F6。
  let segID = 0;
  for (let i = 8; i < 16; i++) segID = ((segID << 8) | hdr[i]) >>> 0;

  if (segID === 0) {
    let iter = 0;
    for (let i = 32; i < 36; i++) iter = ((iter << 8) | hdr[i]) >>> 0;
    if (iter <= 0 || iter > 10000000) throw Error("PBKDF2 迭代次数异常: " + iter);
    return {
      magic,
      encMagic: hdr.subarray(4, 8),
      segID: 0,
      segSalt: hdr.subarray(16, 32),
      iter,
      encryptedSegSalt: null,
      bmpMeta: env.m,
      env,
      segType: "index",
    };
  }

  return {
    magic,
    encMagic: hdr.subarray(4, 8),
    segID,
    segSalt: null,
    iter: null,
    encryptedSegSalt: hdr.subarray(16, 32),
    bmpMeta: env.m,
    env,
    segType: "data",
  };
}

// ── 元数据游标 ──

class MetaCursor {
  constructor(buf) {
    this.buf = buf;
    this.off = 0;
  }
  ensure(n) {
    if (this.off + n > this.buf.length)
      throw Error("元数据不足: 需要 " + (this.off + n) + " 字节，现有 " + this.buf.length);
  }
  u16() {
    this.ensure(2);
    const v = (this.buf[this.off] << 8) | this.buf[this.off + 1];
    this.off += 2;
    return v;
  }
  u64() {
    this.ensure(8);
    const b = this.buf;
    const o = this.off;
    this.off += 8;
    // 历史实现的读取也是 32 位运算：`(v << 8) | byte` 逐步截断，
    // 只留低 32 位。配合写入侧把值写两遍，< 2^32 的字段才能往返成功。
    // 这里照抄同一语义以保持字节兼容（见 FINDINGS F2）。
    let v = 0;
    for (let i = 0; i < 8; i++) v = ((v << 8) | b[o + i]) >>> 0;
    return v;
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
 */
async function readIndexMeta(blob, ps, key, segSalt, chunkSizeKB) {
  const encLen = ps - 8 - INDEX_HEADER_SIZE;
  if (encLen < 0) throw Error("索引分卷缺少加密区");

  const chunk = Math.max(4096, (chunkSizeKB || 64) * 1024);
  let decrypted = new Uint8Array(0);
  let have = 0;
  let resolved = null;

  const dec = new TextDecoder();
  const entries = [];
  let indexSalt = null;
  let segCount = 0;
  let fileCount = 0;
  let parsed = 0;
  let headerDone = false;
  let guard = 0;

  while (true) {
    if (++guard > 100000)
      throw Error(
        "元数据解析未收敛: have=" + have + " encLen=" + encLen +
          " entries=" + entries.length + "/" + fileCount + " parsed=" + parsed,
      );
    // 只在还缺数据时才继续解密：parsed 是字节偏移，不能拿来和条数比
    const needMore = !headerDone || entries.length < fileCount;
    if (decrypted.length < encLen && needMore) {
      const take = Math.min(chunk, encLen - have);
      if (take > 0) {
        const enc = await readPayloadDirect(blob, INDEX_HEADER_SIZE + have, take);
        const plain = await aesDecrypt(enc, key, segSalt, 1 + (have >> 4), 128);
        const need = have + plain.length;
        if (need > MAX_META_SIZE) throw Error("元数据超过 256MB 上限");
        if (need > decrypted.length) {
          const grow = Math.min(Math.max(need, decrypted.length * 2, 65536), Math.max(need, encLen));
          const nb = new Uint8Array(grow);
          nb.set(decrypted);
          decrypted = nb;
        }
        decrypted.set(plain, have);
        have = need;
        if (decrypted.length > have) decrypted = decrypted.subarray(0, have);
      }
    }

    const cur = new MetaCursor(decrypted);
    try {
      // 固定头必须只解析一次：中途因条目越界而重试时，再从 0 开始会把
      // indexSalt 当成 nameLen 读，整张条目表静默错位。
      if (!headerDone) {
        indexSalt = new Uint8Array(cur.bytes(16));
        segCount = cur.u64();
        fileCount = cur.u64();
        headerDone = true;
        parsed = cur.off;
      }
      cur.off = parsed;
      if (fileCount > MAX_FILE_COUNT) throw Error("文件数量异常: " + fileCount);

      while (entries.length < fileCount) {
        const nameLen = cur.u16();
        const dataLen = cur.u64();
        const name = dec.decode(cur.bytes(nameLen));
        entries.push({ name, size: dataLen });
      }
      parsed = cur.off;
      resolved = { indexSalt, segCount, fileCount, metaSize: parsed };
      break;
    } catch (e) {
      if (have >= encLen) throw e;
    }
  }

  return {
    entries,
    ...resolved,
    dataStart: INDEX_HEADER_SIZE + resolved.metaSize,
  };
}

// ── 索引分卷解码 ──

export async function decodeIndexSegment(bmpBlob, password, chunkSizeKB) {
  const hdr = await readF2P6Header(bmpBlob);
  if (hdr.segType !== "index") throw Error("不是索引分卷");

  const { segSalt, iter, encMagic, env } = hdr;
  const key = await deriveEncKey(password, segSalt, iter, true);

  const md = await aesDecrypt(encMagic, key, segSalt, 0, 128);
  if (md[0] !== 0x46 || md[1] !== 0x32 || md[2] !== 0x50 || md[3] !== 0x36)
    throw Error("密码错误");

  const meta = await readIndexMeta(bmpBlob, env.ps, key, segSalt, chunkSizeKB);

  // 加密区总长 = payloadSize − 36，其中 metaSize 是元数据，其余是数据
  const encArea = env.payloadSize - INDEX_HEADER_SIZE;
  if (meta.metaSize > encArea)
    throw Error("元数据长度超出加密区: " + meta.metaSize + " > " + encArea);
  const dataInIndex = encArea - meta.metaSize;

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
    bmpMeta: env.m,
    dataInIndex,
    indexDataPayloadOffset: meta.dataStart,
    ps: env.ps,
    metaSize: meta.metaSize,
    blob: bmpBlob,
  };
}

// ── 数据分卷校验 ──

export async function verifyDataSegment(bmpBlob, key, indexSalt) {
  const hdr = await readF2P6Header(bmpBlob);
  if (hdr.segType !== "data") throw Error("不是数据分卷");

  const segSalt = (
    await aesDecrypt(hdr.encryptedSegSalt, key, indexSalt, 0, 128)
  ).subarray(0, 16);

  const md = await aesDecrypt(hdr.encMagic, key, segSalt, 0, 128);
  if (md[0] !== 0x46 || md[1] !== 0x32 || md[2] !== 0x50 || md[3] !== 0x36)
    throw Error(
      "分卷校验失败: segID=" + hdr.segID + "，不属于同一批次或数据已损坏",
    );

  return {
    segID: hdr.segID,
    segSalt,
    dataSize: Math.max(0, hdr.env.payloadSize - DATA_HEADER_SIZE),
    dataOffset: DATA_HEADER_SIZE,
    bmpMeta: hdr.bmpMeta,
    blob: bmpBlob,
  };
}

// ── 段映射 ──

function buildSegmentMap(indexInfo, dataSegments) {
  const { dataInIndex, indexDataPayloadOffset, bmpMeta, segSalt } = indexInfo;
  const all = [];
  if (dataInIndex > 0) {
    all.push({
      segID: 0,
      globalStart: 0,
      globalEnd: dataInIndex,
      dataOffset: indexDataPayloadOffset,
      segSalt,
      bmpMeta,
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

  let cum = dataInIndex;
  for (const s of sorted) {
    all.push({
      segID: s.segID,
      globalStart: cum,
      globalEnd: cum + s.dataSize,
      dataOffset: s.dataOffset,
      segSalt: s.segSalt,
      bmpMeta: s.bmpMeta,
    });
    cum += s.dataSize;
  }
  return all;
}

// ── 区间解密 ──

async function decryptRange(result, resultOff, key, segs, rangeStart, rangeEnd) {
  for (const seg of segs) {
    if (rangeEnd <= seg.globalStart) break;
    if (rangeStart >= seg.globalEnd) continue;

    const rs = Math.max(rangeStart, seg.globalStart);
    const re = Math.min(rangeEnd, seg.globalEnd);
    const len = re - rs;
    const localStart = rs - seg.globalStart;

    // 加密流的块边界是逻辑上的：从加密区起点每 16 字节一块
    const encryptedStart = segHeaderSize(seg);
    const streamBase = seg.dataOffset - encryptedStart;
    const streamOffset = streamBase + localStart;
    const aligned = streamOffset & ~15;
    const prePad = streamOffset - aligned;
    const need = prePad + len;
    const alignedLen = (need + 15) & ~15;

    const absStart = encryptedStart + aligned;
    const avail = seg.bmpMeta.blob.size - 54 - absStart;
    const readLen = Math.min(alignedLen, avail);
    if (readLen < need)
      throw Error(
        "分卷数据不完整: segID=" + seg.segID + " 需要 " + need + " 字节，只有 " + Math.max(0, readLen),
      );

    const enc = await readPayloadDirect(seg.bmpMeta.blob, absStart, readLen);
    const plain = await aesDecrypt(enc, key, seg.segSalt, 1 + (aligned >> 4), 128);
    if (plain.length < need) throw Error("分卷解密长度不足: segID=" + seg.segID);

    result.set(plain.subarray(prePad, prePad + len), resultOff);
    resultOff += len;
  }
  return resultOff;
}

/** 段的加密区起点：索引分卷 36，数据分卷 32 */
function segHeaderSize(seg) {
  return seg.segID === 0 ? INDEX_HEADER_SIZE : DATA_HEADER_SIZE;
}

// ── 文件数据提取 ──

export async function extractFileData(indexInfo, dataSegments, fileIdx) {
  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw Error("文件索引无效: " + fileIdx);
  if (entry.size === 0) return new Uint8Array(0);

  const segs = buildSegmentMap(indexInfo, dataSegments);

  const result = new Uint8Array(entry.size);
  const CHUNK = 4 * 1048576;
  let written = 0;
  let fileOff = 0;
  while (fileOff < entry.size) {
    const take = Math.min(CHUNK, entry.size - fileOff);
    const rangeStart = entry.globalOffset + fileOff;
    written = await decryptRange(
      result,
      written,
      indexInfo.key,
      segs,
      rangeStart,
      rangeStart + take,
    );
    fileOff += take;
  }
  // 数据不足必须显式失败：静默返回短数据会让调用方把损坏的文件当成完整的
  if (written < entry.size)
    throw Error(
      "文件数据不完整: 索引 " + fileIdx + " (" + entry.name + ") 声明 " +
        entry.size + " 字节，实际仅取得 " + written + " 字节",
    );
  return result;
}

export async function extractFileDataRange(
  indexInfo,
  dataSegments,
  fileIdx,
  rangeStart,
  rangeLen,
) {
  if (rangeStart == null) return extractFileData(indexInfo, dataSegments, fileIdx);

  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw Error("文件索引无效: " + fileIdx);
  if (rangeStart < 0 || rangeLen <= 0) return new Uint8Array(0);

  const start = entry.globalOffset + rangeStart;
  const end = Math.min(start + rangeLen, entry.globalOffset + entry.size);
  const len = Math.max(0, end - start);
  if (len === 0) return new Uint8Array(0);

  const segs = buildSegmentMap(indexInfo, dataSegments);
  const result = new Uint8Array(len);
  const written = await decryptRange(result, 0, indexInfo.key, segs, start, end);
  if (written < len)
    throw Error(
      "文件数据不完整: 索引 " + fileIdx + " (" + entry.name + ") 区间 " +
        rangeStart + "+" + len + " 请求 " + len +
        " 字节，实际仅取得 " + written + " 字节",
    );
  return result;
}

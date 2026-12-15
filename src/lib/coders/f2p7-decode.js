// ═══════════════════════════════════════════════
// F2P7 解码器
// ═══════════════════════════════════════════════
//
//  文件 = [54B BMP 头][文件表密文][像素区 4wh][尾巴]
//  · 表段：偏移 54 起，长 bfOffBits − 54，整段一次 GCM（nonce 序号 0xFFFFFFFF）
//  · 数据段：bfOffBits 起，每块 blockSize（v0 512 KiB / v1 1 MiB），块序号 0..n−1
//  · dataLen 不存：C = 实际字节数 − bfOffBits，n = ceil(C / (blockSize + 16))，
//    dataLen = C − 16n
// ═══════════════════════════════════════════════
"use strict";

import { deriveEncKeyGcm } from "../f2p-core.js";

import {
  F2P7_MARK,
  BLOCK_SIZE,
  BMP_HEADER_SIZE,
  VERSION_PARAMS,
  MAX_FILE_COUNT,
  MAX_TABLE_PLAIN,
  decodeVarint,
  inflateRaw,
} from "./f2p7-const.js";
import { TABLE_NONCE_INDEX, aesGcmDecrypt } from "./f2p7-encode.js";

function asBlob(x) {
  return x instanceof Blob ? x : new Blob([x]);
}

// ── 路径校验（SPEC §5）─────────────────────────

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * 校验单段路径。通过返回 null，否则返回错误描述。
 * 拒绝：/ \ .. 盘符 控制字符 0x00–0x1F Windows 保留名 长度>255。
 */
export function validatePath(path) {
  if (path.length > 255) return "路径超过 255 字节";
  if (path.length === 0) return "路径为空";
  if (path.includes("/") || path.includes("\\")) return "路径含分隔符";
  if (path.includes("..")) return "路径含 ..";
  if (/^[A-Za-z]:/.test(path)) return "路径含盘符";
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    if (c <= 0x1f) return "路径含控制字符";
  }
  // Windows 保留名：以首个点之前的基名判断
  const base = path.split(".")[0];
  if (WINDOWS_RESERVED.test(base)) return "路径是 Windows 保留名";
  return null;
}

// ── 头解析 ──────────────────────────────────────

/**
 * 解析 54 字节 BMP 头并做 SPEC §10 第 1 步全部校验。
 * @param {Blob|Uint8Array} blob
 * @returns {Promise<{w,h,bfOffBits,segID,batchId,material,tableCipherLen,dataLen,version,bfSize,size}>}
 */
export async function decodeHeader(blob) {
  const b = asBlob(blob);
  const size = b.size;
  if (size < BMP_HEADER_SIZE) throw new Error("E_BMP: 文件不足 54 字节");
  const hdr = new Uint8Array(await b.slice(0, BMP_HEADER_SIZE).arrayBuffer());
  const v = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);

  if (hdr[0] !== 0x42 || hdr[1] !== 0x4d) throw new Error("E_BMP: bfType 不是 BM");
  const magic = v.getUint16(6, true);
  if (magic !== F2P7_MARK)
    throw new Error("E_BMP: bfReserved1 不是 0x0721（不是 F2P7）");
  const version = v.getUint16(8, true);
  if (!(version in VERSION_PARAMS))
    throw new Error("E_BMP: 未知版本 0x" + version.toString(16));
  const params = VERSION_PARAMS[version];

  const bpp = v.getUint16(28, true);
  if (bpp !== 32) throw new Error("E_BMP: 非 32-bit（" + bpp + "）");
  const compression = v.getUint32(30, true);
  if (compression !== 0) throw new Error("E_BMP: biCompression 非 0");

  const bfOffBits = v.getUint32(10, true);
  if (bfOffBits < BMP_HEADER_SIZE) throw new Error("E_BMP: bfOffBits < 54");
  if (bfOffBits > size) throw new Error("E_BMP: bfOffBits > 实际字节数");

  const w = v.getInt32(18, true);
  const h = v.getInt32(22, true);
  const bfSize = v.getUint32(2, true);
  const batchId = v.getUint32(34, true);
  const segID = v.getUint32(50, true);
  const material = hdr.slice(38, 46);

  // C / dataLen
  const C = size - bfOffBits;
  let n = 0;
  let dataLen = 0;
  if (C > 0) {
    n = Math.ceil(C / (params.blockSize + 16));
    dataLen = C - 16 * n;
    if (dataLen < 0)
      throw new Error("E_GEOM: 密文长度不足以容纳 GCM tag（C=" + C + "）");
  }

  // 几何校验
  if (w < 1) throw new Error("E_GEOM: w < 1");
  if (h < 1 || h > 65535) throw new Error("E_GEOM: h 超出 1–65535");
  if (C > 0 && 4 * w * h > C)
    throw new Error("E_GEOM: 4wh=" + 4 * w * h + " 超出 C=" + C);

  const tableCipherLen = bfOffBits - BMP_HEADER_SIZE;

  return {
    w,
    h,
    bfOffBits,
    segID,
    batchId,
    material,
    tableCipherLen,
    dataLen,
    version,
    blockSize: params.blockSize,
    bfSize,
    size,
    C,
  };
}

// ── 文件表解析 ──────────────────────────────────

function parseFileTable(plain, params) {
  let off = 0;
  const { value: fileCount, offset: o1 } = decodeVarint(plain, off);
  off = o1;
  if (fileCount > MAX_FILE_COUNT)
    throw new Error("E_TABLE: 文件数量异常 " + fileCount);

  const entries = [];
  let acc = 0;
  const dec = new TextDecoder();
  for (let i = 0; i < fileCount; i++) {
    if (params.entryFlags) {
      // v0 条目的 flags 字段，恒为 0；出现未知位就拒绝
      const fv = decodeVarint(plain, off);
      off = fv.offset;
      if (fv.value !== 0) throw new Error("E_FLAGS: 条目 " + i + " flags=" + fv.value);
    }

    const sv = decodeVarint(plain, off);
    off = sv.offset;
    const size = sv.value;

    let pathBytes;
    if (params.pathLen) {
      // v0：显式 pathLen
      const pv = decodeVarint(plain, off);
      off = pv.offset;
      const pathLen = pv.value;
      if (off + pathLen > plain.length)
        throw new Error("E_TABLE: 条目 " + i + " 路径越界");
      pathBytes = plain.subarray(off, off + pathLen);
      off += pathLen;
    } else {
      // v1：路径以 0x00 终止（路径本身不允许控制字符）
      const nul = plain.indexOf(0, off);
      if (nul < 0) throw new Error("E_TABLE: 条目 " + i + " 路径缺少终止符");
      pathBytes = plain.subarray(off, nul);
      off = nul + 1;
    }
    const path = dec.decode(pathBytes);

    const perr = validatePath(path);
    if (perr) throw new Error("E_PATH: 条目 " + i + " " + perr + ": " + JSON.stringify(path));

    entries.push({ name: path, size, globalOffset: acc });
    acc += size;
  }

  if (off !== plain.length)
    throw new Error(
      "E_TABLE: 表结束位置 " + off + " 不等于明文末尾 " + plain.length,
    );

  return { entries, fileTotalData: acc };
}

// ── 索引卷解码 ──────────────────────────────────

/**
 * 解索引卷：解表，返回 { entries, batchId, material, key, dataInIndex, ... }
 * @param {Blob|Uint8Array} blob
 * @param {string} password
 * @param {object} [opts]
 */
export async function decodeIndexSegment(blob, password, opts) {
  const b = asBlob(blob);
  const hdr = await decodeHeader(b);
  if (hdr.segID !== 0) throw new Error("不是索引卷（segID=" + hdr.segID + "）");
  if (hdr.tableCipherLen < 16)
    throw new Error("E_KEY: 索引卷缺少文件表段");

  const params = VERSION_PARAMS[hdr.version];
  const key = await deriveEncKeyGcm(
    password, hdr.material, params.iter, opts?.extractable,
  );

  const tableCipher = new Uint8Array(
    await b.slice(BMP_HEADER_SIZE, hdr.bfOffBits).arrayBuffer(),
  );
  let tablePlain;
  try {
    tablePlain = await aesGcmDecrypt(tableCipher, key, hdr.material, TABLE_NONCE_INDEX);
  } catch {
    throw new Error("E_KEY: 文件表 GCM 认证失败（密码错误或数据损坏）");
  }

  if (params.tableCompressed) {
    try {
      tablePlain = await inflateRaw(tablePlain, MAX_TABLE_PLAIN);
    } catch (e) {
      throw new Error("E_TABLE: 文件表解压失败：" + (e.message || e));
    }
  }

  const parsed = parseFileTable(tablePlain, params);

  const info = {
    blob: b,
    entries: parsed.entries,
    fileTotalData: parsed.fileTotalData,
    batchId: hdr.batchId,
    material: hdr.material,
    key,
    dataInIndex: hdr.dataLen,
    bfOffBits: hdr.bfOffBits,
    w: hdr.w,
    h: hdr.h,
    segID: 0,
    C: hdr.C,
    dataCipherLen: hdr.C,
    version: hdr.version,
    blockSize: params.blockSize,
  };
  return info;
}

// ── 数据卷校验 ──────────────────────────────────

/**
 * 读数据卷头并比对 batchId（真正的同批由 GCM tag 保证）。
 * @param {Blob|Uint8Array} blob
 * @param {object} indexInfo decodeIndexSegment 的返回值
 */
export async function verifyDataSegment(blob, indexInfo) {
  const b = asBlob(blob);
  const hdr = await decodeHeader(b);
  if (hdr.segID === 0) throw new Error("不是数据卷（segID=0）");
  if (hdr.tableCipherLen !== 0)
    throw new Error("E_BMP: 数据卷不应有文件表段");
  if ((hdr.batchId >>> 0) !== (indexInfo.batchId >>> 0))
    throw new Error(
      "E_BATCH: 分卷 batchId 不一致（卷 " + hdr.segID + "）",
    );
  return {
    blob: b,
    segID: hdr.segID,
    dataSize: hdr.dataLen,
    bfOffBits: hdr.bfOffBits,
    material: hdr.material,
    C: hdr.C,
    blockSize: hdr.blockSize,
  };
}

// ── 段映射 ──────────────────────────────────────

export function buildSegmentMap(indexInfo, dataSegments) {
  const all = [];
  const blockSize = indexInfo.blockSize ?? BLOCK_SIZE;
  if (indexInfo.dataInIndex > 0) {
    all.push({
      segID: 0,
      globalStart: 0,
      globalEnd: indexInfo.dataInIndex,
      bfOffBits: indexInfo.bfOffBits,
      blob: indexInfo.blob,
      material: indexInfo.material,
      C: indexInfo.dataCipherLen,
      blockSize,
    });
  }
  const sorted = [...dataSegments].sort((a, b) => a.segID - b.segID);
  let cum = indexInfo.dataInIndex;
  let expect = 1;
  for (const s of sorted) {
    // 卷号必须从 1 连续；缺口之后的卷定位不可信，不纳入映射
    if (s.segID !== expect) break;
    all.push({
      segID: s.segID,
      globalStart: cum,
      globalEnd: cum + s.dataSize,
      bfOffBits: s.bfOffBits,
      blob: s.blob,
      material: s.material,
      C: s.C,
      blockSize: s.blockSize ?? blockSize,
    });
    cum += s.dataSize;
    expect++;
  }
  return all;
}

/** 数据卷里缺失的中间卷号（末尾缺卷看不出来，由覆盖长度体现） */
export function missingSegIDs(dataSegments) {
  const ids = [...new Set(dataSegments.map((s) => s.segID))].sort((a, b) => a - b);
  const missing = [];
  let expect = 1;
  for (const id of ids) {
    while (expect < id) missing.push(expect++);
    if (id >= expect) expect = id + 1;
  }
  return missing;
}

/**
 * 按已选卷判定每个文件能否完整还原（SPEC §10 缺卷降级）。
 *   available[i]：条目 i 完整落在连续覆盖区间内
 *   coverageEnd：连续覆盖到的全局末尾（字节）
 *   missingSegIDs：中间缺口卷号
 *   missingTail：表内总量 − coverageEnd，末尾缺卷时为正值
 */
export function planAvailability(indexInfo, dataSegments) {
  const segs = buildSegmentMap(indexInfo, dataSegments);
  const coverageEnd = segs.length ? segs[segs.length - 1].globalEnd : 0;
  const available = indexInfo.entries.map(
    (e) => e.globalOffset + e.size <= coverageEnd,
  );
  return {
    available,
    coverageEnd,
    missingSegIDs: missingSegIDs(dataSegments),
    missingTail: Math.max(0, indexInfo.fileTotalData - coverageEnd),
  };
}

function missingMessage(indexInfo, plan) {
  const parts = [];
  if (plan.missingSegIDs.length)
    parts.push("缺少数据卷 segID=" + plan.missingSegIDs.join(","));
  if (plan.missingTail > 0)
    parts.push(
      "数据量不足：已有 " +
        plan.coverageEnd +
        " / 需要 " +
        indexInfo.fileTotalData +
        " 字节",
    );
  return "E_MISSING: " + parts.join("；");
}

// ── 段内明文区间解密 ────────────────────────────

async function decryptLocal(seg, key, start, len, cache) {
  const out = new Uint8Array(len);
  if (len <= 0) return out;
  const blockSize = seg.blockSize ?? BLOCK_SIZE;
  const blockCipher = blockSize + 16;
  const firstBlock = Math.floor(start / blockSize);
  const lastBlock = Math.floor((start + len - 1) / blockSize);
  for (let j = firstBlock; j <= lastBlock; j++) {
    const blockCipherOff = j * blockCipher; // 相对 bfOffBits
    const remaining = seg.C - blockCipherOff;
    const cipherLen = Math.min(blockCipher, remaining);
    if (cipherLen < 16)
      throw new Error(
        "E_BLOCK: 数据块缺失或不完整 segID=" + seg.segID + " 块=" + j,
      );
    const cacheKey = seg.segID + ":" + j;
    let plain = cache ? cache.get(cacheKey) : undefined;
    if (!plain) {
      const abs = seg.bfOffBits + blockCipherOff;
      const cipher = new Uint8Array(await seg.blob.slice(abs, abs + cipherLen).arrayBuffer());
      try {
        plain = await aesGcmDecrypt(cipher, key, seg.material, j);
      } catch {
        throw new Error(
          "E_BLOCK: 数据块认证失败 segID=" + seg.segID + " 块=" + j,
        );
      }
      cache?.set(cacheKey, plain);
    }
    const blockPlainStart = j * blockSize;
    const localStart = Math.max(start, blockPlainStart);
    const localEnd = Math.min(start + len, blockPlainStart + plain.length);
    if (localEnd <= localStart) continue;
    const srcOff = localStart - blockPlainStart;
    const dstOff = localStart - start;
    out.set(plain.subarray(srcOff, srcOff + (localEnd - localStart)), dstOff);
  }
  return out;
}

// ── 文件数据提取 ────────────────────────────────

/** 从全局区间 [gStart, gEnd) 取出并解密 */
async function extractGlobalRange(indexInfo, segs, gStart, gEnd, cache) {
  const len = gEnd - gStart;
  const out = new Uint8Array(len);
  let written = 0;
  for (const seg of segs) {
    if (gEnd <= seg.globalStart) break;
    if (gStart >= seg.globalEnd) continue;
    const rs = Math.max(gStart, seg.globalStart);
    const re = Math.min(gEnd, seg.globalEnd);
    if (re <= rs) continue;
    const localStart = rs - seg.globalStart;
    const part = await decryptLocal(seg, indexInfo.key, localStart, re - rs, cache);
    out.set(part, rs - gStart);
    written += re - rs;
  }
  if (written < len)
    throw new Error(
      "E_MISSING: 数据不足，期望 " + len + " 字节，实际 " + written + " 字节",
    );
  return out;
}

export async function extractFileData(indexInfo, dataSegments, fileIdx) {
  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw new Error("文件索引无效: " + fileIdx);
  if (entry.size === 0) return new Uint8Array(0);
  const segs = buildSegmentMap(indexInfo, dataSegments);
  return extractGlobalRange(
    indexInfo,
    segs,
    entry.globalOffset,
    entry.globalOffset + entry.size,
  );
}

export async function extractFileDataRange(
  indexInfo,
  dataSegments,
  fileIdx,
  rangeStart,
  rangeLen,
  opts,
) {
  if (rangeStart == null) return extractFileData(indexInfo, dataSegments, fileIdx);
  const entry = indexInfo.entries[fileIdx];
  if (!entry) throw new Error("文件索引无效: " + fileIdx);
  if (rangeStart < 0 || rangeLen <= 0) return new Uint8Array(0);
  const start = entry.globalOffset + rangeStart;
  const end = Math.min(start + rangeLen, entry.globalOffset + entry.size);
  const len = Math.max(0, end - start);
  if (len === 0) return new Uint8Array(0);
  const segs = opts?.segs ?? buildSegmentMap(indexInfo, dataSegments);
  return extractGlobalRange(indexInfo, segs, start, end, opts?.cache);
}

// ── 便捷：一次解码全部卷 ────────────────────────

/** 明文块 FIFO 缓存（decodeAll 内部复用：共享块只解一次） */
function createPlainCache(maxBlocks) {
  const map = new Map();
  return {
    get(k) {
      return map.get(k);
    },
    set(k, v) {
      if (map.has(k)) map.delete(k);
      map.set(k, v);
      while (map.size > maxBlocks) map.delete(map.keys().next().value);
    },
  };
}

/**
 * 给一组分卷（Uint8Array 或 Blob）与密码，解出全部文件。
 * @param {(Uint8Array|Blob)[]} blobs
 * @param {string} password
 * @param {{ignoreMissing?:boolean}} [opts]
 */
export async function decodeAll(blobs, password, opts = {}) {
  const bs = blobs.map(asBlob);
  let indexBlob = null;
  const dataBlobs = [];
  for (const b of bs) {
    const hdr = await decodeHeader(b);
    if (hdr.segID === 0) {
      if (indexBlob) throw new Error("出现多个索引卷");
      indexBlob = b;
    } else {
      dataBlobs.push({ segID: hdr.segID, blob: b });
    }
  }
  if (!indexBlob) throw new Error("未找到索引卷 (segID=0)");

  const indexInfo = await decodeIndexSegment(indexBlob, password, opts);

  const dataSegments = [];
  for (const d of dataBlobs) {
    dataSegments.push(await verifyDataSegment(d.blob, indexInfo));
  }
  dataSegments.sort((a, b) => a.segID - b.segID);

  const plan = planAvailability(indexInfo, dataSegments);
  if (!opts.ignoreMissing && plan.coverageEnd < indexInfo.fileTotalData) {
    throw new Error(missingMessage(indexInfo, plan));
  }

  const files = [];
  const segs = buildSegmentMap(indexInfo, dataSegments);
  const cache = createPlainCache(4);
  for (let i = 0; i < indexInfo.entries.length; i++) {
    const e = indexInfo.entries[i];
    if (!plan.available[i]) {
      files.push({ name: e.name, size: e.size, data: null, missing: true });
      continue;
    }
    const data = await extractGlobalRange(
      indexInfo,
      segs,
      e.globalOffset,
      e.globalOffset + e.size,
      cache,
    );
    files.push({ name: e.name, size: e.size, data });
  }
  return {
    entries: indexInfo.entries,
    files,
    indexInfo,
    dataSegments,
    missing: plan.coverageEnd < indexInfo.fileTotalData ? plan : null,
  };
}

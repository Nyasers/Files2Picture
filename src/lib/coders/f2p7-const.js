// ═══════════════════════════════════════════════
// F2P7 常量、版本表、无符号 LEB128 varint
// ═══════════════════════════════════════════════
"use strict";

/** 格式标识，落在 BMP 头 bfReserved1（offset 6，u16 小端） */
export const F2P7_MARK = 0x0721;

/** 当前写出的版本号，落在 BMP 头 bfReserved2（offset 8，u16 小端） */
export const F2P7_VERSION = 0x0001;

/** 单块明文上限（v0 值；v1 为 1 MiB，按版本查 VERSION_PARAMS） */
export const BLOCK_SIZE = 524288;

/** 单块密文长 = BLOCK_SIZE + 16（GCM tag，v0 值） */
export const BLOCK_CIPHER = 524304;

/** 54 字节标准 BMP 头 */
export const BMP_HEADER_SIZE = 54;

/** 文件表条目数上限，编解码共用（防畸形表把解析拖死） */
export const MAX_FILE_COUNT = 1_000_000;

/** 表解压后的明文上限（防压缩炸弹） */
export const MAX_TABLE_PLAIN = 512 * 1024 * 1024;

/** deflate-raw 压缩（RFC 1951，无 zlib 头） */
export async function deflateRaw(bytes) {
  const cs = new CompressionStream("deflate-raw");
  const writer = cs.writable.getWriter();
  writer.write(bytes);
  writer.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

/** deflate-raw 解压；输出超过 maxBytes 立即中止 */
export async function inflateRaw(bytes, maxBytes) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("E_TABLE: 解压后的表超过上限 " + maxBytes + " 字节");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * 版本 → 固定参数。iter、块大小、条目布局与表是否压缩都由版本号唯一确定，不存文件。
 *   0x0000：块 512 KiB，条目 [flags][size][pathLen][path]，表不压缩
 *   0x0001：块 1 MiB，条目 [size][path][0x00]（NUL 终止），表 deflate-raw 压缩
 */
export const VERSION_PARAMS = {
  0x0000: {
    iter: 853793,
    blockSize: 524288,
    entryFlags: true,
    pathLen: true,
    tableCompressed: false,
  },
  0x0001: {
    iter: 853793,
    blockSize: 1048576,
    entryFlags: false,
    pathLen: false,
    tableCompressed: true,
  },
};

/**
 * 无符号 LEB128 编码。value 为非负安全整数（≤ Number.MAX_SAFE_INTEGER，2^53-1）。
 * @param {number} value
 * @returns {Uint8Array}
 */
export function encodeVarint(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("varint 需要非负安全整数: " + value);
  }
  let v = value;
  const bytes = [];
  do {
    let b = v % 128;
    v = Math.floor(v / 128);
    if (v > 0) b |= 0x80;
    bytes.push(b);
  } while (v > 0);
  return Uint8Array.from(bytes);
}

/**
 * 无符号 LEB128 解码。读取 buf[offset] 起的一个 varint。
 * @param {Uint8Array} buf
 * @param {number} offset
 * @returns {{ value: number, offset: number }} offset 指向 varint 之后
 */
export function decodeVarint(buf, offset) {
  let result = 0;
  let scale = 1;
  let off = offset;
  for (;;) {
    if (off >= buf.length) throw new Error("varint 越界");
    const b = buf[off++];
    result += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) break;
    scale *= 128;
    if (scale > Number.MAX_SAFE_INTEGER) throw new Error("varint 溢出");
  }
  return { value: result, offset: off };
}

/** varint 编码后占用的字节数 */
export function varintSize(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("varint 需要非负安全整数: " + value);
  }
  let n = 1;
  let v = value;
  while (v >= 128) {
    v = Math.floor(v / 128);
    n++;
  }
  return n;
}

/**
 * 解码流式分块：从文件内偏移 offset 起的切片长度，止于所在 GCM 块边界或文件末尾。
 * 块对齐后每块最多解密一次。
 */
export function nextChunkLen(globalOffset, offset, fileSize, blockSize) {
  const pos = globalOffset + offset;
  const blockEnd = (Math.floor(pos / blockSize) + 1) * blockSize;
  return Math.min(blockEnd - pos, fileSize - offset);
}

/**
 * 编码产物下载文件名：
 *   单卷：F2P.<shortId>.bmp（不附加卷号）
 *   多卷：F2P.<shortId>.<卷号>.bmp，卷号十六进制，宽度按最大卷号的实际位数对齐
 */
export function volumeFileName(id, idx, segCount) {
  const s = String(id);
  let shortId;
  if (/^\d+$/.test(s)) shortId = (+s).toString(36);
  else {
    // 非纯数字 id（如 newJobId 的 base36+随机后缀）：去掉分隔符取前 8 位
    shortId = s.replace(/[^0-9a-z]/gi, "").toLowerCase().slice(0, 8);
    if (!shortId) shortId = Date.now().toString(36);
  }
  if (segCount <= 1) return "F2P." + shortId + ".bmp";
  const width = Math.max(1, (segCount - 1).toString(16).length);
  return "F2P." + shortId + "." + idx.toString(16).padStart(width, "0") + ".bmp";
}

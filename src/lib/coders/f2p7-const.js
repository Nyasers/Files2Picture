// ═══════════════════════════════════════════════
// F2P7 常量、版本表、无符号 LEB128 varint
// ═══════════════════════════════════════════════
"use strict";

/** 格式标识，落在 BMP 头 bfReserved1（offset 6，u16 小端） */
export const F2P7_MARK = 0x0721;

/** 当前写出的版本号，落在 BMP 头 bfReserved2（offset 8，u16 小端） */
export const F2P7_VERSION = 0x0001;

/** 单块明文上限 512 KiB */
export const BLOCK_SIZE = 524288;

/** 单块密文长 = BLOCK_SIZE + 16（GCM tag） */
export const BLOCK_CIPHER = 524304;

/** 54 字节标准 BMP 头 */
export const BMP_HEADER_SIZE = 54;

/** 文件表条目数上限，编解码共用（防畸形表把解析拖死） */
export const MAX_FILE_COUNT = 1_000_000;

/**
 * 版本 → 固定参数。iter、块大小与条目布局由版本号唯一确定，不存文件。
 *   0x0000：条目首字段有 1 字节 flags（恒 0），iter 853793，块 512 KiB
 *   0x0001：条目不再带 flags，其余同 0x0000
 */
export const VERSION_PARAMS = {
  0x0000: { iter: 853793, blockSize: 524288, entryFlags: true },
  0x0001: { iter: 853793, blockSize: 524288, entryFlags: false },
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

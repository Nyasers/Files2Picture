// ═══════════════════════════════════════════════
// F2P 解码入口 — 自动识别版本并派发
// ═══════════════════════════════════════════════
"use strict";

import {
  readBmpHeader,
  readPayload,
  F2P1,
  F2P2,
  F2P3,
  F2P4,
  F2P5,
  F2P6,
} from "./f2p-core.js";
import { decodeF2P1 } from "./coders/f2p1-decode.js";
import { decodeF2P2 } from "./coders/f2p2-decode.js";
import { decodeF2P3 } from "./coders/f2p3-decode.js";
import { decodeF2P4 } from "./coders/f2p4-decode.js";
import { decodeF2P5 } from "./coders/f2p5-decode.js";

// F2P6
export {
  readF2P6Header,
  decodeIndexSegment,
  verifyDataSegment,
  extractFileData,
  extractFileDataRange,
} from "./coders/f2p6-decode.js";

// ── 快速检测 ──

/** F2P7 的标识在 BMP 头 bfReserved1（offset 6），不在像素区，单独判 */
async function detectF2P7(file) {
  try {
    if (file.size < 54) return null;
    const head = new Uint8Array(await file.slice(0, 54).arrayBuffer());
    if (head[0] !== 0x42 || head[1] !== 0x4d) return null;
    const v = new DataView(head.buffer, head.byteOffset, head.byteLength);
    if (v.getUint16(6, true) !== 0x0721) return null;
    return "BMP · " + v.getUint16(28, true) + "-bit · F2P7";
  } catch {
    return null;
  }
}

export async function quickDetect(file) {
  const f7 = await detectF2P7(file);
  if (f7) return f7;
  try {
    const m = await readBmpHeader(file);
    // 先试 BGRA 原生（F2P4）
    let hdr = await readPayload(m, 0, 4);
    let marker = (hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    const names = {
      [F2P1]: "F2P1",
      [F2P2]: "F2P2",
      [F2P3]: "F2P3",
      [F2P4]: "F2P4",
      [F2P5]: "F2P5",
      [F2P6]: "F2P6",
    };
    if (names[marker]) return "BMP · " + m.bpp + "-bit · " + names[marker];

    // 再试旧通道映射（F2P2/F2P3/F2P1）
    const chMap = m.bpp === 32 ? [2, 1, 0, 3] : [2, 1, 0];
    hdr = await readPayload(m, 0, 4, chMap);
    marker = (hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
    if (names[marker]) return "BMP · " + m.bpp + "-bit · " + names[marker];

    return null;
  } catch {
    return null;
  }
}

// ── 统一解码入口 ──

export async function decodeContainer(file, password) {
  const m = await readBmpHeader(file);

  // 先试 BGRA 原生（F2P4）
  let hdr = await readPayload(m, 0, 4);
  let marker = (hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];
  if (marker === F2P5) return decodeF2P5(file, m, password);
  if (marker === F2P4) return decodeF2P4(file, m, password);

  // 再试旧通道映射
  const chMap = m.bpp === 32 ? [2, 1, 0, 3] : [2, 1, 0];
  hdr = await readPayload(m, 0, 4, chMap);
  marker = (hdr[0] << 24) | (hdr[1] << 16) | (hdr[2] << 8) | hdr[3];

  switch (marker) {
    case F2P1:
      return decodeF2P1(file, m);
    case F2P2:
      return decodeF2P2(file, m, password);
    case F2P3:
      return decodeF2P3(file, m, password);
    default:
      throw Error("不支持的 BMP 格式或非 F2P 图片");
  }
}

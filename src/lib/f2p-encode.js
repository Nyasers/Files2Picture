// ═══════════════════════════════════════════════
// F2P 编码入口 — 只导出当前格式 F2P7
// F2P1–F2P6 编码器归档在 coders/，不接入入口
// ═══════════════════════════════════════════════
"use strict";

// F2P7
export {
  TABLE_NONCE_INDEX,
  dataCipherLen,
  plainForCipherBudget,
  chooseGeometry,
  CANDIDATE_WIDTHS,
  buildFileTable,
  precomputeSegments,
  encodeIndexSegment,
  encodeDataSegment,
  encodeAll,
} from "./coders/f2p7-encode.js";

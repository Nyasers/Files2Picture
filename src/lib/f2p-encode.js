// ═══════════════════════════════════════════════
// F2P 编码入口 — 只导出当前格式 F2P6
// F2P1–F2P5 编码器归档在 coders/，不接入入口
// ═══════════════════════════════════════════════
"use strict";

// F2P6
export {
  precomputeSegments,
  writeIndexPayload,
  writeDataPayload,
  encodeIndexSegment,
  encodeDataSegment,
  readFileDataRange,
  buildFileEntriesFromFiles,
  buildFileIndex,
  payloadForTarget,
  INDEX_HEADER_SIZE,
  DATA_HEADER_SIZE,
} from "./coders/f2p6-encode.js";

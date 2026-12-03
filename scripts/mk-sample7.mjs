// 生成一个 F2P7 单分卷 BMP 样本，供解码面板验证
// 用法: node scripts/mk-sample7.mjs <out.bmp> [mb]
import { writeFile } from "node:fs/promises";
import {
  precomputeSegments7,
  prepareEncodeParams7,
  encodeIndexSegment7,
  buildFileIndex,
} from "../src/lib/coders/f2p7-encode.js";

const out = process.argv[2] || "sample7.bmp";
const MB = Number(process.argv[3] || 1);
const size = MB * 1024 * 1024;

const buf = new Uint8Array(size);
let s = 20261203;
for (let i = 0; i < size; i++) {
  s = (s * 1664525 + 1013904223) >>> 0;
  buf[i] = s >>> 24;
}
const blob = new Blob([buf]);
Object.defineProperty(blob, "name", { value: "sample-payload.bin" });

const files = [blob];
const specs = [{ name: "sample-payload.bin", size }];
const segInfo = precomputeSegments7(specs, 0);
const job = {
  files,
  ...(await prepareEncodeParams7(specs, "pw", segInfo)),
  chunkSize: 4 * 1048576,
};
job.fileIndex = buildFileIndex(files);

const parts = [];
await encodeIndexSegment7(segInfo.segments[0], job, (c) => parts.push(c), {});
const bmp = new Blob(parts);
await writeFile(out, new Uint8Array(await bmp.arrayBuffer()));
console.log(`${out}: ${bmp.size} bytes, payload ${size}, w=h=${Math.floor(Math.sqrt(Math.floor(segInfo.segments[0].payloadSize / 4)))}`);

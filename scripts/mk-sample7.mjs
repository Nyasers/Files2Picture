// 生成一个 F2P7 分卷 BMP 样本，供解码面板验证
// 用法: node scripts/mk-sample7.mjs <out.bmp> [mb]
import { writeFile } from "node:fs/promises";
import { encodeAll } from "../src/lib/coders/f2p7-encode.js";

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

const { blobs, segInfo } = await encodeAll([blob], "", 0);
await writeFile(out, blobs[0]);

const seg = segInfo.segments[0];
console.log(
  `${out}: ${blobs[0].length} bytes, payload ${size}, segCount ${segInfo.segments.length}, C ${seg.C}, bfOffBits ${seg.bfOffBits}`,
);

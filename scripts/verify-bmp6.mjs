// 校验一个 F2P6 BMP 能否解回原文件
// 用法: node scripts/verify-bmp6.mjs <bmp> [expect-file] [password]
import { readFile } from "node:fs/promises";
import {
  readF2P6Header,
  decodeIndexSegment,
  extractFileData,
} from "../src/lib/coders/f2p6-decode.js";

const [, , bmpPath, expectPath, pwd = "pw"] = process.argv;
const blob = new Blob([await readFile(bmpPath)]);

const hdr = await readF2P6Header(blob);
console.log("magic OK, segID =", hdr.segID, ", ps =", hdr.env.ps, ", payloadSize =", hdr.env.payloadSize);

const info = await decodeIndexSegment(blob, pwd, 4096);
console.log("entries:", info.entries.map((e) => `${e.name} (${e.size})`));
console.log("metaSize:", info.metaSize, "dataInIndex:", info.dataInIndex);

const out = await extractFileData(info, [], 0);

if (expectPath) {
  const expect = new Uint8Array(await readFile(expectPath));
  if (out.length !== expect.length) {
    console.log(`长度不符: ${out.length} vs ${expect.length}`);
    process.exit(1);
  }
  let first = -1;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== expect[i]) { first = i; break; }
  }
  if (first < 0) console.log(`逐字节一致: ${out.length} 字节全部相同`);
  else { console.log(`不一致: 首个差异在 ${first}`); process.exit(1); }
} else {
  console.log("解出", out.length, "字节");
}

// 校验 ego 下载得到的 F2P7 BMP
// 用法: node scripts/verify-bmp7.mjs <bmp> <expect-file> [password]
import { readFile } from "node:fs/promises";
import {
  readF2P7Header,
  decodeIndexSegment7,
  extractFileData7,
} from "../src/lib/coders/f2p7-decode.js";

const [, , bmpPath, expectPath, pwd = "pw"] = process.argv;
const bmpBytes = await readFile(bmpPath);
const blob = new Blob([bmpBytes]);

const hdr = await readF2P7Header(blob);
console.log("magic OK, segID =", hdr.segID, ", ps =", hdr.env.ps, ", w =", hdr.env.w);

const info = await decodeIndexSegment7(blob, pwd, 4 * 1048576);
console.log("entries:", info.entries.map((e) => `${e.name} (${e.size})`));
console.log("metaSize:", info.metaSize, "dataInIndex:", info.dataInIndex);

const out = await extractFileData7(info, [], 0, 4 * 1048576);

if (expectPath) {
  const expect = new Uint8Array(await readFile(expectPath));
  if (out.length !== expect.length) {
    console.log(`长度不符: ${out.length} vs ${expect.length}`);
    process.exit(1);
  }
  let diff = 0;
  let first = -1;
  for (let i = 0; i < out.length; i++) {
    if (out[i] !== expect[i]) {
      if (first < 0) first = i;
      diff++;
    }
  }
  if (diff === 0) {
    console.log(`逐字节一致: ${out.length} 字节全部相同`);
  } else {
    console.log(`不一致: ${diff} 字节，首个差异在 ${first}`);
    process.exit(1);
  }
} else {
  console.log("解出", out.length, "字节");
}

// F2P7 独立验收：不依赖 tests/f2p7.test.js 的写法，直接对照 docs/F2P7-SPEC.md 核数字
import { encodeAll } from "../src/lib/coders/f2p7-encode.js";
import { decodeAll, decodeHeader } from "../src/lib/coders/f2p7-decode.js";
import { BLOCK_SIZE, BLOCK_CIPHER, F2P7_MARK, F2P7_VERSION } from "../src/lib/coders/f2p7-const.js";

const MB = 1048576;

function mkFile(name, size, seed) {
  const buf = new Uint8Array(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    buf[i] = x & 0xff;
  }
  return new File([buf], name);
}

function readHeader(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, 54);
  return {
    bfType: String.fromCharCode(bytes[0], bytes[1]),
    bfSize: v.getUint32(2, true),
    bfReserved1: v.getUint16(6, true),
    bfReserved2: v.getUint16(8, true),
    bfOffBits: v.getUint32(10, true),
    biSize: v.getUint32(14, true),
    biWidth: v.getInt32(18, true),
    biHeight: v.getInt32(22, true),
    biPlanes: v.getUint16(26, true),
    biBitCount: v.getUint16(28, true),
    biCompression: v.getUint32(30, true),
    biSizeImage: v.getUint32(34, true),
    biXPelsPerMeter: v.getUint32(38, true),
    biYPelsPerMeter: v.getUint32(42, true),
    biClrUsed: v.getUint32(46, true),
    biClrImportant: v.getUint32(50, true),
  };
}

let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log("  ok   " + name);
  } else {
    failed++;
    console.log("  FAIL " + name + (detail ? "  -> " + detail : ""));
  }
}

async function caseRun(label, files, password, target) {
  console.log("\n== " + label + " ==");
  const t0 = performance.now();
  const { blobs, segInfo } = await encodeAll(files, password, target);
  const encMs = performance.now() - t0;

  const fileTotal = files.reduce((s, f) => s + f.size, 0);
  let encodedTotal = 0;

  for (let i = 0; i < blobs.length; i++) {
    const seg = segInfo.segments[i];
    const bytes = blobs[i];
    const h = readHeader(bytes);
    const size = bytes.length;
    const tableCipherLen = h.bfOffBits - 54;
    const C = size - h.bfOffBits;
    const n = C > 0 ? Math.ceil(C / BLOCK_CIPHER) : 0;
    const dataLen = C - 16 * n;
    const pixel = 4 * h.biWidth * h.biHeight;
    const tail = C - pixel;

    encodedTotal += size;

    check(`[${i}] segID=${seg.segID} bfType=BM`, h.bfType === "BM", h.bfType);
    check(`[${i}] magic=0x0721`, h.bfReserved1 === F2P7_MARK, "0x" + h.bfReserved1.toString(16));
    check(`[${i}] version=0`, h.bfReserved2 === F2P7_VERSION, "0x" + h.bfReserved2.toString(16));
    check(`[${i}] biSize=40 / planes=1 / bpp=32 / comp=0`,
      h.biSize === 40 && h.biPlanes === 1 && h.biBitCount === 32 && h.biCompression === 0);
    check(`[${i}] biHeight>0`, h.biHeight > 0, h.biHeight);
    check(`[${i}] biClrUsed=0`, h.biClrUsed === 0, h.biClrUsed);
    check(`[${i}] biClrImportant=segID`, h.biClrImportant === seg.segID, h.biClrImportant + " vs " + seg.segID);
    check(`[${i}] bfSize = bfOffBits + 4wh`, h.bfSize === h.bfOffBits + pixel, `${h.bfSize} vs ${h.bfOffBits + pixel}`);
    check(`[${i}] bfOffBits = 54 + 表密文`, h.bfOffBits === 54 + tableCipherLen);
    check(`[${i}] 尾巴 = C - 4wh, 且 0 <= 尾巴 < 4w`, tail >= 0 && tail < 4 * h.biWidth, "tail=" + tail + " 4w=" + 4 * h.biWidth);
    check(`[${i}] dataLen 合法`, dataLen >= 0 && dataLen === seg.dataSize, dataLen + " vs " + seg.dataSize);
    // SPEC §7 数据段最少一块：dataLen=0 也输出一个空块，故 n = max(1, ceil(dataLen/512KiB))
    check(`[${i}] 块数 = max(1, ceil(dataLen/512KiB))`, n === Math.max(1, Math.ceil(dataLen / BLOCK_SIZE)));

    if (seg.isIndex) {
      check(`[${i}] 索引卷 bfOffBits > 54`, h.bfOffBits > 54);
    } else {
      check(`[${i}] 数据卷无表段 (bfOffBits=54)`, h.bfOffBits === 54, h.bfOffBits);
      check(`[${i}] 数据卷 batchId 与索引卷一致`, h.biSizeImage === readHeader(blobs[0]).biSizeImage,
        h.biSizeImage + " vs " + readHeader(blobs[0]).biSizeImage);
    }
  }

  const t1 = performance.now();
  const decoded = await decodeAll(blobs, password);
  const decMs = performance.now() - t1;

  check("解码文件数", decoded.files.length === files.length, decoded.files.length + " vs " + files.length);
  let same = true;
  for (let i = 0; i < files.length; i++) {
    const orig = new Uint8Array(await files[i].arrayBuffer());
    const got = decoded.files[i].data;
    if (decoded.files[i].name !== files[i].name || got.length !== orig.length) { same = false; break; }
    for (let k = 0; k < orig.length; k++) if (orig[k] !== got[k]) { same = false; break; }
  }
  check("逐字节一致", same);

  const dh = await decodeHeader(blobs[0]);
  console.log(`  卷数 ${blobs.length}  文件总量 ${fileTotal}  编码总字节 ${encodedTotal}  开销 ${encodedTotal - fileTotal} (${((encodedTotal - fileTotal) / Math.max(1, fileTotal) * 100).toFixed(4)}%)`);
  console.log(`  编码 ${encMs.toFixed(0)} ms  解码 ${decMs.toFixed(0)} ms  索引卷 C=${dh.C} dataLen=${dh.dataLen}`);
  return blobs;
}

const one = mkFile("a.bin", 1, 7);
await caseRun("1 字节", [one], "pw", 0);

const tiny = mkFile("tiny.txt", 300, 11);
await caseRun("300 字节（C<1024）", [tiny], "", 0);

const small = mkFile("s.bin", 1 * MB, 21);
await caseRun("1 MiB 单文件", [small], "pw", 0);

const big = mkFile("big.bin", 64 * MB, 33);
await caseRun("64 MiB 单文件", [big], "pw", 0);

const many = [];
for (let i = 0; i < 10; i++) many.push(mkFile("f" + i + ".bin", 1000 * (i + 1) + 7 * i, 100 + i));
await caseRun("10 个文件", many, "pw", 0);

const multi = mkFile("multi.bin", 5 * MB, 55);
await caseRun("多卷 1 MiB 目标 / 5 MiB 数据", [multi], "pw", 1 * MB);

const empty = new File([new Uint8Array(0)], "empty.bin");
await caseRun("0 字节文件", [empty], "pw", 0);

console.log("\n" + (failed === 0 ? "ALL OK" : failed + " FAILED"));
process.exit(failed === 0 ? 0 : 1);

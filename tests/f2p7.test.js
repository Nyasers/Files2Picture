// ═══════════════════════════════════════════════
// F2P7 编解码测试（node:test + node:assert）
// ═══════════════════════════════════════════════
"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

// 测试环境补上 WebCrypto（Node 的 globalThis.crypto 未必有 subtle）
if (!globalThis.crypto || !globalThis.crypto.subtle) {
  globalThis.crypto = webcrypto;
}

import {
  encodeAll,
  precomputeSegments,
  chooseGeometry,
  dataCipherLen,
  buildFileTable,
  createBmp7Sink,
  concatBytes,
} from "../src/lib/coders/f2p7-encode.js";
import {
  decodeHeader,
  decodeIndexSegment,
  verifyDataSegment,
  extractFileData,
  extractFileDataRange,
  decodeAll,
  validatePath,
} from "../src/lib/coders/f2p7-decode.js";
import {
  encodeVarint,
  decodeVarint,
  F2P7_MARK,
  F2P7_VERSION,
  BLOCK_CIPHER,
  BLOCK_SIZE,
  volumeFileName,
  nextChunkLen,
} from "../src/lib/coders/f2p7-const.js";

// ── 工具 ────────────────────────────────────────

function mkFile(name, bytes) {
  return new File([bytes], name);
}

/** 可复现伪随机字节 */
function rnd(n, seed = 1) {
  const u = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (Math.imul(s, 1103515245) + 12345) >>> 0;
    u[i] = (s >>> 16) & 0xff;
  }
  return u;
}
function seq(n, seed = 0) {
  const u = new Uint8Array(n);
  for (let i = 0; i < n; i++) u[i] = (i + seed) & 0xff;
  return u;
}
function eqBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 从 blob（Uint8Array 或 Blob）头读出 bfSize / bfOffBits 等原始字段 */
async function rawHeader(blob) {
  const arr = blob instanceof Uint8Array
    ? blob.subarray(0, 54)
    : new Uint8Array(await blob.slice(0, 54).arrayBuffer());
  const v = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
  return {
    bfSize: v.getUint32(2, true),
    bfReserved1: v.getUint16(6, true),
    bfReserved2: v.getUint16(8, true),
    bfOffBits: v.getUint32(10, true),
    w: v.getInt32(18, true),
    h: v.getInt32(22, true),
    batchId: v.getUint32(34, true),
    segID: v.getUint32(50, true),
  };
}

// ── 1. 往返：单文件不同大小 ─────────────────────

test("单文件往返：1 字节", async () => {
  const data = new Uint8Array([0x5a]);
  const r = await encodeAll([mkFile("one.bin", data)], "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0].name, "one.bin");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("单文件往返：1 KiB", async () => {
  const data = seq(1024, 3);
  const r = await encodeAll([mkFile("k.bin", data)], "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("单文件往返：1 MiB", async () => {
  const data = rnd(1024 * 1024, 7);
  const r = await encodeAll([mkFile("mib.bin", data)], "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("单文件往返：64 MiB", async () => {
  const N = 64 * 1024 * 1024;
  const data = rnd(N, 11);
  const r = await encodeAll([mkFile("big64.bin", data)], "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
});

// ── 2. 多文件调拨往返 ───────────────────────────

test("多文件往返：10 个不同大小", async () => {
  const specs = [
    ["a.txt", 1],
    ["b.txt", 17],
    ["c.bin", 300],
    ["d.bin", 4096],
    ["e.bin", 65537],
    ["f.dat", 100000],
    ["g.dat", 524288],
    ["h.dat", 524289],
    ["i.dat", 1000000],
    ["j.dat", 3],
  ];
  const contents = specs.map(([, sz], i) => rnd(sz, i + 1));
  const files = specs.map(([n], i) => mkFile(n, contents[i]));
  const r = await encodeAll(files, "multi-pass", 0);
  const d = await decodeAll(r.blobs, "multi-pass");
  assert.equal(d.files.length, specs.length);
  for (let i = 0; i < specs.length; i++) {
    assert.equal(d.files[i].name, specs[i][0]);
    assert.equal(d.files[i].size, specs[i][1]);
    assert.ok(
      eqBytes(d.files[i].data, contents[i]),
      "文件 " + specs[i][0] + " 不符",
    );
  }
});

// ── 3. 多卷往返 ─────────────────────────────────

test("多卷：目标 1MB 喂 5MB 数据", async () => {
  const TARGET = 1024 * 1024;
  const data = rnd(5 * 1024 * 1024, 21);
  const r = await encodeAll([mkFile("multi.dat", data)], "pw", TARGET);
  assert.ok(r.blobs.length > 1, "应切成多卷，实际 " + r.blobs.length);
  for (let i = 0; i < r.blobs.length; i++) {
    assert.ok(
      r.blobs[i].length <= TARGET,
      "卷 " + i + " 大小 " + r.blobs[i].length + " 超过目标 " + TARGET,
    );
  }
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("多卷：多个文件跨卷", async () => {
  const TARGET = 512 * 1024;
  const contents = [];
  const files = [];
  for (let i = 0; i < 6; i++) contents.push(rnd(150000, i + 5));
  for (let i = 0; i < 6; i++) files.push(mkFile("file" + i, contents[i]));
  const r = await encodeAll(files, "pw", TARGET);
  assert.ok(r.blobs.length >= 2, "应切成多卷");
  const d = await decodeAll(r.blobs, "pw");
  for (let i = 0; i < files.length; i++) {
    assert.ok(eqBytes(d.files[i].data, contents[i]), "文件 " + i + " 不符");
  }
});

test("缺中间卷：报 E_MISSING 并指出卷号；ignoreMissing 只还原可用文件", async () => {
  const names = ["a.bin", "b.bin", "c.bin", "d.bin", "e.bin"];
  const datas = names.map((_, i) => rnd(50000, 40 + i));
  const files = names.map((n, i) => mkFile(n, datas[i]));
  const r = await encodeAll(files, "pw", 100 * 1024);
  assert.ok(r.blobs.length >= 3, "应切出至少 3 卷，实际 " + r.blobs.length);

  // 丢掉第一个数据卷（segID=1）
  const keep = [r.blobs[0], ...r.blobs.slice(2)];
  await assert.rejects(() => decodeAll(keep, "pw"), /E_MISSING.*segID=1/);

  const d = await decodeAll(keep, "pw", { ignoreMissing: true });
  assert.equal(d.files.length, 5, "files 与 entries 仍一一对应");
  assert.ok(!d.files[0].missing, "a.bin 完整落在索引卷内，应可用");
  assert.ok(eqBytes(d.files[0].data, datas[0]));
  assert.ok(!d.files[1].missing, "b.bin 也在索引卷覆盖内");
  assert.ok(eqBytes(d.files[1].data, datas[1]));
  assert.ok(d.files[2].missing, "c.bin 跨过缺口，应标记缺失");
  assert.equal(d.files[2].data, null);
  assert.deepEqual(d.missing.missingSegIDs, [1]);
  assert.ok(d.missing.missingTail > 0);
});

test("缺末尾卷：E_MISSING；可用文件按连续覆盖区间判定", async () => {
  const names = ["a.bin", "b.bin", "c.bin", "d.bin", "e.bin"];
  const datas = names.map((_, i) => rnd(50000, 50 + i));
  const files = names.map((n, i) => mkFile(n, datas[i]));
  const r = await encodeAll(files, "pw", 100 * 1024);
  const keep = r.blobs.slice(0, r.blobs.length - 1);
  await assert.rejects(() => decodeAll(keep, "pw"), /E_MISSING/);

  const d = await decodeAll(keep, "pw", { ignoreMissing: true });
  assert.ok(!d.files[0].missing);
  assert.ok(eqBytes(d.files[0].data, datas[0]));
  assert.equal(d.missing.missingSegIDs.length, 0, "末尾缺卷看不出卷号");
  assert.ok(d.missing.missingTail > 0);
  const last = d.files[d.files.length - 1];
  assert.ok(last.missing, "最后一个文件应缺失");
});

test("多个索引卷：decodeAll 报错", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(100, 3))], "pw", 0);
  await assert.rejects(
    () => decodeAll([r.blobs[0], r.blobs[0]], "pw"),
    /多个索引卷/,
  );
});

test("文件数超过上限：编码端直接拒绝", async () => {
  const fake = new Array(1_000_001).fill({ name: "x", size: 0 });
  await assert.rejects(() => precomputeSegments(fake, 0), /超过上限/);
});

// ── 4. C < 1024 的小卷 ──────────────────────────

test("C<1024 小卷：几十字节 + 小目标分卷能编能解", async () => {
  const data = rnd(50, 33);
  const r = await encodeAll([mkFile("s.bin", data)], "pw", 200);
  assert.ok(
    r.segInfo.segments[0].C < 1024,
    "C 应 < 1024，实际 " + r.segInfo.segments[0].C,
  );
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("chooseGeometry：像素区是装得下的最大正方形", () => {
  const cases = [
    16, 17, 66, 100, 400, 1023, 1040, 65536, 1 << 20, 64 * 1024 * 1024,
    4 * 65535 * 65535, // 边长上限的那一档
  ];
  for (const C of cases) {
    const { w, h, tail } = chooseGeometry(C);
    assert.equal(w, h, "w 应等于 h, C=" + C);
    assert.ok(4 * w * h <= C, "4wh 不应超过 C, C=" + C);
    assert.ok(
      4 * (w + 1) * (w + 1) > C,
      "w 应是最大的, C=" + C + " w=" + w,
    );
    assert.equal(tail, C - 4 * w * h, "尾巴 = C - 4wh, C=" + C);
    assert.ok(tail >= 0, "尾巴非负, C=" + C);
  }
  // C 最小值 16：k=2，像素区正好装完，尾巴 0
  assert.deepEqual(chooseGeometry(16), { w: 2, h: 2, tail: 0 });
});

test("chooseGeometry：边长超 biHeight 上限直接报错", () => {
  const over = 4 * 65536 * 65536;
  assert.throws(() => chooseGeometry(over), /上限/);
});

// ── 5. 错密码 ───────────────────────────────────

test("错密码：抛认证失败", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(2000, 5))], "correct-horse", 0);
  await assert.rejects(
    () => decodeAll(r.blobs, "wrong-pass"),
    (e) => {
      assert.match(e.message, /E_KEY|认证失败|密码/);
      return true;
    },
  );
});

// ── 6. 篡改数据字节 ─────────────────────────────

test("篡改一个数据字节：抛错", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(100000, 9))], "pw", 0);
  const blob = r.blobs[0];
  const hdr = await rawHeader(blob);
  const blob2 = new Uint8Array(blob);
  const pos = hdr.bfOffBits + 500;
  blob2[pos] ^= 0xff;
  await assert.rejects(
    () => decodeAll([blob2], "pw"),
    (e) => {
      assert.match(e.message, /E_BLOCK|认证失败/);
      return true;
    },
  );
});

test("篡改表段一个字节：抛错（E_KEY）", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(1000, 9))], "pw", 0);
  const blob = new Uint8Array(r.blobs[0]);
  blob[60] ^= 0xff;
  await assert.rejects(
    () => decodeAll([blob], "pw"),
    (e) => {
      assert.match(e.message, /E_KEY|认证失败/);
      return true;
    },
  );
});

// ── 7. 截断 ─────────────────────────────────────

test("截断文件：抛错", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(300000, 13))], "pw", 0);
  const blob = r.blobs[0];
  const trunc = blob.slice(0, blob.length - 5000);
  await assert.rejects(() => decodeAll([trunc], "pw"));
});

// ── 8. bfSize 与尾巴 ────────────────────────────

test("bfSize = bfOffBits + 4wh，像素区为正方形，实际 − bfSize = 尾巴", async () => {
  for (const size of [1024, 1024 * 1024, 64 * 1024 * 1024 - 12345]) {
    const r = await encodeAll([mkFile("x.bin", rnd(size, 3))], "pw", 0);
    const blob = r.blobs[0];
    const h = await decodeHeader(blob);
    const raw = await rawHeader(blob);
    const tail = blob.length - raw.bfSize;
    assert.equal(raw.bfSize - raw.bfOffBits, 4 * h.w * h.h, "bfSize-bfOffBits 应=4wh");
    assert.equal(h.w, h.h, "像素区应为正方形");
    assert.equal(tail, h.C - 4 * h.w * h.h, "尾巴应=C-4wh");
    assert.equal(h.C, blob.length - raw.bfOffBits);
    // 尾巴是「离能满足的那个正方形差多少」，上界是下一档的差额 4((k+1)²−k²)=8k+4
    assert.ok(tail >= 0 && tail < 8 * h.w + 4, "尾巴应落在 [0, 8k+4)");
    assert.ok(4 * h.w * h.h <= h.C);
  }
});

test("decodeHeader 只认文件头：后缀与内容不符也按内容判", async () => {
  // 非 BMP 内容（PNG 魔数）+ 名字叫 .bmp：靠头拒绝
  const png = new Uint8Array(64);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  await assert.rejects(
    () => decodeHeader(new File([png], "fake.bmp")),
    /E_BMP/,
    "非 BMP 内容不应因为叫 .bmp 就被放过",
  );

  // 合法 BMP 头但 bfReserved1 不是 0x0721
  const r = await encodeAll([mkFile("x.bin", rnd(2000, 6))], "pw", 0);
  const plain = new Uint8Array(r.blobs[0]);
  plain[6] = 0;
  plain[7] = 0;
  await assert.rejects(
    () => decodeHeader(plain),
    /E_BMP/,
    "没有 0x0721 的 BMP 不是 F2P7",
  );

  // 换成非 .bmp 后缀的真产物：依然能解
  const renamed = new File([r.blobs[0]], "renamed.png");
  const d = await decodeAll([renamed], "pw");
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0].name, "x.bin");
});

// ── 9. 0 字节文件 ───────────────────────────────

test("0 字节文件往返", async () => {
  const r = await encodeAll([mkFile("empty.txt", new Uint8Array(0))], "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.equal(d.files.length, 1);
  assert.equal(d.files[0].name, "empty.txt");
  assert.equal(d.files[0].size, 0);
  assert.equal(d.files[0].data.length, 0);
});

test("0 字节文件：BMP 几何合法（bfSize=bfOffBits+4wh, 尾巴0, w=h=2）", async () => {
  const r = await encodeAll([mkFile("empty.bin", new Uint8Array(0))], "pw", 0);
  const blob = r.blobs[0];
  const h = await decodeHeader(blob);
  const raw = await rawHeader(blob);
  const tail = blob.length - raw.bfSize;
  // 数据段最少一块 => C = 16 => k = 2，像素区正好 16 字节
  assert.equal(h.C, 16, "C 应为 16（一块空 tag）");
  assert.equal(h.w, 2, "w 应为 2");
  assert.equal(h.h, 2, "h 应为 2");
  assert.equal(raw.bfSize, raw.bfOffBits + 4 * h.w * h.h, "bfSize 应=bfOffBits+4wh");
  assert.equal(tail, 0, "尾巴应为 0");
  assert.equal(h.dataLen, 0, "dataLen 应为 0");
});

test("0 字节文件 + 非空文件混合", async () => {
  const midData = rnd(5000, 2);
  const files = [
    mkFile("empty1", new Uint8Array(0)),
    mkFile("data", midData),
    mkFile("empty2", new Uint8Array(0)),
  ];
  const r = await encodeAll(files, "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.equal(d.files[0].data.length, 0);
  assert.ok(eqBytes(d.files[1].data, midData));
  assert.equal(d.files[2].data.length, 0);
});

test("当前版本 0x0001：表压缩 + 路径 NUL 终止，可往返", async () => {
  const data = rnd(3000, 17);
  const r = await encodeAll([mkFile("a.bin", data)], "pw", 0);
  const h = await decodeHeader(r.blobs[0]);
  assert.equal(h.version, 0x0001);
  const d = await decodeAll(r.blobs, "pw");
  assert.equal(d.files[0].name, "a.bin");
  assert.ok(eqBytes(d.files[0].data, data));
});

test("v1 表压缩：1000 条目的表密文明显小于 v0", async () => {
  const specs = [];
  for (let i = 0; i < 1000; i++)
    specs.push({ name: "file-" + String(i).padStart(5, "0") + ".dat", size: 1000 });
  const v1 = await precomputeSegments(specs, 0);
  const v0 = await precomputeSegments(specs, 0, 0);
  assert.ok(
    v1.tableCipherLen * 2 < v0.tableCipherLen,
    "v1 表 " + v1.tableCipherLen + " 应小于 v0 " + v0.tableCipherLen + " 的一半",
  );
});

test("v0 旧产物仍可解（条目带 flags）", async () => {
  const data = rnd(3000, 17);
  const r = await encodeAll([mkFile("old.bin", data)], "pw", 0, { version: 0 });
  const h = await decodeHeader(r.blobs[0]);
  assert.equal(h.version, 0);
  // 表 = 1 + flags(1) + size(2) + pathLen(1) + "old.bin"(7) = 12，密文 28
  assert.equal(h.tableCipherLen, 28);
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));
  assert.equal(d.files[0].name, "old.bin");
});

test("未知版本号报 E_BMP", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(10, 2))], "pw", 0);
  const b = new Uint8Array(r.blobs[0]);
  b[8] = 0x02;
  b[9] = 0x00;
  await assert.rejects(() => decodeHeader(b), /E_BMP/);
});

test("v1 块大小 1 MiB：数据 tag 按 1 MiB 一块计；v0 仍 512 KiB", async () => {
  const data = rnd(2 * 1024 * 1024 + 1, 33);
  const r = await encodeAll([mkFile("b.bin", data)], "pw", 0);
  const h = await decodeHeader(r.blobs[0]);
  assert.equal(h.blockSize, 1048576);
  assert.equal(h.C, data.length + 16 * 3, "2 MiB + 1 字节 = 3 块");
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, data));

  const r0 = await encodeAll([mkFile("b.bin", data)], "pw", 0, { version: 0 });
  const h0 = await decodeHeader(r0.blobs[0]);
  assert.equal(h0.blockSize, 524288);
  assert.equal(h0.C, data.length + 16 * 5, "2 MiB + 1 字节 = 5 块");
});

test("nextChunkLen：切片止于块边界或文件末尾", () => {
  const MB = 1024 * 1024;
  assert.equal(nextChunkLen(0, 0, 3 * MB, MB), MB);
  assert.equal(nextChunkLen(0, MB - 1, 3 * MB, MB), 1);
  assert.equal(nextChunkLen(0, MB, 3 * MB, MB), MB);
  assert.equal(nextChunkLen(500, 0, 10, MB), 10, "短于到块边界的剩余，取文件末尾");
  assert.equal(nextChunkLen(MB - 5, 0, 100, MB), 5, "从块边界前开始，先到块边");
});

test("extractFileDataRange 传 cache：同一块第二次命中，不再解密", async () => {
  const datas = [rnd(1000, 1), rnd(1000, 2), rnd(1000, 3)];
  const files = datas.map((d, i) => mkFile("f" + i + ".bin", d));
  const r = await encodeAll(files, "pw", 0);
  const idx = await decodeIndexSegment(r.blobs[0], "pw");
  const map = new Map();
  let sets = 0;
  const cache = {
    get(k) { return map.get(k); },
    set(k, v) { sets++; map.set(k, v); },
  };
  for (let i = 0; i < 3; i++) {
    const part = await extractFileDataRange(idx, [], i, 0, 1000, { cache });
    assert.ok(eqBytes(part, datas[i]), "文件 " + i + " 内容");
  }
  assert.equal(sets, 1, "3 个文件共 1 块，应只解密并写入缓存一次");
});

test("解码流式模拟：块对齐切片 + 缓存，1.5 MiB 文件每块只解一次", async () => {
  const data = rnd(1536 * 1024 + 7, 77);
  const r = await encodeAll([mkFile("big.bin", data)], "pw", 0);
  const idx = await decodeIndexSegment(r.blobs[0], "pw");
  const map = new Map();
  let sets = 0;
  const cache = {
    get(k) { return map.get(k); },
    set(k, v) { sets++; map.set(k, v); },
  };
  const entry = idx.entries[0];
  const out = new Uint8Array(data.length);
  let off = 0;
  while (off < data.length) {
    const take = nextChunkLen(entry.globalOffset, off, data.length, 1048576);
    const part = await extractFileDataRange(idx, [], 0, off, take, { cache });
    out.set(part, off);
    off += part.length;
  }
  assert.ok(eqBytes(out, data), "拼接结果应与原文一致");
  assert.equal(sets, 2, "1.5 MiB 只应解 2 块（每块一次）");
});

test("volumeFileName：单卷无编号，多卷按实际宽度对齐", () => {
  assert.equal(volumeFileName(1000, 0, 1), "F2P.rs.bmp");
  assert.equal(volumeFileName(1000, 0, 2), "F2P.rs.0.bmp");
  assert.equal(volumeFileName(1000, 1, 2), "F2P.rs.1.bmp");
  assert.equal(volumeFileName(1000, 15, 16), "F2P.rs.f.bmp");
  assert.equal(volumeFileName(1000, 0, 17), "F2P.rs.00.bmp");
  assert.equal(volumeFileName(1000, 16, 17), "F2P.rs.10.bmp");
  assert.equal(volumeFileName(1000, 255, 257), "F2P.rs.0ff.bmp");
});

test("volumeFileName：非纯数字 id（newJobId）也能给出稳定短 id", () => {
  assert.equal(volumeFileName("mg2x-abc123", 0, 1), "F2P.mg2xabc1.bmp");
  assert.equal(volumeFileName("mg2x-abc123", 2, 5), "F2P.mg2xabc1.2.bmp");
  // 同一 id 的每一卷短 id 一致（不能变成当前时间）
  assert.equal(volumeFileName("job-xyz_01", 0, 3), volumeFileName("job-xyz_01", 2, 3).replace(".2.", ".0."));
});

// ── 附加：头部字段与 varint ─────────────────────

test("BMP 头字段挪用符合规格", async () => {
  const r = await encodeAll([mkFile("x.bin", rnd(5000, 4))], "pw", 0);
  const raw = await rawHeader(r.blobs[0]);
  const h = await decodeHeader(r.blobs[0]);
  assert.equal(raw.bfReserved1, F2P7_MARK);
  assert.equal(raw.bfReserved2, F2P7_VERSION);
  assert.equal(raw.segID, 0);
  assert.equal(raw.bfOffBits, 54 + h.tableCipherLen);
});

test("varint 边界往返", () => {
  const cases = [0, 1, 127, 128, 255, 16383, 16384, 2 ** 32, 2 ** 40, Number.MAX_SAFE_INTEGER];
  for (const v of cases) {
    const enc = encodeVarint(v);
    const { value, offset } = decodeVarint(enc, 0);
    assert.equal(value, v);
    assert.equal(offset, enc.length);
  }
});

test("dataCipherLen / 分卷划分自洽", () => {
  // 数据段最少一块：dataLen=0 也是 16 字节 tag
  assert.equal(dataCipherLen(0), 16);
  assert.equal(dataCipherLen(1), 17);
  assert.equal(dataCipherLen(BLOCK_SIZE), BLOCK_SIZE + 16);
  assert.equal(dataCipherLen(BLOCK_SIZE + 1), BLOCK_SIZE + 1 + 32);
});

test("extractFileDataRange 取区间正确", async () => {
  const data = seq(10000, 1);
  const r = await encodeAll([mkFile("r.bin", data)], "pw", 0);
  const idx = await decodeIndexSegment(r.blobs[0], "pw");
  const seg = await extractFileDataRange(idx, [], 0, 100, 500);
  assert.ok(eqBytes(seg, data.subarray(100, 600)));
});

test("validatePath 拒绝非法路径", () => {
  assert.equal(validatePath("ok.txt"), null);
  assert.ok(validatePath("a/b"));
  assert.ok(validatePath("a\\b"));
  assert.ok(validatePath(".."));
  assert.ok(validatePath("../x"));
  assert.ok(validatePath("C:evil"));
  assert.ok(validatePath("con"));
  assert.ok(validatePath("NUL.txt"));
  assert.ok(validatePath("a\u0001b"));
  assert.ok(validatePath("x".repeat(256)));
});

test("重名文件解码端保留（顺序不变）", async () => {
  const c0 = rnd(100, 1);
  const c1 = rnd(200, 2);
  const files = [mkFile("dup.bin", c0), mkFile("dup.bin", c1)];
  const r = await encodeAll(files, "pw", 0);
  const d = await decodeAll(r.blobs, "pw");
  assert.equal(d.files.length, 2);
  assert.ok(eqBytes(d.files[0].data, c0));
  assert.ok(eqBytes(d.files[1].data, c1));
});

test("createBmp7Sink：writeBlock 直推与 write 交错，字节流无丢失无补零", () => {
  const header = seq(54, 1);
  const out = [];
  const sink = createBmp7Sink(header, (c) => out.push(c), 1024);
  const b1 = seq(600, 2);
  const b2 = seq(600, 3);
  const t1 = new Uint8Array([1, 2, 3]);
  const t2 = seq(500, 4);
  sink.writeBlock(b1);
  sink.writeBlock(b2);
  sink.write(t1);
  sink.write(t2);
  sink.finish();

  const expect = concatBytes([header, b1, b2, t1, t2]);
  assert.equal(sink.written, expect.length);
  assert.ok(eqBytes(concatBytes(out), expect));

  // writeBlock 直推的是传入数组本身（未拷贝）
  assert.ok(out.some((c) => c === b1));
});

test("createBmp7Sink：仅头/表时 finish 输出的长度精确", () => {
  const header = seq(54, 5);
  const out = [];
  const sink = createBmp7Sink(header, (c) => out.push(c), 65536);
  sink.write(seq(20, 6));
  sink.finish();
  assert.equal(sink.written, 74);
  assert.ok(eqBytes(concatBytes(out), concatBytes([header, seq(20, 6)])));
});

test("多卷编码 job.starts 只建一次（索引卷写入后数据卷复用）", async () => {
  const files = [mkFile("a.bin", rnd(1000, 1)), mkFile("b.bin", rnd(2000, 2))];
  const r = await encodeAll(files, "pw", 1024);
  assert.ok(r.segInfo.segments.length > 1);
  assert.ok(r.job.starts instanceof Float64Array);
  assert.equal(r.job.starts.length, 3);
  const d = await decodeAll(r.blobs, "pw");
  assert.ok(eqBytes(d.files[0].data, new Uint8Array(await files[0].arrayBuffer())));
  assert.ok(eqBytes(d.files[1].data, new Uint8Array(await files[1].arrayBuffer())));
});

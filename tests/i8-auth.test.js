// ═══════════════════════════════════════════════
// I8 — 认证：密码错误必须失败
//
// 命题：密码错误时 decodeIndexSegment / verifyDataSegment 必须抛错，
//       不得返回可用数据。不同批次的分卷混用必须被拒绝。
// 附：encMagic 只有 32 bit，注释自承"不做防碰撞/防伪造保证"——
//     本文件把它的实际防护边界测出来。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  extractFileData,
  extractFileDataRange,
  eqBytes,
  firstDiff,
  Rng,
  knownBug,
  readF2P6Header,
  decodeIndexSegment,
  verifyDataSegment,
  toBlob,
} from "./harness.js";

test("I8.a 错误密码必须抛「密码错误」", async () => {
  await withSeed(0x8a01, async (rng) => {
    const data = rng.bytes(1000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "correct-horse", 0);
    const wrong = [
      "wrong",
      "",
      "correct-hors",
      "correct-horse ",
      "Correct-horse",
      "correct-horsf",
      "correct-horse\n",
    ];
    for (const pwd of wrong) {
      await assert.rejects(
        () => decodeAll(enc.blobs, pwd),
        /密码错误/,
        "密码 " + JSON.stringify(pwd) + " 未被拒绝",
      );
    }
  });
});

test("I8.b 正确密码仍能解开（对照组）", async () => {
  await withSeed(0x8a02, async (rng) => {
    const data = rng.bytes(1000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "correct-horse", 0);
    const dec = await decodeAll(enc.blobs, "correct-horse");
    assert.ok(eqBytes(dec.files[0].data, data));
  });
});

test("I8.c 不同批次的数据分卷混用必须被拒绝", async () => {
  await withSeed(0x8a03, async (rng) => {
    const encA = await encodeFiles([mkFile("a.bin", rng.bytes(3000))], "pw", 2000);
    const encB = await encodeFiles([mkFile("b.bin", rng.bytes(3000))], "pw", 2000);
    assert.ok(encA.segInfo.segCount >= 2 && encB.segInfo.segCount >= 2, "需要多分卷");

    // 把 B 的数据卷塞进 A 的分卷组
    const mixed = [encA.blobs[0], encB.blobs[1], ...encA.blobs.slice(2)];
    await assert.rejects(
      () => decodeAll(mixed, "pw"),
      /分卷校验失败|不属于同一批次/,
      "异批分卷混用未被拒绝",
    );
  });
});

test("I8.d 不同批次但相同密码：索引卷 encMagic 相同，仍必须靠数据卷拒绝", async () => {
  // 同密码 → 同 segSalt 才同 encMagic；不同批次 salt 不同，所以 encMagic 也不同。
  // 这里验证：两批的索引卷可以各自解，但混装数据卷必然失败。
  await withSeed(0x8a04, async (rng) => {
    const encA = await encodeFiles([mkFile("a.bin", rng.bytes(4000))], "pw", 1500);
    const encB = await encodeFiles([mkFile("b.bin", rng.bytes(4000))], "pw", 1500);
    // 两批的索引卷都能独立解
    const infoA = await decodeIndexSegment(toBlob(encA.blobs[0]), "pw", 64);
    const infoB = await decodeIndexSegment(toBlob(encB.blobs[0]), "pw", 64);
    assert.notDeepEqual(
      Array.from(infoA.indexSalt),
      Array.from(infoB.indexSalt),
      "两批 indexSalt 不应相同",
    );
    // 用 A 的 key/indexSalt 验 B 的数据卷 → 必须失败
    await assert.rejects(
      () => verifyDataSegment(toBlob(encB.blobs[1]), infoA.key, infoA.indexSalt),
      /分卷校验失败|不属于同一批次/,
      "用 A 的 key 验 B 的数据卷应失败",
    );
  });
});

test("I8.e 文件数据区单字节损坏必须被检测（不得静默返回相同数据）", async () => {
  await withSeed(0x8a05, async (rng) => {
    const data = rng.bytes(3000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    // 只测**文件数据区**：payload 偏移 >= 68 + fileListSize 的部分。
    // 头部/元数据区的部分字节在设计上不被读取（见 I8.j），不属本条射程。
    const metaEnd = 54 + 68 + enc.segInfo.fileListSize;
    const slackStart = enc.blobs[0].length - 8;
    let checked = 0;
    for (let pos = metaEnd; pos < slackStart; pos += 23) {
      checked++;
      const bad = Uint8Array.from(enc.blobs[0]);
      bad[pos] ^= 0xff;
      let dec = null;
      try {
        dec = await decodeAll([bad], "pw");
      } catch {
        continue; // 拒绝 = 合格
      }
      assert.ok(
        !eqBytes(dec.files[0].data, data),
        "pos=" + pos + " 数据区损坏后仍返回了**完全相同**的数据 —— 静默失效",
      );
    }
    assert.ok(checked > 100, "样本太少: " + checked);
  });
});

test("I8.i BMP 头可忽略字段：损坏不改变解码结果（设计如此，钉住）", async () => {
  await withSeed(0x8a09, async (rng) => {
    const data = rng.bytes(500);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    // 这些偏移在 BMP 头里，解码器不读（或被 readBmpHeader 忽略）：
    //   bfSize(2..5)  biSizeImage(34..37)  biXPelsPerMeter(38..45)
    //   biClrUsed(46..49)  biClrImportant(50..53)  biReserved(6..9)
    const ignorable = [
      2, 3, 4, 5, 6, 7, 8, 9, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
      26, 27, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45,
      46, 47, 48, 49, 50, 51, 52, 53,
    ];
    for (const pos of ignorable) {
      const bad = Uint8Array.from(enc.blobs[0]);
      bad[pos] ^= 0xff;
      const dec = await decodeAll([bad], "pw");
      assert.ok(
        eqBytes(dec.files[0].data, data),
        "pos=" + pos + " 位于 BMP 头，理应被忽略；现在却影响了结果",
      );
    }
  });
});

test("I8.F6 头部与元数据的部分字节不参与解码（无完整性校验）", async () => {
  // 反例：以下字段被解码器完全忽略或只读低 4 字节，翻转无任何影响。
  //   payload 8..11   segID 高 4 字节     —— f2p6-decode.js:32 用 32-bit 移位读
  //   payload 36..51  indexSalt           —— 只在加密数据卷 segSalt 时用；
  //                                          单卷场景下从不被读取
  //   payload 52..55  segCount 高 4 字节   —— f2p6-decode.js:139 用 32-bit 移位读
  //   payload 60..63  fileCount 高 4 字节  —— f2p6-decode.js:114-115 用 32-bit 移位读
  // 结论：F2P6 **没有整体完整性校验**（无 MAC / 无 AEAD）。encMagic 只验密码，
  //       不验内容。字节损坏只能靠"恰好解出垃圾"来体现，无法主动检测。
  await withSeed(0x8a0c, async (rng) => {
    const data = rng.bytes(400);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    const blob = enc.blobs[0];

    // 用"预期被忽略"的区间做断言，逐字节
    const expectedIgnored = [];
    for (let p = 8; p < 12; p++) expectedIgnored.push(p);
    for (let p = 36; p < 52; p++) expectedIgnored.push(p);
    for (let p = 52; p < 56; p++) expectedIgnored.push(p);
    for (let p = 60; p < 64; p++) expectedIgnored.push(p);

    const actuallyIgnored = [];
    for (const payloadOff of expectedIgnored) {
      const pos = 54 + payloadOff;
      if (pos >= blob.length) continue;
      const bad = Uint8Array.from(blob);
      bad[pos] ^= 0xff;
      let ok = false;
      try {
        const dec = await decodeAll([bad], "pw");
        ok = dec.entries.length === 1 && eqBytes(dec.files[0].data, data);
      } catch {
        ok = false;
      }
      if (ok) actuallyIgnored.push(payloadOff);
    }

    knownBug(
      "F6",
      actuallyIgnored.length === 0,
      "以下 payload 字节翻转后解码结果完全不变（无完整性校验）: " +
        JSON.stringify(actuallyIgnored) +
        " —— segID/segCount/fileCount 用 32-bit 移位读，indexSalt 单卷下不被读取",
    );

    // 钉住三个 32-bit 读取点：证明它们确实只读低 4 字节
    const segCountOff = 54 + 52;
    const segCountTampered = Uint8Array.from(blob);
    segCountTampered[segCountOff] = 0xff; // 最高字节
    const dec1 = await decodeAll([segCountTampered], "pw");
    assert.ok(
      eqBytes(dec1.files[0].data, data),
      "segCount 最高字节被忽略（32-bit 读）—— 若此断言失败说明读取方式已修正",
    );

    const fileCountOff = 54 + 60;
    const fcTampered = Uint8Array.from(blob);
    fcTampered[fileCountOff] = 0xff;
    const dec2 = await decodeAll([fcTampered], "pw");
    assert.ok(
      eqBytes(dec2.files[0].data, data),
      "fileCount 最高字节被忽略（32-bit 读）",
    );

    const segIDOff = 54 + 8;
    const segIDTampered = Uint8Array.from(blob);
    segIDTampered[segIDOff] = 0xff;
    const dec3 = await decodeAll([segIDTampered], "pw");
    assert.ok(
      eqBytes(dec3.files[0].data, data),
      "segID 最高字节被忽略（32-bit 读）—— 索引卷仍被识别",
    );
  });
});

test("I8.j 文件数据区全量逐字节扫描：翻转必须被检测或改变结果", async () => {
  await withSeed(0x8a0a, async (rng) => {
    const data = rng.bytes(400);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    const blob = enc.blobs[0];
    const metaEnd = 54 + 68 + enc.segInfo.fileListSize;
    const slackStart = blob.length - 8;

    const undetected = [];
    for (let pos = metaEnd; pos < blob.length; pos++) {
      const bad = Uint8Array.from(blob);
      bad[pos] ^= 0xff;
      let ok = false;
      try {
        const dec = await decodeAll([bad], "pw");
        ok = eqBytes(dec.files[0]?.data ?? new Uint8Array(0), data);
      } catch {
        continue;
      }
      if (ok) undetected.push(pos);
    }
    // 尾部 8 字节是 buildBMPStream 的 slack，未被 payload 使用
    const realUndetected = undetected.filter((p) => p < slackStart);
    assert.deepEqual(
      realUndetected,
      [],
      "数据区有 " + realUndetected.length + " 个字节翻转后完全无影响: " +
        JSON.stringify(realUndetected.slice(0, 20)),
    );
    for (const p of undetected) {
      assert.ok(p >= slackStart, "pos=" + p + " 在 slack 区之外却无影响");
    }
  });
});

test("I8.f 头部截断必须被拒绝", async () => {
  await withSeed(0x8a06, async (rng) => {
    const data = rng.bytes(3000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    // BMP 头(54) + F2P6 索引头(36) = 90；不足 90 无法解析
    for (const cut of [1, 10, 53, 54, 55, 60, 70, 80, 89]) {
      const bad = enc.blobs[0].subarray(0, cut);
      await assert.rejects(
        () => decodeAll([bad], "pw"),
        (e) => e instanceof Error,
        "cut=" + cut + " 应被拒绝",
      );
    }
  });
});

test("I8.F5 载荷截断必须显式失败（不再静默短返回）", async () => {
  // F5（已修复）：extractFileData / extractFileDataRange 曾在数据不足时
  // `return result.subarray(0, written)`，把"数据不完整"降级成"短返回"，
  // 调用方拿到 0 < len < size 的文件却显示成功。
  // 现在 written 不足一律 throw，消息带声明长度 / 实际长度 / 文件索引。
  await withSeed(0x8a0b, async (rng) => {
    const data = rng.bytes(3000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    const full = enc.blobs[0].length;

    // 单卷：任意截断都必须抛「数据不完整」
    for (const cut of [150, 200, 500, 1000, 2000, full - 1]) {
      if (cut >= full) continue;
      await assert.rejects(
        () => decodeAll([enc.blobs[0].subarray(0, cut)], "pw"),
        /数据不完整/,
        "cut=" + cut + " 必须抛「数据不完整」，不得返回短数据",
      );
    }

    // 多卷：数据卷截断同样必须抛
    const data2 = rng.bytes(8000);
    const enc2 = await encodeFiles([mkFile("a.bin", data2)], "pw", 1500);
    assert.ok(enc2.segInfo.segCount >= 2, "需要多分卷");
    const cutSeg = enc2.blobs.map((b, i) =>
      i === 1 ? b.subarray(0, b.length - 100) : b,
    );
    await assert.rejects(
      () => decodeAll(cutSeg, "pw"),
      /数据不完整/,
      "多卷数据卷截断必须抛「数据不完整」",
    );
  });
});

test("I8.F5b 错误消息包含声明长度、实际长度、文件索引", async () => {
  await withSeed(0x8a0d, async (rng) => {
    const data = rng.bytes(3000);
    const enc = await encodeFiles([mkFile("a.bin", data)], "pw", 0);
    const cut = 200;
    let msg = "";
    try {
      await decodeAll([enc.blobs[0].subarray(0, cut)], "pw");
    } catch (e) {
      msg = e.message;
    }
    assert.match(msg, /数据不完整/, "消息应含「数据不完整」");
    assert.match(msg, /3000/, "消息应含声明长度 3000");
    assert.match(msg, /索引 0/, "消息应含文件索引 0");
    assert.match(msg, /实际仅取得 \d+/, "消息应含实际取得字节数");
  });
});

test("I8.F5c 零长度文件与零长度区间不受影响（合法路径）", async () => {
  // 修复前最容易误伤的边界：entry.size === 0 与 readLen === 0。
  // 两者都必须在"判短"之前提前返回空数组，不能抛错。
  await withSeed(0x8a0e, async (rng) => {
    const datas = [new Uint8Array(0), rng.bytes(500), new Uint8Array(0)];
    const files = datas.map((d, i) => mkFile("z" + i + ".bin", d));
    const enc = await encodeFiles(files, "pw", 2000);
    const dec = await decodeAll(enc.blobs, "pw");

    // 零长度文件：extractFileData 返回空数组，不抛
    for (const i of [0, 2]) {
      const d = await extractFileData(dec.indexInfo, dec.dataSegments, i);
      assert.equal(d.length, 0, "零长度文件应返回空数组");
    }

    // 零长度区间 / 越界起点：extractFileDataRange 返回空数组，不抛
    for (const [rs, rl] of [[0, 0], [100, 0], [500, 0], [600, 10], [-1, 10]]) {
      const d = await extractFileDataRange(
        dec.indexInfo, dec.dataSegments, 1, rs, rl,
      );
      assert.equal(
        d.length, 0,
        "range=" + rs + "+" + rl + " 应返回空数组，实际 " + d.length,
      );
    }

    // 正常非空区间仍工作
    const ok = await extractFileDataRange(
      dec.indexInfo, dec.dataSegments, 1, 0, 500,
    );
    assert.equal(ok.length, 500, "正常区间不应受影响");
  });
});

test("I8.g encMagic 是 32 bit：误通过率约 2^-32（记录性测试）", async () => {
  await withSeed(0x8a07, async (rng) => {
    const enc = await encodeFiles([mkFile("a.bin", rng.bytes(100))], "pw", 0);
    const blob = toBlob(enc.blobs[0]);
    const hdr = await readF2P6Header(blob);
    assert.equal(hdr.encMagic.length, 4, "encMagic 应为 4 字节");
    // 记录：这是 32 bit 校验，注释自承不做防伪造保证。
    // 用 N 个随机密码各试一次，统计有多少个能通过 encMagic 检查（预期 0）。
    let passed = 0;
    for (let i = 0; i < 200; i++) {
      const pwd = "guess" + i;
      try {
        await decodeIndexSegment(blob, pwd, 64);
        passed++;
      } catch {
        // 预期全部失败
      }
    }
    assert.equal(
      passed,
      0,
      "200 个随机密码中有 " + passed + " 个通过了 encMagic 校验；" +
        "若显著 > 0，说明校验位宽或实现有问题",
    );
  });
});

test("I8.h 空文件集 + 错误密码仍必须失败", async () => {
  await withSeed(0x8a08, async (rng) => {
    const enc = await encodeFiles([], "pw", 0);
    await assert.rejects(
      () => decodeAll(enc.blobs, "wrong"),
      /密码错误/,
      "空文件集不应绕过密码校验",
    );
    const dec = await decodeAll(enc.blobs, "pw");
    assert.equal(dec.entries.length, 0);
  });
});

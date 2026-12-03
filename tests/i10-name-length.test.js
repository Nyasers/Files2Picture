// ═══════════════════════════════════════════════
// I10 — 文件名长度 16-bit 域
//
// 命题：fileEntries 的 nameLen 是 2 字节字段，必须能表示实际写入的
//       UTF-8 名称长度。
//
// F3（已修复）：写入时 `buf[off++] = (nl >>> 8) & 0xff; buf[off++] = nl & 0xff;`
// 曾在 nl > 65535 时静默截断，但 buf 仍按完整长度前进，
// 解码器于是从错误位置开始解析后续条目 —— 整个文件列表错位。
// 修复点 src/lib/coders/f2p6-encode.js:buildFileEntriesFromFiles：
// 分配缓冲区之前先校验 nl > 0xffff 并 throw（解码侧未改动，旧文件不受影响）。
// 回归用例 I10.F3 / F3a / F3b。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildFileEntriesFromFiles,
  eqBytes,
  firstDiff,
  hex,
  knownBug,
  withSeed,
  mkFile,
  encodeFiles,
  decodeAll,
  precomputeSegments,
  Rng,
} from "./harness.js";

const enc = new TextEncoder();

test("I10.a 边界内的文件名（UTF-8 ≤ 65535 字节）往返正确", async () => {
  await withSeed(0x10a1, async (rng) => {
    const names = [
      "",
      "a",
      "中文.txt",
      "🎉".repeat(10),
      "x".repeat(255),
      "x".repeat(1000),
      "x".repeat(65534),
      "x".repeat(65535),
      "中".repeat(21845), // 21845 × 3 = 65535
    ];
    for (const name of names) {
      const nb = enc.encode(name);
      const data = rng.bytes(rng.int(0, 100));
      const files = [mkFile(name, data)];
      const e = await encodeFiles(files, "pw", 0);
      const d = await decodeAll(e.blobs, "pw");
      assert.equal(
        d.entries[0].name,
        name,
        "UTF-8 长度 " + nb.length + " 的文件名往返失败",
      );
      assert.ok(
        eqBytes(d.files[0].data, data),
        "UTF-8 长度 " + nb.length + " 的文件名导致数据错误",
      );
    }
  });
});

test("I10.b nameLen 字段的字节形态", async () => {
  for (const [name, wantLen] of [
    ["", 0],
    ["a", 1],
    ["中", 3],
    ["🎉", 4],
  ]) {
    const buf = buildFileEntriesFromFiles([{ name, size: 0 }]);
    const nameLen = (buf[0] << 8) | buf[1];
    assert.equal(
      nameLen,
      wantLen,
      "name=" + JSON.stringify(name) + " 的 nameLen 应为 " + wantLen + "，实际 " + nameLen,
    );
    assert.equal(buf.length, 2 + 8 + wantLen, "条目总长");
  }
});

test("I10.F3 文件名 UTF-8 > 65535 字节时编码阶段必须抛错", async () => {
  // F3 修复前：nameLen 写成 `nl & 0xffff`（70000 → 4464），但 buf 仍按完整长度前进，
  // 解码器从错误位置解析后续条目，整个文件列表静默错位。
  // 修复后：buildFileEntriesFromFiles 在分配缓冲区之前就 throw。
  await withSeed(0x10a2, async (rng) => {
    const longName = "x".repeat(70000);
    const nb = enc.encode(longName);
    assert.equal(nb.length, 70000, "前置条件：UTF-8 长度 70000");

    // 1. 字段层：直接调用必须抛，消息含实际长度与上限
    assert.throws(
      () => buildFileEntriesFromFiles([{ name: longName, size: 10 }]),
      (e) => {
        assert.match(e.message, /文件名过长/, "消息应含「文件名过长」");
        assert.match(e.message, /70000/, "消息应含实际长度 70000");
        assert.match(e.message, /65535/, "消息应含上限 65535");
        return true;
      },
      "UTF-8 70000 字节的文件名必须在编码阶段被拒绝",
    );

    // 2. 端到端：encodeFiles 也必须抛，且是同一个错误
    const data = rng.bytes(10);
    await assert.rejects(
      () => encodeFiles([mkFile(longName, data)], "pw", 0),
      /文件名过长/,
      "encodeFiles 必须把错误冒泡出来",
    );
  });
});

test("I10.F3a 边界值：UTF-8 65535 通过、65536 拒绝", async () => {
  // 精确边界：nameLen 是 2 字节无符号，最大值 65535。
  for (const [len, shouldPass] of [[65534, true], [65535, true], [65536, false], [65537, false]]) {
    const name = "x".repeat(len);
    assert.equal(enc.encode(name).length, len, "前置条件：UTF-8 长度 " + len);
    if (shouldPass) {
      const buf = buildFileEntriesFromFiles([{ name, size: 0 }]);
      assert.equal(
        (buf[0] << 8) | buf[1],
        len,
        "len=" + len + " 的 nameLen 字段应恰为 " + len,
      );
      assert.equal(buf.length, 2 + 8 + len, "len=" + len + " 条目总长");
    } else {
      assert.throws(
        () => buildFileEntriesFromFiles([{ name, size: 0 }]),
        /文件名过长/,
        "len=" + len + " 必须被拒绝",
      );
    }
  }
});

test("I10.F3b 多文件场景：长名字不再导致条目错位", async () => {
  await withSeed(0x10a3, async (rng) => {
    const longName = "x".repeat(70000);
    const d1 = rng.bytes(100);
    const d2 = rng.bytes(200);

    // 长名字在编码阶段就被拒绝，根本不会产出会错位的 BMP
    await assert.rejects(
      () => encodeFiles([mkFile(longName, d1), mkFile("second.bin", d2)], "pw", 0),
      /文件名过长/,
      "含超长文件名的多文件集必须在编码阶段被拒绝",
    );

    // 对照：把长名字换成 65535（边界内），两个文件都必须完全正确
    const okName = "x".repeat(65535);
    const files = [mkFile(okName, d1), mkFile("second.bin", d2)];
    const e = await encodeFiles(files, "pw", 0);
    const dec = await decodeAll(e.blobs, "pw");
    assert.equal(dec.entries.length, 2, "应解出 2 个文件");
    assert.equal(dec.entries[0].name, okName, "第一个文件名（65535 字节）应完整");
    assert.equal(dec.entries[0].size, d1.length, "第一个文件大小");
    assert.ok(eqBytes(dec.files[0].data, d1), "第一个文件内容");
    assert.equal(dec.entries[1].name, "second.bin", "第二个文件名不得错位");
    assert.equal(dec.entries[1].size, d2.length, "第二个文件大小不得错位");
    assert.ok(eqBytes(dec.files[1].data, d2), "第二个文件内容不得错位");
  });
});

test("I10.c segCount/fileCount 在 8B 字段里的写入路径", async () => {
  // 顺带覆盖 f2p6-encode.js:184-199 与 391-399 的 8B 写入（同样的 32-bit 移位）
  await withSeed(0x10a4, async (rng) => {
    const files = [mkFile("a.bin", rng.bytes(100))];
    const e = await encodeFiles(files, "pw", 0);
    const d = await decodeAll(e.blobs, "pw");
    // segCount/fileCount 都是小值，32-bit 移位下正确
    assert.equal(d.indexInfo.segCount, e.segInfo.segCount, "segCount 往返");
    assert.equal(d.indexInfo.fileCount, files.length, "fileCount 往返");
  });
});

test("I10.d 文件名含非法 UTF-8 时的行为（TextDecoder 替换字符）", async () => {
  await withSeed(0x10a5, async (rng) => {
    // 用 File 构造含孤立代理项的名字；JS 字符串会先被 TextEncoder 处理
    const name = "bad\uD800name"; // 孤立高代理
    const nb = enc.encode(name);
    const data = rng.bytes(50);
    const files = [mkFile(name, data)];
    const e = await encodeFiles(files, "pw", 0);
    const d = await decodeAll(e.blobs, "pw");
    // TextEncoder 把孤立代理替换为 U+FFFD(EF BF BD)，所以往返后名字不同
    assert.equal(
      enc.encode(d.entries[0].name).length,
      nb.length,
      "UTF-8 字节数应保持不变",
    );
    assert.ok(eqBytes(d.files[0].data, data), "数据不受名字影响");
  });
});

// ═══════════════════════════════════════════════
// I10 — 文件名长度 16-bit 域
//
// 命题：fileEntries 的 nameLen 是 2 字节字段，必须能表示实际写入的
//       UTF-8 名称长度。
//
// 已知反例 F3：写入时 `buf[off++] = (nl >>> 8) & 0xff; buf[off++] = nl & 0xff;`
// 在 nl > 65535 时静默截断，但 buf 仍按完整长度前进。
// 解码器于是从错误位置开始解析后续条目 —— 整个文件列表错位。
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

test("I10.F3 文件名 UTF-8 > 65535 字节时静默截断并错位", async () => {
  await withSeed(0x10a2, async (rng) => {
    const longName = "x".repeat(70000);
    const nb = enc.encode(longName);
    assert.equal(nb.length, 70000, "前置条件：UTF-8 长度 70000");

    // 1. 字段层：nameLen 写成 70000 & 0xffff = 4464
    const buf = buildFileEntriesFromFiles([{ name: longName, size: 10 }]);
    const nameLenField = (buf[0] << 8) | buf[1];
    const expectTrunc = 70000 & 0xffff;
    assert.equal(
      nameLenField,
      expectTrunc,
      "nameLen 字段应被截断为 " + expectTrunc,
    );
    assert.equal(buf.length, 2 + 8 + 70000, "缓冲区仍按完整长度分配");

    // 2. 端到端：解码得到截断的名字与错误的数据
    const data = rng.bytes(10);
    const e = await encodeFiles([mkFile(longName, data)], "pw", 0);
    const d = await decodeAll(e.blobs, "pw");
    const gotName = d.entries[0]?.name ?? "";
    const gotData = d.files[0]?.data ?? new Uint8Array(0);

    const nameOk = gotName === longName;
    const dataOk = eqBytes(gotData, data);

    knownBug(
      "F3",
      nameOk && dataOk,
      "文件名 UTF-8 70000 字节：解码得到 " + gotName.length + " 字符的名字" +
        "（期望 " + longName.length + "），数据 " + gotData.length + "/" + data.length +
        " 字节，diff@" + firstDiff(gotData, data) +
        " —— nameLen 2 字节字段截断，解析位置错位",
    );

    if (!nameOk) {
      assert.equal(gotName.length, expectTrunc, "截断后的名字长度应为 4464");
      assert.ok(
        gotName === longName.slice(0, expectTrunc),
        "截断后的名字应是原文前缀",
      );
    }
  });
});

test("I10.F3b 多文件场景：长名字使后续条目全部错位", async () => {
  await withSeed(0x10a3, async (rng) => {
    const longName = "x".repeat(70000);
    const d1 = rng.bytes(100);
    const d2 = rng.bytes(200);
    const files = [mkFile(longName, d1), mkFile("second.bin", d2)];
    const e = await encodeFiles(files, "pw", 0);

    let dec = null;
    let err = null;
    try {
      dec = await decodeAll(e.blobs, "pw");
    } catch (x) {
      err = x;
    }

    // 注意：只有「nameLen 越界」这一类拒绝才算 F3 已被修复。
    // F5 修复后，任何数据不足都会抛「文件数据不完整」——那是 F5 的效果，
    // 不能拿来当 F3 的通过证据，否则这里会空洞通过。
    if (err) {
      const isNameLenRejection = /nameLen|文件名过长|名称过长/.test(err.message);
      knownBug(
        "F3b",
        isNameLenRejection,
        "长名字后解码抛错: " + err.message.slice(0, 80) +
          " —— 若为「文件数据不完整」则只是 F5 生效，F3 本身未修",
      );
      return;
    }

    const entries = dec.entries;
    const secondOk =
      entries.length === 2 && entries[1]?.name === "second.bin" &&
      eqBytes(dec.files[1]?.data ?? new Uint8Array(0), d2);

    knownBug(
      "F3b",
      secondOk,
      "长名字后第二个文件: entries=" +
        JSON.stringify(entries.map((x) => [x.name.length, x.size])) +
        " 第二文件正确=" + secondOk + " —— 整个文件列表错位",
    );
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

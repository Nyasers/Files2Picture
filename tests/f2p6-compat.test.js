// F2P6 快速实现：往返、双侧兼容、失败态
//
// 关键命题：新实现写出的字节与历史实现完全一致，两个方向的解码都能互通。
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  precomputeSegments,
  prepareIndexParams,
  encodeIndexSegment,
  encodeDataSegment,
  buildFileIndex,
  entrySize,
} from "../src/lib/coders/f2p6-encode.js";
import {
  decodeIndexSegment,
  verifyDataSegment,
  extractFileData,
  extractFileDataRange,
  readF2P6Header,
} from "../src/lib/coders/f2p6-decode.js";

// 历史实现副本，用于双向兼容验证
import {
  precomputeSegments as origPrecompute,
  encodeIndexSegment as origEncodeIndex,
  encodeDataSegment as origEncodeData,
  buildFileEntriesFromFiles as origBuildEntries,
} from "./legacy/f2p6-orig-encode.js";
import {
  decodeIndexSegment as origDecodeIndex,
  verifyDataSegment as origVerifySegment,
  extractFileData as origExtract,
} from "./legacy/f2p6-orig-decode.js";

function mkFile(name, n, seed = 1) {
  const a = new Uint8Array(n);
  let s = seed >>> 0;
  for (let i = 0; i < n; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    a[i] = s >>> 24;
  }
  const blob = new Blob([a]);
  Object.defineProperty(blob, "name", { value: name });
  return { blob, data: a };
}

async function encodeWith(kind, files, password, targetBmpSize = 0) {
  const specs = files.map((f) => ({ name: f.blob.name, size: f.blob.size }));
  const useOrig = kind === "orig";
  const pre = useOrig ? origPrecompute : precomputeSegments;
  const encIndex = useOrig ? origEncodeIndex : encodeIndexSegment;
  const encData = useOrig ? origEncodeData : encodeDataSegment;

  const segInfo = pre(specs, targetBmpSize);
  const blobs = files.map((f) => f.blob);

  let job;
  if (useOrig) {
    const { deriveEncKey, aesEncrypt } = await import("../src/lib/f2p-core.js");
    const segSalt = crypto.getRandomValues(new Uint8Array(16));
    const iter = 10000;
    const encKey = await deriveEncKey(password, segSalt, iter);
    const indexSalt = crypto.getRandomValues(new Uint8Array(16));
    const encMagic = (
      await aesEncrypt(new Uint8Array([0x46, 0x32, 0x50, 0x36]), encKey, segSalt, 0, 128)
    ).subarray(0, 4);
    job = {
      files: blobs,
      encKey,
      segSalt,
      iter,
      indexSalt,
      encMagic,
      fileEntries: origBuildEntries(specs, segInfo.nameBufs),
      segInfo,
      chunkSize: 64,
    };
  } else {
    const params = await prepareIndexParams(specs, password, segInfo, segInfo.nameBufs);
    job = {
      files: blobs,
      ...params,
      fileIndex: buildFileIndex(blobs),
      chunkSize: 4 * 1048576,
    };
  }

  const out = [];
  for (const seg of segInfo.segments) {
    const parts = [];
    const push = (c) => parts.push(c);
    if (seg.segID === 0) await encIndex(seg, job, push, () => {}, {});
    else await encData(seg, job, push, () => {}, {});
    out.push(new Blob(parts));
  }
  return { segInfo, segBlobs: out };
}

async function decodeWith(kind, segBlobs, password) {
  const useOrig = kind === "orig";
  const decIndex = useOrig ? origDecodeIndex : decodeIndexSegment;
  const verify = useOrig ? origVerifySegment : verifyDataSegment;
  const extract = useOrig ? origExtract : extractFileData;

  const info = await decIndex(segBlobs[0], password, 64);
  const dataSegs = [];
  for (let i = 1; i < segBlobs.length; i++)
    dataSegs.push({ ...(await verify(segBlobs[i], info.key, info.indexSalt)), blob: segBlobs[i] });

  const outs = [];
  for (let i = 0; i < info.entries.length; i++)
    outs.push(await extract(info, dataSegs, i));
  return { info, outs, dataSegs };
}

function eqBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

const NAMES = ["a", "ab", "abcd", "abcde", "中文名", "emoji-🎉", "x".repeat(255)];

for (const name of NAMES) {
  test(`往返 name=${JSON.stringify(name.slice(0, 8))} len=${name.length}`, async () => {
    const files = [mkFile(name, 1000, 7)];
    const { segBlobs } = await encodeWith("new", files, "pw");
    const { info, outs } = await decodeWith("new", segBlobs, "pw");
    assert.equal(info.entries.length, 1);
    assert.equal(info.entries[0].name, name);
    assert.ok(eqBytes(outs[0], files[0].data), "数据不一致");
  });
}

test("新编码 → 旧解码（字节兼容）", async () => {
  const files = [mkFile("a.bin", 4097, 3), mkFile("中文.bin", 999, 4), mkFile("empty", 0, 5)];
  const { segBlobs } = await encodeWith("new", files, "pw");
  const { info, outs } = await decodeWith("orig", segBlobs, "pw");
  assert.equal(info.entries.length, files.length);
  for (let i = 0; i < files.length; i++) {
    assert.equal(info.entries[i].name, files[i].blob.name);
    assert.ok(eqBytes(outs[i], files[i].data), "旧解码器读新文件，第 " + i + " 个不一致");
  }
});

test("旧编码 → 新解码", async () => {
  const files = [mkFile("a.bin", 4097, 3), mkFile("中文.bin", 999, 4), mkFile("empty", 0, 5)];
  const { segBlobs } = await encodeWith("orig", files, "pw");
  const { info, outs } = await decodeWith("new", segBlobs, "pw");
  assert.equal(info.entries.length, files.length);
  for (let i = 0; i < files.length; i++) {
    assert.equal(info.entries[i].name, files[i].blob.name);
    assert.ok(eqBytes(outs[i], files[i].data), "新解码器读旧文件，第 " + i + " 个不一致");
  }
});

test("双侧产物字节完全一致（同输入、同参数）", async () => {
  const files = [mkFile("same.bin", 3000, 9)];
  const specs = files.map((f) => ({ name: f.blob.name, size: f.blob.size }));
  const segInfo = precomputeSegments(specs, 0);

  // 固定同一套密钥参数，两个实现写出同样的字节
  const { deriveEncKey, aesEncrypt } = await import("../src/lib/f2p-core.js");
  const segSalt = new Uint8Array(16).fill(7);
  const indexSalt = new Uint8Array(16).fill(9);
  const encKey = await deriveEncKey("pw", segSalt, 1000);
  const encMagic = (
    await aesEncrypt(new Uint8Array([0x46, 0x32, 0x50, 0x36]), encKey, segSalt, 0, 128)
  ).subarray(0, 4);

  const mkJob = (fileEntries, segCount) => ({
    files: [files[0].blob],
    encKey,
    segSalt,
    iter: 1000,
    indexSalt,
    encMagic,
    fileEntries,
    segCount,
    segInfo,
    fileIndex: buildFileIndex([files[0].blob]),
    chunkSize: 4 * 1048576,
  });

  const entropy = precomputeSegments(specs, 0);
  const entriesNew = new Uint8Array(
    (await (async () => {
      const { buildFileEntriesFromFiles } = await import("../src/lib/coders/f2p6-encode.js");
      return buildFileEntriesFromFiles(specs);
    })()),
  );
  const entriesOrig = origBuildEntries(specs);

  const seg = entropy.segments[0];
  const a = [];
  await encodeIndexSegment(seg, mkJob(entriesNew, 1), (c) => a.push(c), () => {}, {});
  const b = [];
  await origEncodeIndex(seg, mkJob(entriesOrig, 1), (c) => b.push(c), () => {}, {});

  const ba = new Uint8Array(await new Blob(a).arrayBuffer());
  const bb = new Uint8Array(await new Blob(b).arrayBuffer());
  assert.equal(ba.length, bb.length, "产物长度不同");
  for (let i = 0; i < ba.length; i++) {
    if (ba[i] !== bb[i]) assert.fail("第 " + i + " 字节不同: " + ba[i] + " vs " + bb[i]);
  }
});

test("多文件 + 分卷 + 区间读取", async () => {
  const files = [mkFile("big.bin", 2000000, 11), mkFile("small.bin", 33, 12)];
  const target = 512 * 1024;
  const { segBlobs } = await encodeWith("new", files, "pw", target);
  assert.ok(segBlobs.length > 1, "应产生多个分卷，实得 " + segBlobs.length);

  const { info, outs, dataSegs } = await decodeWith("new", segBlobs, "pw");
  for (let i = 0; i < files.length; i++) assert.ok(eqBytes(outs[i], files[i].data));

  for (const [s, l] of [[0, 1], [0, 16], [15, 17], [999999, 2], [1999999, 1], [1000, 65537]]) {
    const part = await extractFileDataRange(info, dataSegs, 0, s, l);
    assert.ok(eqBytes(part, files[0].data.subarray(s, s + l)), `区间 ${s}+${l} 不一致`);
  }
});

test("空密码仍走 PBKDF2 派生，往返正常且数据区不是明文", async () => {
  const files = [mkFile("plain.bin", 5000, 9)];
  const { segBlobs } = await encodeWith("new", files, "");
  const { info, outs } = await decodeWith("new", segBlobs, "");
  assert.ok(eqBytes(outs[0], files[0].data));

  const buf = new Uint8Array(await segBlobs[0].arrayBuffer());
  const dataStart = 54 + info.indexDataPayloadOffset;
  assert.notDeepEqual(
    Array.from(files[0].data.subarray(0, 16)),
    Array.from(buf.subarray(dataStart, dataStart + 16)),
    "空密码下数据区不应该是明文",
  );
  await assert.rejects(() => decodeWith("new", segBlobs, "x"), /密码错误/);
});

test("密码错误必须失败", async () => {
  const files = [mkFile("a.bin", 999, 2)];
  const { segBlobs } = await encodeWith("new", files, "right");
  await assert.rejects(() => decodeWith("new", segBlobs, "wrong"), /密码错误/);
});

test("截断文件必须失败", async () => {
  const files = [mkFile("a.bin", 9000, 2)];
  const { segBlobs } = await encodeWith("new", files, "pw");
  const full = new Uint8Array(await segBlobs[0].arrayBuffer());
  const cut = new Blob([full.subarray(0, full.length - 1000)]);
  // 截断后 payload 变短、数据区间读不满，必须显式报错
  await assert.rejects(
    () => decodeIndexSegment(cut, "pw", 64).then((i) => extractFileData(i, [], 0)),
    /不完整|数据不足|越界/,
  );
});

test("magic 篡改必须失败", async () => {
  const files = [mkFile("a.bin", 100, 2)];
  const { segBlobs } = await encodeWith("new", files, "pw");
  const buf = new Uint8Array(await segBlobs[0].arrayBuffer());
  buf[54] = 0x00;
  await assert.rejects(() => readF2P6Header(new Blob([buf])), /不是 F2P6/);
});

test("条目长度与布局常量", () => {
  assert.equal(entrySize(0), 10);
  assert.equal(entrySize(5), 15);
  const files = [{ name: "abc", size: 10 }];
  const segInfo = precomputeSegments(files, 0);
  assert.equal(segInfo.fileListSize, 13);
  assert.equal(segInfo.metaSize, 32 + 13);
});

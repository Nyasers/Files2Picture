// ═══════════════════════════════════════════════
// I1 — BMP 几何自洽
//
// 命题：给定 payloadSize，BMP 头字段与文件长度必须同时满足
//   ps = 8 + payloadSize, k = max(1, floor(sqrt(floor(ps/4)))), pds = 4k²
//   bfSize == 54 + pds,  biSizeImage == pds,  w == h == k,  biHeight < 0
//   fs == 54 + 8 + payloadSize,  tailSize = ps - pds >= 0
// 并且 k 是**最大**的满足 4k² <= ps 的整数（(k+1)²×4 > ps）。
// ═══════════════════════════════════════════════
"use strict";

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BPP,
  SLACK,
  BMP_HEADER_SIZE,
  buildBMPStream,
  expectGeometry,
  actualGeometry,
  boundaryPayloadSizes,
  driveStream,
  mkFile,
  encodeFiles,
  withSeed,
  F2P6_MIN_INDEX_PAYLOAD,
} from "./harness.js";

/** 需求点名的边界集 */
const REQUIRED = [0, 1, 3, 4, 5, 7, 8, 9];

test("I1.a 需求点名的边界 payloadSize：头字段与文件长度自洽", async () => {
  for (const payloadSize of REQUIRED) {
    const g = expectGeometry(payloadSize);
    const { bmp } = await driveStream(payloadSize, [new Uint8Array(payloadSize)]);
    const a = actualGeometry(bmp.header);

    const ctx = "payloadSize=" + payloadSize + " k=" + g.k + " pds=" + g.pds;
    assert.equal(a.w, g.w, "biWidth " + ctx);
    assert.equal(a.h, g.h, "biHeight " + ctx);
    assert.equal(a.hRaw, -g.h, "biHeight 必须为负(top-down) " + ctx);
    assert.equal(a.bpp, 32, "biBitCount " + ctx);
    assert.equal(a.po, 54, "bfOffBits " + ctx);
    assert.equal(a.bfSize, g.bfSize, "bfSize " + ctx);
    assert.equal(a.biSizeImage, g.biSizeImage, "biSizeImage " + ctx);
    assert.equal(bmp.fs, g.fs, "bmp.fs " + ctx);
    assert.equal(bmp.pds, g.pds, "bmp.pds " + ctx);
    assert.equal(bmp.w, g.w, "bmp.w " + ctx);
    assert.equal(bmp.h, g.h, "bmp.h " + ctx);
    assert.ok(g.tailSize >= 0, "tailSize 必须非负 " + ctx);
  }
});

test("I1.b 每个 k 的 4k²−1 / 4k² / 4k²+1 边界", async () => {
  for (let k = 1; k <= 40; k++) {
    const pds = BPP * k * k;
    for (const ps of [pds - 1, pds, pds + 1]) {
      const payloadSize = ps - SLACK;
      if (payloadSize < 0) continue;
      const g = expectGeometry(payloadSize);
      const { bmp } = await driveStream(payloadSize, [
        new Uint8Array(payloadSize),
      ]);
      const a = actualGeometry(bmp.header);
      const ctx = "payloadSize=" + payloadSize + " ps=" + ps + " wantK=" + g.k;
      assert.equal(a.w, g.w, "biWidth " + ctx);
      assert.equal(a.bfSize, g.bfSize, "bfSize " + ctx);
      assert.equal(bmp.pds, g.pds, "pds " + ctx);
      assert.ok(g.tailSize >= 0, "tailSize>=0 " + ctx);
    }
  }
});

test("I1.c k 是满足 4k² ≤ ps 的最大整数", async () => {
  for (const payloadSize of boundaryPayloadSizes(40)) {
    const g = expectGeometry(payloadSize);
    // 下界：4k² <= ps
    assert.ok(
      BPP * g.k * g.k <= g.ps,
      "k=" + g.k + " 过大: 4k²=" + BPP * g.k * g.k + " > ps=" + g.ps,
    );
    // 上界：(k+1)²×4 > ps —— 这正是"最大"的含义
    assert.ok(
      BPP * (g.k + 1) * (g.k + 1) > g.ps,
      "k=" + g.k + " 不是最大: ps=" + g.ps + " 仍容得下 k+1=" + (g.k + 1),
    );
  }
});

test("I1.d 分卷 BMP 的实际字节数 == 54 + 8 + payloadSize", async () => {
  await withSeed(0x1a1, async (rng) => {
    const files = [
      mkFile("a.bin", rng.bytes(3000)),
      mkFile("b.bin", rng.bytes(17)),
    ];
    for (const target of [0, 2000, 5000, 100000]) {
      const enc = await encodeFiles(files, "pw", target);
      for (let i = 0; i < enc.blobs.length; i++) {
        const seg = enc.segInfo.segments[i];
        const g = expectGeometry(seg.payloadSize);
        const a = actualGeometry(enc.blobs[i]);
        const ctx = "target=" + target + " seg" + i + " payloadSize=" + seg.payloadSize;
        assert.equal(enc.blobs[i].length, g.fs, "fs " + ctx);
        assert.equal(a.bfSize, g.bfSize, "bfSize " + ctx);
        assert.equal(a.biSizeImage, g.biSizeImage, "biSizeImage " + ctx);
        assert.equal(a.w, g.w, "biWidth " + ctx);
        assert.equal(a.hRaw, -g.h, "biHeight " + ctx);
      }
    }
  });
});

test("I1.e bfSize 故意小于真实文件长度（尾巴在 bfSize 之外）", async () => {
  // 这是设计的核心：解码器靠"越过 bfSize 线性续读"拿到尾巴。
  // 断言 bfSize < fs 恒成立，一旦有人"修正" bfSize，这条会红。
  let sawTail = 0;
  for (const payloadSize of boundaryPayloadSizes(12)) {
    const g = expectGeometry(payloadSize);
    if (g.tailSize === 0) continue;
    sawTail++;
    assert.ok(
      g.bfSize < g.fs,
      "有尾巴时 bfSize(" + g.bfSize + ") 必须 < fs(" + g.fs + "), payloadSize=" + payloadSize,
    );
    assert.equal(
      g.fs - g.bfSize,
      g.tailSize,
      "fs - bfSize 必须等于 tailSize, payloadSize=" + payloadSize,
    );
  }
  assert.ok(sawTail > 10, "样本太少: " + sawTail);
});

test("I1.f payloadSize=0 时 k 被 clamp 到 1（ps=8 < 4k² 的唯一边界）", async () => {
  const g = expectGeometry(0);
  assert.equal(g.k, 1, "payloadSize=0 时 k 应为 1");
  assert.equal(g.pds, 4, "pds 应为 4");
  assert.equal(g.tailSize, 4, "tailSize 应为 4（ps=8, pds=4）");
  // 注意：此时 pds(4) < ps(8)，像素区比 payload 短，靠尾巴补齐 —— 这是 k 的 clamp 分支
  const { bmp } = await driveStream(0, []);
  assert.equal(bmp.w, 1);
  assert.equal(bmp.h, 1);
});

test("I1.g 大 payloadSize 的几何（k=1000 附近）", async () => {
  // 不真跑 4MB，只算公式；buildBMPStream 只分配头与一行，可以实例化
  for (const k of [100, 500, 1000, 2000]) {
    const payloadSize = BPP * k * k - SLACK;
    const g = expectGeometry(payloadSize);
    assert.equal(g.k, k, "payloadSize=" + payloadSize);
    const bmp = buildBMPStream(payloadSize, null);
    assert.equal(bmp.w, k);
    assert.equal(bmp.h, k);
    assert.equal(bmp.pds, BPP * k * k);
    assert.equal(bmp.fs, BMP_HEADER_SIZE + SLACK + payloadSize);
    assert.equal(actualGeometry(bmp.header).bfSize, BMP_HEADER_SIZE + BPP * k * k);
  }
});

test("I1.h F2P6 实际 payloadSize 恒 >= 索引头+固定元数据", async () => {
  // precomputeSegments 保证索引卷 payloadSize >= 68（36 + 32）
  await withSeed(0x1a2, async (rng) => {
    for (const target of [0, 2000, 100000]) {
      const enc = await encodeFiles([mkFile("a.bin", rng.bytes(500))], "pw", target);
      const idx = enc.segInfo.segments[0];
      assert.ok(
        idx.payloadSize >= F2P6_MIN_INDEX_PAYLOAD,
        "索引卷 payloadSize=" + idx.payloadSize + " < " + F2P6_MIN_INDEX_PAYLOAD,
      );
      for (const seg of enc.segInfo.segments.slice(1)) {
        assert.ok(seg.payloadSize >= 33, "数据卷 payloadSize 过小: " + seg.payloadSize);
      }
    }
  });
});

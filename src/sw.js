// ═══════════════════════════════════════════════
// F2P Service Worker — 任务执行 + 流式下载 + PWA 缓存
// ═══════════════════════════════════════════════
"use strict";

import {
  aesDecrypt,
  readBmpHeader,
  readPayload,
} from "./lib/f2p-core.js";
import { extractFileDataRange } from "./lib/coders/f2p6-decode.js";
import {
  precomputeSegments as precomputeSegments7,
  encodeIndexSegment as encodeIndexSegment7,
  encodeDataSegment as encodeDataSegment7,
} from "./lib/f2p-encode.js";
import {
  decodeHeader as decodeHeader7,
  extractFileDataRange as extractFileDataRange7,
  buildSegmentMap,
} from "./lib/coders/f2p7-decode.js";
import { volumeFileName, nextChunkLen } from "./lib/coders/f2p7-const.js";

// ═══════════════════════════════════════════════
// PWA 缓存配置 — hash-manifest 驱动，替代 TTL SWR
//   - 构建时生成 hash-manifest.json（{ "/路径": "sha256" }）
//   - SW 通过 IndexedDB 持久化 hash 表
//   - 更新时只拉取 hash 变化的文件
//   - 激活后清理孤立缓存
// ═══════════════════════════════════════════════

const CACHE_NAME = "f2p-v1";
const DB_NAME = "f2p-cache";
const STORE_NAME = "hashes";
const DB_VERSION = 1;
const MANIFEST_URL = "/hashes.json";

// ── IndexedDB 工具 ──

async function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME))
        db.createObjectStore(STORE_NAME, { keyPath: "key" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getAllHashes() {
  const db = await openDB();
  return new Promise((resolve) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).getAll();
    req.onsuccess = () =>
      resolve(
        req.result.reduce((acc, { key, hash }) => ((acc[key] = hash), acc), {}),
      );
    req.onerror = () => resolve({});
  });
}

async function bulkSetHashes(manifest) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    const store = tx.objectStore(STORE_NAME);
    store.clear();
    Object.entries(manifest).forEach(([key, hash]) => store.put({ key, hash }));
    tx.oncomplete = () => {
      cachedPaths = new Map(Object.entries(manifest));
      resolve();
    };
    tx.onerror = () => reject(tx.error);
  });
}

// ── workOnce: 相同 key 的并发请求合并 ──

function workOnce(key, task) {
  const inflight = (workOnce.p ??= new Map());
  return (
    inflight.get(key) ??
    inflight
      .set(
        key,
        Promise.resolve(task?.()).then(
          (v) => (inflight.delete(key), v),
          (e) => (inflight.delete(key), Promise.reject(e)),
        ),
      )
      .get(key)
  );
}

// ── fetch 超时保护（AbortController）──

const FETCH_TIMEOUT = 10000;

function fetchWithTimeout(url, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms || FETCH_TIMEOUT);
  return fetch(url === "/index.html" ? "/" : url, {
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}

// ── 缓存路径映射表（path → hash，与 IndexedDB 同步）──

let cachedPaths = new Map();

// SW 启动时从 IDB 恢复 hash 表
// 异步执行，加载完成前所有请求走默认浏览器行为
getAllHashes().then(
  (hashes) => {
    cachedPaths = new Map(Object.entries(hashes));
  },
  () => {},
);

// ── 路径归一化 ──

function resolvePath(pn) {
  return pn === "/" ? "/index.html" : pn;
}

// ── Manifest 同步 ──

async function syncManifest() {
  return (syncManifest.promise ??= fetchWithTimeout(MANIFEST_URL)
    .then((res) => res.json())
    .then((raw) => {
      // hashes.json 的 key 不含前导 /，加上再往下传
      const m = {};
      for (const [key, hash] of Object.entries(raw)) m["/" + key] = hash;
      return m;
    })
    .then((manifest) =>
      syncUpdate(manifest).then((failedPaths) => ({ manifest, failedPaths })),
    )
    .then(({ manifest, failedPaths }) =>
      cleanupOrphans(failedPaths).then(() => manifest),
    )
    .then(
      (manifest) => (
        setTimeout(() => delete syncManifest.promise, 6e4),
        manifest
      ),
      (reason) => (delete syncManifest.promise, Promise.reject(reason)),
    ));
}

async function syncUpdate(manifest) {
  const oldHashes = await getAllHashes();
  const updates = Object.entries(manifest).filter(
    ([key, hash]) => oldHashes[key] !== hash,
  );
  if (updates.length === 0) return;

  // 标记哪些路径的 fetch 失败，cache 不写、cleanup 也不删
  const failedPaths = new Set();

  const results = await Promise.allSettled(
    updates.map(([key, hash]) =>
      workOnce(key, async () => {
        const cache = await caches.open(CACHE_NAME);
        const res = await fetchWithTimeout(key);
        if (res.ok) await cache.put(key + "#" + hash, res.clone());
        else failedPaths.add(key);
        return res;
      }),
    ),
  );

  results.forEach((r, i) => {
    if (r.status === "rejected") failedPaths.add(updates[i][0]);
  });

  // IDB 总是写入最新 manifest（hash 不匹配 = 下次访问自动回源，不是数据丢失）
  await bulkSetHashes(manifest);

  const failedCount = failedPaths.size;
  if (failedCount > 0)
    console.warn(
      "syncUpdate: " + failedCount + "/" + updates.length + " files 失败",
      [...failedPaths],
    );

  const succeededCount = updates.length - failedCount;
  if (succeededCount > 0)
    self.clients
      .matchAll()
      .then((clients) =>
        clients.forEach((client) => client.postMessage({ type: "sw-updated" })),
      );

  return failedPaths; // 传给 cleanupOrphans
}

async function cleanupOrphans(failedPaths) {
  const manifest = await getAllHashes();
  if (Object.keys(manifest).length < 3) {
    console.warn(
      "cleanupOrphans: manifest 条目过少(" +
        Object.keys(manifest).length +
        ")，跳过本次清理",
    );
    return;
  }
  const cache = await caches.open(CACHE_NAME);
  const requests = await cache.keys();
  return Promise.all(
    requests
      .filter((req) => {
        const u = new URL(req.url);
        const pn = u.pathname;
        if (pn.startsWith("/file/")) return false;
        // fetch 失败的路径保留旧缓存，不删
        if (failedPaths?.has(pn)) return false;
        const expectedHash = manifest[pn];
        if (expectedHash === undefined) return true;
        const actualHash = u.hash.slice(1);
        return actualHash !== expectedHash;
      })
      .map((req) => cache.delete(req)),
  );
}

// ── 路径匹配 ──

function isStreamingRoute(pn) {
  return pn === "/files" || pn.startsWith("/file/");
}

function isManifestRoute(pn) {
  return pn === MANIFEST_URL;
}

// ── 缓存服务（仅对白名单内的路径调用）──

async function serveFromCache(request, event) {
  const cache = await caches.open(CACHE_NAME);
  const pn = resolvePath(new URL(request.url).pathname);
  const hash = cachedPaths.get(pn);
  const cacheUrl = pn + "#" + hash;
  const cached = await cache.match(cacheUrl);
  if (cached) return cached;
  try {
    const res = await fetch(request);
    if (res.ok) event?.waitUntil(cache.put(cacheUrl, res.clone()));
    return res;
  } catch {
    return new Response("Offline", {
      status: 503,
      headers: { "Content-Type": "text/plain" },
    });
  }
}

// ── 生命周期 ──

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    syncManifest()
      .catch((e) => console.warn("syncManifest 失败（首次安装或离线）:", e))
      .then(() => self.clients.claim())
      .then(() =>
        self.clients.matchAll().then((cs) => {
          for (const c of cs) c.postMessage({ type: "sw-ready" });
        }),
      ),
  );
});

const jobs = new Map();
const pendingDecodeStreams = new Map(); // jobId -> { bmpFile, key, offset, size, counter(16B), bits, name }
const pendingDecodeGroups = new Map(); // groupId -> { files: [{offset,size,counter,bits,name}], key, chunkSize }
const pendingEncodeGroups = new Map(); // id -> { jobId, segCount, segments, pending, encodingStarted, prefixSum }
const pendingF2P6DecodeGroups = new Map(); // id -> { key, entries, blobs: [bmpMeta], segments }
const pendingF2P7DecodeGroups = new Map(); // id -> { entries, key, indexInfo, dataSegments }
const fileRoutes = new Map(); // hash -> { id, idx, kind }

// ── 消息处理 ──

self.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;
  if (msg.type === "ping") return;
  sweepDecodeGroups(Date.now());
  switch (msg.type) {
    case "encode": {
      event.waitUntil(runEncode(event, msg));
      break;
    }
    case "cancel":
      cancelJob(msg.jobId);
      break;
    case "list-jobs":
      listJobs(event);
      break;
    case "consume":
      consumeJob(msg.jobId);
      break;
    case "decode-stream-prepare":
      handleDecodeStreamPrepare(event, msg);
      break;
    case "decode-group":
      handleDecodeGroup(event, msg);
      break;
    case "f2p6-decode-group":
      handleF2P6DecodePrepare(event, msg);
      break;
    case "f2p7-decode-group":
      handleF2P7DecodePrepare(event, msg);
      break;
  }
});

// ── 流式下载拦截 + PWA 缓存 ──

self.addEventListener("fetch", async (event) => {
  const url = new URL(event.request.url);

  // ════════════════════════════════════════
  // 导航触发增量更新检查
  //   每次用户打开/刷新页面时后台拉取 hashes.json，对比 hash 做增量缓存更新
  //   syncManifest 内部有 60s promise 缓存，短时间多次导航不会重复 fetch
  // ════════════════════════════════════════

  if (event.request.mode === "navigate") {
    event.waitUntil(
      syncManifest().catch((e) =>
        console.warn("导航触发的 syncManifest 失败:", e),
      ),
    );
  }

  // ════════════════════════════════════════
  // 原有流式下载逻辑
  // ════════════════════════════════════════

  // ── 触发：/files?id=<id>[&idx=<n>] → 302 → /file/<hash>/<filename> ──
  if (url.pathname === "/files" && event.request.method === "GET") {
    event.respondWith(
      (async () => {
        const id = url.searchParams.get("id");
        if (!id) return new Response("缺少 id", { status: 400 });
        const idx = url.searchParams.get("idx");

        // 单文件（仅旧格式解码）
        if (idx === null) {
          const decJob = pendingDecodeStreams.get(id);
          if (!decJob) return new Response("未找到任务", { status: 404 });
          const fileName = decJob.name || "file.bin";
          const hash = await computeFileHash(id);
          fileRoutes.set(hash, { id, createdAt: Date.now() });
          return Response.redirect(
            "/file/" + hash + "/" + encodeURIComponent(fileName),
            302,
          );
        }

        // 分组 — 解码组、F2P6 / F2P7 解码分卷、编码分卷
        const decGroup = pendingDecodeGroups.get(id);
        const encGroup = pendingEncodeGroups.get(id);
        const f2p6Group = pendingF2P6DecodeGroups.get(id);
        const f2p7Group = pendingF2P7DecodeGroups.get(id);
        if (!decGroup && !encGroup && !f2p6Group && !f2p7Group)
          return new Response("未找到分组", { status: 404 });
        const i = parseInt(idx);

        if (f2p7Group) {
          if (isNaN(i) || i >= f2p7Group.entries.length)
            return new Response("索引无效", { status: 400 });
          const fileName = f2p7Group.entries[i].name || "file.bin";
          const hash = await computeFileHash(id, i);
          fileRoutes.set(hash, { id, idx: i, kind: "f2p7-decode", createdAt: Date.now() });
          return Response.redirect(
            "/file/" + hash + "/" + encodeURIComponent(fileName),
            302,
          );
        }

        if (f2p6Group) {
          if (isNaN(i) || i >= f2p6Group.entries.length)
            return new Response("索引无效", { status: 400 });
          const fileName = f2p6Group.entries[i].name || "file.bin";
          const hash = await computeFileHash(id, i);
          fileRoutes.set(hash, { id, idx: i, kind: "f2p6-decode", createdAt: Date.now() });
          return Response.redirect(
            "/file/" + hash + "/" + encodeURIComponent(fileName),
            302,
          );
        }

        if (encGroup) {
          if (isNaN(i) || i >= encGroup.segCount)
            return new Response("索引无效", { status: 400 });
          const fileName = volumeFileName(id, i, encGroup.segCount);
          const hash = await computeFileHash(id, i);
          fileRoutes.set(hash, { id, idx: i, kind: "encode", createdAt: Date.now() });
          return Response.redirect(
            "/file/" + hash + "/" + encodeURIComponent(fileName),
            302,
          );
        }

        if (isNaN(i) || !decGroup.files[i])
          return new Response("索引无效", { status: 400 });
        const fileName = decGroup.files[i].name || "file.bin";
        const hash = await computeFileHash(id, i);
        fileRoutes.set(hash, { id, idx: i, createdAt: Date.now() });
        return Response.redirect(
          "/file/" + hash + "/" + encodeURIComponent(fileName),
          302,
        );
      })(),
    );
    return;
  }

  // ── 响应：/file/<hash>/<filename> ──
  if (url.pathname.startsWith("/file/") && event.request.method === "GET") {
    event.respondWith(
      (async () => {
        const parts = url.pathname.split("/").filter(Boolean);
        if (parts.length < 3) return new Response("格式错误", { status: 400 });
        const hash = parts[1];
        const route = fileRoutes.get(hash);
        if (!route) return new Response("未找到任务", { status: 404 });
        fileRoutes.delete(hash);

        if (route.idx !== undefined && route.kind === "encode")
          return serveEncodeSegmentStream(route.id, route.idx);
        if (route.idx !== undefined && route.kind === "f2p6-decode")
          return serveF2P6DecodeStream(route.id, route.idx);
        if (route.idx !== undefined && route.kind === "f2p7-decode")
          return serveF2P7DecodeStream(route.id, route.idx);
        if (route.idx !== undefined)
          return serveGroupStream(route.id, route.idx);
        return serveStream(route.id);
      })(),
    );
    return;
  }

  // ════════════════════════════════════════
  // PWA 缓存：全量 cache-first
  //   唯一例外：/hashes.json 走网络直通（小文件，必须新鲜）
  // ════════════════════════════════════════

  const pn = url.pathname;
  if (event.request.method === "GET" && !isStreamingRoute(pn)) {
    if (isManifestRoute(pn)) {
      event.respondWith(
        fetch(event.request).catch(
          () =>
            new Response("{}", {
              status: 503,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );
    } else if (cachedPaths.has(resolvePath(pn))) {
      event.respondWith(serveFromCache(event.request, event));
    }
    // 不在白名单 → 走默认浏览器行为，不拦截
  }
});

// ── 解码流式准备（同步设 pending 条目，key 异步导入推迟到 fetch handler）──

function handleDecodeStreamPrepare(event, msg) {
  const {
    jobId,
    bmpFile,
    offset,
    size,
    counter,
    bits,
    name,
    chMap,
    keyRaw,
    chunkSize = 64,
  } = msg;
  if (!jobId) return;

  const keyPromise = keyRaw
    ? crypto.subtle.importKey(
        "raw",
        new Uint8Array(keyRaw),
        { name: "AES-CTR" },
        false,
        ["decrypt"],
      )
    : Promise.resolve(null);

  pendingDecodeStreams.set(jobId, {
    bmpFile,
    offset,
    size,
    counter: counter ? new Uint8Array(counter) : null,
    bits: bits || 0,
    name,
    chMap: chMap || null,
    chunkSize,
    keyPromise,
    createdAt: Date.now(),
  });

  if (event.source)
    event.source.postMessage({ type: "decode-stream-ready", jobId, name });
}

// ── 解码分组准备（同步设 pending 条目，key 异步导入推迟到 fetch handler）──

function handleDecodeGroup(event, msg) {
  const { id, files, bmpFile, keyRaw, chunkSize, chMap } = msg;
  if (!id || !files || !files.length || !bmpFile) {
    if (event.source)
      event.source.postMessage({
        type: "decode-group-error",
        id,
        error: "参数不足",
      });
    return;
  }

  const keyPromise = keyRaw
    ? crypto.subtle.importKey(
        "raw",
        new Uint8Array(keyRaw),
        { name: "AES-CTR" },
        false,
        ["decrypt"],
      )
    : Promise.resolve(null);

  sweepDecodeGroups(Date.now());
  pendingDecodeGroups.set(id, {
    bmpFile,
    files: files.map((f) => ({
      ...f,
      counter: f.counter ? new Uint8Array(f.counter) : null,
      bits: f.bits || 0,
    })),
    keyPromise,
    chunkSize: chunkSize || 64,
    chMap: chMap || null,
    dispatched: 0,
    createdAt: Date.now(),
  });

  if (event.source)
    event.source.postMessage({ type: "decode-group-ready", id });
}

// ── 工具 ──

/** 兜底清理：长时间未用完的 group / 单文件任务 / 路由连同 key、块缓存、Blob 引用一并释放 */
const GROUP_TTL = 10 * 60 * 1000;
function sweepDecodeGroups(now) {
  for (const map of [
    pendingDecodeGroups,
    pendingF2P6DecodeGroups,
    pendingF2P7DecodeGroups,
    pendingDecodeStreams,
    fileRoutes,
  ]) {
    for (const [k, g] of map) {
      if (g.createdAt && now - g.createdAt > GROUP_TTL) map.delete(k);
    }
  }
  // 编码分卷组：协调器未启动（没收到任何分卷请求）的才按 TTL 清，避免删掉正在编码的组
  for (const [k, g] of pendingEncodeGroups) {
    if (!g.encodingStarted && g.createdAt && now - g.createdAt > GROUP_TTL)
      pendingEncodeGroups.delete(k);
  }
  sweepFinishedJobs(now);
}

/** 终态 job 保留 10 分钟，运行中但长时间无任何消息的 job 30 分钟后释放 */
const RUNNING_STALE = 30 * 60 * 1000;
function sweepFinishedJobs(now) {
  for (const [id, j] of jobs) {
    if (j.status === "running") {
      if (j.lastActivityAt && now - j.lastActivityAt > RUNNING_STALE) jobs.delete(id);
      continue;
    }
    if (!j.finishedAt) {
      j.finishedAt = now;
      continue;
    }
    if (now - j.finishedAt > GROUP_TTL) jobs.delete(id);
  }
}

/**
 * F2P6 解码分组准备（legacy）：存卷信息与条目，后续由 serveF2P6DecodeStream 消费。
 */
async function handleF2P6DecodePrepare(event, msg) {
  const {
    id,
    entries,
    keyRaw,
    indexBlob,
    indexSegSalt,
    dataInIndex,
    indexDataPayloadOffset,
    dataSegments,
    chunkSize,
  } = msg;
  if (!id || !entries || !entries.length || !indexBlob) {
    if (event.source)
      event.source.postMessage({
        type: "f2p6-decode-error",
        id,
        error: "参数不足",
      });
    return;
  }
  sweepDecodeGroups(Date.now());
  pendingF2P6DecodeGroups.set(id, {
    entries,
    keyRaw,
    indexBlob,
    indexSegSalt,
    dataInIndex,
    indexDataPayloadOffset,
    dataSegments: dataSegments || [],
    chunkSize: chunkSize || 64,
    dispatched: 0,
    createdAt: Date.now(),
  });
  if (event.source)
    event.source.postMessage({ type: "f2p6-decode-ready", id });
}

async function computeFileHash(id, idx) {
  const input = idx !== undefined ? id + "_" + idx : id;
  const hash = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function serveStream(id) {
  const decJob = pendingDecodeStreams.get(id);
  if (decJob) return serveDecodeStream(id);
  return new Response("未找到任务", { status: 404 });
}

function attachHdr() {
  return new Headers({
    "Content-Type": "application/octet-stream; charset=utf-8",
    "Content-Disposition": "attachment",
    "Content-Security-Policy": "default-src 'none'",
  });
}

function postToClients(msg) {
  // 记活动时间：终态 job 供 sweepFinishedJobs 过期释放；运行中 job 用 lastActivityAt 判死
  if (msg && msg.jobId) {
    const j = jobs.get(msg.jobId);
    if (j) {
      j.lastActivityAt = Date.now();
      if (
        !j.finishedAt &&
        (msg.type === "job-done" ||
          msg.type === "job-error" ||
          (msg.type === "job-update" && msg.status === "cancelled"))
      ) {
        j.finishedAt = Date.now();
      }
    }
  }
  self.clients.matchAll().then((cs) => {
    for (const c of cs) c.postMessage(msg);
  });
}
function cancelJob(id) {
  const j = jobs.get(id);
  if (j) {
    j.cancelled = true;
    j.status = "cancelled";
    postToClients({ type: "job-update", jobId: id, status: "cancelled" });
  }
}
function consumeJob(id) {
  const j = jobs.get(id);
  if (
    j &&
    (j.status === "done" || j.status === "error" || j.status === "cancelled")
  )
    jobs.delete(id);
}
function listJobs() {
  sweepFinishedJobs(Date.now());
  const list = [];
  // 只返回运行中的 job：终态 job 的 job-done/error 已经广播过；
  // 刷新后重新拉取时不能把已结束的 job 当成「运行中」恢复
  for (const [id, j] of jobs) {
    if (j.status !== "running") continue;
    list.push({
      jobId: id,
      kind: j.kind,
      status: j.status,
      progress: j.progress || 0,
      label: j.label || "",
      totalFiles: j.totalFiles,
      currentFile: j.currentFile,
      fileNames: j.fileNames,
      filename: j.filename,
      size: j.size,
      error: j.error,
      decodedFiles: j.decodedFiles,
    });
  }
  postToClients({ type: "jobs-list", jobs: list });
}

// ── 流式响应函数（供 fetch handler 调用）──

async function serveDecodeStream(id) {
  const decJob = pendingDecodeStreams.get(id);
  if (!decJob) return new Response("未找到任务", { status: 404 });
  pendingDecodeStreams.delete(id);
  if (decJob.keyPromise) {
    try {
      decJob.key = await decJob.keyPromise;
    } catch (e) {
      return new Response("密钥导入失败", { status: 500 });
    }
  }
  const fileName = decJob.name || "file.bin";

  const job = {
    kind: "decode",
    status: "running",
    progress: 0,
    currentFile: fileName,
    label: fileName,
    totalFiles: 1,
  };
  jobs.set(id, job);
  postToClients({ type: "job-new", jobId: id, ...job });

  const headers = attachHdr();
  if (decJob.size) headers.set("Content-Length", String(decJob.size));
  const stream = new ReadableStream({
    async start(controller) {
      postToClients({ type: "job-start", jobId: id });
      try {
        const bmp = await readBmpHeader(decJob.bmpFile);
        let pos = decJob.offset,
          left = decJob.size,
          total = decJob.size;
        while (left > 0 && !job.cancelled) {
          const ck = (decJob.chunkSize || 64) * 1024;
          const take = Math.min(left, ck);
          let data;
          data = await readPayload(bmp, pos, take, decJob.chMap || undefined);
          if (job.cancelled) break;
          let out = data;
          if (decJob.key && decJob.counter)
            out = await aesDecrypt(
              data,
              decJob.key,
              decJob.counter,
              (pos - decJob.offset) / 16,
              decJob.bits,
            );
          if (job.cancelled) break;
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            try { await awaitDrain(controller, () => job.cancelled); } catch { break; }
            if (job.cancelled) break;
          }
          controller.enqueue(out);
          left -= take;
          pos += take;
          const done = total - left;
          const pct = Math.min(100, Math.round((done / total) * 100));
          if (pct !== job.progress) {
            job.progress = pct;
            postToClients({
              type: "job-progress",
              jobId: id,
              progress: pct,
              done,
              total,
              currentFile: fileName,
            });
          }
        }
        if (!job.cancelled) {
          controller.close();
          job.status = "done";
          job.progress = 100;
          postToClients({
            type: "job-done",
            jobId: id,
            kind: "decode",
            fileName,
            size: total,
          });
        }
      } catch (e) {
        controller.error(e);
        job.status = "error";
        job.error = e.message;
        postToClients({ type: "job-error", jobId: id, error: e.message });
      }
    },
    cancel() {
      job.cancelled = true;
      job.status = "cancelled";
      postToClients({ type: "job-update", jobId: id, status: "cancelled" });
    },
  });
  return new Response(stream, { headers });
}

async function serveGroupStream(id, idx, filename) {
  const group = pendingDecodeGroups.get(id);
  if (!group) return new Response("未找到分组", { status: 404 });
  if (group.keyPromise) {
    try {
      group.key = await group.keyPromise;
    } catch (e) {
      return new Response("密钥导入失败", { status: 500 });
    }
  }
  const fi = group.files[idx];
  if (!fi) return new Response("索引越界", { status: 404 });
  const fileName = fi.name || "file.bin";

  group.dispatched = (group.dispatched || 0) + 1;
  if (group.dispatched >= group.files.length) pendingDecodeGroups.delete(id);

  const gjId = id + "_" + idx;
  const job = {
    kind: "decode",
    status: "running",
    progress: 0,
    currentFile: fileName,
    label: fileName,
    totalFiles: 1,
  };
  jobs.set(gjId, job);
  postToClients({ type: "job-new", jobId: gjId, ...job });

  const headers = attachHdr();
  if (fi.size) headers.set("Content-Length", String(fi.size));
  const stream = new ReadableStream({
    async start(controller) {
      postToClients({ type: "job-start", jobId: gjId });
      try {
        const bmp = await readBmpHeader(group.bmpFile);
        let pos = fi.offset,
          left = fi.size,
          total = fi.size;
        while (left > 0 && !job.cancelled) {
          const ck = (group.chunkSize || 64) * 1024;
          const take = Math.min(left, ck);
          let data;
          data = await readPayload(bmp, pos, take, group.chMap || undefined);
          if (job.cancelled) break;
          let out = data;
          if (group.key && fi.counter)
            out = await aesDecrypt(
              data,
              group.key,
              fi.counter,
              (pos - fi.offset) / 16,
              fi.bits,
            );
          if (job.cancelled) break;
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            try { await awaitDrain(controller, () => job.cancelled); } catch { break; }
            if (job.cancelled) break;
          }
          controller.enqueue(out);
          left -= take;
          pos += take;
          const done = total - left;
          const pct = Math.min(100, Math.round((done / total) * 100));
          if (pct !== job.progress) {
            job.progress = pct;
            postToClients({
              type: "job-progress",
              jobId: gjId,
              progress: pct,
              done,
              total,
              currentFile: fileName,
            });
          }
        }
        if (!job.cancelled) {
          controller.close();
          job.status = "done";
          job.progress = 100;
          postToClients({
            type: "job-done",
            jobId: gjId,
            kind: "decode",
            fileName,
            size: total,
          });
        }
      } catch (e) {
        controller.error(e);
        job.status = "error";
        job.error = e.message;
        postToClients({ type: "job-error", jobId: gjId, error: e.message });
      }
    },
    cancel() {
      job.cancelled = true;
      job.status = "cancelled";
      postToClients({ type: "job-update", jobId: gjId, status: "cancelled" });
    },
  });
  return new Response(stream, { headers });
}


// ═══════════════════════════════════════════════
// 编码处理
// ═══════════════════════════════════════════════

/**
 * 编码块大小（KB）。
 *
 * 块越大读文件次数越少，但内存峰值越高：一个块同时在飞的有 sink 输出缓冲、
 * 加密输入、WebCrypto 内部拷贝、读缓冲，大约 4 倍块大小。低端机和 Safari
 * 内存紧张时宁可慢也不能爆。默认取 2 MB，只在明确富余时升到 4 MB。
 */
function pickEncodeChunkKB() {
  const mem = navigator.deviceMemory;
  const cores = navigator.hardwareConcurrency || 2;
  // 拿不到内存信息（Safari 等）：按核数估，宁小勿大
  if (typeof mem !== "number") return cores >= 8 ? 2048 : 1024;
  if (mem < 4) return 1024;
  if (mem >= 16 && cores >= 8) return 4096;
  return 2048;
}

/**
 * 编码入口 — 只处理 F2P7
 * F2P6 编码编排已归档：模块在 coders/f2p6-encode.js，入口不再接入。
 */
async function runEncode(event, msg) {
  const { files, jobId } = msg;
  if (!files || !files.length) {
    if (event.source)
      event.source.postMessage({
        type: "encode-error",
        jobId,
        error: "无文件",
      });
    return;
  }
  return runEncode7(event, msg);
}

/**
 * 处理 F2P7 编码请求。不派生 key —— encodeIndexSegment7 内部会做，
 * 并把 key / batchId / indexMaterial 回写到 job 供数据卷复用。
 */
async function runEncode7(event, msg) {
  const { files, password, targetBmpSize, chunkSize, jobId } = msg;
  try {
    const specs = files.map((f) => ({ name: f.name, size: f.size }));
    const segInfo = await precomputeSegments7(specs, targetBmpSize);
    const startedAt = Date.now();
    const chunkKB =
      chunkSize >= 1024
        ? Math.min(chunkSize, pickEncodeChunkKB())
        : pickEncodeChunkKB();

    const job = {
      kind: "encode",
      files,
      fileTable: segInfo.fileTable,
      password,
      targetBmpSize,
      segInfo,
      chunkCap: chunkKB * 1024,
      status: "running",
      progress: 0,
      cancelled: false,
      currentFile: "",
      fileNames: files.map((f) => f.name),
      totalFiles: files.length,
      label: files.length + " 个文件编码",
      startedAt,
    };
    jobs.set(jobId, job);

    postToClients({
      type: "job-new",
      jobId,
      kind: "encode",
      status: "running",
      progress: 0,
      totalFiles: files.length,
      label: files.length + " 个文件编码",
    });

    const segs = segInfo.segments;
    const prefixSum = [0];
    for (let i = 1; i < segs.length; i++)
      prefixSum[i] = prefixSum[i - 1] + segs[i - 1].dataSize;

    pendingEncodeGroups.set(jobId, {
      jobId,
      segCount: segs.length,
      segments: segs,
      pending: new Array(segs.length).fill(null),
      encodingStarted: false,
      prefixSum,
      createdAt: Date.now(),
    });

    if (event.source)
      event.source.postMessage({
        type: "encode-ready",
        jobId,
        segCount: segs.length,
        segments: segs.map((s) => ({
          segID: s.segID,
          type: s.isIndex ? "index" : "data",
          dataSize: s.dataSize,
          payloadSize: s.C,
        })),
        totalSize: segInfo.fileTotalData,
      });
  } catch (e) {
    console.error("F2P7 编码准备失败", e);
    if (event.source)
      event.source.postMessage({
        type: "encode-error",
        jobId,
        error: e.message,
      });
  }
}

/**
 * 编码分卷流式响应 — 被 /file/<hash>/<filename> 调用
 */
async function serveEncodeSegmentStream(id, idx) {
  const job = jobs.get(id);
  if (!job || !job.segInfo) return new Response("任务不存在", { status: 404 });
  const segInfo = job.segInfo.segments[idx];
  if (!segInfo) return new Response("分卷不存在", { status: 404 });

  const group = pendingEncodeGroups.get(id);
  if (!group) return new Response("分组不存在", { status: 404 });

  const fileName = volumeFileName(id, idx, group.segCount);

  // 创建延期响应：编码协调器完成后会 resolve 这个 stream
  let resolveStream;
  const streamPromise = new Promise((resolve) => {
    resolveStream = resolve;
  });
  // 同一卷重复请求：先释放旧等待者，免得它永远挂起
  if (typeof group.pending[idx] === "function") {
    group.pending[idx](new Response("重复请求", { status: 409 }));
  }
  group.pending[idx] = resolveStream;

  // 第一个请求触发顺序编码协调器
  if (!group.encodingStarted) {
    group.encodingStarted = true;
    encodeSegmentsSequentially(id).catch((e) => {
      console.error("顺序编码失败", e);
      const j = jobs.get(id);
      if (j && j.status === "running") {
        j.status = "error";
        j.error = e.message;
        postToClients({ type: "job-error", jobId: id, error: e.message });
      }
      const g = pendingEncodeGroups.get(id);
      if (g) {
        for (let i = 0; i < g.pending.length; i++) {
          if (g.pending[i])
            g.pending[i](new Response("编码失败", { status: 500 }));
        }
        pendingEncodeGroups.delete(id);
      }
    });
  }

  const stream = await streamPromise;

  // F2P7 实际文件长 = bfOffBits + C（bfOffBits 已含表密文长）
  const totalSize = segInfo.bfOffBits + segInfo.C;
  const headers = new Headers({
    "Content-Type": "image/bmp",
    "Content-Disposition": 'attachment; filename="' + fileName + '"',
    "Content-Length": String(totalSize),
  });
  return new Response(stream, { headers });
}

/**
 * 等消费端拉取：流内部队列满时轮询 controller.desiredSize，避免编码/解码抢在下载前面把整卷攒进内存。
 * （ReadableStreamDefaultController 没有 ready 属性，只能轮询）
 */
async function awaitDrain(controller, isCancelled) {
  while (controller.desiredSize !== null && controller.desiredSize <= 0) {
    if (isCancelled?.()) throw new Error("已取消");
    await new Promise((r) => setTimeout(r, 4));
  }
}

/**
 * 顺序编码协调器 — 按分卷顺序逐个编码，降低内存峰值
 */
async function encodeSegmentsSequentially(id) {
  const job = jobs.get(id);
  const group = pendingEncodeGroups.get(id);
  if (!job || !group) return;

  const totalSegs = group.segCount;
  const totalData = job.segInfo.fileTotalData;
  let attached = 0; // 已收到请求并建好流的分卷数
  const segDone = []; // 每卷编码完成的 promise

  // 编码锁：队列 FIFO，保证一次只有一个分卷在编
  let encoding = false;
  const lockQueue = [];

  function makeRelease() {
    return () => {
      encoding = false;
      if (lockQueue.length) {
        const next = lockQueue.shift();
        encoding = true;
        next();
      }
    };
  }

  function acquireLock() {
    if (!encoding) {
      encoding = true;
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve) =>
      lockQueue.push(() => resolve(makeRelease())),
    );
  }

  for (let i = 0; i < totalSegs; i++) {
    if (job.cancelled) break;

    const segInfo = group.segments[i];

    // 等待该分卷的请求到达（带超时兜底）
    const segWaitThresh = Date.now() + 30000;
    while (!group.pending[i]) {
      if (job.cancelled || Date.now() > segWaitThresh) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    if (!group.pending[i]) {
      console.error("分卷请求超时 segID=" + segInfo.segID);
      break;
    }

    // completedBefore = 该分卷之前已完成的数据量（前缀和 O(1)）
    const completedBefore = group.prefixSum
      ? group.prefixSum[segInfo.segID] || 0
      : 0;

    // 创建流，编码在 start() 中通过 acquireLock 串行化
    let resolveSegDone;
    const segDonePromise = new Promise((r) => (resolveSegDone = r));
    segDone.push(segDonePromise);
    const stream = new ReadableStream({
      async start(controller) {
        const release = await acquireLock();
        try {
          const push = (d) => controller.enqueue(d);
          const closeStream = () => {
            try {
              controller.close();
            } catch {}
          };
          const isCancelled = () => job.cancelled;

          const reportProgress = (fraction) => {
            if (totalData <= 0) return;
            if (job.cancelled) return; // 取消后编码器收尾时的 onProgress(1) 不再上报
            const overall =
              (completedBefore + fraction * segInfo.dataSize) / totalData;
            const pct = Math.min(100, Math.round(overall * 100));
            if (pct !== (job.progress || 0)) {
              job.progress = pct;
              postToClients({
                type: "job-progress",
                jobId: id,
                progress: pct,
                total: totalData,
                done: Math.round(overall * totalData),
                currentFile:
                  "[" +
                  (i + 1) +
                  "/" +
                  totalSegs +
                  "] " +
                  (segInfo.type || (segInfo.isIndex ? "index" : "data")),
              });
            }
          };

          if (isCancelled()) {
            controller.error(new Error("已取消"));
            return;
          }

          const encOpts = {
            onProgress: reportProgress,
            isCancelled,
            backpressure: () => awaitDrain(controller, isCancelled),
          };
          if (segInfo.isIndex)
            await encodeIndexSegment7(segInfo, job, push, closeStream, encOpts);
          else
            await encodeDataSegment7(segInfo, job, push, closeStream, encOpts);

          // 编码函数可能因取消提前返回（不抛异常），检测后错误终止流
          if (isCancelled()) {
            controller.error(new Error("已取消"));
          }
        } catch (e) {
          try { controller.error(e); } catch {}
          console.error("编码分卷失败", segInfo.segID, e);
          if (!job.cancelled) {
            job.status = "error";
            job.error = e.message || String(e);
            postToClients({ type: "job-error", jobId: id, error: job.error });
          }
        } finally {
          release();
          resolveSegDone();
        }
      },
      cancel() {
        job.cancelled = true;
        if (job.status !== "cancelled") {
          job.status = "cancelled";
          postToClients({ type: "job-update", jobId: id, status: "cancelled" });
        }
      },
    });

    // 立即 resolve，让所有分卷同时拿到 stream
    group.pending[i](stream);
    attached++;

    // 更新主 job 进度
    job.segCompleted = (job.segCompleted || 0) + 1;
    const segPct = Math.round((job.segCompleted / totalSegs) * 100);
    job.progress = Math.max(job.progress || 0, segPct);
    postToClients({
      type: "job-progress",
      jobId: id,
      progress: job.progress,
    });
  }

  // 等已建流的卷都编码完（含可能的错误），再下结论
  await Promise.all(segDone);

  // 全部完成
  if (job.cancelled) {
    job.status = "cancelled";
    if (!job.finishedAt) {
      postToClients({ type: "job-update", jobId: id, status: "cancelled" });
    }
  } else if (job.status === "error") {
    // 分卷流内部已广播 job-error
  } else if (attached < totalSegs) {
    // 有卷在 30s 内没等到请求（例如浏览器并发下载限流），不能报「完成」
    job.status = "error";
    job.error = "编码未完成：仅 " + attached + "/" + totalSegs + " 卷收到请求";
    postToClients({ type: "job-error", jobId: id, error: job.error });
  } else {
    job.status = "done";
    job.progress = 100;
    job.elapsed = job.startedAt ? Date.now() - job.startedAt : null;
    postToClients({
      type: "job-done",
      jobId: id,
      kind: "encode",
      elapsed: job.elapsed,
    });
  }

  // 清理：未完成的分卷请求 resolve 为 500（防止浏览器挂起等待）
  for (let j = 0; j < group.pending.length; j++) {
    if (typeof group.pending[j] === "function") {
      group.pending[j](new Response("编码终止", { status: 500 }));
    }
  }

  pendingEncodeGroups.delete(id);
}

/**
 * F2P6 解码流式响应 — 被 /file/<hash>/<filename> 调用
 */
async function serveF2P6DecodeStream(id, idx) {
  const group = pendingF2P6DecodeGroups.get(id);
  if (!group) return new Response("任务不存在", { status: 404 });

  const entry = group.entries[idx];
  if (!entry) return new Response("索引无效", { status: 400 });

  group.dispatched = (group.dispatched || 0) + 1;
  if (group.dispatched >= group.entries.length)
    pendingF2P6DecodeGroups.delete(id);

  const keyRaw =
    group.keyRaw instanceof Uint8Array
      ? group.keyRaw
      : new Uint8Array(group.keyRaw);
  const key = await crypto.subtle.importKey(
    "raw",
    keyRaw,
    { name: "AES-CTR" },
    false,
    ["decrypt"],
  );

  const indexBmpMeta = await readBmpHeader(group.indexBlob);
  const indexInfo = {
    key,
    entries: group.entries,
    dataInIndex: group.dataInIndex,
    indexDataPayloadOffset: group.indexDataPayloadOffset,
    bmpMeta: indexBmpMeta,
    segSalt: new Uint8Array(group.indexSegSalt),
  };

  const dataSegments = [];
  const segInfos = group.dataSegments || [];
  for (const seg of segInfos) {
    const bmpMeta = await readBmpHeader(seg.blob);
    dataSegments.push({
      segID: seg.segID,
      segSalt: new Uint8Array(seg.segSalt),
      dataSize: seg.dataSize,
      dataOffset: seg.dataOffset,
      bmpMeta,
    });
  }

  const fileSize = entry.size;
  const headers = attachHdr();
  if (fileSize) headers.set("Content-Length", String(fileSize));

  const gjId = id + "_" + idx;
  const job = {
    kind: "decode",
    status: "running",
    progress: 0,
    currentFile: entry.name,
    label: entry.name,
    totalFiles: 1,
  };
  jobs.set(gjId, job);
  postToClients({ type: "job-new", jobId: gjId, ...job });

  const CHUNK = (group.chunkSize || 64) * 1024;
  const stream = new ReadableStream({
    async start(controller) {
      postToClients({ type: "job-start", jobId: gjId });
      try {
        let offset = 0;
        while (offset < fileSize && !job.cancelled) {
          const take = Math.min(CHUNK, fileSize - offset);
          const chunk = await extractFileDataRange(
            indexInfo,
            dataSegments,
            idx,
            offset,
            take,
          );
          if (job.cancelled) break;
          if (chunk.length === 0) break;
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            try { await awaitDrain(controller, () => job.cancelled); } catch { break; }
            if (job.cancelled) break;
          }
          controller.enqueue(chunk);
          offset += chunk.length;
          const pct = Math.min(100, Math.round((offset / fileSize) * 100));
          if (pct !== job.progress) {
            job.progress = pct;
            postToClients({
              type: "job-progress",
              jobId: gjId,
              progress: pct,
              done: offset,
              total: fileSize,
              currentFile: entry.name,
            });
          }
        }
        if (!job.cancelled) {
          controller.close();
          job.status = "done";
          job.progress = 100;
          postToClients({
            type: "job-done",
            jobId: gjId,
            kind: "decode",
            fileName: entry.name,
            size: fileSize,
          });
        }
      } catch (e) {
        controller.error(e);
        job.status = "error";
        job.error = e.message;
        postToClients({ type: "job-error", jobId: gjId, error: e.message });
      }
    },
    cancel() {
      job.cancelled = true;
      job.status = "cancelled";
      postToClients({ type: "job-update", jobId: gjId, status: "cancelled" });
    },
  });

  return new Response(stream, { headers });
}

// ═══════════════════════════════════════════════
// F2P7 解码处理
// ═══════════════════════════════════════════════

/**
 * 准备 F2P7 解码分组。payload 与 F2P6 同形：
 *   { id, entries, keyRaw, indexBlob, dataSegments: [{ segID, blob }] }
 * keyRaw 是 AES-GCM 的 32 字节原始 key，这里导入成 CryptoKey 供
 * extractFileDataRange7 使用（不要再在别处 importKey）。
 */
async function handleF2P7DecodePrepare(event, msg) {
  const { id, entries, keyRaw, indexBlob, dataSegments } = msg;
  if (!id || !entries || !entries.length || !indexBlob) {
    if (event.source)
      event.source.postMessage({
        type: "f2p7-decode-error",
        id,
        error: "参数不足",
      });
    return;
  }
  try {
    // F2P7 的 key 是 AES-GCM：这里只导入 CryptoKey，不重算 KDF。
    // 表已在主线程用密码解开（entries 传入），SW 侧只需按头重建 indexInfo
    // 与 dataSegments，因此不在这里解表、也不需要密码。
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(keyRaw),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    sweepDecodeGroups(Date.now());
    pendingF2P7DecodeGroups.set(id, {
      entries,
      key,
      indexBlob,
      dataSegments: dataSegments || [],
      dispatched: 0,
      blockCache: createBlockCache(4),
      createdAt: Date.now(),
    });
    if (event.source)
      event.source.postMessage({ type: "f2p7-decode-ready", id });
  } catch (e) {
    if (event.source)
      event.source.postMessage({
        type: "f2p7-decode-error",
        id,
        error: e.message,
      });
  }
}

/**
 * 明文块小缓存（FIFO 汰换）：同一批多个文件共享同一块时只解一次。
 * 4 块 ≈ 4 MiB（v1 1 MiB 块）。
 */
function createBlockCache(maxBlocks) {
  const map = new Map();
  return {
    get(k) {
      return map.get(k);
    },
    set(k, v) {
      if (map.has(k)) map.delete(k);
      map.set(k, v);
      while (map.size > maxBlocks) map.delete(map.keys().next().value);
    },
  };
}

/**
 * F2P7 解码流式响应 — 被 /file/<hash>/<filename> 调用。
 * 按块对齐切片（nextChunkLen），每块最多解一次；块缓存跨文件复用。
 */
async function serveF2P7DecodeStream(id, idx) {
  const group = pendingF2P7DecodeGroups.get(id);
  if (!group) return new Response("任务不存在", { status: 404 });

  const entry = group.entries[idx];
  if (!entry) return new Response("索引无效", { status: 400 });

  group.dispatched = (group.dispatched || 0) + 1;
  if (group.dispatched >= group.entries.length)
    pendingF2P7DecodeGroups.delete(id);

  // 卷头只解析一次，缓存在 group 上（同批多文件共用）；缓存 promise 避免并发下载时重复重建
  if (!group.preparedPromise) {
    group.preparedPromise = (async () => {
      const ih = await decodeHeader7(group.indexBlob);
      const indexInfo = {
        key: group.key,
        entries: group.entries,
        dataInIndex: ih.dataLen,
        bfOffBits: ih.bfOffBits,
        w: ih.w,
        h: ih.h,
        material: ih.material,
        batchId: ih.batchId,
        segID: 0,
        C: ih.C,
        dataCipherLen: ih.C,
        blob: group.indexBlob,
        version: ih.version,
        blockSize: ih.blockSize,
      };

      // 各数据卷：并发读头（每批 64）并比对 batchId
      const segsSrc = group.dataSegments || [];
      const dataSegments = [];
      for (let k = 0; k < segsSrc.length; k += 64) {
        const batch = segsSrc.slice(k, k + 64);
        const heads = await Promise.all(batch.map((s) => decodeHeader7(s.blob)));
        for (let m = 0; m < batch.length; m++) {
          const dh = heads[m];
          if (dh.segID === 0) continue;
          if ((dh.batchId >>> 0) !== (indexInfo.batchId >>> 0))
            throw new Error("E_BATCH: 分卷 batchId 不一致（卷 " + dh.segID + "）");
          dataSegments.push({
            segID: dh.segID,
            dataSize: dh.dataLen,
            bfOffBits: dh.bfOffBits,
            material: dh.material,
            C: dh.C,
            blob: batch[m].blob,
          });
        }
      }
      dataSegments.sort((a, b) => a.segID - b.segID);
      return {
        indexInfo,
        dataSegments,
        segs: buildSegmentMap(indexInfo, dataSegments),
      };
    })().catch((e) => {
      group.preparedPromise = null;
      throw e;
    });
  }
  const { indexInfo, dataSegments, segs } = await group.preparedPromise;

  const fileSize = entry.size;
  const headers = attachHdr();
  if (fileSize) headers.set("Content-Length", String(fileSize));

  const gjId = id + "_" + idx;
  const job = {
    kind: "decode",
    status: "running",
    progress: 0,
    currentFile: entry.name,
    label: entry.name,
    totalFiles: 1,
  };
  jobs.set(gjId, job);
  postToClients({ type: "job-new", jobId: gjId, ...job });

  const blockSize = indexInfo.blockSize || 524288;
  const LOOKAHEAD = 4; // 并发预取块数
  const stream = new ReadableStream({
    async start(controller) {
      postToClients({ type: "job-start", jobId: gjId });
      try {
        // 预取窗口：最多 LOOKAHEAD 块并行解密，按序 enqueue
        let nextStart = 0;
        const queue = [];
        const prefetch = () => {
          while (nextStart < fileSize && queue.length < LOOKAHEAD) {
            const off = nextStart;
            const take = nextChunkLen(entry.globalOffset, off, fileSize, blockSize);
            nextStart += take;
            const p = extractFileDataRange7(
              indexInfo,
              dataSegments,
              idx,
              off,
              take,
              { cache: group.blockCache, segs },
            );
            p.catch(() => {}); // 错误在 await 时抛出
            queue.push(p);
          }
        };
        prefetch();
        let offset = 0;
        while (queue.length && !job.cancelled) {
          const chunk = await queue.shift();
          if (job.cancelled) break;
          if (chunk.length === 0) break;
          // 背压：消费端没拉走就等，不要一口气把整个文件解进流队列
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            try { await awaitDrain(controller, () => job.cancelled); } catch { break; }
            if (job.cancelled) break;
          }
          controller.enqueue(chunk);
          offset += chunk.length;
          prefetch();
          const pct = Math.min(100, Math.round((offset / fileSize) * 100));
          if (pct !== job.progress) {
            job.progress = pct;
            postToClients({
              type: "job-progress",
              jobId: gjId,
              progress: pct,
              done: offset,
              total: fileSize,
              currentFile: entry.name,
            });
          }
        }
        if (!job.cancelled) {
          controller.close();
          job.status = "done";
          job.progress = 100;
          postToClients({
            type: "job-done",
            jobId: gjId,
            kind: "decode",
            fileName: entry.name,
            size: fileSize,
          });
        }
      } catch (e) {
        try { controller.error(e); } catch {}
        if (!job.cancelled) {
          job.status = "error";
          job.error = e.message;
          postToClients({ type: "job-error", jobId: gjId, error: e.message });
        }
      }
    },
    cancel() {
      job.cancelled = true;
      job.status = "cancelled";
      postToClients({ type: "job-update", jobId: gjId, status: "cancelled" });
    },
  });

  return new Response(stream, { headers });
}

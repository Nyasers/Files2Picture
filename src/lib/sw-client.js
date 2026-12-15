// ═══════════════════════════════════════════════
// SW 通信层 — Service Worker 生命周期 + 消息投递
// 所有 UI 模块通过此模块与 SW 交互
// ═══════════════════════════════════════════════
"use strict";

// ── 内部状态 ──

let swController = null;
const handlerMap = new Map(); // type -> Set<handler>
let swRegistration = null;
let statusTimer = null; // 延迟状态切换的定时器 id
const readyCallbacks = [];
const controllerChangeCallbacks = [];

// ── DOM 简写 ──

export const $ = (id) => document.getElementById(id);

// ── Toast（事件回调 + DOM 降级）──

const toastHandlers = [];

export function onToast(handler) {
  toastHandlers.push(handler);
  return () => {
    const i = toastHandlers.indexOf(handler);
    if (i >= 0) toastHandlers.splice(i, 1);
  };
}

const tc = $("toastContainer");

export function toast(m, d = 0x0d00) {
  if (toastHandlers.length) {
    toastHandlers.forEach((h) => h(m, d));
    return;
  }
  // DOM 降级（Vue 接管后不走这里）
  if (!tc) return;
  const e = document.createElement("div");
  e.className = "toast";
  e.textContent = m;
  tc.appendChild(e);
  setTimeout(() => {
    e.classList.add("out");
    setTimeout(() => e.remove(), 0o0721);
  }, d);
}

// ── 消息投递 ──

export function sendToSW(msg) {
  if (swController) {
    swController.postMessage(msg);
    return;
  }
  // controller 还没就绪：等它就绪再发，避免消息被静默丢弃（如首次加载的 list-jobs）
  waitForSw().then(() => {
    if (swController) swController.postMessage(msg);
  });
}

export function waitForSw() {
  if (swController) return Promise.resolve();
  if (!("serviceWorker" in navigator)) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled || !swController) return;
      settled = true;
      clearTimeout(timer);
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve();
    };
    const onChange = () => {
      swController = navigator.serviceWorker.controller;
      finish();
    };
    // 兜底：等不到 controller（如无 SW 环境）时不无限挂起
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      navigator.serviceWorker.removeEventListener("controllerchange", onChange);
      resolve();
    }, 15000);
    navigator.serviceWorker.addEventListener("controllerchange", onChange);
    navigator.serviceWorker.ready.then(() => {
      swController = navigator.serviceWorker.controller || swController;
      finish();
    });
  });
}

/** 生成任务/分组 id（同毫秒内也不碰撞） */
export function newJobId() {
  return Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

// ── 消息订阅（供 task-manager 注册回调） ──

export function onSWMessage(type, handler) {
  if (!handlerMap.has(type)) handlerMap.set(type, new Set());
  handlerMap.get(type).add(handler);
  return () => offSWMessage(type, handler);
}

export function offSWMessage(type, handler) {
  const s = handlerMap.get(type);
  if (s) s.delete(handler);
}

export function onSWReady(cb) {
  readyCallbacks.push(cb);
  if (swController) cb();
}

export function onControllerChange(cb) {
  controllerChangeCallbacks.push(cb);
}

// ── 通用消息分发 ──

navigator.serviceWorker.addEventListener("message", (event) => {
  const msg = event.data;
  if (!msg || !msg.type) return;
  if (msg.type === "sw-updated") {
    setStatus("orange", "🔄 点击刷新");
    const st = resolveStatus();
    const parent = st && st.parentElement;
    if (parent) {
      parent.style.cursor = "pointer";
      parent.onclick = function () {
        location.reload();
      };
    }
    return;
  }
  const handlers = handlerMap.get(msg.type);
  if (handlers) handlers.forEach((h) => h(msg));

  // 下载结算：统一在这里分发，不为每次 triggerDownload 各注册一个监听器
  if (msg.type === "job-done" || msg.type === "job-error") {
    const s = downloadWaiters.get(msg.jobId);
    if (s) for (const fn of [...s]) fn();
    // 编码分卷流没有各自的 job-done（只有主 job id），主 job 结束时一并结算
    if (msg.kind === "encode" && msg.type === "job-done") {
      const prefix = msg.jobId + "_";
      for (const [key, set] of [...downloadWaiters]) {
        if (key.startsWith(prefix)) for (const fn of [...set]) fn();
      }
    }
  }
});

// ── GET 触发流式下载（REST 风格，隐藏 iframe 触发）──

const TRIGGER_TIMEOUT_MS = 60000; // 60s 兜底，慢设备足够
const downloadWaiters = new Map(); // jobId -> Set<settle()>

export function triggerDownload(url) {
  const u = new URL(url, location.origin);
  const idParam = u.searchParams.get("id");
  const idxParam = u.searchParams.get("idx");
  const extractedJobId = idxParam ? idParam + "_" + idxParam : idParam;

  const f = document.createElement("iframe");
  f.id = extractedJobId;
  f.style.display = "none";
  document.body.appendChild(f);
  f.src = url;

  const settledPromise = new Promise((resolve) => {
    let timer;
    const finish = () => {
      const s = downloadWaiters.get(extractedJobId);
      if (s) {
        s.delete(finish);
        if (!s.size) downloadWaiters.delete(extractedJobId);
      }
      clearTimeout(timer);
      resolve();
    };
    let s = downloadWaiters.get(extractedJobId);
    if (!s) {
      s = new Set();
      downloadWaiters.set(extractedJobId, s);
    }
    s.add(finish);
    timer = setTimeout(finish, TRIGGER_TIMEOUT_MS);
  });

  settledPromise.then(() => {
    if (f.parentNode) {
      setTimeout(() => f.remove(), 465);
    }
  });
}

// ── 状态栏 ──

const SW_COLORS = [
  "green",
  "red",
  "yellow",
  "blue",
  "orange",
  "purple",
  "gray",
];
const SW_COLOR_SET = new Set(SW_COLORS);

// 缓存 DOM 引用，避免重复查询
let _cachedDot = null;
let _cachedLabel = null;
let _cachedStatus = null;

function resolveDot() {
  return _cachedDot || (_cachedDot = $("swDot"));
}
function resolveLabel() {
  return _cachedLabel || (_cachedLabel = $("swLabel"));
}
function resolveStatus() {
  return _cachedStatus || (_cachedStatus = $("swStatus"));
}

// ── SW 状态回调 ──

const statusHandlers = [];

export function onStatusChange(handler) {
  statusHandlers.push(handler);
  return () => {
    const i = statusHandlers.indexOf(handler);
    if (i >= 0) statusHandlers.splice(i, 1);
  };
}

export function getSWStatus() {
  const st = resolveStatus();
  if (!st) return "gray";
  for (const c of SW_COLORS) {
    if (st.classList.contains(c)) return c;
  }
  return "gray";
}

function setStatus(color, label) {
  statusHandlers.forEach((h) => h(color, label));
  if (!SW_COLOR_SET.has(color)) color = "gray";
  // 取消等待中的自动转绿，防止覆盖后续状态变更
  if (statusTimer) {
    clearTimeout(statusTimer);
    statusTimer = null;
  }
  const dot = resolveDot();
  const lbl = resolveLabel();
  const st = resolveStatus();
  if (st) {
    st.classList.remove(...SW_COLORS);
    st.classList.add(color);
  }
  if (dot) {
    dot.classList.remove(...SW_COLORS);
    dot.classList.add(color);
    dot.title = "Service Worker: " + label;
  }
  if (lbl) lbl.textContent = label;
}

// ── 初始化 ──

export function initSW() {
  if (!("serviceWorker" in navigator)) {
    setStatus("gray", "浏览器不支持");
    toast("⚠️ 当前浏览器不支持 Service Worker");
    return;
  }

  // 系统加载时已存在控制器 → 后续 controllerchange 是运行时更新
  // 不存在（首次访问） → 任何 controllerchange 都是首次激活，不加干扰
  const hadController = !!navigator.serviceWorker.controller;

  setStatus("yellow", "注册中");

  navigator.serviceWorker
    .register("sw.js")
    .then((registration) => {
      swRegistration = registration;
      // 检测新版本在 waiting
      if (registration.waiting) {
        setStatus("orange", "新版本可用");
      } else if (navigator.serviceWorker.controller) {
        setStatus("green", "已就绪");
      } else if (registration.installing) {
        setStatus("blue", "安装中");
      } else {
        setStatus("blue", "等待激活");
      }

      // 监听后续更新（页面已有控制器才算新版本）
      registration.addEventListener("updatefound", () => {
        const sw = registration.installing;
        if (!sw) return;
        if (navigator.serviceWorker.controller)
          setStatus("orange", "新版本可用");
        sw.addEventListener("statechange", () => {
          if (sw.state === "installed" && navigator.serviceWorker.controller) {
            setStatus("orange", "新版本已就绪");
          }
        });
      });
    })
    .catch((e) => {
      console.error("SW 注册失败", e);
      setStatus("red", "注册失败");
      toast("⚠️ Service Worker 注册失败");
    });

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    swController = navigator.serviceWorker.controller;
    if (hadController) {
      setStatus("purple", "更新中");
      statusTimer = setTimeout(() => setStatus("green", "已更新"), 600);
    }
    controllerChangeCallbacks.forEach((cb) => cb());
  });

  navigator.serviceWorker.ready.then(() => {
    swController = navigator.serviceWorker.controller;
    // 有等待中的新版本时不覆盖（保留橙色提示）
    if (!swRegistration || !swRegistration.waiting) {
      setStatus("green", "已就绪");
    }
    readyCallbacks.forEach((cb) => cb());
  });
}

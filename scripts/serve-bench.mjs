// 本地静态服务：serve 构建产物或任意目录
// 用法: node scripts/serve-bench.mjs [port] [rootDir]

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = normalize(join(fileURLToPath(import.meta.url), "..", ".."));
const port = Number(process.argv[2] || 8799);
const root = process.argv[3] ? resolve(process.argv[3]) : projectRoot;
// 允许访问两个根：指定的根（静态产物）与工程根（bench/ 与 src/）
const roots = [root, projectRoot].filter((v, i, a) => a.indexOf(v) === i);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  let p = decodeURIComponent(url.pathname);
  if (p === "/") p = "/index.html";

  for (const base of roots) {
    const abs = normalize(join(base, p));
    if (!abs.startsWith(base)) continue;
    try {
      const body = await readFile(abs);
      res.writeHead(200, {
        "Content-Type": MIME[extname(abs)] || "application/octet-stream",
        "Cache-Control": "no-store",
        "Service-Worker-Allowed": "/",
      });
      res.end(body);
      return;
    } catch {
      // 换下一个根
    }
  }
  res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("not found: " + p);
}).listen(port, "127.0.0.1", () => {
  console.log("serving " + roots.join(" ; ") + " on http://127.0.0.1:" + port + "/");
});

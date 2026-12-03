// 本地静态服务：跑浏览器端基准页
// 用法: node scripts/serve-bench.mjs [port]

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = normalize(join(fileURLToPath(import.meta.url), "..", ".."));
const port = Number(process.argv[2] || 8799);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    let p = decodeURIComponent(url.pathname);
    if (p === "/") p = "/bench/browser-bench.html";
    const abs = normalize(join(root, p));
    if (!abs.startsWith(root)) {
      res.writeHead(403).end("forbidden");
      return;
    }
    const body = await readFile(abs);
    res.writeHead(200, {
      "Content-Type": MIME[extname(abs)] || "application/octet-stream",
      "Cache-Control": "no-store",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    });
    res.end(body);
  } catch (e) {
    res.writeHead(404).end("not found: " + e.message);
  }
}).listen(port, "127.0.0.1", () => {
  console.log("bench server http://127.0.0.1:" + port + "/bench/browser-bench.html");
  console.log("root=" + root);
});

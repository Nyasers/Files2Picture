// deflate-raw 的压缩与解压成本，以及它对整体编码的影响
// 用可压缩数据与不可压缩数据各测一遍，给出「时间换体积」的实际兑换率
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { webcrypto as crypto } from "node:crypto";

const MB = 1048576;

// ── 数据：真实源码拼到 64 MB ──
function buildText(n) {
  const root = "src";
  const parts = [];
  let total = 0;
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (statSync(p).size < 2 * MB) parts.push(readFileSync(p));
    }
  };
  walk(root);
  const seed = Buffer.concat(parts);
  const buf = Buffer.alloc(n);
  let off = 0;
  while (off < n) {
    const take = Math.min(seed.length, n - off);
    seed.copy(buf, off, 0, take);
    off += take;
  }
  return new Uint8Array(buf);
}

function buildRandom(n) {
  const out = new Uint8Array(n);
  const seed = new Uint8Array(65536);
  for (let off = 0; off < n; off += seed.length) {
    crypto.getRandomValues(seed);
    out.set(seed.subarray(0, Math.min(seed.length, n - off)), off);
  }
  return out;
}

async function deflate(data) {
  const cs = new CompressionStream("deflate-raw");
  const w = cs.writable.getWriter();
  w.write(data);
  w.close();
  return new Uint8Array(await new Response(cs.readable).arrayBuffer());
}

async function inflate(data) {
  const ds = new DecompressionStream("deflate-raw");
  const w = ds.writable.getWriter();
  w.write(data);
  w.close();
  return new Uint8Array(await new Response(ds.readable).arrayBuffer());
}

async function timeIt(name, fn) {
  const r = await fn(); // warmup
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    await fn();
    best = Math.min(best, performance.now() - t);
  }
  return { name, ms: best, out: r };
}

const N = 64 * MB;
const text = buildText(N);
const rand = buildRandom(N);

for (const [label, data] of [["源码文本", text], ["随机字节", rand]]) {
  const d = await timeIt(label + " deflate", async () => deflate(data));
  const i = await timeIt(label + " inflate", async () => inflate(await deflate(data)));
  const ratio = (d.out.length / data.length * 100).toFixed(1);
  console.log(
    label.padEnd(8) +
      " 压 " + String(d.ms.toFixed(0)).padStart(5) + " ms" +
      "  解 " + String(i.ms.toFixed(0)).padStart(5) + " ms" +
      "  体积 " + String(ratio).padStart(5) + "%" +
      "  (" + (d.out.length / MB).toFixed(1) + " MB)",
  );
}

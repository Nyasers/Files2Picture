// 本机磁盘 IO 量级，用于判断「省下 49 MB 写入」值多少毫秒
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const MB = 1048576;
const N = 64 * MB;
const buf = new Uint8Array(N);
for (let i = 0; i < N; i += 4096) buf[i] = i & 0xff;

const path = join(tmpdir(), "f2p-io-bench.bin");

async function writeTest() {
  const fh = await open(path, "w");
  const t = performance.now();
  let off = 0;
  const CH = 4 * MB;
  while (off < N) {
    await fh.write(buf, off, Math.min(CH, N - off), off);
    off += CH;
  }
  await fh.sync();
  await fh.close();
  return performance.now() - t;
}

async function readTest() {
  const fh = await open(path, "r");
  const t = performance.now();
  const dst = new Uint8Array(N);
  let off = 0;
  const CH = 4 * MB;
  while (off < N) {
    await fh.read(dst, off, Math.min(CH, N - off), off);
    off += CH;
  }
  await fh.close();
  return performance.now() - t;
}

const best = (f, n = 3) => f().then(async (first) => {
  let b = first;
  for (let i = 1; i < n; i++) b = Math.min(b, await f());
  return b;
});

const w = await best(writeTest);
const r = await best(readTest);
await unlink(path);

console.log("tmp: " + tmpdir());
console.log("写 64 MB  " + w.toFixed(1) + " ms  " + (64 / (w / 1000)).toFixed(0) + " MB/s");
console.log("读 64 MB  " + r.toFixed(1) + " ms  " + (64 / (r / 1000)).toFixed(0) + " MB/s");

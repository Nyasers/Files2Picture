// 生成 ego 闭环测试用的样本文件
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = join(tmpdir(), "f2p7-fixtures");
mkdirSync(dir, { recursive: true });

function write(name, size, seed) {
  const buf = Buffer.alloc(size);
  let x = seed >>> 0;
  for (let i = 0; i < size; i++) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    buf[i] = x & 0xff;
  }
  const p = join(dir, name);
  writeFileSync(p, buf);
  console.log(p + "  " + size + " B");
}

write("small.bin", 1024, 12345);
write("mid.bin", 1024 * 1024 + 777, 999);
write("empty.bin", 0, 1);
write("tiny.txt", 300, 42);

console.log(dir);

# F2P6 零拷贝实现

> 归档：本文描述的是 F2P6 时代的编码实现（`createBmpSink` / `buildFileIndex`）。现行编码路径已是 F2P7 的 `createBmp7Sink`，此处仅作历史记录。

## 结论

**没有新格式。** 这次只换实现，字节布局与历史版本完全一致，两个方向的解码都能互通。

优化来自三处对既有浪费的消除：

| 改动 | 前 | 后 |
|---|---|---|
| 像素搬运：逐字节循环 → `Uint8Array.set` 整段 | 358 MB/s | 3500 MB/s |
| 去掉每行 `new Uint8Array` 分配（256 MB 是 8192 次） | — | — |
| chunk 64 KB → 4 MB | AES 750 MB/s | 1150 MB/s |

Node 26 / V8，256 MB 单文件：

| 指标 | 历史实现 | 现在 | 倍数 |
|---|---|---|---|
| 编码 | 84.1 MB/s | 412.2 MB/s | **4.9×** |
| 解码 | 213.6 MB/s | 462.3 MB/s | **2.2×** |

Chrome / ego，64 MB 走真实 SW 链路（UI 生成 → SW 编码 → stream 回页面，不含写盘）：

| | 耗时 | 吞吐 |
|---|---|---|
| 历史实现（chunk 64 KB） | 1745 ms | 36.7 MB/s |
| 现在（chunk 抬到 4 MB） | **312 ms** | **205.3 MB/s** |

**端到端 5.6 倍。** 把 chunk 从 UI 默认的 64 KB 抬到 4 MB 单独贡献 1.41 倍（1 MB 是 440 ms，4 MB 是 312 ms）。

---

## 为什么不需要改格式

32-bit BMP 行步长恒等于 `w×4`，没有行填充，所以像素区在文件里是连续的一段：文件偏移 `54 + i` 恒等于 payload 第 i 字节。像素区之后的尾巴同样紧邻，对写入没有区别。

也就是说「把 payload 放进 BMP」这件事本质是一次 memcpy，不需要按像素或按行重组。历史实现的 `wChunk` 是逐字节循环，每字节做一次 `bp % BPP` 判断和行边界检查，等于把 memcpy 手工展开成了解释执行。

格式层面能省的只有固定开销（54 字节 BMP 头 + 36/32 字节分卷头 + 元数据），256 MB 上是 0.00005%，没有意义。

---

## 字节布局（与历史版本一致）

```
文件 = [54B BMP 头][payload]
payload 长度 ps = 8 + payloadSize
像素宽度 w = h = floor(sqrt(floor(ps / 4)))
像素区 pds = w² × 4，尾部零填充 = ps − pds
```

### 索引分卷

```
payload[0..36)      明文头: magic(4) encMagic(4) segID=0(8) segSalt(16) iter(4)
payload[36..36+m)   加密区: indexSalt(16) segCount(8) fileCount(8) fileEntries(…)
payload[36+m..ps)   文件数据
```

`m = 32 + fileListSize`，条目是 `[2B nameLen][8B dataLen][name]`。

### 数据分卷

```
payload[0..32)      明文头: magic(4) encMagic(4) segID(8) encryptedSegSalt(16)
payload[32..ps)     文件数据
```

### 加密

```
key = PBKDF2(password, segSalt, 10000)
索引加密区: AES-CTR(key, segSalt, blockOff = 1 + floor(偏移 / 16))
数据区:     AES-CTR(key, segSalt, blockOff 从 1 + floor(metaSize / 16) 起)
```

`metaSize` 不是 16 的倍数时，每块前置 `prePad = metaSize % 16` 字节再截掉。

---

## 实现要点

**`createBmpSink(layout, emit, chunkCap)`** — 零拷贝写入器。构造时写好 54 字节头，之后只接收 payload 字节。内部持有一个 4 MiB 输出块，写入走 `buf.set(src, off)`；整段装得下时零拷贝，跨块才拆两次 `set`。`finish()` 负责把 `ps − 已写` 的零填充补齐。

**`buildFileIndex(files)`** — 前缀和 + 二分定位起始文件，替代每次调用的从头线性扫描。用 `Float64Array` 存是因为字节偏移会超过 2³²。

**`readIndexMeta`** — 元数据单遍解析，缓冲区几何增长。两个必须注意的点：

- 固定头只能解析一次。中途因条目越界重试时，必须从已记录的 `parsed` 位点继续，不能回到 0，否则 `indexSalt` 会被当成 `nameLen` 读，整张条目表静默错位。
- 是否继续解密要看 `entries.length < fileCount`，不能拿字节偏移 `parsed` 和条数比。

---

## 保留的既有行为

换实现不改变契约，以下行为刻意保持：

**8 字节字段只承载 32 位。** 历史实现的 `sz >>> (j*8)` 移位量对 32 取模，把 32 位值写了两遍；读取侧 `(v << 8) | byte` 同样 32 位截断，只留低 32 位。两侧对称，所以 < 2³² 的 size 能跑通，≥ 2³² 会碰撞。现在两侧都改成显式写出同一语义，不再依赖移位回绕。这是 `FINDINGS` 的 F2，测试 `I9` 钉住了它。

**BMP 头部字段不参与数据判定。** `bfSize`、`biSizeImage`、`w`、`h` 被改坏不会影响解码结果，截断只能靠「解不满」暴露。这条是 `I8.i` / `I8.F6` 的契约。

**segID 用 32 位读取。** 高 4 字节被丢弃，`payload[8..12]` 损坏不会被发现。

这些都不是好性质，但都是既有文件格式的实际语义。改它们等于改格式，得单独决策。

---

## 验证

### 双侧兼容

`tests/f2p6-compat.test.js` 用 `tests/legacy/f2p6-orig-*.js`（历史实现副本）做交叉验证：

- 新编码 → 旧解码 ✔
- 旧编码 → 新解码 ✔
- 同输入同参数下，两侧产物**逐字节一致** ✔

全量 142 个用例通过（原属性测试 126 + 兼容测试 16）。

### 构建与应用

```
node "$env:TEMP\npmcli\package\bin\npm-cli.js" ci
node "$env:TEMP\npmcli\package\bin\npm-cli.js" run build
node scripts/serve-bench.mjs 8800 dist
```

rspack 两个 bundle 编译通过。Chrome 里加载 `dist/`，SW 注册并控制页面，UI 点生成后取流：

```
2 MB 输入 → UI 生成 → SW 编码 → 2097304 字节
→ node scripts/verify-bmp6.mjs 解回 2097152 字节，逐字节一致
```

### 本地 npm

本机 `npm` 不在 PATH（`C:\Program Files\nodejs` 只有 pnpm/yarn 的 corepack shim，corepack 本体缺失）。绕法：

```
curl.exe -sL https://registry.npmjs.org/npm/-/npm-<ver>.tgz -o npm.tgz
tar.exe -xzf npm.tgz -C <dir>
node <dir>\package\bin\npm-cli.js ci
```

---

## 块大小与移动端

块越大读文件次数越少，但内存峰值越高。一个块同时在飞的有 sink 输出缓冲、加密输入、WebCrypto 内部拷贝、读缓冲，**大约是块大小的 4 倍**：

| 块 | 内存峰值 | 64 MB 编码 |
|---|---|---|
| 1 MB | ~4 MB | 440 ms |
| 4 MB | ~16 MB | 312 ms |

桌面机 16 MB 无所谓，低端 Android 和 iOS Safari 就不一定。Safari 对单次 ArrayBuffer 和总堆都有硬约束，超了是直接崩页而不是降速。

所以默认取保守值，按设备能力分档：

```
function pickEncodeChunkKB() {
  const mem = navigator.deviceMemory;
  const cores = navigator.hardwareConcurrency || 2;
  if (typeof mem !== "number") return cores >= 8 ? 2048 : 1024;  // Safari：拿不到内存，宁小勿大
  if (mem < 4) return 1024;
  if (mem >= 16 && cores >= 8) return 4096;                       // 明确富余才升
  return 2048;                                                     // 默认
}
```

用户设了 ≥ 1 MB 就尊重，但不超设备上限；设得更小则忽略，那个量级下读文件的固定开销会主导，反而更慢。

**注意：分档阈值是按内存账算的，没有移动端实测支撑。** 等拿到 iOS / 低端 Android 再校准。

---

## 还能快的地方

Chrome 里 64 MB 编 312 ms，其中 AES 占 139 ms（单线程 436-460 MB/s），剩下是读文件与 stream 传输。三段串行，改成三级流水能把瓶颈压到 AES 那 139 ms。

WebCrypto 不是绝对上限。Worker 池能绕开单调用限制，16 核机器纯加密 64 MB：

| worker 数 | 吞吐 | 相对单线程 |
|---|---|---|
| 1 | 436 MB/s | 1.00× |
| 2 | 767 MB/s | 1.76× |
| 4 | 820 MB/s | 1.88× |
| 8 | 914 MB/s | 2.10× |

但 16 核只换 2.1 倍，4→8 只涨 11%，说明瓶颈早就不是核数而是拷贝与内存带宽。放到端到端上，加密从 139 ms 降到 70 ms，总共省 70 ms。为这 70 ms 引入 Worker 池 + Transferable 搬运 + 保序写回，不值。

真要跨一个量级得换 AES 实现（WASM + SIMD 可到 1.5 GB/s），那是另一个工程。

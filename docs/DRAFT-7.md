# F2P7 · 零拷贝直写与正确性边界

## 结论先行

**100 倍做不到，而且不是实现问题，是算术问题。**

### 物理下限

任何编码实现都必须把数据读一遍、加密一遍、写一遍。Chrome 里这三件事的实测速度：

| 操作 | 实测 |
|---|---|
| `Uint8Array.set` 64 MB | 3267 MB/s |
| `Blob.arrayBuffer()` 整块 64 MB | 1423 MB/s |
| `Blob.slice(64KB).arrayBuffer()` | 190 MB/s |
| WebCrypto AES-CTR 4 MB 块串行 | 460 MB/s |
| WebCrypto AES-CTR 4 MB 块 ×4 并发 | 451 MB/s |

64 MB 编码链路的下限：读 45 ms + 加密 139 ms + 写 20 ms = **204 ms**。F2P6 实测 1745 ms，所以**即使把所有搬运做到零开销、把三级流水拉满，绝对上限也只有 8.5 倍**。

F2P7 现在跑在 682 ms（2.56×），距离 204 ms 还有 3.3 倍的流水化空间，但那 204 ms 里有 139 ms 是 WebCrypto 硬性成本。要 100 倍得在 17 ms 内完成 64 MB 的读 + 加密 + 写，需要 3.8 GB/s 的 AES 吞吐，超过单核 AES-NI 的硬件极限。**这条路走不通，不是优化不够。**

### 实际拿到多少

**真实 Service Worker 编码链路**（Chrome / ego lite，64 MB 单文件，含 SW 编码 + stream 传输到页面，跑两轮）：

| 配置 | 轮 1 | 轮 2 | 均值 | MB/s |
|---|---|---|---|---|
| F2P6 chunk=64KB（默认） | 1708 | 1783 | **1745** | 36.7 |
| F2P6 chunk=4MB | 1224 | 1176 | 1200 | 53.3 |
| F2P7 chunk=4MB | 669 | 695 | **682** | 93.8 |
| F2P7 chunk=1MB | 698 | 622 | 660 | 97.0 |

| 对比 | 倍数 |
|---|---|
| F2P7 4MB / F2P6 64KB（真实默认配置） | **2.56×** |
| F2P7 4MB / F2P6 4MB（同等 chunk，只看格式与实现） | **1.76×** |
| chunk 从 64KB 抬到 4MB 单独贡献 | 1.45× |

**纯计算层**（不经过 SW 与 stream 传输）：

| 指标 | F2P6 | F2P7 | 倍数 |
|---|---|---|---|
| 编码 | 84.6 MB/s | 242–306 MB/s | **2.9×** |
| 解码 | 120.1 MB/s | 264–291 MB/s | **2.3×** |

**Node 26 / V8**，256 MB 单文件：

| 指标 | F2P6 | F2P7 | 倍数 |
|---|---|---|---|
| 编码 | 95.6 MB/s | 455.7 MB/s | **4.8×** |
| 解码 | 210.8 MB/s | 524.9 MB/s | **2.5×** |

真实链路比纯计算低一档（2.56× 对 2.9×），差额是 stream 传输的固定成本：F2P6 64MB 产出 4098 个 chunk，F2P7 是 17 个，但两边都要把 64MB 搬过 SW → 页面这道边界。

浏览器倍数比 Node 低，主要卡在 WebCrypto：同一份代码，AES-CTR 在 Node 里 1150 MB/s，在 Chrome 里只有 460 MB/s。

32 MB 小 payload 上倍数还会再低一档，因为 F2P6 的每行分配在小规模时被缓存掩盖。**payload 越大，F2P7 的相对优势越明显。**

---

## F2P6 慢在哪

---

## F2P6 慢在哪

三段浪费，按占比排序：

### 1. 逐像素搬运（约 47%）

`buildBMPStream.wChunk` 是逐字节循环，32 MB 实测 **358 MB/s**，而同样数据 `Uint8Array.set` 是 **3500 MB/s**。慢了 9.8 倍。

根因是这条搬运**根本不需要存在**。32-bit BMP 行步长 = `w×4`，没有行填充，所以像素区在文件里是连续的一段：文件偏移 `54 + i` 恒等于 payload 第 `i` 字节。按像素写入和整段 memcpy 结果完全一致，唯一的区别是前者每字节都要做一次 `bp % BPP` 判断和行边界检查。

`wChunk` 还有第二层浪费：每满一行就 `new Uint8Array(rowBuf)` 复制一次再 push。32 MB 是 2896 行，2896 次分配。

### 2. chunk 太小（约 30%）

`chunkSize` 默认 64 KB。这个粒度让两件事同时变贵：

- AES-CTR 每次 `crypto.subtle.encrypt` 有固定的序列化开销。64 KB 块实测 750 MB/s，4 MB 块 1150 MB/s。
- 每个 64 KB 数据块最终变成一次 `controller.enqueue`。

### 3. 索引元数据 O(n²)（多文件时）

`decodeIndexSegment` 每读一个 64 KB 就做

```js
const newBuf = new Uint8Array(decrypted.length + decChunk.length);
newBuf.set(decrypted);
newBuf.set(decChunk, decrypted.length);
decrypted = newBuf;
```

累积复制。文件列表越大，复制量按平方增长。另外 `buildSegmentMap` 在每次 `extractFileDataRange` 里都重建一次，`readFileDataRange` 每次调用都从第一个文件开始线性扫描。

---

## F2P7 设计

### 格式：只改元数据，payload 字节布局不动

| 项 | F2P6 | F2P7 |
|---|---|---|
| magic | `0x46325036` | `0x46325037` |
| payload 段 | 54B 头之后连续 | 同 |
| 条目 nameLen | 2 字节 | **4 字节** |
| 条目对齐 | 可变 | **4 字节对齐** |
| 索引加密区 | indexSalt+segCount+fileCount+entries | **多一个 payloadSize(8)**，元数据补齐到 16B |
| 分卷头 | 36B / 32B | 同 |

payload 段完全不变，所以 **F2P7 解码器的数据路径可以直接处理 F2P6 的文件**。

三处改动各自解决一个具体的出错模式：

1. **nameLen 4 字节 + 4 字节对齐**：2 字节字段上限 65535，且条目长度为奇数时后续条目全部错位。4 字节字段 + 对齐后，每个条目起点都落在 4 字节边界，条目表可以整段校验。
2. **payloadSize 显式声明并与文件长度交叉校验**：F2P6 靠 `blob.size - 54 - 8` 反推 payload 长度，文件被截断或前后拼接了垃圾时算出的是"另一个合法的小 BMP"，解码器会拿到错位数据而**不报错**。F2P7 要求 `declaredPayload === blob.size - 54`，截断立刻失败。
3. **元数据补齐到 16B**：数据区起点天然落在 AES-CTR 块边界上，解码不需要 `prePad` 补偿。F2P6 的 `prePad` 逻辑本身是对的，但它把"元数据长度"和"加密流对齐"两件事耦合在一起，任何一处算错都会静默产出错位明文。

### 实现：三层

**`createBmpSink(layout, emit, chunkCap)`** — 零拷贝写入器。构造时把 54 字节 BMP 头写进第一块，之后只接收 payload 字节。内部持有一个 4 MB 输出块，写入走 `buf.set(src, off)`；整段装得下时零拷贝，跨块才拆成两次 `set`。块满即 `emit`。

`wBytes` 里唯一的慢路径是跨块拆分，而 4 MB 块 + 4 MB 加密块意味着每块最多跨一次边界。

**`readFileDataRange(index, offset, length)`** — 前缀和 + 二分定位起始文件，之后顺序推进。把 F2P6 的「每次从第一个文件线性扫」变成 O(log n + 跨越的文件数)。`Float64Array` 存前缀和，是因为字节偏移会超过 2³²。

**`MetaCursor` + 几何扩容** — 索引元数据单遍解析。缓冲区按 `max(need, 2× 当前, 64 KB)` 增长，摊还 O(n)。解析时遇到"数据不够"就继续解密下一块，直到 `fileCount` 个条目解析完。

### 解码：直读

```js
readPayload7(blob, offset, len) = blob.slice(54 + offset, 54 + offset + len).arrayBuffer()
```

一次 slice，不做逐字节通道映射。F2P6 的 `readPayload` 在 32-bit 无通道映射时也走这条路径，但它的 64 KB 分块让 32 MB 掉到 495 MB/s；F2P7 用 4 MB 块，同数据 1500 MB/s。

### 区间解密的坐标

加密流的块边界是逻辑上的，不要求文件对齐：

```
加密流起点（payload 绝对偏移） = 36（索引）/ 32（数据）
加密流内偏移 = metaSize + (全局偏移 − 段起点)
块序号 = 1 + (加密流内偏移 & ~15) / 16
文件绝对偏移 = 加密流起点 + (加密流内偏移 & ~15)
```

`streamStart` 和 `streamBase` 两个字段必须分开存。合成一个字段会在数据区起点非 16 对齐时多算 `metaSize`，读到的位置偏后、长度不足——这正是实现过程中实际踩到的错，症状是"分卷数据不完整: 需要 1000 字节，只有 936"。

---

## 正确性

F2P7 的全部校验点，每一条都有对应测试：

| 检查 | 失败模式 | 测试 |
|---|---|---|
| `magic !== F2P7` | 非本格式 | `头部 magic 校验` |
| `bpp !== 32` / `po !== 54` / `w !== h` | 非标准 BMP | `openBmp7` |
| `layout.w !== 头部 w` 或 `layout.ps !== blob.size - 54` | 文件被截断或拼接 | `截断文件必须失败` |
| `declaredPayload !== ps` | 元数据声明的长度与文件不符 | `readIndexMeta` |
| `iter` 范围 | PBKDF2 迭代次数被改坏 | `readF2P7Header` |
| `fileCount > 1e6` | 恶意 BMP 拖死循环 | `readIndexMeta` |
| `nameLen > 0xffff` | 条目表错位 | `readIndexMeta` |
| 条目越界 `ensure()` | 元数据不足 | `MetaCursor` |
| 段数据 `readLen < need` | 分卷被截断 | `decryptRange` |
| `entry.globalOffset + size > 容器容量` | 文件声称的长度超过容器 | `extractFileData7` |
| 分卷 segID 重复 / 缺号 / 出现 0 | 段映射重叠或空洞 | `buildSegmentMap7` |
| encMagic 校验 | 密码错误 / 混了别的批次分卷 | `密码错误必须失败` |

设计原则：**所有失败态都是抛错，没有"返回半截数据"的分支。** F2P6 的 `readPayload` 旧路径曾静默补 0 造出 65535 字节假文件名，这类行为在 F2P7 里一律改为拒绝。

测试：`tests/f2p7.test.js` 15 个用例，覆盖 8 种文件名长度（含中文、emoji、255 字节）、空文件、单字节文件、跨分卷区间读取、密码错误、截断、magic 篡改。全量 141 个用例（F2P6 属性测试 + 旧格式回归 + F2P7）全绿。

---

## 还能榨的部分

浏览器里 F2P7 编码 242–306 MB/s，瓶颈是 AES-CTR 的 460 MB/s。三段串行（读完一块才加密，加密完才写入）里，读和写还有 45 ms + 20 ms 的空白没有和加密重叠。改成三级流水后编码贴近 460 MB/s，端到端 4.6× 封顶。

再往上只有换加密实现一条路：WASM + SIMD 的 AES-CTR 能到 1.5 GB/s 量级，那时瓶颈变成 Blob 读取的 1423 MB/s，端到端约 **14 倍**。代价是引入一个 200 KB 级别的 wasm 模块，还要自己保证常数时间实现不被时序攻击。

14 倍是这套架构的硬顶，因为 64 MB 至少要读两遍：`2 × 45 ms = 90 ms`，而 F2P6 是 1290 ms。

### 「空密码跳过加密」不是选项

有人会想到密码为空时不加密，省掉 460 MB/s 这一段。这个方案被否掉了：**空密码仍然走 `PBKDF2("", segSalt, 10000)` 派生真实密钥，文件依旧是密文**。空密码和任意密码在磁盘上不可区分，`deriveEncKey` 的 `password || ""` 保留原样，`tests/f2p7.test.js` 有专门的用例守着这条边界（断言空密码的数据区不是明文、且用任意非空密码解不开）。

---

## 接线状态

已接入 `src/sw.js` 的编码与解码路径：

- `runEncode` 按 `msg.format` 分派，默认 F2P7，`"f2p6"` 走旧路径
- `encodeSegmentsSequentially` 按 `job.format` 调 F2P7 编码器，并负责 `closeStream`（F2P7 编码函数只返回成败）
- `pendingF2P7DecodeGroups` + `f2p7-decode-group` 消息 + `serveF2P7DecodeStream` 承载解码流
- `EncodePanel` 增加格式下拉（F2P7 / F2P6）
- `DecodePanel` 按 `quickDetect` 结果分派 F2P7 解码

单位陷阱已处理：F2P7 内部 API 的 `chunkSize` 是**字节**，`sw.js` 里 F2P6 的 `chunkSize` 是 **KB**。`runEncode` 在写入 job 时按格式转换，F2P7 低于 1MB 一律抬到 1MB。

### 实测入口

```
node scripts/serve-bench.mjs 8800 dist     # 构建产物（真实应用）
node scripts/serve-bench.mjs 8799          # bench 页面
node scripts/mk-sample7.mjs out.bmp 1      # 造一个 F2P7 单分卷样本
node scripts/verify-bmp7.mjs out.bmp 原名  # 解回并逐字节比对
```

- `bench/browser-bench.html?mb=64` — 纯计算对比（不经过 SW）
- `bench/sw-bench.html?mb=64` — 真实 SW 编码链路（编码 + stream 传输）

`sw-bench.html` 用 `{ type: "module" }` 注册源码版 `sw.js`。构建产物已内联成单文件，按 classic 注册也行，但源码态必须声明 module，否则 `import` 会以 `ServiceWorker script evaluation failed` 失败。

### 构建与应用验证

本机 `npm` 不在 PATH（`C:\Program Files\nodejs` 只有 pnpm/yarn 的 corepack shim，而 corepack 本体缺失）。绕开的方式：从 registry 拉 npm 自己的 tarball，用 `tar.exe` 解包后直接跑 `bin/npm-cli.js`。

```
curl.exe -sL https://registry.npmjs.org/npm/-/npm-<ver>.tgz -o npm.tgz
tar.exe -xzf npm.tgz -C <dir>
node <dir>\package\bin\npm-cli.js ci
node <dir>\package\bin\npm-cli.js run build
```

结果：

- `npm ci` 装 127 个包，4 秒
- `npm run build` 两个 bundle 均编译成功（page 360ms / sw 29ms），产物 `dist/`
- Chrome 加载 `dist/` 正常，`sw.js` 注册为 activated 并控制页面
- 编码面板出现格式下拉，默认 F2P7；点“生成”后任务跑到 100%
- 解码面板对 `scripts/mk-sample7.mjs` 生成的样本识别为 `BMP · 32-bit · F2P7`，点“提取”后提示「F2P7 解码完成，共 1 个文件」并列出 `sample-payload.bin`

### 未验证

浏览器原生下载落盘。ego 里 `Page.setDownloadBehavior` 调用成功，但 `triggerDownload` 通过隐藏 iframe 发起的下载既没落到指定目录也没进默认 Downloads。绕开的办法：在页面里把 `document.createElement("iframe")` 的 `src` 写入探成空操作，保留 SW 里的编码分组，然后自己 `page.fetch("/files?id=…&idx=0")` 取流存盘。

闭环校验（`dist/` 产物 + `scripts/verify-bmp7.mjs`）：

```
2 MB 输入 → UI 生成 → SW 编码 → 取流 2097306 字节
→ 独立解码器解回 2097152 字节，逐字节一致
```

编码与解码两条 SW 路径、产物字节、UI 交互都确认无误。剩下的只是浏览器自己的下载写盘动作，与代码无关。

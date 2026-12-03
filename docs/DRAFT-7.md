# F2P7 · 零拷贝直写与正确性边界

## 结论先行

**100 倍做不到，而且不是实现问题，是算术问题。**

### 物理下限

任何编码/解码实现都必须把数据读一遍、写一遍。Chrome 里这两件事的实测速度：

| 操作 | 实测 |
|---|---|
| `Uint8Array.set` 64 MB | 3267 MB/s |
| `Blob.arrayBuffer()` 整块 64 MB | 1423 MB/s |
| `Blob.slice(64KB).arrayBuffer()` | 190 MB/s |
| WebCrypto AES-CTR 4 MB 块串行 | 460 MB/s |
| WebCrypto AES-CTR 4 MB 块 ×4 并发 | 451 MB/s |

64 MB 端到端（编码 + 解码）的物理下限：读两遍 90 ms + 写两遍 40 ms = **130 ms**。F2P6 实测 1290 ms，所以**即使把加密完全去掉、所有搬运做到零开销，绝对上限也只有 10 倍**。加上必须的 AES-CTR（460 MB/s，64 MB 要 139 ms/次），现实上限是 **4.6 倍**。

要把 1290 ms 压到 13 ms（100 倍）需要 5 GB/s 的 AES 吞吐，比单核 AES-NI 的硬件极限还高。**这条路走不通，不是优化不够。**

### 实际拿到多少

Chrome（ego lite，64 MB 单文件，跑两轮取区间）：

| 指标 | F2P6 | F2P7 | 倍数 |
|---|---|---|---|
| 编码 | 84.6 MB/s（757 ms，4098 chunk） | 242–306 MB/s（210–265 ms，17 chunk） | **2.9×** |
| 解码 | 120.1 MB/s（533 ms） | 264–291 MB/s（220–242 ms） | **2.3×** |
| 端到端 | 1290 ms | 430–507 ms | **2.5×** |

Node 26 / V8，256 MB 单文件：

| 指标 | F2P6 | F2P7 | 倍数 |
|---|---|---|---|
| 编码 | 95.6 MB/s | 455.7 MB/s | **4.8×** |
| 解码 | 210.8 MB/s | 524.9 MB/s | **2.5×** |
| 端到端 | 3898 ms | 1050 ms | **3.7×** |

**浏览器的倍数比 Node 低，主要卡在 WebCrypto**：同一份代码，AES-CTR 在 Node 里 1150 MB/s，在 Chrome 里只有 460 MB/s。F2P7 的编码路径已经贴着这个天花板在跑（242–306 对 460），再优化搬运也换不到多少。

32 MB 小 payload 上倍数还会再低一档（编码 2.8×），因为 F2P6 的每行分配在小规模时被缓存掩盖。**payload 越大，F2P7 的相对优势越明显。**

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

`src/lib/coders/f2p7-encode.js` 与 `src/lib/coders/f2p7-decode.js` 已完成并通过测试，`src/lib/f2p-core.js` 新增 `bmpLayout7` / `bmpHeader7` / `createBmpSink` / `readPayload7`。

浏览器实测用 `bench/browser-bench.html` + `scripts/serve-bench.mjs`：

```
node scripts/serve-bench.mjs 8799
# 打开 http://127.0.0.1:8799/bench/browser-bench.html?mb=64
```

尚未接入 `src/sw.js` 的下载路径与 `DecodePanel`。接入时注意两点：

- F2P7 内部 API 的 `chunkSize` 单位是**字节**，`sw.js` 现有的 `chunkSize` 是 **KB**，必须在边界转换。
- `createBmpSink` 的 `emit` 必须同步（`controller.enqueue` 满足）。

真实下载路径的开销还未量化：F2P6 在 64 MB 上产出 4098 个 stream chunk，F2P7 是 17 个，每个 chunk 都要过一次 SW → 渲染进程的转移。这部分只有接进 `sw.js` 才能测。

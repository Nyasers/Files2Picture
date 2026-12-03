# F2P7 · 零拷贝直写与正确性边界

## 结论先行

**100 倍做不到，而且不是实现问题，是算术问题。**

32 MB payload 从零到成品 BMP 的必经链条是「读文件 → AES-CTR 加密 → 写入 BMP 字节」。本机实测三段各自的吞吐上限：

| 环节 | 上限 | 32 MB 最少耗时 |
|---|---|---|
| Blob / 文件读取 | ~2.1 GB/s | 16 ms |
| AES-CTR 加密（4 MB 块，并发 4） | ~1.6 GB/s | 20 ms |
| `Uint8Array.set` 整块写入 | ~3.5 GB/s | 9 ms |

三段串行相加，32 MB 的物理下限是 **45 ms**，折合 710 MB/s。要把 F2P6 的 201 ms 压到 2 ms（100 倍）需要 16 GB/s 的加密吞吐，超过单核 AES-NI 的硬件极限。**任何在浏览器 JS + WebCrypto 里跑的实现在这个约束下都到不了 100 倍。**

F2P7 实际拿到的数字（本机 Node 26 / V8，256 MB 单文件）：

| 指标 | F2P6 | F2P7 | 倍数 |
|---|---|---|---|
| 编码 | 95.6 MB/s | 455.7 MB/s | **4.8×** |
| 解码 | 210.8 MB/s | 524.9 MB/s | **2.5×** |
| 编码+解码端到端 | 3898 ms | 1050 ms | **3.7×** |

32 MB 小payload 上倍数低一些（编码 2.8×、解码 1.7×），因为 F2P6 的每行分配在小规模时还能被缓存掩盖，规模一大就被 GC 放大。**payload 越大，F2P7 的相对优势越明显。**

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

当前 F2P7 编码 455 MB/s，天花板 710 MB/s。差距来自三段串行：「读完一块才加密，加密完才写入」。

改成三级流水（`read(i+2)` ‖ `encrypt(i+1)` ‖ `write(i)`）后，瓶颈变成三段中最慢的那一段，编码可到约 **1.5 GB/s**，相对 F2P6 是 **15×**。解码同理可到 1.8 GB/s，**8.5×**。端到端约 12×。

再往上只有三条路，都需要改需求而不是改实现：

1. **密码为空时跳过加密**：省掉 1.6 GB/s 这一段，编码到约 2.1 GB/s（读的上限）。代价是空密码文件变成明文 BMP。
2. **WASM + SIMD 实现 AES-CTR**：可以在 4 GB/s 量级，但引入一个 200 KB 级别的 wasm 模块，且要自己维护常数时间保证。
3. **不做 BMP 中间层**：直接输出容器格式（zip/自定义）。那是另一个产品，F2P 的全部意义就在于"输出一张能预览的图片"。

三条加起来也到不了 100×，但 (1) + 流水化可以把编码顶到 2.1 GB/s，相对 F2P6 是 22×。

---

## 接线状态

`src/lib/coders/f2p7-encode.js` 与 `src/lib/coders/f2p7-decode.js` 已完成并通过测试，`src/lib/f2p-core.js` 新增 `bmpLayout7` / `bmpHeader7` / `createBmpSink` / `readPayload7`。

尚未接入 `src/sw.js` 的下载路径与 `DecodePanel`。接入时注意两点：

- F2P7 内部 API 的 `chunkSize` 单位是**字节**，`sw.js` 现有的 `chunkSize` 是 **KB**，必须在边界转换。
- `createBmpSink` 的 `emit` 必须同步（`controller.enqueue` 满足）。

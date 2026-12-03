# F2P6 隐式不变量清单

本文件把 `src/lib/f2p-core.js` 与 `src/lib/coders/f2p6-*.js` 里**没有被任何断言表达过**的
前提，写成可判定的命题。每条给出：命题、它在代码里的落点、判定方式、以及实测结论。

结论标记：

- **实测通过** — 测试跑过且通过，见 `FINDINGS.md` 的运行摘要。
- **反例** — 测试跑过且失败（严格模式下），最小复现见 `FINDINGS.md`。
- **未验证** — 命题需要真实大文件 / 真实浏览器 / 真实 SW，当前环境不可判定。

范围限定：`buildBMPStream`、`precomputeSegments`、`encodeIndexSegment`、`encodeDataSegment`、
`readBmpHeader`、`readPayload`、`buildCtr`（经 `aesEncrypt`/`aesDecrypt`）、`readF2P6Header`、
`decodeIndexSegment`、`verifyDataSegment`、`buildSegmentMap`（经 `extractFileData`）、
`extractFileData`、`extractFileDataRange`。
**不含** `src/sw.js` 的协调器与 Service Worker 路由。

---

## 结论总览

| 编号 | 命题 | 结论 |
| --- | --- | --- |
| I1 | BMP 几何自洽 | 实测通过 |
| I2 | 像素区 + 尾巴拼接连续 | ~~反例 F1~~ **已修复** → 实测通过 |
| I3 | 往返一致 | 实测通过 |
| I4 | 两条提取路径一致 | 实测通过 |
| I5 | CTR 计数器连续 | 实测通过（前提已被测试固定） |
| I6 | 位宽截断不进 nonce 区 | 实测通过 |
| I7 | 分卷映射连续覆盖 | ~~反例 F4~~ **已修复** → 实测通过 |
| I8 | 认证：密码错误必须失败 | 认证层实测通过；~~反例 F5~~ **已修复**；**反例 F6**（设计边界） |
| I9 | 8 字节字段 BE 编解码一致 | **反例 F2** |
| I10 | nameLen 16-bit 域 | ~~反例 F3~~ **已修复** → 实测通过 |
| I11 | 分卷字节数与 payloadSize 对应 | 实测通过 |

---

## I1 — BMP 几何自洽

> 给定 payloadSize，BMP 头字段与文件长度必须同时满足：
>
> ```
> ps   = 8 + payloadSize
> k    = max(1, floor(sqrt(floor(ps / 4))))
> pds  = 4k²
> fs   = 54 + 8 + payloadSize
> bfSize      == 54 + pds
> biSizeImage == pds
> biWidth == biHeight == k
> biHeight 为负（top-down）
> biBitCount == 32,  bfOffBits == 54
> tailSize = ps − pds ≥ 0
> ```
>
> 且 k 是**最大**的满足 `4k² ≤ ps` 的整数，即 `(k+1)²×4 > ps`。

**代码落点**：`src/lib/f2p-core.js:151-183`。

**为什么要写出来**：`bfSize` 与真实 `fs` **故意不一致**
（`bfSize = 54 + pds`，而 `fs = 54 + 8 + payloadSize`）。
解码器完全依赖 `bfSize` 之外的那段尾巴线性续读（`f2p-core.js:321-330`）。
一旦有人"修正" `bfSize` 去匹配真实长度，或让 `pds > ps`，整条读取路径会静默错位。

**判定**：对需求点名的 `payloadSize ∈ {0,1,3,4,5,7,8,9}` 与每个 k 的
`4k²−1 / 4k² / 4k²+1` 边界，逐个驱动 `buildBMPStream`，用独立公式复算并与实际头字段比对；
`tailSize < 0` 视为失败；额外断言 `k` 的最大性（`4k² ≤ ps < 4(k+1)²`）。

**测试**：`tests/i1-geometry.test.js`（8 个用例）。

**结论**：**实测通过**。

---

## I2 — 像素区与尾巴的拼接连续性

> `header(54) ‖ rows(pds) ‖ tail(tailSize)` 恰好等于按顺序写入的全部 payload 字节，
> 无空洞、无重叠、无重排；且 `rows` 的字节数恒等于 `pds`，`tail` 恒等于 `tailSize`。

**代码落点**：`buildBMPStream.wChunk`（`f2p-core.js:209-242`）+ `pad()`（`f2p-core.js:268-283`）。

**为什么要写出来**：`wChunk` 有两条完全不同的写路径（像素区内逐像素、尾巴区整段拷贝），
`pad()` 负责把最后不满一行的那部分行 flush 出去。HISTORY.md 记过一次**尾巴先于像素行入队**
的错序 bug（2026-07-02「修复：尾巴数据错序导致的 hash 不一致」），本质就是这条不变量被违反。

**判定**：
1. 用随机分片（1B / 3B / 4B / 5B / 7B / 16B / 大块）驱动 `wChunk`，`await flushAll()` 后拼接，
   与输入逐字节比较；同时验证"分片方式不影响结果"。
2. `rows` 总长 == `pds`，`tail` 长度 == `tailSize`，每行 == `rb`。
3. 写入超过 `payloadSize` 的字节必须被静默丢弃，不污染流。
4. `pad()` 可重复调用不产生重复行。

**测试**：`tests/i2-continuity.test.js`（11 个用例）。

**结论**：**实测通过**（含 F1 修复后的回归）。

**F1 修复记录**：`src/lib/f2p-core.js:189-192, 204, 237, 274-282`。
引入 `rowDirty` 标志：像素区写入时置位、`flushRow()` 时清零；
`pad()` 判据由 `col > 0` 改为 `rowDirty`，flush 后清零以保证幂等。

**为什么不能用 `bp % BPP !== 0`**：`bp` 进入尾巴区（`bp >= pds`）后取模同样非零，
会把从未写入像素的空行也 flush 出去，导致 `rows.length > h`。`I2.F1c` 专测此点。

修复前 `payloadSize ∈ {1,2,3,9,10,11}` 会丢字节（流长度仍正确、内容错）。
F2P6 主路径本就不可达（下界 33/68，触发区上界 11），但 `buildBMPStream` 是
F2P1–F2P5 共用的，`I2.F1b` 保留历史触发集合作为回归锚点。

---

## I3 — 往返一致性

> 任意文件集 + 任意密码，`encode → decode` 后每个文件的 name 与 data 逐字节相同。

覆盖维度：
- 文件数 ∈ {0, 1, 2, 5}
- 单文件大小 ∈ {0,1,3,4,5,7,8,9,15,16,17,63,64,65,1000,65536,65537,200000}，另加 0..40 全量
- 文件名：ASCII / 中文 / 俄文 / emoji / 空串 / 255B / 1000B / 含 `\u0000` / 含空格 / 含 `/`
- 密码：`""` / `"a"` / 1000 字符 / emoji / 含 `\u0000` / 含空格
- targetBmpSize：`0`（单卷）/ 最小可装下 / 默认 10MB / 超大 4GB
- chunkSize：1 / 2 / 4 / 16 / 64 KB

**代码落点**：整条栈。

**判定**：`encodeFiles` → `decodeAll`，逐文件比对 name / size / data。

**测试**：`tests/i3-roundtrip.test.js`（9 个用例）、`tests/fuzz.test.js`（9992 组 fuzz）。

**结论**：**实测通过**。fuzz 覆盖 9992 组有效用例、2795 组多分卷、1680 组 0 文件、
最大分卷数 332、累计 254,330,628 字节，零失败。

---

## I4 — 两条提取路径一致

> 对同一 `indexInfo`、同一 `dataSegments`、同一文件：
> `extractFileData(...)[rangeStart, rangeStart+rangeLen)` ==
> `extractFileDataRange(..., rangeStart, rangeLen)`。

**代码落点**：`f2p6-decode.js:298-324`（`extractFileData`）
与 `f2p6-decode.js:336-370`（`extractFileDataRange`）。

**为什么要写出来**：HISTORY.md 2026-07-03 明确记录过一次违反——`readStart` / `fileEnd`
漏加 `entry.globalOffset`，导致流式路径所有文件都从全局偏移 0 读。
**这条不变量正是那次 bug 的判据**，但它至今没有任何测试守着。

**判定**：
1. `extractFileData` vs `extractFileDataRange(0, size)` 全量一致。
2. `rangeStart` / `rangeLen` 全枚举（含 0、1、15、16、17、size−1、size、size+1）。
3. 逐字节流式读取（每次 1 字节）拼回完整文件。
4. 按 64KB 块流式读取（模拟 `sw.js` 的下载循环）。
5. 区间超出末尾必须被裁剪，不越界读到别的文件。
6. **`globalOffset` 回归**：用每文件不同填充值，断言 `file[i]` 不得等于 `file[0]` 的开头。
7. 区间起点落在分卷边界 ±1 处。
8. 跨多分卷的大文件。

**测试**：`tests/i4-extract-paths.test.js`（8 个用例）。

**结论**：**实测通过**。HISTORY.md 那次 bug 已被 `I4.F` 守住。

---

## I5 — CTR 计数器连续性

> 同一分卷内第 i 个 chunk 的 `blockOff = 1 + floor(offset / 16)`，
> 且各 chunk 密文按序拼接 == 整段一次性加密的密文。

**代码落点**：`f2p6-encode.js:503-521`（`encodeDataSegment`）、
`f2p6-encode.js:416-447`（`encodeIndexSegment` 的 prePad 分支）。

**为什么要写出来**：`blockOff` 依赖 `CHUNK` 是 16 的倍数这一隐含前提。
`CHUNK = chunkSizeKB * 1024`，而 1024 是 16 的倍数，所以前提恒成立——
**但这个前提此前没有被任何测试固定住**。若 `CHUNK % 16 != 0`，
后续 chunk 的 `blockOff` 会落进前一个 chunk 用过的计数器块，keystream 复用。

**判定**：
1. 生产可选 `chunkSize ∈ {64, 256, 1024, 2048, 4096}` KB，随机 total 长度（含 `chunkSize±1`），
   逐 chunk 加密拼接 vs 一次性加密。
2. 解密可逆：分块加密 → 分块解密 → 原文。
3. **前提的证明**：故意取 `CHUNK ∈ {17, 20, 24, 100, 999}`，验证等价性**必然**破坏；
   取 16 的倍数，验证等价性**必然**成立。
4. 索引卷 `metaSize % 16 != 0` 时 `prePad` 对齐仍等价（`metaSize ∈ {32,33,40,47,48,55,100}`）。
5. 端到端：真实编码产物的数据区与独立复算的密文一致。
6. `chunkSize` 从 1KB 到 4MB 的端到端一致性。

**测试**：`tests/i5-ctr-continuity.test.js`（6 个用例）。

**结论**：**实测通过**。前提 `CHUNK % 16 == 0` 现在被 `I5.C` 固定住，不再是隐含的。

---

## I6 — 位宽截断不进位到 nonce 区

> `buildCtr(counter, blockOff, bits)` 在 `bits < 128` 时，加法溢出必须被截断在
> counter 位宽内，**不得**进位到 nonce 区（`counter` 的前 `16 − ceil(bits/8)` 字节）。

**代码落点**：`f2p-core.js:50-81`。

**为什么要写出来**：这段代码有两处容易写错——`val &= mask` 的截断，
以及 `partialBits` 时用 `(counter[start] & ~mask) | (ctr[start] & mask)` 把 nonce 高位还原。
HISTORY.md 2026-07-02 记过 `buildCtr` 重构（F2P5 引入 128-bit 完整 counter）。

**判定**（`buildCtr` 未导出，只能经 `aesEncrypt` 观测：`P = 全 0` 时密文即 keystream）：
1. `bits ∈ {1,7,8,9,15,16,17,31,32,63,64,65,95,96,97,111,112,120,127,128}`，
   counter 区全 `0xFF` + `blockOff=1` 强制进位，与"counter 区归零、blockOff=0"的 keystream 比较。
2. 与独立复算的 `expectedCtrBlock` 语义一致；断言 nonce 字节逐 bit 未被改动。
3. 不溢出时不同 `blockOff` 产生不同 keystream（64 个块无碰撞）。
4. `blockOff = 2^bits` 回绕到 `blockOff = 0`。
5. `bits` 归一化：`bits || 128` 后 clamp 到 `[1,128]`——注意**负数 clamp 到 1**，不是 128。
6. 非整字节 `bits`：counter 位回绕到 0，nonce 高位原样保留。
7. `bits=128` 时 `blockOff` 可跨 32 位边界。

**测试**：`tests/i6-ctr-width.test.js`（7 个用例）。

**结论**：**实测通过**。

---

## I7 — 分卷映射连续覆盖

> `buildSegmentMap` 产出的 `[globalStart, globalEnd)` 必须：
> 1. 从 0 开始，段间首尾相接（`seg[i].globalEnd === seg[i+1].globalStart`）；
> 2. 末段 `globalEnd` 等于全部文件大小之和；
> 3. 各段 `dataSize` 之和等于 `fileTotalData`；
> 4. `segID` 严格递增。

**代码落点**：`f2p6-decode.js:204-229`（`buildSegmentMap`）+
`f2p6-encode.js:51-157`（`precomputeSegments`）。

**为什么要写出来**：`buildSegmentMap` 直接 `sort` 后**按顺序累加** `seg.dataSize`，
完全不检查 `segID` 是否连续、是否重复。解码侧 `DecodePanel.vue:269-274`
只检查"缺哪个 segID"，不检查"多了哪个"。

**判定**：
1. 正常输入下断言 1–4 全部成立（多 target × 多文件集 × 单文件跨卷）。
2. `dataInIndex == 0` 的精确边界（唯一解 `payloadForTarget = 68 + fileListSize`）。
3. 分卷乱序输入仍能拼回（`sort` 会纠正）。
4. 缺分卷必须被明确拒绝。
5. **重复 segID**：把同一数据分卷喂两次，必须抛「segID 重复」。
6. **segID 断号**：丢掉中间一个数据卷，必须抛「segID 不连续」。
7. **segID = 0 出现在 dataSegments**：必须抛「segID 不能为 0」。
8. **元数据仍完好**：拒绝发生在映射构建时，索引卷条目解析不受影响。

**测试**：`tests/i7-segment-map.test.js`（12 个用例）。

**结论**：**实测通过**（含 F4 修复后的回归）。

**F4 修复记录**：`src/lib/coders/f2p6-decode.js:218-244`，
`buildSegmentMap` 在 `sortedSegs` 之后、累加之前校验 segID
（重复 / 断号 / 出现 0 一律 `throw`）。修复前重复 segID 会产生重叠映射
`0,1,1,2,3`，file1 内容 diff@746 但长度仍为 3000 —— 静默错位。
回归用例：`I7.F4` / `I7.F4b` / `I7.F4c` / `I7.F4d`。

---

## I8 — 认证：密码错误必须失败

> 密码错误时 `decodeIndexSegment` / `verifyDataSegment` 必须抛错，
> 不得返回可用数据。不同批次的分卷混用必须被拒绝。

**代码落点**：`f2p6-decode.js:76-78`（索引 encMagic 校验）、
`f2p6-decode.js:183-187`（数据分卷 encMagic 校验）。

**为什么要写出来**：`encMagic` 只有 **32 bit**（`aesEncrypt("F2P6")` 的前 4 字节）。
`f2p6-encode.js:32` 的注释自己承认"仅用于快速校验密码正确性，不做防碰撞/防伪造保证"。

**判定**：
1. 错误密码（差一字符 / 空串 / 大小写 / 尾空格 / 尾换行）→ 必须抛"密码错误"。
2. 不同批次的数据分卷混入 → 必须抛"分卷校验失败"。
3. 空文件集 + 错误密码仍必须失败。
4. 200 个随机密码全部无法通过 encMagic。
5. 文件数据区单字节损坏：必须被检测或改变结果（不得静默返回相同数据）。
6. BMP 头可忽略字段损坏：**不**影响结果（设计如此，钉住）。
7. 头部截断（< 90 字节）必须被拒绝。
8. **载荷截断**：必须被拒绝，不得返回部分数据。
9. **头部/元数据部分字节**：逐字节扫描，记录哪些不参与解码。
10. **零长度边界**：零长度文件与 `readLen === 0` 的区间必须返回空数组，不得误伤。

**测试**：`tests/i8-auth.test.js`（14 个用例）。

**结论**：
- 认证层（1–5、7）**实测通过**。
- **F5 已修复**：载荷截断现在抛「文件数据不完整」，消息含声明长度 / 实际长度 /
  文件索引（8、10）。修复点 `f2p6-decode.js:347-357`（`extractFileData`）
  与 `:400-410`（`extractFileDataRange`）；零长度路径在判短之前提前返回，
  未被误伤。回归用例：`I8.F5` / `I8.F5b` / `I8.F5c`。
- **反例 F6**：无完整性校验——`segID`/`segCount`/`fileCount` 高 4 字节与
  `indexSalt` 翻转后结果不变（9）。

---

## I9 — 8 字节字段的 Big-Endian 编解码一致性

> `buildFileEntriesFromFiles` 写入的 8 字节 `dataLen`，必须能被解码侧用同样的
> Big-Endian 语义读回原值。

**代码落点**：
- 写入 `f2p6-encode.js:349`：`for (let j = 7; j >= 0; j--) buf[off++] = (sz >>> (j * 8)) & 0xff;`
- 读取 `f2p6-decode.js:123-125`：`for (let j = 0; j < 8; j++) dataLen = (dataLen << 8) | ...`

**为什么要写出来**：两侧都是"8 字节"，但 JS 的 `>>>` / `<<` 是 **32-bit** 运算。
`sz >>> 56` 在 JS 里等于 `sz >>> 24`（移位量对 32 取模），所以高位 4 字节被写两遍。
读取侧 `dataLen << 8` 在超过 32 bit 后同样丢弃高位。**两侧错得对称**，小文件因此能跑通。

**判定**：
1. `size ∈ {0,1,255,65535,2³¹−1,2³¹,2³²−1,2³²,2³²+1,2⁴⁰,2⁵³−1}`，
   断言字段按 BE8 读回等于 `size`。
2. 断言编码等价于 `[lo32][lo32]`，即读回值恰为 `lo × (2³²+1)`。
3. 断言碰撞：`size=1` 与 `size=2³²+1` 的字段完全相同。
4. 对照 `buildBMPStream.w64`（用 `Math.floor(v / 2³²)`，**没有**该问题）。

**测试**：`tests/i9-field-width.test.js`（5 个用例）。

**结论**：**反例 F2**。`[1, 2³²)` 的字段被写成 `[hi32][hi32]` 而不是 `[0][lo32]`；
只有 `size ∈ {0, 2³²+1}` 碰巧往返。当前能跑是因为两侧**用同一个 32-bit 错误语义**；
一旦任一侧修正，全部旧文件失效。

---

## I10 — 文件名长度 16-bit 域

> `fileEntries` 的 `nameLen` 是 2 字节字段，必须能表示实际写入的 UTF-8 名称长度。

**代码落点**：
- 写入 `f2p6-encode.js:347-348`：`buf[off++] = (nl >>> 8) & 0xff; buf[off++] = nl & 0xff;`
- 读取 `f2p6-decode.js:120`：`const nameLen = (decrypted[off] << 8) | decrypted[off + 1];`

**为什么要写出来**：`nl` 超过 65535 时写入被静默截断，但 `buf` 仍按完整长度前进，
解码器从错误位置开始解析后续条目——**整个文件列表错位**。

**判定**：
1. 边界内（UTF-8 ≤ 65535 字节）的名字往返正确，含空串、emoji、65534、65535、21845×3。
2. `nameLen` 字段的字节形态。
3. UTF-8 70000 字节的名字：**编码阶段必须抛错**，消息含实际长度与上限。
4. 精确边界：65535 通过、65536 拒绝。
5. 多文件场景：长名字在编码阶段被拒绝，不再产出会错位的 BMP；边界内 65535 的两文件集必须完全正确。
6. 含非法 UTF-8（孤立代理）时的行为。

**测试**：`tests/i10-name-length.test.js`（7 个用例）。

**结论**：**实测通过**（含 F3 修复后的回归）。

**F3 修复记录**：`src/lib/coders/f2p6-encode.js:338-350`。
`buildFileEntriesFromFiles` 在 `new Uint8Array(total)` **之前**遍历校验
`nl > 0xffff` 并 `throw Error("文件名过长: 第 i 个文件 ... UTF-8 长度为 N 字节，上限 65535 字节")`。
放在分配之前是为了避免先分配几十 MB 再抛错。

**解码侧未改动**，因此边界内（≤ 65535）的旧文件完全不受影响。

修复前：70000 字节名字 → `nameLen` 写成 4464，解码得到 4464 字符的截断名；
多文件时第二个条目变成 `[30840, 2021161080]` 的垃圾。

---

## I11 — 分卷字节数与 payloadSize 严格对应

> 每个分卷的产出字节数必须恰为 `54 + 8 + seg.payloadSize`，
> 且 `encodeXxxSegment` 必须调用 `closeStream()`。

**代码落点**：`f2p6-encode.js:452-456`、`f2p6-encode.js:526-530`。

**判定**：
1. 逐卷断言字节数（`harness.encodeFiles` 内置，不满足直接抛错）。
2. `payloadSize` 与几何公式自洽。
3. `payloadForTarget` 边界（`ps <= 8` 返回 0）。
4. `targetBmpSize <= 0` 时单卷，`payloadSize = 68 + fileListSize + totalData`。
5. 所有分卷 `dataSize` 之和 == `fileTotalData`，`dataOffset` 连续。
6. 索引卷 `payloadSize = 36 + 32 + fileListSize + dataSize`，数据卷 `= 32 + dataSize`。
7. 文件列表装不下的真实下界：`54 + 8 + 68 + fileListSize`。
8. 分卷数随 target 单调不增。

**测试**：`tests/i11-segment-size.test.js`（9 个用例）。

**结论**：**实测通过**。

---

## 未验证项

| 命题 | 为什么未验证 |
| --- | --- |
| `size ≥ 2³²` 的真实往返 | 需 >4GB 的真实 `File`，内存不可行。只验证了字段编码（F2 已证明该层就是错的） |
| `targetBmpSize = 4GB` 且数据 >4GB 时的分卷数 | 需 >4GB 数据 |
| `src/sw.js` 的 `encodeSegmentsSequentially` 顺序协调器 | 依赖 Service Worker 运行时与 `ReadableStream` 背压，node 下无 SW 环境 |
| `readChunk` 的降级分半路径（`f2p-core.js:119-134`） | 需 `file.slice().arrayBuffer()` 主动抛错，Node 的 `File` 不会 |
| `bfSize > 0xffffffff` 的饱和分支（`f2p-core.js:169`） | 需 `pds > 4GB`，即 `k > 32768`，payloadSize > 4GB |
| 浏览器 `crypto.subtle` 与 Node WebCrypto 的位宽语义差异 | 需真实浏览器。Node 26 用的是同一套 WebCrypto 规范的不同实现 |
| 下载链路 `Content-Length` 与实际字节数一致性 | 需真实 SW + 浏览器；F5 已从解码器侧证明短读存在 |

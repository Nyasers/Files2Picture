# F2P6 属性测试 · 反例报告

生成方式：`node --test tests/`（Node 26.13.1，零 npm 依赖）。
所有随机测试用固定 seed，断言消息内嵌 seed 与全部参数，可直接复现。

---

## 0. 运行方式与环境说明

```powershell
# 本机 Node 26.13.1
$env:PATH = "E:\Dev\fnm\node-versions\v26.13.1\installation;" + $env:PATH

# 必须：本会话沙箱禁止子进程继承管道 stdio（spawn EPERM），
# node --test 默认每个测试文件起一个子进程，会被沙箱拒绝。
# 用 NODE_OPTIONS 注入单进程模式即可正常跑。
$env:NODE_OPTIONS = "--test-isolation=none"

node --test tests/
```

可选环境变量：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `F2P_FUZZ_N` | `10000` | fuzz 主循环组数 |
| `F2P_EXPECT_BUGS` | 未设（=1） | 默认模式：把已确认缺陷钉成"预期失败"。设 `0` 切换严格模式，红的就是反例本身 |

**两种模式都跑过，结果如下。**

---

## 1. 实际运行输出摘要

### 默认模式（`node --test tests/`，`F2P_FUZZ_N=200`）— F1/F3/F4/F5 全部修复后

```
ℹ tests 101
ℹ suites 0
ℹ pass 101
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 5266.4476

[fuzz] 执行 200 组（拒绝 0 组 target 过小），多分卷 67 组，
       0 文件 40 组，最大分卷数 274，累计产出 5522303 字节
```

101 个用例全部通过。其中 2 个仍是**未修缺陷的钉桩**（`I8.F6` / `I9.a`）——
它们在默认模式下断言"缺陷确实存在"，因此套件为绿；一旦有人修好会立刻变红。

已从钉桩改为**正向断言**的：`I2.F1`–`F1c`（F1）、`I7.F4`–`F4d`（F4）、
`I8.F5`–`F5c`（F5）、`I10.F3`–`F3b`（F3）。

### 严格模式（`F2P_EXPECT_BUGS=0`，`F2P_FUZZ_N=200`）— F1/F3/F4/F5 全部修复后

```
ℹ tests 101
ℹ pass 99
ℹ fail 2
```

失败的**恰好**是仍未修复的两条：

| 用例 | 缺陷 | 说明 |
| --- | --- | --- |
| `I8.F6` | 无完整性校验 | **设计边界，保持原样**（需格式版本号才能加 MAC） |
| `I9.a` | 8B 字段 `[lo][lo]`（F2） | 本次范围外，需两侧同改 + 版本迁移 |

F1、F3、F4、F5 都不再出现在失败列表里 —— 修复生效。

### 各文件独立运行

| 文件 | 用例 | 结果 |
| --- | --- | --- |
| `i1-geometry.test.js` | 8 | 8 通过 |
| `i2-continuity.test.js` | 11 | 11 通过（F1 已改正向断言） |
| `i3-roundtrip.test.js` | 9 | 9 通过 |
| `i4-extract-paths.test.js` | 8 | 8 通过 |
| `i5-ctr-continuity.test.js` | 6 | 6 通过 |
| `i6-ctr-width.test.js` | 7 | 7 通过 |
| `i7-segment-map.test.js` | 12 | 12 通过（F4 已改正向断言） |
| `i8-auth.test.js` | 14 | 14 通过（F5 已改正向断言；F6 仍钉桩） |
| `i9-field-width.test.js` | 5 | 5 通过（含 F2 钉桩） |
| `i10-name-length.test.js` | 7 | 7 通过（F3 已改正向断言） |
| `i11-segment-size.test.js` | 9 | 9 通过 |
| `fuzz.test.js` | 5 | 5 通过 |

合计 101 个用例（I1–I11 共 96 + fuzz 5）。

---

## 2. 每条不变量的结论

| 编号 | 命题 | 结论 |
| --- | --- | --- |
| I1 | BMP 几何自洽（`bfSize = 54+4k²`，`fs = 54+8+payloadSize`，k 取最大） | **实测通过** |
| I2 | 像素区 + 尾巴拼接 == 写入的 payload，无空洞无重叠 | ~~反例 F1~~ **已修复** → 实测通过（`I2.F1`–`F1c`） |
| I3 | 任意文件集 + 密码往返逐字节相同 | **实测通过**（9992 组 fuzz + 全部边界） |
| I4 | `extractFileData` 与 `extractFileDataRange` 同区间输出一致 | **实测通过**（HISTORY.md 那次 globalOffset bug 已被 `I4.F` 守住） |
| I5 | 同分卷内 `blockOff = 1 + floor(offset/16)`，chunk 拼接 == 一次性加密 | **实测通过**（前提 CHUNK%16==0 已被 `I5.C` 固定住） |
| I6 | `buildCtr` 在 `bits < 128` 时截断不进位到 nonce 区 | **实测通过** |
| I7 | `buildSegmentMap` 连续覆盖全部数据，无重叠无空洞 | ~~反例 F4~~ **已修复** → 实测通过（`I7.F4`–`F4d`） |
| I8 | 密码错误必须失败；encMagic 校验；异批分卷拒绝 | 认证层面**实测通过**；~~反例 F5~~ **已修复**（`I8.F5`–`F5c`）；**反例 F6**（无完整性校验，设计边界） |
| I9 | 8 字节字段 Big-Endian 编解码一致 | **反例 F2** |
| I10 | `nameLen` 16-bit 域能表示实际名称长度 | ~~反例 F3~~ **已修复** → 实测通过（`I10.F3`–`F3b`） |
| I11 | 分卷字节数 == `54 + 8 + payloadSize`，`closeStream` 必调 | **实测通过** |

---

## 3. 反例详情

### F1 — `buildBMPStream.pad()` 丢弃部分行 · ✅ 已修复

> **状态：已修复。** 修复点 `src/lib/f2p-core.js`（`buildBMPStream` 内引入 `rowDirty` 标志）。
> 回归用例：`I2.F1` / `I2.F1a` / `I2.F1b` / `I2.F1c`。
> 修复内容：`rowDirty` 在像素区写入时置位、`flushRow()` 时清零；`pad()` 判据由
> `col > 0` 改为 `rowDirty`，并在 flush 后清零以保证幂等。
> 关键：**不能**用 `bp % BPP !== 0` 代替 —— `bp` 进入尾巴区后取模同样非零，会误 flush 空行。

**修复前位置**：`src/lib/f2p-core.js:270`（`if (col > 0 && onRow) {`）

**触发条件**（由代码路径推出，非拟合）：
1. payload 在像素区内就写完 —— `payloadSize < pds`
2. 停在未对齐像素 —— `payloadSize % 4 != 0`
3. 恰好停在行首 —— `floor(payloadSize/4) % k == 0`

满足三条时 `col == 0` 但 `rowBuf` 里有脏数据，`pad()` 的 `col > 0` 判据为假，
那部分行永远不被 flush。

**最小复现**：

```js
// payloadSize = 1 → ps = 9, k = 1, pds = 4, tailSize = 5
const rows = [];
const bmp = buildBMPStream(1, (r) => rows.push(r));
bmp.wChunk(new Uint8Array([0xa0]));
const tail = bmp.pad();
await bmp.flushAll();
// 期望：rows[0] === [0xa0,0,0,0]，流首字节 0xa0
// 实际：rows[0] === [0,0,0,0]，流首字节 0x00
//       流总长 9 正确，内容错 —— 最阴险的形态
```

**完整落点集合**（穷举 0..400 实测）：`payloadSize ∈ {1, 2, 3, 9, 10, 11}`。

**可达性**：F2P6 的 `payloadSize` 下界是 33（数据卷 `32+1`）与 68（索引卷 `36+32`）。
`wasF1Case(33) === false`、`wasF1Case(68) === false`，触发区上界为 11。
**因此 F2P6 主路径不可达**，但 `buildBMPStream` 是 F2P1–F2P5 共用的，
且任何未来把 payload 下界调低的改动都会踩中。`I2.F1b` 把这个边界钉住了。

**修复后的行为**：

```js
const rows = [];
const bmp = buildBMPStream(1, (r) => rows.push(r));
bmp.wChunk(new Uint8Array([0xa0]));
const tail = bmp.pad();
await bmp.flushAll();
// rows[0] === [0xa0,0,0,0]，流首字节 0xa0 ✓
```

**为什么不用 `bp % BPP !== 0`**：`bp` 进入尾巴区后（`bp >= pds`）取模同样非零，
会把一个"从未写入像素"的空行也 flush 出去，导致行数超过 `h`。
`I2.F1c` 专门测这一点（`payloadSize ∈ 0..11` 时 `rows.length` 必须恰为 `h`）。

---

### F2 — 8 字节 size 字段写成 `[lo32][lo32]`

**位置**：写入 `src/lib/coders/f2p6-encode.js:349`
（`for (let j = 7; j >= 0; j--) buf[off++] = (sz >>> (j * 8)) & 0xff;`）

**根因**：JS 的 `>>>` 移位量对 32 取模。`sz >>> 56` 等价于 `sz >>> 24`，
`sz >>> 48` 等价于 `sz >>> 16`，依此类推。于是 8 字节字段被写成 `[hi32][hi32]`
而不是 `[0][lo32]`。

**数学刻画**：写入 = `[lo][lo]`（`lo = size mod 2³²`）；
按正确 Big-Endian 读回 = `lo × 2³² + lo = lo × (2³² + 1)`。
**往返成立 ⇔ size 是 `2³²+1` 的倍数**。实测只有 `size ∈ {0, 2³²+1}` 碰巧正确。

**最小复现**：

```js
buildFileEntriesFromFiles([{ name: "a", size: 1 }]).subarray(2, 10)
// 实际：00 00 00 01 00 00 00 01   → 按 BE8 读回 4294967297
// 期望：00 00 00 00 00 00 00 01   → 1
```

**为什么线上没炸**：解码侧 `src/lib/coders/f2p6-decode.js:123-125` 用
`dataLen = (dataLen << 8) | byte` 读，也是 32-bit 运算，同样丢掉高位。
两侧"错得对称"，所以 `size < 2³¹` 的文件能正常往返。

**风险**：
- `size ≥ 2³¹` 时解码侧读回**负数**（`2³¹` → `-2147483648`）
- `size = 2³²` 与 `size = 0` 的字段**完全相同**，`2³²+1` 与 `1` 完全相同
- 一旦任一侧被修正（比如有人给解码器加 BigInt），**所有旧文件失效**

**建议修复**：写入改用 `BigInt` 或 `Math.floor(sz / 2**(j*8)) & 0xff`；
读取改用 `dataLen = dataLen * 256 + byte`（或用 BigInt 后 `Number()`）。
两侧必须同时改，且需要版本号迁移。

---

### F3 — `nameLen` 2 字节字段截断导致文件列表错位 · ✅ 已修复

> **状态：已修复。** 修复点 `src/lib/coders/f2p6-encode.js:338-350`
> （`buildFileEntriesFromFiles` 在分配缓冲区之前校验）。
> 回归用例：`I10.F3` / `I10.F3a` / `I10.F3b`。**解码侧未改动，旧文件不受影响。**
> 修复内容：`nl > 0xffff` 时 `throw Error("文件名过长: 第 i 个文件 ... UTF-8 长度为 N 字节，上限 65535 字节")`。

**修复前位置**：写入 `src/lib/coders/f2p6-encode.js:347-348`

```js
buf[off++] = (nl >>> 8) & 0xff;
buf[off++] = nl & 0xff;   // nl > 65535 时静默截断
```

但 `buf` 仍按**完整** `nl` 前进（`off += nl`），解码器于是从错误位置继续解析。

**最小复现**：文件名 `"x".repeat(70000)`（UTF-8 70000 字节）

```
nameLen 字段 = 70000 & 0xffff = 4464
解码得到名字长度 = 4464 字符（期望 70000）
数据：单文件时恰好仍是 10/10 字节（因为数据紧跟在错位后的位置），
      但多文件时后续条目全部错位 —— 见 F3b
```

**多文件场景实测**（`I10.F3b`）：

```
输入：[70000 字节名字 + 100B], ["second.bin" + 200B]
输出：entries = [[4464, 100], [30840, 2021161080]]
      第二个文件名长度 30840，声明大小 2021161080（垃圾）
```

**可达性**：浏览器 `File.name` 在多数平台上限远小于 65535，
但用户拖入深层路径或构造的 `File` 对象可以超过。属于边界但真实。

**修复后的行为**：

```js
buildFileEntriesFromFiles([{ name: "x".repeat(70000), size: 10 }]);
// Error: 文件名过长: 第 0 个文件 "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
//        的 UTF-8 长度为 70000 字节，上限 65535 字节（2 字节 nameLen 字段）
```

检查放在 `new Uint8Array(total)` **之前**，避免先分配几十 MB 再抛错。
精确边界：65535 通过、65536 拒绝（`I10.F3a`）。

---

### F4 — `buildSegmentMap` 不校验 segID 重复，映射重叠 · ✅ 已修复

> **状态：已修复。** 修复点 `src/lib/coders/f2p6-decode.js:218-244`（`buildSegmentMap`
> 在 `sortedSegs` 之后、累加之前校验）。回归用例：`I7.F4` / `I7.F4b` / `I7.F4c` / `I7.F4d`。
> 修复内容：重复 segID → `throw Error("数据分卷 segID 重复: ...")`；
> segID 出现 0 → `throw Error("数据分卷 segID 不能为 0 ...")`；
> segID 断号 → `throw Error("数据分卷 segID 不连续，缺少: ...")`。
> 正常分卷（1..N 连续）行为完全不变（`I7.a`–`I7.H` 全绿）。

**位置**：`src/lib/coders/f2p6-decode.js:218`
（`const sortedSegs = [...dataSegments].sort((a, b) => a.segID - b.segID);`）

`buildSegmentMap` 排序后**按顺序累加** `seg.dataSize`，完全不检查 segID
是否连续、是否重复。`DecodePanel.vue:269-274` 只检查"缺哪个 segID"，
不检查"多了哪个"。

**最小复现**：

```js
// 2 文件各 3000B，target=2000 → 4 个分卷
const enc = await encodeFiles([a, b], "pw", 2000);
const dup = await decodeAll([...enc.blobs, enc.blobs[1]], "pw");
// 正常映射：0[0,1840) 1[1840,3746) 2[3746,5652) 3[5652,6000)
// 重复后：  0[0,1840) 1[1840,3746) 1[3746,5652) 2[5652,7558) 3[7558,7906)
//            ↑ segID=1 出现两次，globalStart 全部推后
// file0 正确；file1 长度 3000 但内容 diff@746（前 746B 对，之后是垃圾）
```

**关键点（修复前的危害）**：文件长度仍是 3000（因为 `entry.size` 来自元数据，元数据没坏），
所以调用方**看不出异常**——拿到的是长度正确、内容部分错误的文件。
这是比抛错更危险的失效模式。

**修复后的行为**：

```js
await decodeAll([...enc.blobs, enc.blobs[1]], "pw");
// Error: 数据分卷 segID 重复: 1（分卷数 4）
```

---

### F5 — 载荷截断被静默接受，返回短数据不报错 · ✅ 已修复

> **状态：已修复。** 修复点 `src/lib/coders/f2p6-decode.js:347-357`（`extractFileData`）
> 与 `:400-410`（`extractFileDataRange`）。回归用例：`I8.F5` / `I8.F5b` / `I8.F5c`。
> 修复内容：`written` 不足时 `throw Error("文件数据不完整: ...")`，消息含文件索引、
> 文件名、声明长度、实际取得长度（区间版另含 `rangeStart+readLen`）。
> 零长度文件与 `readLen === 0` 的合法路径在判短之前提前返回空数组，未被误伤（`I8.F5c`）。

**修复前位置**（已删除）：
- `src/lib/coders/f2p6-decode.js:323`
  `return written < entry.size ? result.subarray(0, written) : result;`
- `src/lib/coders/f2p6-decode.js:369`
  `return written < readLen ? result.subarray(0, written) : result;`

`_decryptRange` 在映射覆盖不足时只是少写几个字节，`written < size` 被降级成
"返回短的 `subarray`"，调用方拿到 `0 < len < size` 的文件却**没有任何错误**。

**最小复现**（单卷，文件声明 3000B）：

| 截断到 | 声明 | 实得 | 结果 |
| --- | --- | --- | --- |
| 150 | 3000 | 5 | 静默 |
| 200 | 3000 | 55 | 静默 |
| 500 | 3000 | 355 | 静默 |
| 1000 | 3000 | 855 | 静默 |
| 2000 | 3000 | 1855 | 静默 |
| 3144（少 1 字节） | 3000 | 2999 | 静默 |

**多卷场景**（6 卷，文件 8000B，把 segID=1 截掉 100 字节）：

```
map = 0[0,1355) 1[1355,2751) 2[2751,4157) ... 
实得 7990/8000，diff@2751 —— 静默
```

**修复前的风险**：`src/sw.js:1268-1293` 的下载循环用 `while (offset < fileSize)`，
依赖 `chunk.length === 0` 才 break。截断时 `extractFileDataRange` 返回的
`chunk.length` 会**小于请求量但不为 0**，循环继续推进 `offset`，
最终 `controller.close()` 时已发出的字节数**小于 `Content-Length`**——
浏览器侧表现为下载卡住或文件截断，且 SW 上报 `job-done` 成功。

**修复后的行为**：

```js
await decodeAll([enc.blobs[0].subarray(0, 150)], "pw");
// Error: 文件数据不完整: 索引 0 (a.bin) 声明 3000 字节，实际仅取得 5 字节
```

抛错会一路冒泡到 `sw.js:1306` 的 `catch`，走 `job-error` 分支，
不再静默 `job-done`。

---

### F6 — 头部与元数据部分字节不参与解码（无完整性校验）

**位置**：`src/lib/coders/f2p6-decode.js:32, 114-115, 139`
（segID / fileCount / segCount 都用 `(v << 8) | byte` 的 32-bit 读法）

逐字节翻转扫描实测，以下 payload 偏移翻转后**解码结果完全不变**：

```
8..11    segID 高 4 字节          ← 32-bit 读
36..51   indexSalt                ← 单卷场景下从不被读取
52..55   segCount 高 4 字节        ← 32-bit 读
60..63   fileCount 高 4 字节       ← 32-bit 读
```

（`62..65` 与 `90..136` 是同一批字段在不同用例里的偏移，因 `fileListSize` 不同而异。）

**结论**：F2P6 **没有整体完整性校验**（无 MAC、无 AEAD）。
`encMagic` 只有 32 bit，只验密码不验内容。字节损坏只能靠"恰好解出垃圾"体现，
无法主动检测。`f2p6-encode.js:32` 的注释自己承认了这一点。

**这不是要修的 bug，是要写进文档的边界**。`I8.F6` 把它钉住，
`I8.j` 证明"文件数据区"的翻转确实全部被检测到（或改变结果），
`I8.i` 证明 BMP 头的可忽略字段（`bfSize`/`biSizeImage`/`biXPelsPerMeter` 等）
翻转无影响——这是 BMP 容器的正常行为。

**若要加完整性校验**：在索引卷元数据末尾追加 32 字节 `SHA-256(全部数据)`，
解码时校验。但那会改变格式，需要版本号。

---

## 4. 已实测通过、值得记录的结论

这些是"看着可疑、实测没问题"的点，写下来避免后人重复怀疑：

### 4.1 `readPayload` 的 8 字节 slack 是必要的，且刚好够

`buildBMPStream` 的 `ps = 8 + payloadSize` 里那 8 字节，正好吸收
`_decryptRange` 的 16B 对齐溢出。实测 `alignedLen - len` 最大为 15，
但实际可达的最大溢出是 8 —— 因为 `alignedStream` 按 16 对齐后，
`streamOffset` 与 `dataOffset` 的差值保证 `alignedLen ≤ len + 8`。
**若有人把这 8 字节"优化"掉，多分卷解码会静默短读。**（`I11` 系列覆盖）

### 4.2 CTR 计数器连续性在 `CHUNK % 16 == 0` 时成立

`CHUNK = chunkSizeKB * 1024`，`chunkSizeKB` 是整数 KB，所以 `CHUNK` 恒为
16 的倍数（1024 是 16 的倍数）。`I5.C` 反过来证明：若 CHUNK 不是 16 的倍数，
等价性立刻破坏。这个前提现在是**被测试固定住的**，不是隐含的。

### 4.3 `buildCtr` 的位宽截断实现是对的

`I6.a`–`I6.g` 覆盖 `bits ∈ {1..128}` 全部边界、`blockOff` 跨 32 位、非整字节
partial 位、`bits || 128` 归一化（注意：负数 clamp 到 1，不是 128）。
均与独立复算的 `expectedCtrBlock` 一致。

### 4.4 HISTORY.md 记的 `globalOffset` bug 确实修好了

`I4.F` 用"每个文件不同填充值"直接复现原症状：若 `readStart` 漏加
`globalOffset`，`file[i]` 会等于 `file[0]` 的前 `size[i]` 字节。
当前实测两条路径都给出正确内容，**回归守卫生效**。

### 4.5 `dataInIndex == 0` 的精确边界

只在 `payloadForTarget == 68 + fileListSize` 一个点上成立
（`> 0` 的条件与兜底检查夹出唯一解）。`I7.d` 精确构造了这个点，
并验证 `target-1` 被拒绝、`target+1` 时 `dataInIndex == 1`。

### 4.6 文件列表装不下的真实下界

不是"全部数据塞进索引卷"所需的大小，而是
`54 + 8 + 68 + fileListSize`。小于此值 `precomputeSegments` 抛错；
等于此值时 `dataInIndex == 0`（数据全进数据卷）。`I11.h` 钉住。

---

## 5. 未验证项

| 命题 | 为什么未验证 |
| --- | --- |
| `size ≥ 2³²` 的真实往返 | 需 >4GB 真实 `File`，内存不可行。只验证了字段编码（F2 已证明该层就是错的） |
| `targetBmpSize = 4GB` 且数据 >4GB 的分卷数 | 需 >4GB 数据 |
| `src/sw.js` 的 `encodeSegmentsSequentially` | 依赖 Service Worker 与 `ReadableStream` 背压，node 无 SW 环境 |
| `readChunk` 的降级分半路径（`f2p-core.js:119-134`） | 需 `file.slice().arrayBuffer()` 主动抛错，Node 的 `File` 不会 |
| `bfSize > 0xffffffff` 饱和分支（`f2p-core.js:169`） | 需 `pds > 4GB`，即 `k > 32768` |
| 浏览器 `crypto.subtle` 与 Node WebCrypto 的位宽语义差异 | 需真实浏览器；Node 26 是同一套规范的不同实现 |
| 下载链路的 `Content-Length` 与实际字节数一致性 | 需真实 SW + 浏览器；F5 已从解码器侧证明短读存在 |

---

## 6. 修复状态与优先级

| 优先级 | 缺陷 | 状态 | 理由 / 改动量 |
| --- | --- | --- | --- |
| P0 | F5 静默截断 | **✅ 已修复** | `f2p6-decode.js` 两处判短改为 `throw`（+15 行）。回归：`I8.F5`/`F5b`/`F5c` |
| P0 | F4 重复 segID | **✅ 已修复** | `buildSegmentMap` 加 segID 重复/断号/0 校验（+27 行）。回归：`I7.F4`/`F4b`/`F4c`/`F4d` |
| P1 | F2 8B 字段 | 待修 | 当前能跑是因为两侧同错；任何单侧修正都会毁掉全部旧文件，需版本迁移 |
| P2 | F3 nameLen 截断 | **✅ 已修复** | `buildFileEntriesFromFiles` 分配前校验（+11 行）。回归：`I10.F3`/`F3a`/`F3b` |
| P3 | F1 pad() 丢字节 | **✅ 已修复** | `buildBMPStream` 引入 `rowDirty` 标志（+4/−2 行）。回归：`I2.F1`/`F1a`/`F1b`/`F1c` |
| — | F6 无完整性校验 | 设计边界 | 非缺陷；建议写进 README |

### 全部修复点（精确到行）

| 缺陷 | 文件:行 | 改动 |
| --- | --- | --- |
| F4 | `src/lib/coders/f2p6-decode.js:218-244` | `buildSegmentMap`：`sortedSegs` 之后、`let cum = dataInIndex` 之前插入 segID 校验 |
| F5（全量） | `src/lib/coders/f2p6-decode.js:347-357` | `extractFileData`：`return written < entry.size ? ... : result` → `if (written < entry.size) throw` + `return result` |
| F5（区间） | `src/lib/coders/f2p6-decode.js:400-410` | `extractFileDataRange`：同上，消息带 `rangeStart+readLen` |
| F3 | `src/lib/coders/f2p6-encode.js:338-350` | `buildFileEntriesFromFiles`：`new Uint8Array(total)` 之前遍历校验 `nl > 0xffff` 并 `throw` |
| F1 | `src/lib/f2p-core.js:189-192` | 声明 `let rowDirty = false;`（含注释说明为何不能用 `col` / `bp % BPP`） |
| F1 | `src/lib/f2p-core.js:204` | `flushRow()` 内 `rowDirty = false;` |
| F1 | `src/lib/f2p-core.js:237` | `wChunk` 像素区分支末尾 `rowDirty = true;` |
| F1 | `src/lib/f2p-core.js:274-282` | `pad()` 判据 `col > 0` → `rowDirty`，flush 后 `rowDirty = false` |

累计 `git diff --stat -- src/`（相对 `8317cc6`）：4 个文件、+64/−4 行，
全部落在 `f2p6-decode.js` / `f2p6-encode.js` / `f2p-core.js` 的上述函数内。

本轮（F1 + F3）单独看：`2 files changed, 21 insertions(+), 2 deletions(-)`，
只涉及 `f2p-core.js` 与 `f2p6-encode.js`。

---

## 7. 复现全部结论的最短路径

```powershell
$env:PATH = "E:\Dev\fnm\node-versions\v26.13.1\installation;" + $env:PATH
$env:NODE_OPTIONS = "--test-isolation=none"

# 默认模式：101/101 通过（F1/F3/F4/F5 已修，仅 F2/F6 仍被钉桩）
node --test tests/

# 严格模式：99 通过 / 2 失败，只剩 F2（I9.a）与 F6（I8.F6）
$env:F2P_EXPECT_BUGS = "0"
$env:F2P_FUZZ_N = "200"
node --test tests/

# 单独看某条反例
node --test --test-isolation=none tests/i9-field-width.test.js
```

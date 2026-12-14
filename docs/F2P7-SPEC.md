# F2P7 格式规范（当前设计）

> 纯规格，不含论证。设计取舍见 `F2P7-DRAFT.md`。
> 状态：已实现，当前唯一编码格式。

## 1. 文件形状

```
文件 = [54B BMP 头][文件表密文][像素区 4wh][尾巴]

bfOffBits  = 54 + 表密文长
bfSize     = 54 + 表密文长 + 4wh        不含尾巴
实际字节数 = bfSize + 尾巴
```

- 32-bit BGRA，行步长 `w×4`，无行填充
- 密文总长 `C = 4wh + 尾巴 = 实际字节数 − bfOffBits`
- 像素区装得下多少装多少，装不下的部分落在像素区之后，不补填充
- 数据卷没有文件表，表密文长 = 0，`bfOffBits = 54`
- 索引卷与数据卷用同一个 54 字节头，字段位置完全一致。两者只差三件事：`segID = 0`；`bfOffBits > 54`（有表）；块序列从序号 0 开始且序号 0 是表块
- 没有独立的分卷头，也没有 salt 区：所有元信息与随机材料都在 BMP 头的 54 字节里

## 2. BMP 头（54 字节）

标准 `BITMAPFILEHEADER` + `BITMAPINFOHEADER`，`biBitCount = 32`。占用字段后仍然是一个合法 BMP。

```
off  size  field             内容
  0     2  bfType            "BM"
  2     4  bfSize            54 + 表密文长 + 4wh，不含尾巴
  6     2  bfReserved1       0x0721，格式标识
  8     2  bfReserved2       版本号，当前 0x0001
 10     4  bfOffBits         54 + 表密文长
 14     4  biSize            40
 18     4  biWidth           w
 22     4  biHeight          h
 26     2  biPlanes          1
 28     2  biBitCount        32
 30     4  biCompression     0（BI_RGB）
 34     4  biSizeImage       batchId
 38     4  biXPelsPerMeter   material[0..4]
 42     4  biYPelsPerMeter   material[4..8]
 46     4  biClrUsed         0
 50     4  biClrImportant    segID
```

格式识别：`bfType == "BM"` 且 `bfReserved1 == 0x0721`。版本由 `bfReserved2` 承担，当前 0x0001。

`bfSize` 声明到像素区结束，尾巴不计入。它是给图片查看器的：按它读能拿到一张完整的 `4wh` 图像。我们自己的解码端不用它，用实际字节数。

字段借用的依据：

- `bfReserved1` / `bfReserved2` 规范要求为 0，实际解码器不读。
- `biSizeImage` 放 `batchId`。它本该是 `4wh`，但已查证 Skia 不读它，我们的解码也不依赖它。
- `biXPelsPerMeter` / `biYPelsPerMeter` 相邻，放连续的 8 字节 `material`。
- `biClrImportant` 在 `BI_RGB` 下无意义，多数工具不显示，放 `segID`。
- `biClrUsed` 保持 0：解码器会读它（Skia 读成 `numColors`），非 0 就意味着存在颜色表，是异常形态。
- `biHeight` 取正值（底行优先）。像素区是密文，呈什么样都是噪声，行序对可观察结果零影响；取正值只是因为它是 BMP 最古老也最兼容的写法。

`iter` 不存。它跟块大小一样属于「该版本固定参数」，由 `bfReserved2` 里的版本号唯一确定：版本 `0x0000` 与 `0x0001` 都是 `iter = 853793`（`0x0D0721`）；块大小 v0 为 512 KiB、v1 为 1 MiB；差别还有条目布局（第 5 节）与表是否压缩（第 4 节）。编码端写出当前版本 `0x0001`，解码端两个版本都认。将来要提强度就开新版本，解码端查表得参。

`dataLen` 不存。它是可推的：密文总长 `C = 实际字节数 − bfOffBits` 直接可得，块数 `n = ceil(C / (blockSize + 16))`（每块比明文多 16 字节 tag；v0 `blockSize` = 512 KiB，v1 = 1 MiB），`dataLen = C − 16n`。两步解出，没有歧义。

## 3. material（8 字节，在头里）

```
BMP 头 offset 38   8 字节    material[0..8]
```

就是 `biXPelsPerMeter` 与 `biYPelsPerMeter` 两个字段拼起来的那 8 字节，每卷独立随机。

它是 GCM nonce 的前缀。PBKDF2 的 salt 也用这 8 字节（仅索引卷参与 KDF）。64 位随机对 PBKDF2 足够：salt 只需要唯一，不需要保密。

## 4. 文件表

```
fileTable = [varint fileCount] entry*[fileCount]
```

变长整数为无符号 LEB128。解完 `fileCount` 条必须恰好落在明文末尾，不多不少。

表在 v1 起整表 `deflate-raw`（RFC 1951，无 zlib 头）压缩，v0 不压缩。表小的时候压缩可能反而多 1–2 字节（单文件典型 25 → 26），可以忽略；大表收益在 80% 以上（1 万条目、文件名 10–20 字节：表密文从 130–190 KB 降到 23–24 KB）。

解压上限 `MAX_TABLE_PLAIN = 512 MiB`，超限立即中止并报 `E_TABLE`；表密文已由 GCM 认证，能通过认证的只有持密码者。

## 5. 条目

v1（当前，`0x0001`）：

```
[varint size]     原始字节数，真 64 位
[path UTF-8][0x00] 路径以 NUL 终止
```

v0（旧版，`0x0000`）：

```
[varint flags]    恒为 0，已废弃
[varint size]
[varint pathLen][path UTF-8]
```

- `path` 目前永远是单段文件名，不含 `/`
- 条目顺序即数据顺序，全局偏移按 `size` 累加
- 允许重名，解码端按 `path` 判重后加序号
- 不存校验和（完整性由块级认证承担）、不存时间戳、不存权限位、不存压缩标记

v0 的 `flags` 从未承载任何语义（不预留任何能力位），v1 直接删掉，条目少 1 字节。v1 又把 `pathLen` 换成 NUL 终止符，再省 1 字节/条（路径本身禁止控制字符，`0x00` 不会出现在路径里；编码端遇含 NUL 的文件名直接报错）。扩展只走版本号：`bfReserved2` 是 16 位，空间足够，解码端按版本查表决定条目布局。

解码端按版本分派：v0 读 `flags` 与 `pathLen`，非 0 的 `flags` 报 `E_FLAGS`；v1 从 `size` 开始，路径扫到 `0x00` 为止，找不到报 `E_TABLE`。

条目数上限 `MAX_FILE_COUNT = 1,000,000`，编解码共用：编码端超限直接报错，解码端拒绝更大的 `fileCount`（防畸形表拖死解析）。

解码端对 `path` 的校验：拒绝 `/` `\`、`..`、盘符、控制字符 `0x00–0x1F`、Windows 保留名（`CON` `PRN` `AUX` `NUL` `COM1-9` `LPT1-9`）、长度超过 255 字节。命中即拒绝该条并记录。

## 6. 像素区几何

像素区恒为正方形，边长取 `C/4` 的下取整平方根，也就是装得下的最大正方形：

```
k = max(1, floor(sqrt(floor(C / 4))))
w = h = k
像素区 = 4k²
尾巴   = C − 4k²
```

`k` 逐档单调增长，尾巴范围 `[0, 8k + 4)`（下一档正方形的差额），平均 `4k + 2`。相对卷大小是 `1/k` 量级，全部是密文，不存在无意义的填充字节。

`k ≤ 65535` 受 `biHeight` 约束，即单卷 `C ≤ 4×65535² ≈ 17.18 GB`。超出时编码端报错，不做退回宽度：那种体量应当调小目标分卷。

`C` 的最小值是 16（数据段一个空块，见第 7 节），此时 `k = 2`、`尾巴 = 0`，像素区也合法。

解码端只校验 `w ≥ 1`、`h ∈ [1, 65535]`、`4wh ≤ C`，不要求正方形：早期版本产出的扁长像素区按同一套流程解，几何形状不参与格式识别。

## 7. 加密与认证

```
key = PBKDF2-SHA256(password ?? "", 索引卷 material, iter, 32 字节)
```

密钥只由索引卷的 `material` 派生一次，全部卷共用。数据卷的 `material` 不参与 KDF，只用它的前 8 字节作 nonce 前缀。每卷一条独立的 nonce 空间，不需要逐卷派生。

加密单位是块，每块独立 AES-GCM。文件里有 **两段互不相干的密文**：

```
表段   [54, bfOffBits)       整段一次 GCM
数据段 [bfOffBits, EOF)      每块 blockSize 一块（v0 512 KiB，v1 1 MiB），块序号从 0 起
```

两者 nonce 的序号域不同，不会撞：

```
nonce(12) = material[0..8] || u32BE(域内序号)
表段序号   = 0xFFFFFFFF（固定，不参与块计数）
数据块序号 = 0 .. n−1，n = ceil(C / (blockSize + 16))
```

表段不是“第 0 块”，它的长度由 `bfOffBits` 直接给出，不受块大小约束：密文长 = `bfOffBits − 54`，明文长 = 密文长 − 16。

数据段从 `bfOffBits` 起：

```
数据块 j 偏移   = bfOffBits + j × (blockSize + 16)
数据块 j 密文长 = min(blockSize + 16, 剩余字节)
数据块 j 明文长 = 密文长 − 16
```

数据段**最少一块**：`dataLen = 0` 时也输出一个空明文块，密文 16 字节（只有 tag）。所以 `C ≥ 16`，像素区几何总能成立。

单块明文最长 blockSize（v0 512 KiB，v1 1 MiB），最后一块可以短。数据密文跨过像素区与尾巴的边界，块边界与像素行无关。

GCM 对单次调用的长度没有对齐要求：它走 CTR，末尾不足 16 字节也不需要填充。唯一硬上限是单条消息 `2^39 − 256` bit（约 68.7 GB），来自 NIST SP 800-38D，1 MiB 的块与几 MB 的表都差得远。

密码正确性由表段认证失败直接暴露。数据卷没有表段，混批靠 `batchId` 与索引卷比对；真正的同批保证来自 GCM——不同批的 `material` 不同，nonce 不同，解出来的 tag 必错。

块级认证给两件事：任何字节被改都会在对应块暴露，失败能定位到卷与块号；解码边读边验，不需要事后再扫一遍。

## 8. 分卷划分

目标单卷大小 `T` 给定，0 表示单卷：

```
表明文      = 文件表字节数（v1 为压缩后的长度）
表密文      = 表明文 + 16
fixed       = 54 + 表密文                索引卷固定开销
indexCap    = T − fixed                   索引卷可放的文件数据
数据卷容量   满足 54 + dataLen + 16×ceil(dataLen / blockSize) ≤ T
dataInIndex = min(indexCap, 文件数据总量)
其余按数据卷容量切分
```

数据卷容量按上式解得，比 `T − 54` 少的那点就是块 tag，占比万分之一量级。

每卷承载的文件数据量决定它的 `C`，进而决定 `w` 与 `h`。切分后复核该卷实际文件大小不超过 `T`。

不做索引冗余：文件表只存于索引卷。索引卷丢了，即使数据卷齐全也无法还原文件名与边界，只能报 `E_MISSING`。冗余会把表乘以卷数，1 万条目 10 卷就是 2.6 MB，换一个低频故障不值得。

不写总卷数。完整性由连续覆盖长度判定：从索引卷数据段起，按 `segID = 1, 2, …` 连续累加各数据卷的 `dataLen`，得到的 `coverageEnd` 等于表内文件总量才算齐。卷号出现缺口时，缺口之后的卷无法定位，不参与累加；缺末尾卷表现为 `coverageEnd` 小于总量。两种情况都报 `E_MISSING`，前者附带缺失卷号。

## 9. 编码流程

```
1. 生成文件表：写 varint fileCount，逐条写 size / pathLen / path
2. 算表密文长、切分卷、定每卷的数据量
3. 每卷由数据量算 C，再由 C 选 w / h，得 bfSize 与尾巴长度
4. 派生 key；索引卷取随机 material 与 batchId，其余卷复制 batchId、各自取 material
5. 逐卷输出：
     BMP 头（54 字节，含 magic / 版本 / batchId / segID / material）
     表段密文（仅索引卷，整段一次 GCM）
     数据块序列：读文件数据 → GCM → 直写
     尾巴：像素区放不下的那几个块直接续在文件末尾
```

像素区写入保持整段 memcpy，不按像素或按行重组。

## 10. 解码流程

```
1. 读 54 字节 BMP 头
   校验 bfType == "BM"、bfReserved1 == 0x0721、bfReserved2 在版本表内（0x0000 / 0x0001）
   校验 biBitCount == 32、biCompression == 0
   取 bfOffBits、w、h、segID、batchId、material
   校验 bfOffBits ≥ 54 且 ≤ 实际字节数
2. C = 实际字节数 − bfOffBits；n = ceil(C / (blockSize + 16))
   dataLen = C − 16n
3. 索引卷：派生 key（`iter` 由版本号查得），整段解表（偏移 54，长 bfOffBits − 54）
   认证失败即密码错误
4. 解表：读 fileCount，逐条解析，结束位置必须等于明文末尾
5. 按 size 累加得每个文件的全局偏移与文件数据总量
6. 按 `segID` 连续累加得 `coverageEnd`，与表内文件总量比对，不足即缺卷
7. 数据块按偏移与 blockSize 切分，逐块解密并验 tag
8. 按全局偏移切分文件
```

多卷时先比对 `batchId`，再逐卷解块。缺卷时按已有卷报告可还原的文件：条目区间完整落在 `coverageEnd` 内的可用，其余标为缺失（`planAvailability`）。`decodeAll` 默认遇缺卷报 `E_MISSING`，`ignoreMissing: true` 时跳过缺失条目继续解其余，`files[i]` 以 `missing: true`、`data: null` 占位，与 `entries` 保持一一对应。界面把缺失条目标「缺卷」并禁用下载。

## 11. 错误

| 码 | 触发 |
|---|---|
| `E_BMP` | `bfType` 不是 `BM`、`bfReserved1` 不是 `0x0721`、`bfReserved2` 不认识、非 32-bit、`biCompression` 非 0、`bfOffBits < 54`、`bfOffBits > 实际字节数` |
| `E_GEOM` | `w` 或 `h` 使 `4wh` 超出 `C`，或 `h` 超出 1–65535 |
| `E_FLAGS` | 仅 v0：条目 `flags` 出现未知位 |
| `E_KEY` | 文件表块认证失败 |
| `E_BATCH` | 分卷 `batchId` 不一致 |
| `E_TABLE` | 表越界、条目数不符、结束位置不等于明文末尾 |
| `E_BLOCK` | 数据块 tag 失败，报 segID 与块号 |
| `E_PATH` | 条目路径未通过校验 |
| `E_MISSING` | 数据卷缺号（报缺失卷号），或连续覆盖长度小于表内文件总量（报已有/需要字节数） |

## 12. 开销

| 项 | 字节 |
|---|---|
| BMP 头 | 54 / 卷 |
| 文件表块 tag | 16 |
| 数据块 tag | 16 / blockSize（v0 0.0031%，v1 0.0015%） |
| 每条目 | size 的 varint + path + 1 字节 NUL（v0 是 flags + size + pathLen，多 2 字节）；整表 deflate-raw |
| 填充 | 0 |

64 MB 单文件：固定开销约 4.1 KiB，全是块 tag。

1 万文件、路径平均 20 字节：v0 表约 260 KB；v1 压缩后表密文约 23–24 KB（含文件名）。

## 13. 与 F2P6 的差异

| | F2P6 | F2P7 |
|---|---|---|
| 头部 | 54 + 36/32 | 54 |
| 元数据位置 | 像素区内 | `bfOffBits` 之前 |
| 元数据长度来源 | 解析推算 | `bfOffBits` |
| 字段宽度 | 定长，`dataLen` 只装 32 位 | varint，真 64 位 |
| 扩展方式 | 改版本 | 改版本（v0 曾留 `flags`，v1 已删） |
| 完整性 | 无，篡改静默产出垃圾 | 每块（v0 512 KiB / v1 1 MiB）GCM 认证 |
| 失败定位 | 无 | 卷号 + 块号 |
| 像素区尾部 | 尾巴承载数据，`bfSize` 之外 | 尾巴承载密文，`bfSize` 之外 |
| 解码 | 解到够用 + 重试 | 长度由实际字节数推出，按块解 |

## 14. 实测

64 MB，Chrome / Node 同一台机器，`crypto.subtle`：

| 项目 | ms | MB/s |
|---|---|---|
| AES-CTR 256 KiB 块 | 56.2 | 1139 |
| AES-GCM 256 KiB 块 | 49.6–59.6 | 1074–1290 |
| AES-GCM 512 KiB 块 | 39.5–50.1 | 1276–1620 |
| 纯搬运（memcpy） | 8.7 | 7356 |
| CRC32C 单表（JS） | 129.4 | 494 |
| CRC32C slicing-8（JS） | 42.1 | 1518 |
| SHA-256（原生） | 55.1 | 1161 |
| PBKDF2-SHA256 853793 次（Chrome，await） | 116 | 期间 rAF 最大帧间隔 7 ms，不阻塞 UI |

结论：GCM 与 CTR 同速（0.95–1.09×），而单独算一遍 CRC32C 要多 42 ms。块级认证比「CTR 加逐文件 CRC」便宜一个数量级。

块大小扫过 256–768 KiB，差异全部落在噪声里（同一会话内同一条命令能差 58%），而且端到端瓶颈是磁盘（写入 364 MB/s），加密多快都会被它盖住。所以块大小按非性能标准定：v0 取 512 KiB，v1 取 1 MiB（tag 密度 0.0015%，随机访问粒度 1 MiB，仍是同一量级）。

## 15. 不压缩文件数据

这个工具不是图床工具，是加锁增熵。既没有下游单图上限，也没有按字节计费的链路，压缩唯一可能的收益（少传、少存）没有对手方。

两条账都算过，都是净亏。64 MB 源码文本，Node 原生 zlib：

| 项 | 编码 | 解码 |
|---|---|---|
| 压缩 / 解压 CPU | +1034 ms | +1322 ms |
| 少加密 / 少解密 49 MB | −45 ms | −45 ms |
| 少写 / 少读 49 MB（364 / 2309 MB/s） | −135 ms | −36 ms |
| 净 | **+854 ms** | **+1241 ms** |

压缩率 23.5% 已经算高，仍然补不回自己。对已压缩容器（jpg、png、mp4、zip）体积 100%，1380 ms 全白花。

所以文件数据没有压缩位，条目里没有算法号。文件表例外：v1 起整表 deflate-raw 压缩（§4），因为表是文本型重复数据，压缩率 80% 以上，而且表小，解压代价可以忽略。

固定原则：压缩要么全部，要么不做。不设白名单、不设逐文件标志、不设试压判断。

## 16. 未定

无。剩下的都是实现细节。

# 旧格式解码器审计 · 反例报告

对象：F2P1–F2P5 解码器（`src/lib/coders/f2p*-decode.js`）与统一入口 `src/lib/f2p-decode.js`。
样本：`harness-legacy.js` 手工构造，按各解码器的读取语义写入像素。
运行：`NODE_OPTIONS=--test-isolation=none node --test tests/legacy/`

## 结论总览

| 编号 | 命题 | 结论 |
|---|---|---|
| L1 | 五格式合法样本 roundtrip 逐字节正确 | **实测通过**（5 版本 × nameEnc 组合） |
| L2 | quickDetect 正确识别五个版本 | **实测通过** |
| L3 | 错误密码必须拒绝 | **实测通过**（F2P2–F2P5） |
| L4 | 下载路径与解码器内部读取一致 | **反例 D1/D2**（F2P1/F2P2/F2P3） |
| L5 | nameLen 越过实际数据必须拒绝 | **反例 D4**（静默补 0） |
| L6 | fileCount 非法值必须拒绝 | **反例 D5**（负数当 0 处理） |
| L7 | fileCount 超大不得长时间挂起 | **反例 D3**（>60 秒未完成） |

## 缺陷详情

### D1（高，合法输入也会错）F2P1 下载路径缺通道映射

**位置**：

- `src/components/DecodePanel.vue` 的 `downloadFile`：发给 SW 的消息里只有 `offset/size/counter/bits/keyRaw`，没有 `chMap`
- `src/sw.js` 的 `serveDecodeStream`：`readPayload(bmp, pos, take)` 不带通道映射

**影响**：F2P1 是 24-bit + `[2,1,0]` 映射。解码器内部用 `readPayload(..., chMap)` 读是对的，但下载路径按原生顺序读，1000 字节样本从第一个字节组开始就错位。用户下载到的文件内容损坏。

**复现**：`L4.F1`。构造 1000 字节样本，下载路径读出的数据与原文件不相等。

**修复方向**：解码器在返回值里带 `chMap`（顶层字段，F2P1–F2P3 分别为 `[2,1,0]` / `[2,1,0]` / `[2,1,0,3]`，F2P4/F2P5 为 `null`），`DecodePanel` 存进 `decodeResult` 并随下载消息发给 SW，`serveDecodeStream` 把它传给 `readPayload`。纯加字段，不改文件结构。

### D2（高，合法输入也会错）F2P2/F2P3 下载路径不解密

**位置**：`src/lib/coders/f2p2-decode.js:93`、`f2p3-decode.js:93`

```js
entries.push({ name: nm, size, nonceData: new Uint8Array(nonceData) });
```

条目里只有 `nonceData`，没有 `counter` 与 `bits`。`DecodePanel.downloadFile` 只认 `ent.counter` / `ent.bits`，两者都是空，`serveDecodeStream` 的 `if (decJob.key && decJob.counter)` 不成立，直接返回密文。

**影响**：F2P2/F2P3 文件下载出来是 AES 密文，1 字节文件也错。

**复现**：`L4.F2`。

**修复方向**：条目增加 `counter`（12B nonce 补 4B 零成 16B）与 `bits: 32`，与 F2P4/F2P5 的返回字段对齐。纯加字段。

### D3（中，恶意输入 DoS）fileCount 超大导致长时间挂起

**位置**：`f2p1-decode.js:22` 的 `for (let i = 0; i < fc; i++)`，F2P2–F2P5 同构。

**实测**：F2P1 样本把 `fileCount` 改为 `0x7FFFFFFF`，`decodeContainer` 超过 60 秒未返回（进程被手动终止）。循环每轮推进 6 字节，靠 `extendBuffer` 的 256MB 上限兜底，用户打开恶意 BMP 会卡死页面。

**修复方向**：解析前校验 `fileCount` 上限。最小条目长度为 6 字节（F2P1）/ 22 字节（F2P4），可用「fileCount × 最小条目长度 ≤ 像素区容量」或一个固定上限（如 100 万）拒绝。

### D4（中，畸形输入静默通过）nameLen 越界静默补 0

**位置**：`f2p1-decode.js` 条目循环；F2P2–F2P5 同构。

**实测**：`nameLen=0xFFFF` 但实际只有 10 字节数据时，解码器不报错，返回一个 65535 字节、全 `\0` 的文件名，`size=0`。`readPayload` 越界时以 0 填充，`while (off + nl + 4 > buf.length)` 的扩展也读不到新字节。

**修复方向**：读名字前检查 `off + nl + 固定字段长度` 是否落在实际 payload 内，越界直接抛错。

### D5（低，畸形输入）fileCount 为负返回空列表

**位置**：`f2p1-decode.js:22`

**实测**：`fileCount=0xFFFFFFFF` 读成 `-1`，循环不执行，返回 `entries=[]`，不报错。应作为非法值拒绝。

**修复方向**：`fileCount` 按无符号解析或显式校验范围。

### D6（低，死代码）32-bit 的 F2P1–F2P3 样本不被 dispatch 识别

**位置**：`src/lib/f2p-decode.js` 的 `decodeContainer` 只在原生路径匹配 F2P4/F2P5，F2P1–F2P3 的匹配放在通道映射路径。

**现象**：用当前旧编码器（已改 32-bit）生成的 F2P1 样本，原生路径能读出 `F2P1` magic，但代码只检查 F2P4/F2P5，随后走通道映射读出乱序 magic，最终抛「不支持的 BMP 格式」。

**影响**：旧编码器已不被调用，生产影响为 0。属于遗留代码与 dispatch 假设不一致，记录备查。

## 未验证项

| 命题 | 原因 |
|---|---|
| 历史 24-bit 样本的数据跨像素区/尾巴时的行为 | 历史编码器已被改写为 32-bit，无法生成可信的 24-bit 样本；`readPayload` 旧路径越界时静默补 0，风险存在但无法用真实样本验证 |
| F2P2/F2P3 名字加密标志与实际布局不一致时的错位程度 | 需要构造多组畸形条目，本轮只覆盖合法组合 |
| 浏览器 `crypto.subtle` 与 Node WebCrypto 在 `bits=32` 下的差异 | 需要真实浏览器 |

## 修复优先级

| 优先级 | 缺陷 | 理由 | 改动量 |
|---|---|---|---|
| P0 | D2 | 下载即密文，F2P2/F2P3 完全不可用 | 条目加 2 个字段 |
| P0 | D1 | F2P1 下载内容损坏 | 解码器加 chMap + 下载链路透传 |
| P1 | D3 | 恶意 BMP 卡死页面 | 解析前加 fileCount 上限 |
| P2 | D4 | 畸形输入返回垃圾条目 | 条目循环加边界检查 |
| P3 | D5 | 非法 fileCount 静默返回空 | 解析时校验范围 |
| — | D6 | 旧编码器死代码 | 文档记录，不修 |

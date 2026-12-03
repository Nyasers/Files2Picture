# 旧格式解码器审计 · 结论

对象：F2P1–F2P5 解码器（`src/lib/coders/f2p*-decode.js`）与统一入口 `src/lib/f2p-decode.js`。
样本：`harness-legacy.js` 手工构造，按各解码器的读取语义写入像素；L8 另用恢复后的旧编码器生成。
运行：`NODE_OPTIONS=--test-isolation=none node --test tests/legacy/`

## 结论总览

| 编号 | 命题 | 结论 |
|---|---|---|
| L1 | 五格式合法样本 roundtrip 逐字节正确 | **实测通过**（5 版本 × nameEnc 组合） |
| L2 | quickDetect 正确识别五个版本 | **实测通过** |
| L3 | 错误密码必须拒绝 | **实测通过**（F2P2–F2P5） |
| L4 | 下载路径与解码器内部读取一致 | **实测通过**（D1/D2 已修复） |
| L5 | nameLen 越过实际数据必须拒绝 | **实测通过**（D4 已修复） |
| L6 | fileCount 非法值必须拒绝 | **实测通过**（D5 已修复） |
| L6b | fileCount 超大不得挂起 | **实测通过**（D3 已修复） |
| L7 | 历史 24-bit 布局的 F2P1 样本 roundtrip | **实测通过** |
| L8 | 恢复后的旧编码器生成的样本可被解回 | **实测通过** |

默认模式与 `F2P_EXPECT_BUGS=0` 严格模式均为 25/25 全绿。

## 修复记录

### D1 · F2P1 下载路径缺通道映射（已修复）

**位置**：`src/components/DecodePanel.vue`、`src/sw.js`

解码器返回 `chMap`（F2P1–F2P3 为 `[2,1,0]` / `[2,1,0]` / `[2,1,0,3]`，F2P4/F2P5 为 `null`），`DecodePanel` 存进 `decodeResult` 并随 `decode-stream-prepare` / `decode-group` 发给 SW，`serveDecodeStream` / `serveDecodeGroup` 把它传给 `readPayload`。

### D2 · F2P2/F2P3 下载路径不解密（已修复）

**位置**：`f2p2-decode.js`、`f2p3-decode.js`

条目补 `counter`（12B nonce 补 4B 零成 16B）与 `bits: 32`，与 F2P4/F2P5 返回字段对齐。`DecodePanel` 只认 `ent.counter`/`ent.bits`，现在能正常解密。

### D3 · fileCount 超大导致长时间挂起（已修复）

**位置**：`f2p1-decode.js` – `f2p5-decode.js`

解析前调用 `assertFileCount(fc)`（`f2p-core.js`），非整数、负数或超过 100 万直接抛「文件数量异常」。实测 `0x7FFFFFFF` 现在毫秒级拒绝。

### D4 · nameLen 越界静默补 0（已修复）

**位置**：`f2p1-decode.js` – `f2p5-decode.js`

条目循环以像素区容量 `m.rb * m.h` 为上限：扩展时超过容量抛「元数据越界」，`off + nl + 固定字段` 超过容量同样抛。不再用 0 填充出 65535 字节的假文件名。

### D5 · fileCount 为负返回空列表（已修复）

**位置**：`f2p1-decode.js` – `f2p5-decode.js`

`fileCount` 改为 `>>> 0` 按无符号解析，再由 `assertFileCount` 拒绝超限值。

### D6 · 旧编码器与解码器不配套（已修复）

**位置**：`f2p-core.js`、`f2p1-encode.js`、`f2p2-encode.js`、`f2p3-encode.js`

从历史提交 `f9a5e2b` 恢复 24-bit 的 `buildBMPStream24`（BPP=3，`[2,1,0]` 映射，像素区 `(3w+rp)*h ≥ ps`），F2P1–F2P3 编码器改用它。旧编码器现在能生成与解码器配套的 24-bit 样本，L8 覆盖。F2P4/F2P5/F2P6 继续使用 32-bit 的 `buildBMPStream`。

## 与 F2P6 的关系

旧格式解码器与 F2P6 解码器共用 `readPayload`、`extendBuffer`、`deriveEncKey`、`aesDecrypt`。F2P6 的测试（`tests/` 根目录）不受本轮改动影响，全量 126 个用例通过。

## 未验证项

| 命题 | 原因 |
|---|---|
| 旧格式数据跨入像素区后尾巴的行为 | 历史与恢复后的 24-bit 编码器都保证 `(3w+rp)*h ≥ ps`，数据全在像素区；该路径在当前格式下不可达 |
| F2P2/F2P3 名字加密标志与条目布局不一致的错位程度 | 需要构造多组畸形条目，本轮只覆盖合法组合 |
| 浏览器 `crypto.subtle` 与 Node WebCrypto 在 `bits=32` 下的差异 | 需要真实浏览器 |

# F2P7 端到端验证记录

## 已完成

| 环节 | 结果 |
|---|---|
| 构建 | `pnpm run build` page/sw 均编译通过 |
| 编码（UI → BMP） | 生成成功，SW 产出的 BMP 用 node 侧 `f2p7-decode.js` 解码，内容逐字节一致 |
| 识别 badge | `BMP · 32-bit · F2P7`，汇总 `1 / 1 个识别为 F2P 格式` |
| 解码（BMP → 列表） | toast「F2P7 解码完成，共 1 个文件」，列表显示 `small.bin 1.0 KB` |
| SW 下载链路 | `/files?id=…&idx=0` → 302 → `/file/<hash>/small.bin` 返回 `200`、`application/octet-stream`、`Content-Disposition: attachment` |
| 下载落盘 | 落盘文件 1024 字节，SHA-256 `b893e05f…`，与原始 fixture 逐字节一致 |
| 两次独立编码 | 两个 BMP 各自解码都还原出同一文件内容，`batchId` 不同（3982996964 / 284145029） |

几何核对（1024 字节输入）：`C = 1040`（1024 + 16 tag），`k = floor(sqrt(260)) = 16`，`w×h = 16×16`，像素区 1024 字节，尾巴 16 字节落在 `bfSize` 之外，`bfOffBits = 84`，文件 1124 字节，`84 + 1024 + 16` 吻合。

## 期间修掉的两个 bug

**1. `quickDetect` 不认 F2P7**（`src/lib/f2p-decode.js`）

它原本只读像素区前 4 字节找 F2P1..F2P6 的 marker，而 F2P7 的标识在 BMP 头 `bfReserved1`（offset 6）。加上先判 `BM` + `0x0721` 的分支，返回 `BMP · 32-bit · F2P7`。另外原有路径会走 `readBmpHeader`，那里对 `bfOffBits !== 54` 直接抛错，F2P7 根本进不去。

**2. `postMessage` 克隆失败**（`src/components/DecodePanel.vue`）

`prepareF2P7Decode` 里 `keyRaw: decodeResult.value.keyRaw` 传的是 Vue reactive 包装后的 Proxy，Chrome 的 StructuredSerialize 对 Proxy 抛 `DataCloneError`，表现是 toast「下载失败: Failed to execute 'postMessage'…could not be cloned」。改成 `Array.from(...)` 拆出裸数组即可，与 F2P6 那条路径的写法一致。

## 备注

验证过程中浏览器弹过一次下载权限提示，处理之后下载正常落盘，属于环境侧提示而非代码问题。

## 改动文件

- `src/lib/f2p-decode.js`：新增 `detectF2P7`，`quickDetect` 先走它
- `src/components/DecodePanel.vue`：`keyRaw` 改 `Array.from`

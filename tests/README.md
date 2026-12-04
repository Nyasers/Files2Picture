# F2P6 属性测试

零依赖（`node:test` + `node:assert`），不改 `src/`。固定 seed，失败可复现。

## 跑

```powershell
# 需要 Node 26（用了 WebCrypto、Blob、File、node:test）
$env:PATH = "E:\Dev\fnm\node-versions\v26.13.1\installation;" + $env:PATH

# 必须：本机沙箱禁止子进程继承管道 stdio（spawn EPERM）。
# node --test 默认每个文件起一个子进程，会被拒绝。
$env:NODE_OPTIONS = "--test-isolation=none"

node --test tests/
```

| 环境变量 | 默认 | 含义 |
| --- | --- | --- |
| `F2P_FUZZ_N` | `10000` | fuzz 主循环组数（降到 100 可秒级跑完） |
| `F2P_EXPECT_BUGS` | 未设（=1） | `1`：把已确认缺陷钉成"预期失败"，套件为绿<br>`0`：严格模式，红的就是反例本身 |

## 文件

| 文件 | 内容 |
| --- | --- |
| `harness.js` | 编码/解码封装、固定 seed 随机源、独立复算的几何与 counter 公式 |
| `INVARIANTS.md` | I1–I11 的命题、代码落点、判定方式、实测结论 |
| `FINDINGS.md` | 运行摘要、6 个反例（F1–F6）、已通过的结论、未验证项、修复优先级 |
| `i1-geometry.test.js` … `i11-segment-size.test.js` | 每条不变量一组属性测试 |
| `fuzz.test.js` | 固定 seed 的 10000 组随机往返 + 分片/损坏/缺卷 fuzz |

## 关键设计

**可复现**：`installSeededCrypto(seed)` 用 `Object.defineProperty` 把
`globalThis.crypto.getRandomValues` 换成 mulberry32 实现，`crypto.subtle` 保持真实。
所有随机性都来自 seed，断言消息内嵌 seed 与全部参数。

**harness 镜像生产调用链**：`encodeFiles` 复刻 F2P6 时代的 `src/sw.js:runEncode`
（该入口已归档，现行编码只走 F2P7）的派生/分卷/加密顺序；`decodeAll` 复刻 `src/components/DecodePanel.vue:submitDecode`
的索引卷识别/数据卷校验/文件提取顺序。测的是真实路径，不是简化版。

**已知缺陷钉桩**：`knownBug(id, invariantHolds, detail)` 在默认模式下断言
"缺陷存在"，在 `F2P_EXPECT_BUGS=0` 下断言"不变量成立"。这样套件既保持绿色，
又能在缺陷被修好时立刻报警。

**负空间也测**：`I5.C` 证明"CHUNK 不是 16 的倍数必然破坏等价性"，
`I2.F1b` 证明"F2P6 主路径不可达 F1"，`I8.i` 证明"BMP 头可忽略字段确实可忽略"。
这些不是 bug 断言，而是把隐含前提固定成可执行证据。

## 修复状态

| 缺陷 | 状态 | 回归用例 |
| --- | --- | --- |
| F1 pad() 丢字节 | **已修复** | `I2.F1` / `F1a` / `F1b` / `F1c` |
| F3 nameLen 截断 | **已修复** | `I10.F3` / `F3a` / `F3b` |
| F4 重复 segID | **已修复** | `I7.F4` / `F4b` / `F4c` / `F4d` |
| F5 载荷截断静默短返回 | **已修复** | `I8.F5` / `F5b` / `F5c` |
| F2 8B 字段 `[lo][lo]` | 待修（需两侧同改 + 版本迁移） | `I9.a` 钉桩 |
| F6 无完整性校验 | 设计边界 | `I8.F6` 钉桩 |

严格模式下只应剩 `I8.F6` 与 `I9.a` 两条失败，属预期。

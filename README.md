# Files2Picture · F2P7

把任意文件打包隐写到 32-bit BMP 像素里，一张图带走。加密、流式、纯前端。支持**分卷编码**突破单 BMP 文件大小限制。

## 特性

- **分卷编码** 索引分卷包含文件条目 + 部分数据，数据分卷只有数据，多 BMP 无缝拼接
- **加密打包** AES-256-GCM 分块认证（v0 512 KiB / v1 1 MiB 一块），PBKDF2 密钥派生，密码错误由认证标签暴露
- **表压缩** 文件表整表 deflate-raw（v1），1 万条目的表密文从 130–190 KB 降到 23–24 KB
- **超大文件支持** 单文件上限 2⁵³ − 1，文件数上限 1,000,000（编解码同值），总 payload 不限
- **BGRA 原生编码** 数据字节按像素的 BGRA 顺序直接写入，零通道映射开销
- **32-bit BMP 直写** 每像素 4 字节，Alpha 通道承载数据，密度比 24-bit 高 33%
- **正方形像素区** 边长取 `sqrt(C/4)` 的下取整，BMP 打开是一张正方形噪点图；装不下的余量直接续在 bfSize 之外，没有为对齐白填的字节
- **流式处理** Service Worker 拦截 GET /file/，ReadableStream 分块推送，浏览器直写磁盘
- **顺序编码协调器** 分卷逐个编码，内存峰值可控，无每分卷子任务
- **任务历史** 编码/解码完成后保留记录，进度条定格 100%，可追溯近期任务
- **拖拽排序** 编码区文件列表支持拖拽调整顺序，解码顺序与编码一致
- **Tab 状态保持** 当前选中的编解码/任务标签页在 session 内持久化，刷新页面后自动恢复
- **编解码分离** 顶部标签切换，互不干扰
- **纯前端** 所有操作在浏览器完成，不上传服务器
- **Service Worker 指示灯** 页脚实时显示 SW 生命周期状态，七色联动文字变色

## 二进制格式

### F2P7（当前格式）

BMP 规格：**32-bit BI_RGB**，行步长 = 宽度 × 4。元数据全部收在 54 字节 BMP 头里，借用 `biSizeImage`、`biXPelsPerMeter`、`biYPelsPerMeter`、`biClrImportant` 四个字段，不再有独立的分卷头。

```
 0   2   bfType           "BM"
 2   4   bfSize           文件长度，不含尾巴
 6   2   bfReserved1      0x0721     格式标识
 8   2   bfReserved2      0x0001     版本号
10   4   bfOffBits        54 + 表密文长
14   4   biSize           40
18   4   biWidth          w
22   4   biHeight         h
26   2   biPlanes         1
28   2   biBitCount       32
30   4   biCompression    0
34   4   biSizeImage      batchId
38   4   biXPelsPerMeter  material[0..4]
42   4   biYPelsPerMeter  material[4..8]
46   4   biClrUsed        0
50   4   biClrImportant   segID
```

两段互不相干的密文：

- 文件表 `[54, bfOffBits)` 整段一次 GCM，nonce 序号固定 `0xFFFFFFFF`
- 数据段从 `bfOffBits` 起，每块 `blockSize`（v0 512 KiB，v1 1 MiB），每块尾随 16 字节 tag，块 `j` 偏移 `bfOffBits + j × (blockSize + 16)`

`nonce(12) = material[0..8] || u32BE(序号)`，key 由索引卷的 `material` 派生一次、全批共用。

`dataLen` 不占字段，由实际文件长度与 `bfSize` 推出：`n = ceil(C / (blockSize + 16))`、`dataLen = C − 16n`。

完整规格、参数表与实测数据见 [`docs/F2P7-SPEC.md`](docs/F2P7-SPEC.md)。

### 历史格式

F2P6 及更早的字节布局记录在 [`docs/DRAFT-6.md`](docs/DRAFT-6.md) 与 [`tests/legacy/FORMATS.md`](tests/legacy/FORMATS.md)，仅供解码兼容参考。

### 向下兼容

解码器自动识别 F2P7 / F2P6 / F2P5 / F2P4 / F2P3 / F2P2 / F2P1：

| 版本     | 魔数         | BMP 位深 | 通道映射         | Counter 宽度 | 备注       |
| -------- | ------------ | -------- | ---------------- | ------------ | ---------- |
| **F2P7** | `0x0721`     | 32-bit   | BGRA 原生        | GCM 分块     | 分卷编码   |
| F2P6     | `0x46325036` | 32-bit   | BGRA 原生        | 128-bit      | 分卷编码   |
| F2P5     | `0x46325035` | 32-bit   | BGRA 原生        | 128-bit      | 单 BMP     |
| F2P4     | `0x46325034` | 32-bit   | BGRA 原生        | short        |            |
| F2P3     | `0x46325033` | 32-bit   | `[2,1,0,3]` 映射 | short        |            |
| F2P2     | `0x46325032` | 24-bit   | `[2,1,0]` 映射   | short        |            |
| F2P1     | `0x46325031` | 24-bit   | `[2,1,0]` 映射   | 无加密       |            |

编码入口只使用 F2P7。F2P1–F2P6 编码器保留在 `src/lib/coders/` 作为历史归档，不接入编码入口，仅用于生成旧格式样本；解码侧持续兼容 F2P1–F2P7，回归测试见 `tests/legacy/`。

## 架构

编解码在 Service Worker 中执行，页面仅负责 UI 交互。下载通过 SW fetch 拦截 + 302 重定向 + ReadableStream 直出。

```
编码区点击生成 → postMessage encode → SW 预计算分卷布局
              → 回复 encode-ready（含分卷数）
              → triggerDownload("/files?id=<jobId>&idx=0") (× segCount)

解码区点击下载 → postMessage f2p7-decode-group（旧格式走 f2p6-decode-group / decode-group）
              → SW 存储分组信息
              → triggerDownload("/files?id=<gid>&idx=<n>")
```

下载触发链路：

```
页面: 创建隐藏 iframe，src = /files?id=<xxx>[&idx=<n>]
 SW:  拦截 GET /files
      → 查 pendingEncodeGroups / pendingDecodeGroups / pendingF2P6DecodeGroups / pendingF2P7DecodeGroups
      → 派生 hash = SHA1(id[+idx])
      → 注册 fileRoutes[hash] = { id, idx, kind }
      → 302 → /file/<hash>/<filename>

页面: iframe 跟随 302
 SW:  拦截 GET /file/<hash>/<filename>
      → 查 fileRoutes，清除条目
      → 创建 ReadableStream 分块推送
      → 设置 Content-Disposition: attachment + Content-Length
      → 浏览器接收流式写入磁盘
```

批量下载逐个触发 `triggerDownload`，各 iframe 独立导航互不抢占。

SW 不缓存完整文件，逐 chunk 读写，内存占用稳定在 `chunkSize × 8` 左右。

### 编码流

编码使用 `precomputeSegments` 预计算分卷布局，然后通过 `encodeSegmentsSequentially` 顺序协调器逐个编码。每个分卷通过 `ReadableStream` 推送 BMP 头部 + 像素行 + 尾巴；数据段按版本块大小（v0 512 KiB / v1 1 MiB）一块做 AES-GCM，块之间彼此独立，读文件时按 `chunkCap` 分块以减少内存峰值。

## 源文件结构

```
src/
├── index.html         ← 页面骨架
├── main.js            ← 入口，挂载 Vue 应用并注册 SW
├── style.css          ← 暗色主题样式
├── App.vue            ← 根组件：布局 + 标签切换
├── assets/
│   ├── favicon.svg    ← 站点图标
│   └── manifest.json  ← PWA manifest
├── components/
│   ├── TopBar.vue     ← 顶部标签栏 + ChunkSize 选择器
│   ├── EncodePanel.vue← 编码面板：文件拖放、密码、分卷大小、提交
│   ├── DecodePanel.vue← 解码面板：图片选择（按文件头识别，不限后缀）、密码、解码触发
│   ├── TasksPanel.vue ← 任务列表：实时进度 + 历史记录
│   ├── ToastHost.vue  ← Toast 通知容器
│   └── SWStatus.vue   ← Service Worker 状态指示灯
├── composables/
│   └── useSettings.js ← localStorage 设置持久化
├── sw.js              ← Service Worker：编解码执行 + 流式下载拦截 + PWA 缓存 + 顺序协调器
└── lib/
    ├── sw-client.js       ← SW 通信层（消息投递、Toast、triggerDownload）
    ├── f2p-core.js        ← 核心库（加密工具、BMP 构建/读取、魔数常量）
    ├── f2p-encode.js      ← 编码入口，只导出 F2P7 编码器
    ├── f2p-decode.js      ← 解码入口，自动识别版本派发
    └── coders/
        ├── f2p7-const.js  ← F2P7 常量与版本参数表
        ├── f2p7-encode.js ← F2P7 编码器（几何选择、表段/数据段 GCM、进度/取消）
        ├── f2p7-decode.js ← F2P7 解码器（头解析、表解、按块提取）
        ├── f2p6-encode.js ← F2P6 编码器（归档，不接入编码入口）
        ├── f2p6-decode.js ← F2P6 解码器
        ├── f2p5-encode.js ← F2P5 编码器（归档，不接入编码入口）
        ├── f2p5-decode.js ← F2P5 解码器
        ├── f2p4-decode.js ← F2P4 解码器
        ├── f2p3-decode.js ← F2P3 解码器
        ├── f2p2-decode.js ← F2P2 解码器
        └── f2p1-decode.js ← F2P1 解码器
```

## 使用

```bash
npm install
npm run build    # 生产构建 → dist/
npm run dev      # 开发 → http://localhost:3000
```

1. 编码：拖放文件 → 可选密码 → 可选分卷大小 → 拖拽排序 → 生成图片
2. 解码：拖放图片（不改后缀也认，按文件头识别，支持多选）→ 输入密码 → 解码分卷 → 点选或批量下载
3. 任务：实时进度条，完成后保留记录供查阅

## 密码说明

- 留空 = 空字符串密钥（每卷有随机 material，密文每次都不同）
- 设密码 = 自定义密钥
- 解码时密码错误会让文件表那一段 GCM 认证失败，直接报错
- F2P7 加密所有内容（文件表 + 数据），不存在只增熵不加密的分支

## 分卷大小

编码区有分卷下拉菜单。选 0（默认）不分卷，全部数据装入单个 BMP。选 10MB+ 时自动切分，每张 BMP 不超过目标大小。解码时只需将所有 BMP 一起拖入解码区，解码器自动识别索引分卷和数据分卷。

## 分块大小

顶部栏可调，编解码共用。它决定的是**读文件的粒度**，加密块固定为版本参数（v1 1 MiB），两者无关。大块（4 MB+）适合高性能设备，小块兼容低端设备，实际取值会被设备能力上限截断。选择值自动持久化到 localStorage。

## 构建

```bash
npm install
npm run build    # Rspack + html-minifier-terser
```

产物在 `dist/`，通过任意静态托管部署。

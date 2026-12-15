# 更新日志

## 2026-12-15

### 响应浏览器暂停/取消：全路径背压与取消通知

- 背压补全到全部下载流：legacy 单文件/分组解码、F2P6 解码流 enqueue 前均检查 `desiredSize`（与 F2P7、编码一致），消费端不拉取就等
- 编码分卷流 cancel：除了置 `job.cancelled`，补发 `job-update cancelled`（任务面板立即变「已取消」）；协调器 cancelled 分支同样兜底通知
- 取消后 `reportProgress` 不再上报编码器收尾的 `onProgress(1)`（不再出现取消后跳到 100% 的消息）
- 浏览器实测（dist + 本地静态服）：300 MB 编码，读一块后停住 → 进度停在 23% 不再上涨（背压生效），恢复读取后读完 300 MB 正常 `job-done`；中途 `reader.cancel()` → 收到 `job-update cancelled`
- 注意：暂停响应不是瞬时的，浏览器传输层会先缓冲（本机约 70 MB）才会把反压传到 SW；暂停后的缓冲上限由浏览器决定，非本侧可控

### 审查修复：任务列表响应式、下载结算、编码协调器语义与背压

- TasksPanel：`running` 改 `reactive(new Map())`（之前普通 Map，运行中任务不显示、进度不动，只在结束时随 history 重算跳出来）；`handleJobsList` 只收 running；`onSWMessage` 返回退订函数，`onUnmounted` 真正退订
- sw-client：`sendToSW` 在 controller 未就绪时排队（不再静默丢弃，如首次 list-jobs）；`waitForSw` 改为等 `controllerchange` + 15s 兜底，不再 20ms 死循环；`triggerDownload` 改成单一全局分发器（不在每次下载各注册一个消息监听器）；`toast` DOM 降级前判空；新增 `newJobId()` 取代同毫秒碰撞的 `Date.now()`
- `volumeFileName` 支持非纯数字 id（newJobId 的 base36+随机后缀），不再回退成当前时间
- 编码协调器：等已建流的卷都编码完再下结论；有卷 30s 没等到请求或分卷出错时报 `job-error`，不再静默报「完成」；分卷流 catch 广播 job-error；同卷重复请求先释放旧等待者（409）
- 背压：编码 `writeDataBlocks` 与 F2P7 解码流 enqueue 前轮询 `desiredSize`（消费端未拉取就等），不再把整卷/整文件提前解进流队列
- 编码分卷组未启动（没收到请求）按 TTL 清；`sweepDecodeGroups` 在每条 SW 消息入口都跑；运行中但 30 分钟无活动的 job 由 `sweepFinishedJobs` 回收（`postToClients` 记 `lastActivityAt`）
- DecodePanel：在飞检测 promise 存入 `detectTasks`，`ensureDetected` 等它而不重发
- 验证：`node --test tests/` 189 通过；浏览器实测 3 文件编解码 + 批量下载、12 MB 分 2 卷编码（1.7 s 完成、无失败、iframe 清零）、5 MB 单文件解码下载正常

### 资源回收、并发去重与大列表截断

- SW `listJobs()` 只返回运行中的 job，刷新后已完成的 job 不会再被当成「运行中」恢复；终态 job 在 `postToClients` 记 `finishedAt`，`sweepFinishedJobs` 10 分钟后释放（页面刷新后没人发 `consume` 时兜底）
- `sweepDecodeGroups` 把 `pendingDecodeStreams` 与 `fileRoutes` 一并按 10 分钟 TTL 清理（两者创建时记 `createdAt`）
- F2P7 解码 prepared 改用 promise 缓存：并发下载时不再各自重建（万卷场景会重复读上万次头），数据卷头每批 64 并发读
- 编码：sink `flush` 后释放缓冲，全走 `writeBlock` 的编码不再每卷多分配 4 MiB；`encodeDataSegment` 复用 `job.starts`（不再每卷 O(文件数) 重建）；`buildFileTable` 复用 NUL 单字节数组
- DecodePanel：异步检测改为 reactive entry 直接改字段 + `detectedCount` 计数，去掉每个回调 O(n) 的 `find` 与 `detectSummary` 重算；`ensureDetected` 并发 8；`detectF2P7Index` 分批并发读头；图片列表与结果列表超过 200 行截断渲染，可点「显示全部」展开
- EncodePanel：列表同样 200 行截断；`indexFixedBytes` 按 v1 表布局（去 flags/pathLen）重算，仍是不计压缩的保守上界
- 新增 3 条测试：sink `writeBlock` 与 `write` 交错、仅头/表 `finish` 长度精确、多卷编码 `job.starts` 复用
- 验证：`node --test tests/` 188 通过；浏览器实测 3 文件包提取/批量下载、250 文件包截断→展开 250、205 文件编码列表截断→展开、编码生成完成

### 去掉条目 flags 空字节，升版本 0x0001

- 条目布局从 `[flags][size][pathLen][path]` 改为 `[size][pathLen][path]`，每条少 1 字节
- `F2P7_VERSION` 升到 `0x0001`，编码端只出 v1；v0 留在 `VERSION_PARAMS` 里，解码端照旧能解
- 版本表新增 `entryFlags`，解析器按版本决定是否读 flags；v0 的 `E_FLAGS` 保留
- `buildFileTable` / `precomputeSegments` / `encodeAll` 接受可选版本参数，测试用 0 造旧产物验证兼容
- SPEC §5/§11/§12/§13、DRAFT §2.2/§2.3/§5.5、README 头表同步

### 补上总览里列出的几处缺口

- 缺卷降级真正落地：新增 `planAvailability` / `missingSegIDs`，按 `segID` 连续累加的 `coverageEnd` 判定每个文件能否完整还原；缺口之后的卷不再错位到 `E_BLOCK`
- `decodeAll(..., { ignoreMissing: true })` 现在跳过缺失条目、其余照解，`files[i]` 用 `missing: true`、`data: null` 占位
- 解码结果列表给缺失条目打「缺卷」标并禁用勾选与下载，批量下载只下可还原的；toast 报可还原数量
- `MAX_FILE_COUNT = 1,000,000` 提到 `f2p7-const.js`，编解码共用，编码端超限直接报错；README 从 2³² 改成同值
- `detectF2P7Index` 遇到多个索引卷报错，不再静默取最后一个
- 实测更正：PBKDF2 853793 次在 Chrome 里跑 116 ms、期间 rAF 最大帧间隔 7 ms，WebCrypto 不阻塞主线程，不需要搬 Worker

### v1 补上表结构优化：路径 NUL 终止 + 表压缩

- 条目改为 `[varint size][path][0x00]`，去掉 `pathLen`，每条再省 1 字节
- 文件表整表 deflate-raw 压缩：1 万条目表密文 130–190 KB → 23–24 KB；解压上限 `MAX_TABLE_PLAIN = 512 MiB`
- `precomputeSegments` / `buildFileTable` 改 async（压缩流是异步 API），sw.js / bench / 测试同步改 await
- v0 保持旧布局（flags + pathLen，不压缩），解码端按版本分派
- SPEC §4/§5/§8/§12/§15、DRAFT §2.2/§2.3/§2.4 同步

### v1 块大小改 1 MiB + 解码省一次 KDF

- `VERSION_PARAMS.blockSize` 真正生效：v1 块 512 KiB → 1 MiB，数据 tag 密度 0.0031% → 0.0015%（64 MiB 从 2048 B 降到 1024 B）；v0 保持 512 KiB
- `dataCipherLen` / `plainForCipherBudget` / `writeDataBlocks` / `decryptLocal` / `decodeHeader` 全部按版本取 blockSize
- `decodeHeader` 返回 `blockSize`，`decodeIndexSegment` 返回 `blockSize` 与 `version`，SW 重建 indexInfo 时带上
- 解码不再重复跑 KDF：`decodeIndexSegment(..., { extractable: true })` 的 key 直接导给 SW，省一次 116 ms PBKDF2
- SPEC §2/§7/§8/§10/§12/§13/§14、DRAFT、README、代码注释同步

### 输出文件名：卷号按实际宽度对齐，单卷不带编号

- 新增 `volumeFileName(id, idx, segCount)`（`f2p7-const.js`），`sw.js` 两处文件名改用它
- 单卷：`F2P.<shortId>.bmp`；多卷：`F2P.<shortId>.<hex 卷号>.bmp`，宽度按最大卷号的十六进制位数（2 卷 1 位，17 卷 2 位，257 卷 3 位）
- 之前固定 8 位（`00000000`），单卷也带 `.0`

### 解码效率：块对齐切片 + 明文块缓存 + 卷头缓存

- `serveF2P7DecodeStream` 不再固定 512 KiB 切片：`nextChunkLen` 止于 GCM 块边界，v1 1 MiB 块每块只解一次（原先每块被两个 512 KiB chunk 各解一遍）
- 新增明文块缓存 `group.blockCache`（FIFO 4 块 ≈ 4 MiB）：`extractFileDataRange(..., { cache })` 命中即切块，同批小文件共享块只解一次
- 卷头与 segment map 只解析一次，缓存在 `group.prepared`（原先每个文件重新 `decodeHeader` 全部卷）
- 实测（Node 16 核）：并发加密 par 4/8 → 1.4–1.9×；当时以「写盘瓶颈」为由未做，下一轮补上（见下节）
- sink 每块 1 MiB 复制 + 每 4 MiB 新分配缓冲未改（收益 ~0.1 ms/MiB，涉及缓冲所有权，不划算）
- 测试：`nextChunkLen` 边界；缓存命中只解一次；1.5 MiB 流式模拟只解 2 块

### 块级并行：编码并发读+加密，解码并发预取

- 编码：`writeDataBlocks` 并发 4 块（`BLOCK_CONCURRENCY`，可 `opts.concurrency` 覆盖）：读块与 GCM 并行，写 sink 仍按块序；取消与错误照常传播
- 解码：`serveF2P7DecodeStream` 预取窗口 4 块（`LOOKAHEAD`）并发解密、按序 enqueue
- 实测（Node，64 MiB 含 KDF 128 ms）：c1 299 ms / c2 238 / c4 240 / c8 252；去 KDF 约 171 → 110 ms（~1.5×）
- 内存峰值：编码 4 块 × 2 MiB ≈ 8 MiB；解码预取 4 块明文 ≈ 4 MiB + 块缓存 4 MiB
- 测试：185 全量在默认并发 4 下通过；浏览器实测 5 MiB 编码完成、3 MiB 多文件解码并批量下载完成

### 泄漏修复 + 编码直推 + decodeAll 块缓存

- 解码分组子集化：DecodePanel 只把本次要下载的条目交给 SW（`prepareF2P7Decode(indices)` / `prepareF2P6Decode(indices)`），`group.entries.length` 即请求数，用完即删；原先把全量 entries 放进 group，只下部分文件时 group（含 key 与 4 MiB 块缓存）永久残留
- 补上丢了的 `handleF2P6DecodePrepare`（SW 有调用无定义，F2P6 解码分组下载此前会 ReferenceError）
- 解码分组加 `createdAt` + `sweepDecodeGroups` 10 分钟 TTL 兜底清理（legacy / F2P6 / F2P7）
- 编码：`createBmp7Sink.writeBlock` 整块直推，头/表先 flush，之后密文块不再复制进 4 MiB 缓冲；`readGlobalData` 跨多文件改 `Promise.all` 并发读
- 解码：`buildSegmentMap` 导出，SW prepared 时算一次 `segs` 传入；`decodeAll` 内部用明文块 FIFO 缓存（4 块）
- 实测 10000 × 1 KiB：`decodeAll` 15,911 ms → 171 ms（93×，共享块只解一次）；64 MiB encode 242 ms / decode 267 ms 持平
- 测试 185 通过；浏览器实测子集批量下载 2/3、单文件下载均正常

## 2026-12-14

### 像素区几何改为正方形

- `chooseGeometry` 改为 `k = max(1, floor(sqrt(floor(C/4))))`、`w = h = k`，像素区恒为装得下的最大正方形
- 去掉候选宽度表 `CANDIDATE_WIDTHS` 与「尾巴最短」的选宽循环，也没有 `C < 1024` 的横条特例
- 尾巴上界从 `4w` 变为 `8k+4`，占卷仍是 `1/k` 量级；解码端逻辑不变，旧扁长像素区继续可解
- 单卷上限随 `biHeight` 抬到 `4×65535² ≈ 17.18 GB`，超出时编码端报错

### 解码输入不限定后缀

- 解码区去掉 `accept="image/bmp"`，点选与拖放都不再按后缀过滤，格式判断只走文件头
- 未识别的文件在列表里带灰色「未识别」徽章，点提取时先补齐异步检测再判定
- 没有识别到 F2P 格式的文件时给出提示，不再静默返回

## 2026-12-04

### F2P7 接入与编码格式收口

- 新增 F2P7：元数据全部收进 54 字节 BMP 头，文件表与数据段分两段 GCM，数据块 512 KiB
- 编码入口只导出 F2P7；F2P1–F2P6 编码器保留在 `src/lib/coders/` 作为历史归档，不接入入口
- 编码区移除格式下拉，界面不再提供旧格式输出
- 解码侧继续兼容 F2P1–F2P7
- 同步 F2P6 编解码重写与编码块分档（64 MB 在浏览器端从 1755 ms 降到 312 ms）

## 2026-07-19

### Vue 迁移

- 源码从原生 JS 模块重构为 Vue 3 组件架构，新增 App.vue 根组件
- UI 各模块拆分为独立 Vue 组件：TopBar、EncodePanel、DecodePanel、TasksPanel、ToastHost、SWStatus
- 新增 composables/useSettings.js 统一管理 localStorage 持久化
- 新增 assets/ 目录（favicon.svg、manifest.json）
- 构建配置新增 vue-loader
- 修复 header 由原生 DOM 构造到 Vue 模板的衔接问题
- 同步更新 package.json 依赖及 rspack 配置

## 2026-07-03

### F2P6 分卷编码

**F2P6 格式设计**

- 数据级分卷：索引分卷 (segID=0) 含文件条目 + 部分数据，数据分卷 (segID>0) 只有数据
- 索引分卷用 segSalt 加密全部内容，数据分卷各有独立 segSalt 通过 indexSalt 加密保护
- `precomputeSegments` 根据目标 BMP 文件大小自动计算分卷数量和每卷数据量
- 分卷间通过 `encMagic` 校验密码和同批归属
- 文件条目与数据共享同一 AES-CTR 流（不独立加密文件名）

**顺序编码协调器**

- 所有分卷下载请求同时触发，SW 内逐个编码，降低内存峰值
- `encodeSegmentsSequentially` 按 segID 顺序循环，每分卷完成后再 resolve 该分卷的 deferred stream
- 无每分卷子任务，编码在任务管理器中显示为单个合并任务

**流式解码 (F2P6)**

- `serveF2P6DecodeStream` 通过 `/file/<hash>/<filename>` 拦截流式响应
- `extractFileDataRange` 按 64KB 块提取指定文件的指定字节范围
- 全局坐标映射：索引分卷数据部分 as segID=0 + 数据分卷按 segID 排序后赋予连续 globalStart/globalEnd
- 支持分卷跨区读取（单个文件可跨越索引分卷和数据分卷）

**块加密 (chunked AES-CTR)**

- 数据分卷每 64KB chunk 独立加密，`blockOff = 1 + offset/16` 保持计数器连续
- 支持进度上报和取消回调（`onProgress` / `isCancelled`）

**魔数集中管理**

- 所有版本魔数 `F2P1`–`F2P6` 移至 `f2p-core.js` 统一导出
- 各编码器/解码器改为 import 常量，消除硬编码

**解码状态重构**

- 7 个全局变量 (`decFile`, `decEntries`, `decKey`, `decBmpMeta`, `decDataStart`, `decSel`, `dd`) → 单一 `decResult` 对象 + `decSel` 列表
- `decResult = { type: "f2p6"|"legacy", entries, indexInfo, dataSegments }`
- 文件选择支持多选，F2P6 自动在所有选中的 BMP 中找索引分卷和数据分卷

**分卷大小选择器**

- 编码区新增分卷大小下拉菜单（10MB–4GB）
- 实时校验文件列表是否能在索引分卷中装下
- 不设分卷时 (0) 全部数据装进索引分卷，保持向后兼容

**修复：`extractFileDataRange` 偏移量错误**

- `readStart` / `fileEnd` 未加 `entry.globalOffset`，流式解码所有文件从全局偏移 0 读
- 导致所有提取文件都包含文件 0 开头的数据（按各自大小截断）
- 非流式 `extractFileData` 不受影响（已正确使用 globalOffset）

**其他改动**

- 术语统一：分片/分包 → 分卷
- `encode-tab.js` 新增 `rmF` 删除按钮
- `localStorage` → `sessionStorage` 用于 tab 状态持久化
- `main.js` 清理 SW 初始化流程
- 移除 `/seg-dl` 路由，全部走统一 `/files?id=X&idx=Y`
- F2P1-F2P5 编码器保留但不再从 `f2p-encode.js` 导出
- F2P5 及更早版本解码路径未受影响

## 2026-07-02

### 密码输入框回归普通文本框

- 密码 input 从 `type="password"` 改回 `type="text"`，浏览器不尊重 `autocomplete="off"`，且密码管理器会干扰密码框
- 移除密码可见性切换按钮（🙈/👁️）及 `setupPwdToggle` 逻辑，`type="text"` 天然可见无需切换
- 移除 `.pwd-toggle` 相关 CSS 样式
- README 同步更新：移除特性列表和密码说明中的窥视切换相关文案

## 2026-07-02

### F2P5 格式升级 + 任务历史 + 质量加固

**F2P5 格式升级**

- 魔数 `0x46325034` → `0x46325035`（F2P5）
- AES-CTR 从 short counter（96-bit?）升级为 **128-bit 完整 counter**，name/data nonce（12B）→ name/data counter（16B），counter 宽度与密钥块一致，无截断无溢出
- `buildCtr` 重构：接受 `bits` 参数，`normalizeBits` 统一边界（1-128），partial byte 掩码保留 nonce 高位，与 WebCrypto `length` 语义对齐
- 统一编码入口：`f2p5-encode.js` 提供 `precomputeBmp` + `writeF2P5Header`，SW 编码路径改用此模块，消除内联布局计算与编码器之间的差异
- 新增 `f2p5-decode.js`，解码入口 `decodeContainer` 优先检测 F2P5
- `f2p-encode.js` 代理到 `coders/f2p5-encode.js`，`f2p4-encode.js` 不再存在

**密码 UI 增强**

- 密码 input 从 `type="text"` 改为 `type="password"`，加 `autocomplete="off"`
- 新增密码可见性切换按钮（🙈 / 👁️），`ui-shell.js` 中 `setupPwdToggle` 统一处理编码/解码两个输入框
- CSS 新增 `.pwd-toggle` 按钮样式

**Tab 状态持久化**

- 当前标签页信息写入 `sessionStorage`（`f2p.tab`），页面刷新后自动恢复
- 多标签页互不干扰，`switchTab` 统一管理持久化

**任务历史系统**

- `task-manager.js` 全面重构：完成/错误/取消的任务不再被移除，而是移入 `taskHistory[]`
- 保留最近 50 条记录，active jobs 在上方、history 在下方以 `opacity: 0.7` 区分
- `renderTasks()` 全量渲染取代 `removeTaskItem()` 增量删除
- 已取消任务 (`job-update status=cancelled`) 正确进入历史，不再静默消失
- `.task-item.history` CSS 给历史任务视觉区分

**健壮性加固**

- 全模块添加 `"use strict"`（15 个文件全部加严）
- `f2p2-decode.js` / `f2p3-decode.js` 修复 `const size` hoisting 问题（`size` 在 if/else 分支各用 `const` 声明，无法在分支外访问 → 改为外层 `let size`）
- `sw.js` 中 `pendingStreams.delete(jobId)` 加入异常/超时路径清理，防止内存泄漏
- `jobs.delete(jobId)` 加入 cancel/error 处理器，取消后正确移除 job
- `serveEncodeStream` 的 `cancel()` 回调异步设 status，与 `job-update` 消息路径一致

**编码 UI 重置**

- 编码提交后重置拖放区文字为「拖放文件，或点击选择」、按钮文字为「🎨 生成」

**进度显示优化**

- 多文件编码时 `currentFile` 改为 `[i/n] filename` 格式，清晰指示当前处理到第几个文件

### 修复：尾巴数据错序导致的 hash 不一致

**问题**：文件编码后编解码 hash 不一致，分块越大越明显。

**根因**：`sw.js` 中 `bmp.pad()` 重构（3ca5f79）将尾巴从 `wChunk` 内联写入改为返回独立 `tailBuf`，调用者在 `runEncode` 末尾同步 `push(tail)`。但像素行通过 `writeChain` Promise 链异步推送（`flushRow` 做 `writeChain.then(() => onRow(copy))`），同步 `push(tail)` 先于微任务中的行回调入队，导致 BMP 字节顺序错乱：尾巴数据出现在像素行之前。解码器从偏移 54 读到的是尾巴数据而非文件内容。

**修复**：将 `push(tail)` 移至 `await bmp.flushAll()` 之后，确保所有像素行入队完成后再推尾巴。

## 2026-07-01

### Service Worker 指示灯

- 页脚新增 SW 状态指示器，七色圆点 + 文字标签，标签跟随状态变色
- 状态：不支持/注册中/安装中/等待激活/新版本可用/更新中/已就绪/注册失败
- 首次激活与运行时更新区分，`classList` 维护状态类，`<div>` 改为 `<span>`
- 无障碍 `role="status"`，`prefers-reduced-motion` 支持

### 下载派发重构

- **去掉 iframe + POST 表单**：`postViaIframe` → `triggerDownload`（隐藏 `<a>` + `click`）
- **REST 路径**：`POST /dl`（formData）→ `GET /files?id=xxx[&idx=n]` + `GET /file/<hash>/<filename>`
- **302 重定向**：`/files` 只做查询和跳转，`/file/` 只做流式响应，职责分离
- **hash 派生**：`SHA1(id[+idx])` 唯一确定文件，路径不挂 idx
- **批量串行化**：循环中 `await waitForJobStart`，等 SW 回 `job-start` 信号再触发下一个，消除导航抢占
- **Content-Disposition 简化**：只写 `attachment` 不写 `filename`，浏览器从 URL 末尾取保存名
- **清理`download`属性**：回归导航式下载，不依赖 `<a download>`

### 握手简化 + 增量渲染

- 编码：`encode-stream-prepare` / `encode-stream-ready` 独立握手合并入 `encode` 消息，SW 同步设 pendingStreams 后立即回复 ready，再异步跑 runEncode
- 解码单文件：`handleDecodeStreamPrepare` 改为同步设 pending 条目，`crypto.subtle.importKey` 的 Promise 存入 `keyPromise`，fetch handler 推迟 await
- 解码批量：同上，`keyPromise` 延迟到 fetch handler
- 解码流中 `readBmpHeader` 移出循环体，每 chunk 不再重复解析 BMP 头
- 任务列表改为增量 DOM 更新，不再全量 `innerHTML` 重绘

### 编码流等待 Promise 化 + 解码器自包含

- `runEncode` 等 `pc.push` 从 5ms 轮询改为 Promise 桥接，ReadableStream `start` 回调完成时 resolve，消除竞态隐患
- `decMetaStream` 从 `f2p-core.js` 移除，元数据解析内联进各解码器自身：
  - `f2p1-decode` / `f2p2-decode` / `f2p3-decode` / `f2p4-decode` 各自维护自己的条目循环
  - 公共的 `extendBuffer` 保留在 core 中，四个解码器共享

## 2026-06-30

### F2P4 重构

最大规模的一次重构。

**格式升级：F2P4（当前格式）**

- 32-bit BMP，BGRA 原生字节序，不需要通道映射
- 像素区取最大完全平方数 k²（k² × 4 ≤ payload），尾部数据以 BMP 额外数据存放，bfSize 停在像素区边界
- 文件名强制 AES-CTR 加密

**代码结构**

- 删除 TIFF 编解码器（初版尝试后弃用）
- 按格式版本拆分独立解码器：`f2p1-decode.js` / `f2p2-decode.js` / `f2p3-decode.js` / `f2p4-decode.js`
- 新增 `f2p4-encode.js`（预计算 BMP 尺寸 + 元数据写入）
- `f2p-encode.js` / `f2p-decode.js` 作为统一入口
- SW 编码逻辑使用 `precomputeBmp` + `buildBMPStream` 分块推送

**UI**

- 编码区文件列表：拖拽排序、删除、滚动位置保持
- 解码区文件列表：全选、批量下载
- chunk size 选择器 + 内存占用提示
- Toast 通知系统

### TIFF 尝试（已回退）

尝试加入 TIFF 格式支持，走过编码、解码、分组解码、IFD 重构后，最终认为维护成本过高，随 F2P4 重构一并删除。

### 微调

- 文件选择/检测交互打磨
- 按钮文案迭代
- iframe 拆除时机优化

## 2026-06-29

### Rspack 迁移 + 核心库分离

- 由 build.js 切换为 Rspack 构建，双入口（页面 + SW）
- 拆分 `f2p-core.js` 核心库供页面和 SW 共用
- SW 引入 job 管理（jobs Map），从 StreamSaver 中继演变为独立编解码执行器
- 新增 `style.css`，暗色主题

### SW 流式下载

- SW 全面接管编解码执行，页面仅做 UI
- 弃用 StreamSaver + mitm.html，改用 SW fetch 拦截 POST `/dl` + ReadableStream 直出 Response
- 引入 `postViaIframe` 解决浏览器下载触发
- 新增批量下载、全选

### F2P3 格式

- 32-bit BMP（通道映射 `[2,1,0,3]`），24-bit BMP 继续兼容
- `quickDetect` 自动识别版本
- 统一解码入口 `decodeContainer`

### F2P2 — 加密引入

- PBKDF2 + AES-256-CTR 文件内容加密
- 密码输入 + encMagic 密码校验
- 文件名可选加密

### F2P1 — 魔数 + 流式

- 引入 `0x46325031`（"F2P1"）魔数标识
- 文件大小从 4B 升到 8B（64-bit）
- 引入 StreamSaver + mitm.html 实现流式下载
- SW 首次引入（作为 StreamSaver 中继）

## 2026-06-28

### 初版 — 无魔数无加密

最早版本，不写 F2P 魔数，像素数据直接从 BMP 像素区开头写。

- 24-bit BMP，BGR 通道映射 `[2,1,0]`
- 无加密，无密码，文件名明文
- 格式：像素区开头写 `ps`（4B 总 payload 大小），`fileCount`（2B），然后文件条目 `nameLen`（2B）+ `name` + `size`（4B）
- 无 Service Worker，纯页面内编解码
- 文件读取用 `FileReader.readAsArrayBuffer`，读取失败时降级到 chunk 分半重试
- 输出用 `new Blob` + `URL.createObjectURL` 触发下载
- 单文件 `main.js`，`build.js` 构建

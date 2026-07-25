# Apple UI — 任务拆解

执行顺序：按编号依次执行，每个 task 完成后检查完成标志再进入下一个。

---

### T1: CSS 变量双主题体系

**关联 AC:** AC1, AC2, AC3, AC10

**描述:**
在 `:root` 中定义浅色主题（apple.com 风格）所有 CSS 变量，再通过 `@media (prefers-color-scheme: dark)` 覆盖暗色变量。

浅色主题核心色值：
- `--bg-deep: #f5f5f7` / `--bg: #ffffff` / `--bg-elevated: #fafafa`
- `--text: #1d1d1f` / `--text-secondary: #6e6e73` / `--text-muted: #86868b`
- `--accent: #0071e3` / `--accent-hover: #0077ed` / `--accent-dim: rgba(0,113,227,0.08)`
- `--success: #30d158` / `--error: #ff453a` / `--warning: #ff9f0a`
- `--border: rgba(0,0,0,0.06)` / `--border-light: rgba(0,0,0,0.12)`
- `--radius: 12px` / `--radius-sm: 8px` / `--radius-lg: 16px`
- `--shadow-sm: 0 1px 3px rgba(0,0,0,0.04)`（卡片阴影）
- `--transition: 0.18s ease`

暗色主题（`@media (prefers-color-scheme: dark)`）核心色值：
- `--bg-deep: #000000` / `--bg: #1c1c1e` / `--bg-elevated: #2c2c2e`
- `--text: #f5f5f7` / `--text-secondary: #a1a1a6` / `--text-muted: #6e6e73`
- `--accent: #0a84ff` / `--accent-hover: #409cff` / `--accent-dim: rgba(10,132,255,0.12)`
- 语义色保持不变（苹果系统色在暗色下同样适用）
- `--border: rgba(255,255,255,0.08)` / `--border-light: rgba(255,255,255,0.15)`
- 圆角和间距变量与浅色一致
- 暗色下不使用阴影，用边框区分层次

删除之前引入的 `--bg-app`、`--bg-glass`、`--blur-amount`、`--blur-amount-sm` 等毛玻璃变量。

**完成标志:** 两套主题变量完整定义，无毛玻璃/半透明材质，build 零错误

---

### T2: 排版与间距系统

**关联 AC:** AC4, AC5

**描述:**
调整全局排版和间距，参考苹果官网的宽松排版：
- body 字号 14px，行高 1.6
- `.app-title` 20px/600，letter-spacing 略缩（-0.02em）
- `.app-tagline` 13px/400
- body `color: var(--text)` 跟随主题
- 卡片内 padding 20~24px
- 卡片 margin-bottom 16~20px
- top-bar margin-bottom 20px
- 各种 gap 增大到 12~16px
- `.app-shell` padding 28px 24px 48px

**完成标志:** 所有排版和间距值统一，视觉呼吸感接近 apple.com

---

### T3: 分段控件（TopBar mode-tabs）改造

**关联 AC:** AC7

**描述:**
将分段控件改为苹果官网风格的 segmented control：
- 浅色：浅灰背景 `rgba(0,0,0,0.04)` + 白色高亮块 `.mode-btn.active` + 蓝色 accent 文字
- 暗色：深灰背景 `rgba(255,255,255,0.06)` + 浅色高亮块
- 去掉 `.mode-btn.active` 的 box-shadow
- 高亮块内部用白色/浅色背景 + 标准圆角
- 非活跃按钮 hover 时轻微提亮
- 所有颜色引用 CSS 变量，确保主题切换自动生效

**完成标志:** 分段控件在浅色下为纯白高亮块浮在浅灰底上；暗色下为浅色高亮块浮在深灰底上。切换系统主题（若可模拟）自动变化。

---

### T4: 按钮系统重构

**关联 AC:** AC8

**描述:**
精简和统一所有按钮样式，参考苹果官网的按钮设计：
- `.btn-primary`：蓝底白字，非全宽（`width: auto`），大圆角 8px，font-weight 600，hover 变亮
- `.btn-ghost`：透明底 + 极淡边框，hover 时底色调亮
- `.btn-secondary`：浅色下浅灰底 `rgba(0,0,0,0.04)` + 边框，暗色下深灰底 + 边框
- `.btn-dl`：极淡胶囊按钮，hover 时 accent 色
- 所有按钮添加 `:active { transform: scale(0.97) }`
- `.btn-remove` 保持极简，hover 变红色

**完成标志:** 所有按钮样式统一、尺寸协调，双主题下配色正确

---

### T5: 卡片与文件列表样式

**关联 AC:** AC6, AC9

**描述:**
- `.card`：浅色下使用 `background: var(--bg)` + `box-shadow: var(--shadow-sm)`，无边框；暗色下使用 `background: var(--bg)` + `border: 1px solid var(--border)`（无阴影）
- `.card-header` 保持简约，去掉不必要的底部装饰
- 文件列表：`.file-list` 用 `background: var(--bg-elevated)` + 主题自适应 border
- `.file-item` 分割线移除，hover 时 `background: rgba(...)` 按主题区分
- `.file-list-header` 精简（保留 uppercase 标签风格）
- `.drop-zone`：浅色下虚线边框 `rgba(0,0,0,0.12)`，hover 变 accent；暗色下 `rgba(255,255,255,0.12)`

**完成标志:** 卡片无边框（浅色阴影/暗色边框），文件列表无分割线，所有颜色走变量

---

### T6: 圆角统一与交互动效

**关联 AC:** AC10, AC11

**描述:**
- 所有圆角引用变量：外层容器 12px，内层控件 8px
- `.btn-primary`、`.input`、`.select` 等使用 `--radius-sm`（8px）
- `.card` 使用 `--radius`（12px）
- 添加按钮 `:active { transform: scale(0.97) }`（全局样式，不逐个选择器写）
- `.panel` 添加 `panelIn` 动画（opacity 0→1）
- Toast 动画改为顶部滑入，位置 `top: 20px`
- `.toast` 使用主题背景变量，确保双主题适配

**完成标志:** 所有圆角统管，交互反馈完善，双主题下 Toast 配色正确

---

### T7: 响应式与无障碍

**关联 AC:** AC12, AC13

**描述:**
- 窄屏（≤600px）规则：
  - `.app-shell` 左右 padding 减小，border/shadow 移除
  - `.mode-tabs` 全宽，`.mode-btn` 等分
  - `.card` padding 略微减小
  - `.controls-row .btn-primary` 全宽
  - `.toast-container` 自适应
- 高对比度模式 `@media (prefers-contrast: more)`：
  - 增强 `--border` 和 `--border-light` 的不透明度
  - 浅色下卡片加边框，暗色下边框加粗
- 减少动效 `@media (prefers-reduced-motion: reduce)`：
  - 所有 animation/transition 归零
- 确认所有 SVG 的 aria-hidden 未被改动（因不修改 .vue 文件，自动满足）

**完成标志:** 窄屏无布局破坏，高对比度模式可用，减少动效生效

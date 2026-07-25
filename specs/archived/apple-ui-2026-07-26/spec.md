# Apple UI — Files2Picture 苹果官网设计语言迁移

## Goal

将 Files2Picture 的界面设计语言迁移至苹果官方网站（apple.com）风格——
明亮干净的浅色主题为主，通过 `prefers-color-scheme` 跟随系统自动切换暗色模式。
核心原则：纯白/浅灰背景、大圆角、克制灰阶、柔和 accent、大量留白、内容优先。

## Non-Goals

- 不改动逻辑层代码（f2p-core.js / f2p-decode.js / sw-client.js / Service Worker 主逻辑）
- 不改动构建工具链、依赖、项目架构
- 不改动功能行为（编码/解码流程、SW 通信协议、文件处理全部保持不变）
- 不改动 SVG 图标图形本身（只调整颜色）
- 不引入外部字体或新依赖
- 不做浏览器不支持 `prefers-color-scheme` 时的 polyfill（不支持的浏览器默认显示浅色主题）
- 不使用 backdrop-filter 毛玻璃（浅色主题用纯色 + 阴影区分层次，视觉稳定可预测）

## Acceptance Criteria

- [ ] AC1: 浅色主主题 — 页面背景 `#f5f5f7`（苹果官网浅灰色），卡片背景纯白 `#ffffff`，无毛玻璃/半透明材质
- [ ] AC2: 暗色模式 — 通过 `@media (prefers-color-scheme: dark)` 切换，背景纯黑 `#000000`，卡片 `#1c1c1e`（macOS 暗色标准），不使用 backdrop-filter，全部纯色实底
- [ ] AC3: 颜色系统 — accent 色采用苹果蓝 `#0071e3`（浅色）/ `#0a84ff`（暗色）；语义色使用苹果系统色（绿 `#30d158`，红 `#ff453a`，橙 `#ff9f0a`）；文字采用苹果灰阶（主 `#1d1d1f`，辅 `#6e6e73`，弱 `#86868b`）
- [ ] AC4: 排版系统 — 标题 20px/600，正文 14px/400，行高 1.6，卡片内 padding 20~24px；保持 `-apple-system` 字体栈
- [ ] AC5: 间距系统化 — 所有间距基于 4px/8px 网格，组件间间距宽敞
- [ ] AC6: 卡片去边框 — 浅色主题下卡片用极淡阴影（`#000 4%`）而非边框区分层次；暗色下用微细边框（`rgba(255,255,255,0.08)`）区分
- [ ] AC7: 分段控件改造 — 浅色下为浅灰背景 + 白色高亮块 + 蓝色文字的模式；暗色下为深灰底 + 浅色高亮块
- [ ] AC8: 按钮系统 — 主按钮浅色下为蓝色填充 `#0071e3` + 白字，非全宽；暗色下同样蓝色填充但加深；hover/pressed 状态完善；删除多余按钮样式变体
- [ ] AC9: 文件列表 — 去除分割线，hover 底色变化替代（浅色 `rgba(0,0,0,0.03)`，暗色 `rgba(255,255,255,0.04)`）
- [ ] AC10: 圆角统一 — 外层容器 12px，内层控件 8px，按钮/标签使用对应数值
- [ ] AC11: 交互动效 — 按钮 pressed scale(0.97)，标签切换 crossfade，Toast 从顶部滑入
- [ ] AC12: 响应式不退化 — ≤600px 窄屏下布局正常；暗色模式开关不影响响应式行为
- [ ] AC13: 无障碍保持 — 对比度满足 WCAG AA（`prefers-contrast: more` 时增强）；aria-hidden 保留；`prefers-reduced-motion` 禁用动画

## Boundary Conditions

- 不支持 `prefers-color-scheme` 的浏览器（如旧版 IE/Edge Legacy）默认显示浅色主题
- 暗色模式下所有纯色背景直接呈现，无毛玻璃退化问题
- 高对比度模式下（`prefers-contrast: more`）增强边框和文字对比度
- 两款主题之间的切换不能有闪烁（CSS 变量切换无需 JS 干预，浏览器原生处理）

## Constraints

- 纯 CSS 方案：两套主题仅通过 `:root` 和 `@media (prefers-color-scheme: dark)` 的 CSS 变量覆盖实现
- 不引入 CSS 自定义属性之外的任何主题切换机制（无 JS 切换按钮、无 class 切换）
- 不改变现有 DOM 结构，所有视觉改动通过 style.css 完成
- 保持纯前端无后端依赖的定位

## Design Decisions

| 决策 | 选择 | 理由 |
|------|------|------|
| 风格源 | apple.com 官网 | 明亮、干净、产品感，适合工具类应用的"精致工具"定位 |
| 主题策略 | 纯 CSS prefers-color-scheme | 零 JS 开销，原生体验，用户系统设置即主题偏好 |
| 层次区分 | 浅色用阴影，暗色用微边框 | 浅色下阴影自然，暗色下阴影不可见需改用边框 |
| 暗色配置 | macOS 暗色标准色值 | 与系统暗色模式视觉一致，避免自定义色值带来的割裂感 |
| 不使用毛玻璃 | 全部纯色实底 | 兼容性好、无退化问题、渲染性能一致、视觉稳定可预测 |

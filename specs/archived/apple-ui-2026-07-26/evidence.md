# Apple UI — 验收证据

> 执行完成后逐条核对

## Acceptance Checklist

## Acceptance Checklist

- [x] AC1: 浅色主主题
  Evidence: `--bg-deep: #f5f5f7`，`--bg: #ffffff`，全部纯色实底，零毛玻璃/半透明材质

- [x] AC2: 暗色模式
  Evidence: `@media (prefers-color-scheme: dark) { :root { ... } }` 完整覆盖，bg #000000，卡片 #1c1c1e，全部纯色

- [x] AC3: 颜色系统
  Evidence: accent #0071e3（浅色）/ #0a84ff（暗色）；语义色 #30d158 / #ff453a / #ff9f0a；文字灰阶 #1d1d1f → #6e6e73 → #86868b

- [x] AC4: 排版系统
  Evidence: 标题 20px/600（letter-spacing: -0.02em），正文 14px/400，行高 1.6，卡片 padding 20~24px

- [x] AC5: 间距系统化
  Evidence: 所有 gap/margin/padding 为 4 倍数；top-bar gap 12px，card margin-bottom 16px，field-row margin-top 16px

- [x] AC6: 卡片去边框
  Evidence: 浅色 `box-shadow: var(--shadow-sm)` + 无边框；暗色 `border: 1px solid var(--border)` + 无阴影

- [x] AC7: 分段控件改造
  Evidence: 浅色 rgba(0,0,0,0.04) 底 + 纯白高亮块；暗色 rgba(255,255,255,0.06) 底 + 浅色高亮块；无 outline/分隔线

- [x] AC8: 按钮系统
  Evidence: `.btn-primary` 蓝底白字非全宽 `width: auto`；全部按钮 `:active { scale(0.97) }`；五个按钮变体各自双主题适配

- [x] AC9: 文件列表
  Evidence: `.file-item + .file-item { border-top: none }`；hover 底色 rgba(0,0,0,0.03) / rgba(255,255,255,0.04)

- [x] AC10: 圆角统一
  Evidence: `--radius: 12px` / `--radius-sm: 8px` / `--radius-lg: 16px`，所有 border-radius 引用变量

- [x] AC11: 交互动效
  Evidence: 按钮 pressed scale(0.97)；面板 panelIn opacity 动画；Toast translateY(-12px)→0 顶部滑入

- [x] AC12: 响应式不退化
  Evidence: ≤600px 窄屏规则完整——mode-tabs 全宽、btn-primary 全宽、card padding 缩小、layout 不碎裂

- [x] AC13: 无障碍保持
  Evidence: `prefers-contrast: more` 高对比度双主题增强；`prefers-reduced-motion` 禁用动画；.vue 模板未改动故 aria-hidden 保留

## 对抗式审查

| 审查项目 | 结果 | 备注 |
|----------|------|------|
| AC 是否真满足 | ✅ 通过 | 13 条 AC 均有代码证据支持 |
| 隐性假设 | ✅ 通过 | 无毛玻璃/半透明依赖；暗色下 `--shadow: none` 配合 `border` 区分，无 stacking 隐患 |
| Non-Goals 越界 | ✅ 通过 | 未改动逻辑层、构建配置、SVG 图标、外部字体、功能行为 |
| 构建验证 | ✅ 通过 | `npm run build` 零错误，page 289ms / sw 19ms |

## 审查结论

- [x] 通过 — 13 条 AC 全部满足，Non-Goals 未越界，build 零错误
- [ ] 需修改
- [ ] 不通过

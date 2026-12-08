# Apple HIG Liquid Glass Web 组件规范

后续所有新建或改造的 Web 页面（登录门禁、控制台卡片、弹窗、表单）统一复用 [tools/apple-hig.css](apple-hig.css)，遵循以下核心约束：

1. **材质与高斯模糊**：控制层卡片使用 `.hig-glass-card`（`backdrop-filter: blur(28px) saturate(180%)` + `0.5px` 高光描边 + 顶部内高光），配合 `.hig-ambient` 柔光渐变背景产生真实透光质感；不把玻璃叠在玻璃上。
2. **连续曲率圆角（Squircle）**：外层卡片 `28px`、内部控件 `14px`、图标底座使用 `.hig-emblem` 柔色圆底，并开启 `corner-shape: squircle`。
3. **图标规范**：使用 SF Symbols 风格的极简单线矢量（`stroke: var(--hig-accent)`、`stroke-width: 1.75`），**禁止**使用高饱和渐变方块底图标。
4. **字体与无障碍**：统一使用 `--hig-font`（SF Pro / PingFang SC）、数字使用 `tabular-nums`，自动响应 `prefers-color-scheme: dark`、`prefers-reduced-transparency` 与 `prefers-reduced-motion`。
5. **数值设置**：优先复用 `.hig-slider` 调整范围内的数值，数量上限使用 `.hig-stepper`（减、可编辑数值、加）。触控设备保留 44px 触控高度，桌面精细指针可使用 32px 紧凑规格；保留键盘操作、清晰的焦点样式及保存后的编辑焦点。实时计算的只读状态与用户可编辑的设置分开展示，后台刷新不得覆盖正在编辑的值。

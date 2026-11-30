# Shared assets

| 文件 | 用途 |
|---|---|
| `apple-hig.css` | 控制台、设备页、TOTP 登录页共用的 Liquid Glass 视觉系统 |
| `apple-hig.md` | 上述组件的使用约束 |
| `topology-spec.md` | 拓扑卡片与连线的组件规范 |
| `nera-suite.md` | 组件分工、服务端环境变量与核心接口速查 |

这些文件由 `cloud/topology-page.mjs`、`cloud/nodes-page.mjs` 与 `gateway/totp-gate.mjs` 直接读取，
移动位置时需要同步修改引用路径。

# 脱敏说明

本仓库由内部版本导出。导出时只保留可复用的工程实现，移除了个人记忆、人设、机器导航与真实基础设施信息。
GitHub 组织 / 用户名按作者要求保留为 `MadebyNight`，作为示例值；同事使用时替换成自己的。

## 替换表

| 原值 | 开源版本 |
|---|---|
| GitHub 组织 / 用户名占位 | `MadebyNight`（作者本人 GitHub 名，示例保留） |
| `nera.<domain>` | `nera.example.com` |
| `magpie.<domain>` | `magpie.example.com` |
| 生产服务器 IP | `203.0.113.10`（RFC 5737 文档地址） |
| `/Users/<real-user>` | `/Users/you` |
| `/opt/agent-memory` | `/opt/nera` |
| 真实机器名 | 删除；示例用 `dev-node` / `my-laptop` |
| 真实 Gmail 地址 | `you@example.com` / `nera-bot@example.com` |
| Gmail SMTP | `smtp.example.com` |
| `top.<domain>.nera-node` LaunchAgent | `dev.nera.node` |

## 未包含

| 路径 / 内容 | 原因 |
|---|---|
| `memory/` 日期文件与 `archive/` | 个人长期记忆 |
| `profile.md` 原文 | 个人画像；仅保留空白模板 |
| `assistant/persona/NERA-SOUL.md` 原文 | 个人人设；仅保留示例 |
| `assistant/` 编排与决策记录 | 内部协作流程，含个人工作习惯 |
| `machines/<机器名>/` | 本机导航、私有草稿与备份 |
| `tools/` 内部记忆引擎（capture / hook / relevance / 桌面确认台） | 与 Nera 控制面解耦的个人工作流；开源版提供最小通用引擎 `tools/memory.mjs` |
| `tools/vendor/clonemee-console/` | 第三方项目，原目录未声明开源许可 |
| `.env`、`cloud/data/`、`*.db`、私钥 | 运行期秘密与状态 |
| `SPEC.md` 原文 | 含内部路径与机器名；内容已重写进 `docs/architecture.md` |

## 记忆层

本仓库附带一个最小通用记忆引擎 `tools/memory.mjs`，覆盖 `add / list / show / search / lint / reindex`，
只依赖 `memory/` 目录，不依赖任何个人工作区或 Orca 绑定。重建方法与扩展点见
[memory-engine.md](memory-engine.md)。

内部版本的 capture / hook / relevance eval / 桌面确认台没有导出；它们依赖个人会话协议与桌面环境，
需要时按 `memory-engine.md` 的扩展章节自行接入。

## 校验

导出后执行：

```bash
npm test
```

再人工确认以下类别零命中（不要把真实值写回本文）：

- 真实域名与公网 IP
- 真实邮箱与 SMTP 主机
- 真实机器名与本机绝对路径
- 任何私钥、Token、密码、数据库文件

`MadebyNight` 是作者要求保留的 GitHub 名称占位，不属于脱敏残留。

本次导出的实际结果：`npm test` 全部通过；域名、IP、邮箱、机器名与密钥均无残留。

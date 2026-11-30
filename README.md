# Nera

**自托管的云端 + 本地 AI Agent 编排控制面。** 一个入口接收任务，按需拆分给云端轻量 Worker 或本地
Claude Code 节点执行，再用 OpenSpec 双层门禁和模型网关计量把「能开工」与「能上线」分开。

> 这是脱敏后的开源快照。真实组织名、域名、IP、邮箱、机器名、个人记忆与人设均已剥离或替换为
> `MadebyNight` / `example.com` / `you@example.com` 等占位值。安全边界与已知限制见 [SECURITY.md](SECURITY.md)。
>
> **第一次从同事那里拿到这个仓库？先读 [docs/onboarding.md](docs/onboarding.md)。**
> 它会引导你的 Agent 访谈你、重建个人层（profile / persona / memory / machines）并完成 Nera 初始化。

## 它解决什么

- **多入口收单**：MCP（ChatGPT / 任意 JSON-RPC 客户端）、GitHub Issue Webhook、虚拟邮箱 HTTP API。
- **按能力路由**：本地节点空闲时优先派发本地 Agent；全部离线时回落到云端单轮 Worker。
- **双层门禁**：L1 用 `openspec validate --strict` 拦格式；L2 用只读代码上下文做架构冲突审计，通过后才打
  `ready-for-dev`。
- **一次一证**：每个任务签发限时、限 Token 的 Passport；网关按 Passport 校验并计量，超限熔断。
- **可观测**：SQLite 事件流 + SSE 实时拓扑台，能看见任务在每一层、每一台设备上的流转。
- **跨平台节点**：macOS LaunchAgent、Linux systemd --user、Windows 计划任务，一条命令接入，无需克隆仓库。

## 架构

```text
  MCP / GitHub / Mailbox / Web
              │
              ▼
   ┌──────────────────────┐        ┌──────────────────────┐
   │  cloud/server.mjs    │◀──────▶│  cloud/scheduler.mjs │
   │  HTTP · SSE · WS     │        │  优先级 / 并发 / 路由 │
   └──────────┬───────────┘        └──────────┬───────────┘
              │                               │
      ┌───────┴────────┐              ┌───────┴────────┐
      │ cloud-light    │              │  Passport      │
      │ 单轮无工具直出  │              │  限时 / 限 Token│
      └───────┬────────┘              └───────┬────────┘
              │                               │ WebSocket /ws/node
              ▼                               ▼
   ┌──────────────────────┐        ┌──────────────────────┐
   │  nera_gate/          │        │  local/daemon.mjs    │
   │  L1 OpenSpec         │        │  Worktree + Claude   │
   │  L2 架构审计          │        │  Code headless       │
   └──────────────────────┘        └──────────┬───────────┘
                                              │
                                   ┌──────────┴───────────┐
                                   │ gateway/nera-proxy   │
                                   │ 计量 · 熔断 · 转发    │
                                   └──────────┬───────────┘
                                              ▼
Magpie upstream
```

`nera_gate/` 默认作为模块运行在 cloud 进程内（Webhook 验签后直接调用），也可以单独作为 CLI
执行门禁自检。

## 组件

| 目录 | 职责 |
|---|---|
| `cloud/` | 控制面：HTTP API、MCP、SSE 拓扑台、WebSocket 节点接入、SQLite 状态、调度与 Watchdog |
| `gateway/` | 模型网关：Passport 校验与 Token 计量代理、可选 TOTP 门禁、Magpie 容器生命周期脚本 |
| `local/` | 本地执行节点：守护进程、Worktree Runner、Claude Code Hooks、跨平台安装脚本 |
| `nera_gate/` | 双层门禁：Issue 解析、OpenSpec L1、只读 L2 审计、标签/评论/邮件回写 |
| `deploy/` | systemd 单元、Caddyfile、ChatGPT Action OpenAPI、环境变量模板 |
| `tests/` | 门禁与端到端回归测试（`node --test`） |
| `tools/` | 最小记忆引擎（`memory.mjs`）与共享视觉规范（Apple HIG CSS、拓扑组件规范） |
| `scripts/` | 本机初始化（`init:workspace`）与 onboarding 自检 |

## 快速开始（本地开发）

要求 **Node.js >= 24**（使用内置 `node:sqlite`）。生产环境另需 Caddy、Docker 与 OpenSpec CLI。

```bash
npm install

# 终端 A：控制面。开发模式允许空 Token，仅限本机。
NERA_ALLOW_INSECURE_DEV=1 \
NERA_DB_PATH=./cloud/data/nera.db \
npm run cloud

# 在浏览器打开 http://127.0.0.1:8787/
```

接入一个本地节点：

```bash
# 终端 B
NERA_CLOUD_WS_URL=ws://127.0.0.1:8787/ws/node \
NERA_CLOUD_URL=http://127.0.0.1:8787 \
NERA_NODE_ID=dev-node \
LOCAL_WORKSPACE_ROOT="$HOME/workspaces" \
npm run local
```

完整配置见 [.env.example](.env.example)。生产部署见 [docs/deployment.md](docs/deployment.md)。

> 2FA 默认关闭。关闭时控制台用 `?token=<NERA_API_TOKEN>` 访问；要启用就设
> `NERA_TOTP_ENABLED=1` 与 `NERA_TOTP_SECRET`，详见部署文档。

## 新人接管

如果你要在这台机器上重建「属于自己」的一份：

```bash
npm run init:workspace      # 生成本机 machines/<HOSTNAME>/ 与 .machine
# 按 docs/onboarding.md 第 2 步填写 profile.md、persona、memory
npm run onboarding:check    # 检查个人层与密钥是否就绪
```

`docs/onboarding.md` 里有一份可以直接发给 Agent 的开场 Prompt。

## 主要接口

所有 `/api/*` 与 `/mcp` 默认要求 `Authorization: Bearer <NERA_API_TOKEN>`；Webhook 走
`X-Hub-Signature-256` 验签。

| 方法与路径 | 用途 |
|---|---|
| `POST /mcp` | Streamable HTTP JSON-RPC：`send_to_nera`、`check_nera_inbox` |
| `POST /api/mailbox/send` | 虚拟邮箱投递任务 |
| `GET /api/mailbox/inbox` | 拉取回执 |
| `POST /api/webhooks/github` | Issue 事件入口（验签后进调度） |
| `POST /api/telemetry/ingest` | 网关 / Hook 遥测上报 |
| `GET /api/console/stream` | SSE 实时事件流 |
| `GET /api/console/snapshot` | 首屏快照 |
| `GET /` `/nodes` | 拓扑监控台 / 设备接入管理页 |
| `POST /api/nodes/provision` | 签发节点凭证并生成安装命令 |

## 门禁工作流

Issue 正文必须包含一段 `nera-meta` 注释和至少一个 `## Spec Delta: <module>`：

```markdown
<!-- nera-meta
target_repo: MadebyNight/demo-app
base_branch: main
-->

## Proposal
...

## Spec Delta: auth
### ADDED Requirements
#### Requirement: ...
##### Scenario: ...
- **WHEN** ...
- **THEN** ...
```

标签流转：

```text
gate:pending ──L1 格式失败──▶ gate:needs-fix
     │
     └──L2 架构驳回──▶ gate:needs-clarification
     │
     └──双层通过──▶ ready-for-dev ──▶ 本地节点执行
```

完整示例见 [examples/issue-body.md](examples/issue-body.md)。

## 测试

```bash
npm test
```

测试覆盖门禁解析、L1/L2 行为、调度并发、Passport 校验、SSE、节点分发、Watchdog 回滚与
MCP / GitHub Webhook 全链路。

## 长期记忆（可选）

`memory/` 采用「索引 + 当日文件」的纯 Markdown 结构，附带一个零依赖的最小引擎：

```bash
npm run memory -- add --type feedback --title "..." --rule "..."
npm run memory -- list
npm run memory -- search 关键词
npm run memory -- lint
```

格式、扩展点与内部 capture / hook / relevance 能力的重建路线见
[docs/memory-engine.md](docs/memory-engine.md)。

## 目录约定

- `profile.md` 与 `assistant/persona/NERA-SOUL.md` 是提示词模板，云端轻任务和本地 Runner 会读取；
  请替换成你自己的用户画像与人设，不要提交真实隐私。
- `memory/` 是长期记忆层（`index.md` + 当日文件）；`.nera-cloud-accept.log` 是云端验收时的运行日志，已被忽略。
- `cloud/data/`、`.env`、`*.db`、`.last_good_commit` 均被 Git 忽略。

## 安全

**Nera 会在节点上以 `--dangerously-skip-permissions` 启动 Claude Code，这等价于让 Agent 在你授权的
工作目录里执行任意命令。** 请只在专用机器 / 虚拟机 / 容器里运行本地节点，并阅读 [SECURITY.md](SECURITY.md)
的威胁模型与已知限制。

## 许可证

[Apache License 2.0](LICENSE)。Copyright 2026 MadebyNight。提交贡献即表示同意以同一许可证授权。

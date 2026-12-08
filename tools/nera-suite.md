# Nera 分布式代理套件技术与运维说明

本文档说明 Nera 套件的组件分工、服务端部署结构、环境变量约定与核心接口。

## 1. 组件分工

- **`cloud/server.mjs`**：HTTP + WebSocket 控制面，提供 `/mcp`（Streamable HTTP JSON-RPC）、`/api/webhooks/github`、`/ws/node`、`/`（拓扑监控台）、`/?view=devices`（设备接入管理）、`/install.sh`、`/install.ps1` 与 `/nera-node/*.mjs`。
- **`cloud/scheduler.mjs`**：周期性调度器，负责云端轻任务与本地 `Passport`（`claude-p` / `claude-team`）派发，按目标仓库自动注入短期 GitHub App Installation Token。
- **`cloud/db.mjs`**：基于 `node:sqlite` 的本地持久化存储（`tasks`、`passports`、`mailbox_messages`、`telemetry_events`、`nodes`）。
- **`gateway/`**：
  - `nera-proxy.mjs`：转发 Anthropic/OpenAI 格式请求至 Magpie，校验 Passport 状态并按请求上报 Token 用量与遥测事件。累计用量不设任务上限；旧正值额度仅保留为兼容元数据。
  - `totp-gate.mjs`：Web 控制台 TOTP 二次验证登录页与 Cookie 校验。
  - `start-magpie.sh` / `stop-magpie.sh` / `save-magpie.sh` / `docker-compose.yml`：管理 RAM `tmpfs` 中的 Magpie 容器（`/config/cache` 挂载 `exec` `tmpfs` 支持插件与 `magpie-bun`）。
- **`local/`**：
  - `daemon.mjs`：轻量级 WebSocket 守护进程，上报心跳与 `os` / `work_dir`，管理并发 Runner、Outbox 重放与 `node.uninstall` 远程自卸载。
  - `runner.mjs`：按需隔离 Worktree、写入 `.claude/settings.local.json` Hooks、注入 `GH_TOKEN` 并以无头模式拉起 `claude -p`，检测 `permission_denials` 与 `blocked_by_policy`。
  - `install.sh` / `install.ps1`：免克隆跨平台安装脚本（macOS `LaunchAgent`、Linux `systemd --user`、Windows 计划任务）。

## 2. 服务端环境变量（存放在 `/etc/nera/cloud.env`，禁止入库）

| 变量名 | 用途 |
|---|---|
| `NERA_API_TOKEN` | MCP、Console API 与管理接口 Bearer 鉴权令牌 |
| `NERA_NODE_SECRET` | 传统共享节点接入密钥（与每设备独立 Token 并存） |
| `NERA_TOTP_SECRET` / `NERA_SESSION_SECRET` | Web 控制台 TOTP 验证与会话 Cookie 签名密钥 |
| `NERA_DB_PATH` | SQLite 数据库路径 |
| `GITHUB_TOKEN` | 个人账号兜底 Token（用于组织仓/App 未覆盖仓） |
| `GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID` / `GITHUB_APP_PRIVATE_KEY_PATH` | GitHub App JWT 签发与 Installation Token 换取（用于 `MadebyNight/*` Bot 身份） |
| `GITHUB_WEBHOOK_SECRET` | GitHub Webhook `X-Hub-Signature-256` 验签密钥 |
| `MAGPIE_URL` / `MAGPIE_CLIENT_KEY` | Magpie 网关地址与调用密钥 |

`NERA_DEFAULT_MAX_TOKENS` 已停用，新 Passport 的兼容字段 `max_tokens=0`。云端按请求 ID 去重计入 `used_tokens`，监控只展示累计用量；显式取消、撤销、终态与版本保护继续有效。单次模型回复的长度参数与任务累计计量分开处理。

任务经过原 `expires_at` 后不终止。Nera 从节点快照和最近动作判断是否偏离原目标，纠偏回到原会话；决策、发送与应用回执保存在 `task_supervisions`。监督不可用时重试，任务仍保持运行及并发占位。`task.inspect` / `task.supervise` / `task.supervision.ack` 为对应节点协议；单次网络请求的技术超时独立保留。

Mistral Vibe ACP 运行源码保存在 `gateway/providers/mistral-vibe`，启动脚本将已校验版本安装到共享内存盘中的本地插件路径。标准 `usage` 是客户端上下文视图，精确任务用量由 `X-Nera-Metering-Id` 指向的原子收据提供，网关不再把会话累计量当单次消耗。网关持久保存 Passport 与真实 ACP ID 的关联，任务终局后通过取消 marker 释放内层会话；客户端中途断开会取消上游请求。

计量 ID 由代理在请求前生成并持久保存，Provider 同时配置 `passHeaders` 和 `replyHeaders`。请求目录按 attempt 保存增量，冷启动响应头被保活提前提交时仍可对账，多次 ACP 尝试也不会互相覆盖。消息中的明确只读盘点通过 Passport `task_scope` 约束执行，未经请求的测试/安装会被纠正回摘要交付；测试运行前用 `tools/test-env.mjs` 隔离真实节点环境。

## 3. 核心 HTTP / MCP 接口

- `GET /`：全链路网状拓扑监控台（SSE `/api/console/stream` + 任务追踪 `/api/console/tasks/:id/trace`）
- `GET /?view=devices` 显示监控台设备视图。原书签 `/nodes` 跳转至此。
- `GET /?task=<id>` 打开具体任务。`GET /api/console/tasks` 支持 `filter`、`q`、`limit` 和 `cursor`，响应 `tasks` 与 `next_cursor`。
- `GET /nera-node/manifest.json` 返回节点分发模块的 SHA-256。
- `POST /mcp`：提供 `send_to_nera`、收件箱查询/确认、`get_nera_status`，以及 `list_nera_long_tasks`、`get_nera_long_task`、`manage_nera_long_task`。挂载时在 `send_to_nera` 中传 `long_task.mode="goal"` 或 `"recurring"`，建议同时传稳定 `request_id`；长期任务在云端保存进度并逐轮执行。已有 MCP 连接需要刷新工具列表后使用新增参数与工具。
- `POST /api/nodes/provision`：签发设备专属 Token 并生成带原生目录选择弹窗的 `.bat` / `.command` / Bash 命令
- `DELETE /api/nodes/:nodeId`：吊销设备凭证，可选下发 `node.uninstall` 远程卸载

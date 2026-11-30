# Nera 分布式代理套件技术与运维说明

本文档说明 Nera 套件的组件分工、服务端部署结构、环境变量约定与核心接口。

## 1. 组件分工

- **`cloud/server.mjs`**：HTTP + WebSocket 控制面，提供 `/mcp`（Streamable HTTP JSON-RPC）、`/api/webhooks/github`、`/ws/node`、`/`（拓扑监控台）、`/nodes`（设备接入管理）、`/install.sh`、`/install.ps1` 与 `/nera-node/*.mjs`。
- **`cloud/scheduler.mjs`**：周期性调度器，负责云端轻任务与本地 `Passport`（`claude-p` / `claude-team`）派发，按目标仓库自动注入短期 GitHub App Installation Token。
- **`cloud/db.mjs`**：基于 `node:sqlite` 的本地持久化存储（`tasks`、`passports`、`mailbox_messages`、`telemetry_events`、`nodes`）。
- **`gateway/`**：
  - `nera-proxy.mjs`：转发 Anthropic/OpenAI 格式请求至 Magpie，拦截并统计 Token 用量与遥测事件，触发超限熔断。
  - `totp-gate.mjs`：可选的 Web 控制台 TOTP 二次验证登录页与 Cookie 校验（默认关闭）。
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
| `NERA_TOTP_ENABLED` | Web 控制台 2FA 开关，默认 `0`（关闭）；设为 `1` 才启用 |
| `NERA_TOTP_SECRET` / `NERA_SESSION_SECRET` | 启用 2FA 时的 TOTP 密钥与会话 Cookie 签名密钥 |
| `NERA_DB_PATH` | SQLite 数据库路径 |
| `GITHUB_TOKEN` | 个人账号兜底 Token（用于组织仓/App 未覆盖仓） |
| `GITHUB_APP_ID` / `GITHUB_APP_INSTALLATION_ID` / `GITHUB_APP_PRIVATE_KEY_PATH` | GitHub App JWT 签发与 Installation Token 换取（用于 `MadebyNight/*` Bot 身份） |
| `GITHUB_WEBHOOK_SECRET` | GitHub Webhook `X-Hub-Signature-256` 验签密钥 |
| `MAGPIE_URL` / `MAGPIE_CLIENT_KEY` | Magpie 网关地址与调用密钥 |

## 3. 核心 HTTP / MCP 接口

- `GET /`：全链路网状拓扑监控台（SSE `/api/console/stream` + 任务追踪 `/api/console/tasks/:id/trace`）
- `GET /nodes`：设备集群管理与 Windows / macOS / Linux 一键接入页
- `POST /mcp`：暴露 `send_to_nera` 与 `check_nera_inbox`
- `POST /api/nodes/provision`：签发设备专属 Token 并生成带原生目录选择弹窗的 `.bat` / `.command` / Bash 命令
- `DELETE /api/nodes/:nodeId`：吊销设备凭证，可选下发 `node.uninstall` 远程卸载
